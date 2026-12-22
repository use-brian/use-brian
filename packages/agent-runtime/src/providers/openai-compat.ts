import { debugDocumentFlow } from '../engine/document-flow-debug.js'
/**
 * OpenAI-compatible chat-completions provider.
 *
 * One implementation covers every vendor speaking the chat-completions
 * protocol; the first configured endpoint is Alibaba Cloud Model Studio's
 * **international** deployment (DashScope intl), which hosts the wave-1
 * Qwen / DeepSeek models (docs/plans/model-registry.md §5.1). The endpoint
 * base URL is a constant here by design — availability is registry row +
 * API key presence, never a per-endpoint env var (single-env rule).
 *
 * Protocol mapping (chat-completions SSE → provider-agnostic StreamChunk):
 *   - `delta.content`            → `text_delta`
 *   - `delta.reasoning_content`  → `thinking_delta` (Qwen thinking mode)
 *   - `delta.tool_calls[]`       → `tool_use_start` / `tool_use_delta` /
 *                                  `tool_use_end` (per-index accumulation;
 *                                  ids arrive on the first fragment)
 *   - `finish_reason`            → stop-reason map below; tool calls force
 *                                  `tool_use` (same override as gemini.ts)
 *   - final `usage`              → TokenUsage; `prompt_tokens_details.
 *                                  cached_tokens` decomposes into
 *                                  `cacheReadTokens` + net `inputTokens`
 *                                  (cost-tracker truthfulness depends on it)
 *   - in-stream `error`          → thrown, exactly like a non-2xx: a 200 that
 *                                  fails after the headers has nowhere else
 *                                  to report it, and swallowing it turns an
 *                                  endpoint outage into "the model said
 *                                  nothing"
 *
 * Spec: docs/architecture/platform/model-registry.md;
 * docs/architecture/engine/provider-abstraction.md.
 */
import { providerAliasMap, providerModelIds, type ModelProvider } from '@use-brian/shared/model-registry'
import { systemContextParts, extractHistorySystemContext } from './system-context.js'
import type {
  ContentBlock,
  LLMProvider,
  Message,
  ProviderRequest,
  ProviderSession,
  SendOptions,
  SessionOptions,
  StopReason,
  StreamChunk,
  ThinkingLevel,
  TokenUsage,
  ToolDefinition,
} from './types.js'
import { createAccumulator } from './accumulator.js'
import { assertInputAuthority } from './input-authority.js'

/** DashScope international (Singapore) — the wave-1 endpoint. */
export const DASHSCOPE_INTL_BASE_URL = 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1'
export const DASHSCOPE_INTL_LABEL = 'dashscope-intl'

// ── Wire types (chat-completions) ──────────────────────────────

type CCContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }

type CCToolCall = {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

type CCMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | CCContentPart[] }
  | { role: 'assistant'; content: string | null; tool_calls?: CCToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string }

type CCStreamToolCallDelta = {
  index: number
  id?: string
  function?: { name?: string; arguments?: string }
}

type CCStreamEvent = {
  choices?: Array<{
    delta?: { content?: string | null; reasoning_content?: string | null; tool_calls?: CCStreamToolCallDelta[] }
    finish_reason?: string | null
  }>
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    prompt_tokens_details?: { cached_tokens?: number }
  } | null
  /**
   * An upstream failure delivered INSIDE a 200 stream. The HTTP status is
   * committed before the first token, so an endpoint that fails after
   * accepting the request has nowhere to put the error except a frame —
   * every gateway in front of a model does this (rate limit, upstream 5xx,
   * context overflow, content filter). Shape varies: OpenAI's own object,
   * a bare string, or a nested `{ error: { error: {...} } }` from a proxy
   * that forwarded a body it did not unwrap.
   */
  error?: unknown
}

// ── Message conversion (engine → chat-completions) ─────────────

function textOf(blocks: ContentBlock[]): string {
  return blocks.filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text).join('')
}

/**
 * Map engine `Message[]` to chat-completions messages. `tool_result` blocks
 * become their own `role: 'tool'` messages (emitted before any user text in
 * the same engine message, preserving block order after the assistant turn
 * that issued the calls). Verified vision-capable providers receive images
 * as data-URL `image_url` parts. Text-only providers receive an honest note
 * instead, including for images replayed from older conversation history.
 */
function toCCMessages(messages: Message[], supportsVision: boolean): CCMessage[] {
  const out: CCMessage[] = []
  for (const msg of messages) {
    if (typeof msg.content === 'string') {
      if (msg.content.trim().length === 0) continue
      // System-role rows are hoisted into the ordered system messages by
      // streamCompat (extractHistorySystemContext), never forwarded inline —
      // an inline third system message would survive the single-system retry.
      if (msg.role === 'system') continue
      if (msg.role === 'assistant') out.push({ role: 'assistant', content: msg.content })
      else out.push({ role: 'user', content: msg.content })
      continue
    }

    if (msg.role === 'assistant') {
      const toolCalls: CCToolCall[] = msg.content
        .filter((b): b is Extract<ContentBlock, { type: 'tool_use' }> => b.type === 'tool_use')
        .map((b) => ({ id: b.id, type: 'function' as const, function: { name: b.name, arguments: JSON.stringify(b.input) } }))
      const text = textOf(msg.content)
      if (toolCalls.length === 0 && text.length === 0) continue
      out.push({
        role: 'assistant',
        content: text.length > 0 ? text : null,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      })
      continue
    }

    // user / system multi-block: tool results first (they must follow the
    // assistant tool_calls turn), then the remaining text/image payload.
    for (const block of msg.content) {
      if (block.type === 'tool_result') {
        out.push({ role: 'tool', tool_call_id: block.toolUseId, content: block.content })
      }
    }
    const parts: CCContentPart[] = []
    for (const block of msg.content) {
      if (block.type === 'text' && block.text.length > 0) parts.push({ type: 'text', text: block.text })
      if (block.type === 'image') {
        // OpenAI-compatible vision (Qwen-VL) decodes ONLY images via image_url.
        // A non-image inline document (e.g. `application/pdf`, which the engine
        // models as an `image` block for Gemini's native inlineData reader)
        // returns HTTP 400 "The image format is illegal and cannot be opened".
        // Content must be distilled to text upstream (chat.ts
        // `inlineDocumentDistill`); this guard degrades an undistilled or
        // history-replayed non-image block to a note so it can't wedge a turn.
        if (block.mimeType.startsWith('image/') && supportsVision) {
          parts.push({ type: 'image_url', image_url: { url: `data:${block.mimeType};base64,${block.data}` } })
        } else if (block.mimeType.startsWith('image/')) {
          parts.push({ type: 'text', text: '[An image was attached earlier in this conversation, but this text-only model cannot inspect it.]' })
        } else {
          parts.push({ type: 'text', text: `[A ${block.mimeType} document was attached but cannot be read inline by this model.]` })
        }
      }
    }
    if (parts.length > 0 && msg.role !== 'system') {
      out.push({ role: 'user', content: parts.every((p) => p.type === 'text') ? parts.map((p) => (p as { text: string }).text).join('') : parts })
    }
  }
  return out
}

function toCCTools(tools: ToolDefinition[] | undefined) {
  if (!tools?.length) return undefined
  return tools.map((t) => ({
    type: 'function' as const,
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }))
}

export function mapCCStopReason(reason: string | null | undefined, sawToolCalls: boolean): StopReason {
  // Tool calls force 'tool_use' regardless of the raw finish_reason — the
  // query loop decides whether to execute tools on this signal (same
  // override, and same rationale, as the gemini provider).
  if (sawToolCalls) return 'tool_use'
  switch (reason) {
    case 'stop': return 'end_turn'
    case 'tool_calls': return 'tool_use'
    case 'length': return 'max_tokens'
    case 'content_filter': return 'safety'
    default: return 'incomplete'
  }
}

export function extractCCUsage(u: NonNullable<CCStreamEvent['usage']>): TokenUsage {
  const prompt = u.prompt_tokens ?? 0
  const cached = u.prompt_tokens_details?.cached_tokens ?? 0
  return {
    // Decompose: `prompt_tokens` includes cache hits; our TokenUsage (and
    // the cost tracker) bills `inputTokens` at the full rate and
    // `cacheReadTokens` at the cache rate, so the cached share must move.
    inputTokens: Math.max(0, prompt - cached),
    outputTokens: u.completion_tokens ?? 0,
    ...(cached > 0 ? { cacheReadTokens: cached } : {}),
  }
}

/**
 * Pull a human-readable message out of an in-stream `error` frame, or null
 * when the frame carries no error.
 *
 * Returns a STRING even for a shape it does not recognise: the caller's job
 * is to prove a failure happened, and an unrecognised error object is still
 * an error. Returning null on an unfamiliar shape would resurrect exactly
 * the silence this exists to end.
 */
export function extractCCStreamError(err: unknown): string | null {
  if (err === null || err === undefined || err === false) return null
  if (typeof err === 'string') return err.trim() || null
  if (typeof err !== 'object') return String(err)
  const obj = err as Record<string, unknown>
  // A proxy that forwarded an upstream body without unwrapping it nests the
  // real object one level down.
  if (obj.error !== undefined) {
    const inner = extractCCStreamError(obj.error)
    if (inner) return inner
  }
  const message = typeof obj.message === 'string' ? obj.message.trim() : ''
  const code = typeof obj.code === 'string' || typeof obj.code === 'number' ? String(obj.code) : ''
  const type = typeof obj.type === 'string' ? obj.type : ''
  if (message) return code || type ? `${message} (${code || type})` : message
  const serialized = JSON.stringify(err)
  return serialized && serialized !== '{}' ? serialized : null
}

// ── SSE ────────────────────────────────────────────────────────

/** Max buffered bytes for one SSE event — same runaway guard class as the
 * gemini provider's cap; a single chat-completions event should be tiny. */
const MAX_SSE_EVENT_BYTES = 8 * 1024 * 1024

async function* sseData(res: Response, cfg: CompatConfig, signal?: AbortSignal): AsyncGenerator<string> {
  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      if (buffer.length > MAX_SSE_EVENT_BYTES) {
        throw new Error(`[openai-compat] SSE event exceeded ${MAX_SSE_EVENT_BYTES} bytes — aborting stream`)
      }
      let nl: number
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trimEnd()
        buffer = buffer.slice(nl + 1)
        if (!line.startsWith('data:')) continue
        const payload = line.slice(5).trim()
        if (payload === '[DONE]') return
        if (payload) yield payload
      }
    }
    if (cfg.redactDiagnostics && buffer.trim()) throw new Error('Truncated SSE frame')
  } catch (error) {
    if (!cfg.redactDiagnostics) throw error
    signal?.throwIfAborted()
    throw new Error(`[openai-compat:${cfg.label}] stream read failed`)
  } finally {
    reader.releaseLock()
  }
}

// ── Streaming core ─────────────────────────────────────────────

type CompatConfig = {
  apiKey?: string
  baseURL: string
  label: string
  fetchFn?: typeof fetch
  includeStreamUsage: boolean
  enableThinkingField: boolean
  supportsJsonMode: boolean
  supportsVision: boolean
  includeErrorDetail: boolean
  redactDiagnostics: boolean | 'quota-only'
}

/** Keep only the fixed allocation signal required by an authorized workspace backup. */
function quotaDiagnostic(cfg: { redactDiagnostics: boolean | 'quota-only' }, text: string): string {
  if (cfg.redactDiagnostics !== 'quota-only') return ''
  return text.slice(0, 500).match(/\b(?:hour|week|month) allocated quota exceeded\b/i)?.[0] ?? ''
}

// Transport exceptions (including nested causes) can contain request headers.
// Keep input-authority failures outside this boundary and preserve cancellation.
async function compatFetch(cfg: CompatConfig, init: RequestInit): Promise<Response> {
  try {
    return await (cfg.fetchFn ?? fetch)(`${cfg.baseURL}/chat/completions`, init)
  } catch (error) {
    if (!cfg.redactDiagnostics) throw error
    init.signal?.throwIfAborted()
    throw new Error(`[openai-compat:${cfg.label}] request failed`)
  }
}

async function* streamCompat(
  cfg: CompatConfig,
  wireModel: string,
  recordedModel: string,
  systemPrompt: string,
  messages: Message[],
  options: {
    runtimeSystemContext?: string
    tools?: ToolDefinition[]
    maxTokens?: number
    temperature?: number
    thinkingLevel?: ThinkingLevel
    responseFormat?: 'json'
    responseSchema?: Record<string, unknown>
    signal?: AbortSignal
    assertInputAuthority?: () => Promise<void>
  },
  // Set by the fail-open retry below; suppresses the schema on the second try.
  omitSchema = false,
  combineSystemMessages = false,
): AsyncGenerator<StreamChunk> {
  const systemParts = systemContextParts({
    systemPrompt,
    runtimeSystemContext: options.runtimeSystemContext,
    historySystemContext: extractHistorySystemContext(messages),
  })
  const ccMessages: CCMessage[] = [
    ...(combineSystemMessages && systemParts.length > 1 ? [systemParts.join('\n\n')] : systemParts)
      .map((content) => ({ role: 'system' as const, content })),
    ...toCCMessages(messages, cfg.supportsVision),
  ]
  const tools = toCCTools(options.tools)
  const body: Record<string, unknown> = {
    model: wireModel,
    messages: ccMessages,
    stream: true,
    ...(cfg.includeStreamUsage ? { stream_options: { include_usage: true } } : {}),
    ...(tools ? { tools, tool_choice: 'auto' } : {}),
    ...(options.maxTokens !== undefined ? { max_tokens: options.maxTokens } : {}),
    ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
    // DashScope thinking switch (Qwen). It is opt-in because arbitrary
    // OpenAI-compatible endpoints may reject unknown extension fields.
    ...(cfg.enableThinkingField && options.thinkingLevel !== undefined
      ? { enable_thinking: options.thinkingLevel === 'high' }
      : {}),
    // JSON mode and tools are mutually exclusive (same rule as Gemini).
    //
    // `json_object` guarantees only that the output is *syntactically* JSON;
    // it does not engage constrained decoding, and a model that stops early
    // still returns an unclosed object. `json_schema` does constrain the
    // decoder. Callers that supply a schema were previously ignored here —
    // `responseSchema` never reached the wire for any openai-compat provider,
    // so Gemini deployments got constrained extraction and Qwen deployments
    // silently did not. `strict` is deliberately NOT set: the schemas in this
    // codebase are Gemini's OpenAPI subset and carry `nullable`, which strict
    // mode rejects outright.
    ...(cfg.supportsJsonMode && options.responseFormat === 'json' && !tools
      ? {
        response_format: options.responseSchema && !omitSchema
          ? { type: 'json_schema', json_schema: { name: 'response', schema: options.responseSchema } }
          : { type: 'json_object' },
      }
      : {}),
  }

  debugDocumentFlow('openai_wire', { model: recordedModel, messages, wire: ccMessages })
  await assertInputAuthority(options.assertInputAuthority)
  options.signal?.throwIfAborted()
  const res = await compatFetch(cfg, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}),
    },
    body: JSON.stringify(body),
    signal: options.signal,
  })
  const errorDetail = !res.ok ? (await res.text().catch(() => '')).slice(0, 500) : ''
  // A few compatible endpoints require one system message. Preserve both
  // sections and their authority; retry only an explicit shape rejection,
  // before any output, and never repeat this compatibility retry.
  if (res.status === 400 && systemParts.length > 1 && !combineSystemMessages &&
      /only (?:one|a single) system message|multiple system messages (?:are )?(?:not supported|not allowed)|system message must be (?:at the beginning|the first)/i.test(errorDetail)) {
    yield* streamCompat(cfg, wireModel, recordedModel, systemPrompt, messages, options, omitSchema, true)
    return
  }
  // Fail open on a rejected schema. "OpenAI-compatible" is a broad church and
  // json_schema is one of the first things a smaller endpoint drops; degrading
  // to json_object costs output quality, whereas propagating the 400 would
  // break every extraction call on that deployment.
  if (res.status === 400 && options.responseSchema && !omitSchema && (!cfg.redactDiagnostics || 'response_format' in body)) {
    const detail = cfg.redactDiagnostics ? '' : errorDetail.slice(0, 300)
    console.warn(
      `[openai-compat:${cfg.label}] endpoint rejected response_format json_schema; retrying with json_object${detail ? `: ${detail}` : ''}`,
    )
    yield* streamCompat(cfg, wireModel, recordedModel, systemPrompt, messages, options, true, combineSystemMessages)
    return
  }
  if (!res.ok || !res.body) {
    const detail = cfg.redactDiagnostics ? quotaDiagnostic(cfg, errorDetail) : errorDetail
    const suffix = cfg.includeErrorDetail && detail ? `: ${detail}` : ''
    const err = new Error(`[openai-compat:${cfg.label}] HTTP ${res.status}${suffix}`, {
      cause: detail || undefined,
    }) as Error & { status?: number }
    err.status = res.status
    throw err
  }

  yield { type: 'message_start', model: recordedModel }

  // Per-index tool-call accumulation: the first fragment carries id+name,
  // later fragments append argument text. tool_use_end is emitted for every
  // open call once the stream finishes (chat-completions has no per-call
  // terminator event).
  const openCalls = new Map<number, { id: string; started: boolean }>()
  const callIndexById = new Map<string, number>()
  let finishReason: string | null | undefined
  let sawToolCalls = false
  let usage: TokenUsage = { inputTokens: 0, outputTokens: 0 }
  // Did this stream carry ANY model output? Decides whether an error frame
  // may still be thrown (nothing shipped yet) or only logged (a partial
  // answer is already in front of the user), and drives the content-free
  // diagnostic below.
  let sawContent = false
  let frames = 0

  for await (const payload of sseData(res, cfg, options.signal)) {
    frames++
    let event: CCStreamEvent
    try {
      event = JSON.parse(payload) as CCStreamEvent
    } catch {
      if (cfg.redactDiagnostics) throw new Error(`[openai-compat:${cfg.label}] malformed SSE frame`)
      console.warn(`[openai-compat:${cfg.label}] unparseable SSE payload (${payload.slice(0, 120)}…) — skipped`)
      continue
    }
    if (event.usage) {
      usage = extractCCUsage(event.usage)
      if (cfg.redactDiagnostics && !Object.values(usage).every(Number.isFinite)) {
        throw new Error(`[openai-compat:${cfg.label}] invalid token usage`)
      }
    }
    // An error frame used to fall through the `if (!choice) continue` below
    // and vanish: the loop ended, `message_end` went out with stopReason
    // `incomplete` and 0/0 usage, and an upstream FAILURE became
    // indistinguishable from a model that chose to say nothing. The engine
    // then spent EMPTY_RETRY_PLAN's two retries against a dead endpoint and
    // told the user "I could not produce a reply", with the one sentence
    // that explained why already thrown away. Cost a workspace ~8 dead
    // Telegram turns on 2026-08-25. Treat it the way a non-2xx is treated —
    // same redaction contract, upstream wording only in `cause`.
    const upstreamError = extractCCStreamError(event.error)
    if (upstreamError) {
      const detail = cfg.redactDiagnostics ? quotaDiagnostic(cfg, upstreamError) || 'redacted' : upstreamError.slice(0, 500)
      // Log unconditionally. `includeErrorDetail` redacts what a USER may
      // read, not what an operator may debug; the server log is the one
      // place today's incident had nothing at all.
      console.error(`[openai-compat:${cfg.label}] upstream error frame: ${detail}`)
      if (!sawContent || (cfg.redactDiagnostics && sawToolCalls)) {
        throw new Error(
          `[openai-compat:${cfg.label}] upstream returned an error mid-stream${cfg.includeErrorDetail ? `: ${detail}` : ''}`,
          { cause: detail },
        )
      }
      // Partial output already reached the caller. Throwing now would discard
      // it; end the turn as truncated (no finish_reason → `incomplete`) and
      // let the line above carry the reason.
      break
    }
    const choice = event.choices?.[0]
    if (cfg.redactDiagnostics && event.choices != null && (!Array.isArray(event.choices) || event.choices.length > 1 ||
      (event.choices.length === 1 && (!choice || finishReason)))) {
      throw new Error(`[openai-compat:${cfg.label}] unexpected stream choice`)
    }
    if (!choice) continue
    if (choice.finish_reason) finishReason = choice.finish_reason
    const delta = choice.delta
    if (!delta) continue
    if (delta.reasoning_content) {
      sawContent = true
      yield { type: 'thinking_delta', text: delta.reasoning_content }
    }
    if (delta.content) {
      sawContent = true
      yield { type: 'text_delta', text: delta.content }
    }
    for (const tc of delta.tool_calls ?? []) {
      sawToolCalls = true
      sawContent = true
      let call = openCalls.get(tc.index)
      // DashScope uses id: '' for argument-only continuations. An empty
      // placeholder does not replace the ID or claim it in another slot.
      const fragmentId = tc.id === '' && call ? undefined : tc.id
      // A second header in the same slot must not be folded into a valid
      // first call, nor may arguments from an unnamed slot join the probe.
      if (cfg.redactDiagnostics && (!Number.isSafeInteger(tc.index) || tc.index < 0 ||
        (fragmentId != null && (typeof fragmentId !== 'string' || !fragmentId || (call && fragmentId !== call.id))) ||
        (tc.function?.name != null && (typeof tc.function.name !== 'string' || (call?.started && tc.function.name))) ||
        (tc.function?.arguments != null && typeof tc.function.arguments !== 'string'))) {
        throw new Error(`[openai-compat:${cfg.label}] invalid tool call fragment`)
      }
      // Some endpoints supply the ID after the first fragment. Keep our
      // original pairing stable and reject an ID claimed by two stream slots.
      const id = fragmentId ?? call?.id ?? `call_${tc.index}`
      if (!call || fragmentId != null) {
        const previousIndex = callIndexById.get(id)
        if (previousIndex !== undefined && previousIndex !== tc.index) {
          throw new Error(`[openai-compat:${cfg.label}] duplicate tool call ID`)
        }
        callIndexById.set(id, tc.index)
      }
      if (!call) {
        call = { id, started: false }
        openCalls.set(tc.index, call)
      }
      if (!call.started && tc.function?.name) {
        call.started = true
        yield { type: 'tool_use_start', id: call.id, name: tc.function.name }
      }
      if (tc.function?.arguments) {
        yield { type: 'tool_use_delta', id: call.id, input: tc.function.arguments }
      }
    }
  }

  // A stream that shipped nothing is not necessarily broken — a model may
  // legitimately stop with `finish_reason: 'stop'` and no content, which is
  // what EMPTY_RETRY_PLAN exists to re-prompt. But when there is ALSO no
  // finish reason and no usage, the endpoint hung up mid-completion and said
  // nothing about why. Neither case is thrown here; both are named, because
  // the shape of the frames is the only evidence the next investigation gets.
  if (!sawContent) {
    console.warn(
      `[openai-compat:${cfg.label}] stream produced no content: ${frames} SSE frame(s), ` +
      `finish_reason=${cfg.redactDiagnostics ? 'redacted' : finishReason ?? 'none'}, usage=${usage.inputTokens}/${usage.outputTokens}` +
      `${finishReason || usage.inputTokens > 0 ? '' : ' — endpoint closed the stream without completing it'}`,
    )
  }

  // Never synthesize a complete tool call (including a verification probe)
  // from a subscription stream that was cut off mid-call.
  if (cfg.redactDiagnostics) options.signal?.throwIfAborted()
  if (cfg.redactDiagnostics && sawToolCalls && ((finishReason !== 'tool_calls' && finishReason !== 'stop') ||
    [...openCalls.values()].some(call => !call.started))) {
    throw new Error(`[openai-compat:${cfg.label}] incomplete tool call`)
  }
  for (const call of openCalls.values()) {
    if (call.started) yield { type: 'tool_use_end', id: call.id }
  }
  yield { type: 'message_end', stopReason: mapCCStopReason(finishReason, sawToolCalls), usage }
}

// ── Provider ───────────────────────────────────────────────────

export type OpenAICompatProviderOptions = {
  apiKey?: string
  baseURL: string
  /** Registry provider suffix: rows with `provider: 'openai-compat:<label>'` dispatch here. */
  label: string
  /** Fixed endpoint model. When set, callers cannot alter the wire id. */
  wireModel?: string
  /** Stable model id emitted in message_start and usage records. */
  recordedModel?: string
  /** Request-visible model selectors. Defaults to the compile-time registry. */
  models?: readonly string[]
  /** Injectable transport for probes and tests. */
  fetchFn?: typeof fetch
  /** Vendor extensions. Existing DashScope behavior remains the default. */
  includeStreamUsage?: boolean
  enableThinkingField?: boolean
  supportsJsonMode?: boolean
  /** Whether image blocks may be sent as image_url parts. Defaults to true. */
  supportsVision?: boolean
  /** Keep upstream response text out of user-facing errors for custom endpoints. */
  includeErrorDetail?: boolean
  /** Personal credentials: upstreams may reflect secrets into logs and error causes. */
  redactDiagnostics?: boolean | 'quota-only'
}

export function createOpenAICompatProvider(options: OpenAICompatProviderOptions): LLMProvider {
  if (!options.baseURL) throw new Error('createOpenAICompatProvider: baseURL is required')
  const providerKey = `openai-compat:${options.label}` as ModelProvider
  const aliases = providerAliasMap(providerKey)
  const cfg: CompatConfig = {
    apiKey: options.apiKey,
    baseURL: options.baseURL.replace(/\/$/, ''),
    label: options.label,
    fetchFn: options.fetchFn,
    includeStreamUsage: options.includeStreamUsage ?? true,
    enableThinkingField: options.enableThinkingField ?? true,
    supportsJsonMode: options.supportsJsonMode ?? true,
    supportsVision: options.supportsVision ?? true,
    includeErrorDetail: options.includeErrorDetail ?? true,
    redactDiagnostics: options.redactDiagnostics ?? false,
  }

  const resolveWireModel = (model: string) => options.wireModel ?? aliases[model] ?? model
  const resolveRecordedModel = (model: string) => options.recordedModel ?? model

  return {
    name: providerKey,
    models: options.models ? [...options.models] : [...providerModelIds(providerKey)],

    stream(request: ProviderRequest): AsyncIterable<StreamChunk> {
      return streamCompat(cfg, resolveWireModel(request.model), resolveRecordedModel(request.model), request.systemPrompt, request.messages, {
        runtimeSystemContext: request.runtimeSystemContext,
        tools: request.tools,
        maxTokens: request.maxTokens,
        temperature: request.temperature,
        thinkingLevel: request.thinkingLevel,
        responseFormat: request.responseFormat,
        responseSchema: request.responseSchema,
        signal: request.signal,
        assertInputAuthority: request.assertInputAuthority,
      })
    },

    createSession(sessionOpts: SessionOptions): ProviderSession {
      // Chat-completions is stateless — the session accumulates engine
      // messages and replays the full history each send. The history only
      // advances after a SUCCESSFUL stream (a failed first send leaves it
      // untouched), so the context-budget wrapper's trim-and-retry can
      // re-send safely without duplicating turns — same contract as gemini.
      const history: Message[] = []
      return {
        send: (messages: Message[], sendOpts?: SendOptions): AsyncIterable<StreamChunk> => {
          const attempt: Message[] = [...history, ...messages]
          const inner = streamCompat(cfg, resolveWireModel(sessionOpts.model), resolveRecordedModel(sessionOpts.model), sessionOpts.systemPrompt, attempt, {
            runtimeSystemContext: sessionOpts.runtimeSystemContext,
            tools: sessionOpts.tools,
            maxTokens: sessionOpts.maxTokens,
            temperature: sessionOpts.temperature,
            thinkingLevel: sendOpts?.thinkingLevel ?? sessionOpts.thinkingLevel,
            signal: sessionOpts.signal,
            assertInputAuthority: sendOpts?.assertInputAuthority ?? sessionOpts.assertInputAuthority,
          })
          async function* run(): AsyncGenerator<StreamChunk> {
            const acc = createAccumulator()
            for await (const chunk of inner) {
              acc.push(chunk)
              yield chunk
            }
            const response = acc.finish()
            history.length = 0
            history.push(...attempt)
            if (response.content.length > 0) {
              history.push({ role: 'assistant', content: response.content })
            }
          }
          return run()
        },
      }
    },
  }
}

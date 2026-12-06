/**
 * Provider-agnostic types for LLM streaming.
 *
 * Every provider adapter normalises its SDK output into StreamChunk.
 * Composable wrappers and the query loop consume only these types.
 */

// ── Stream chunks (provider-agnostic) ──────────────────────────

export type StreamChunk =
  | { type: 'message_start'; model: string }
  | { type: 'text_delta'; text: string; providerSignature?: string }
  /**
   * Verbatim model reasoning ("thinking") streamed live as the model
   * produces it. Display-only: the accumulator never folds it into the
   * persisted `AssistantResponse` content, and providers never push the
   * body back into history (Gemini keeps only the `thoughtSignature`
   * stub — see `gemini.ts`). The query loop re-emits it as a
   * `thinking_delta` QueryEvent; the chat route forwards it over SSE as
   * the `reasoning` event. See docs/architecture/engine/live-streaming.md.
   */
  | { type: 'thinking_delta'; text: string }
  | { type: 'tool_use_start'; id: string; name: string }
  | { type: 'tool_use_delta'; id: string; input: string }
  /**
   * `providerSignature` carries Gemini 3.x `thoughtSignature` (or any other
   * opaque per-tool-call provenance token the provider needs to send back on
   * the next turn). The accumulator attaches it to the resulting `tool_use`
   * ContentBlock so the chat route can persist it to JSONB and the provider
   * can restore it when rebuilding the request on a later HTTP request.
   */
  | { type: 'tool_use_end'; id: string; providerSignature?: string; parallelWith?: string }
  | { type: 'grounding_metadata'; sources: Array<{ url: string; title: string }> }
  | { type: 'message_end'; stopReason: StopReason; usage: TokenUsage }

/**
 * `'incomplete'` means the stream ended without the provider ever stating WHY —
 * no finish reason at all. It is not a clean stop and must not be treated as
 * one: the turn may be cut mid-sentence or mid-JSON. Distinct from
 * `'max_tokens'` (provider said it hit the cap) and from `'end_turn'`
 * (provider said it finished). Callers that care about completeness should
 * treat it like a truncation; callers that don't can ignore it exactly as they
 * ignore `'end_turn'`.
 */
export type StopReason = 'end_turn' | 'tool_use' | 'max_tokens' | 'safety' | 'incomplete'

export type TokenUsage = {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  /** Exact sum when usage aggregates multiple provider calls. Length-tiered
   * pricing must be calculated per request, not from the combined token count. */
  calculatedCostUsd?: number
}

// ── Messages (internal representation) ─────────────────────────

export type ContentBlock =
  | { type: 'text'; text: string; providerSignature?: string }
  /**
   * Base64-encoded inline media (image/* or application/pdf) — mapped to
   * Gemini `inlineData` parts. `name` is the original filename when the
   * producer knows it: `wrapDocumentAdaptation` carries it onto the
   * `<attached_file name="…">` tag it swaps a PDF for, so the model can refer
   * to the document the way the user does. Optional and additive — every
   * pre-existing producer omits it.
   */
  | { type: 'image'; mimeType: string; data: string; name?: string }
  /**
   * `providerSignature` is opaque provenance the provider needs to re-send
   * when this tool_use reappears in conversation history on a later HTTP
   * request. For Gemini 3.x this is the `thoughtSignature`; for other
   * providers it's unused. Persisted to the session_messages JSONB so it
   * survives process restarts.
   */
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown>; providerSignature?: string; parallelWith?: string }
  | { type: 'tool_result'; toolUseId: string; name: string; content: string; isError?: boolean }

export type Message = {
  role: 'user' | 'assistant' | 'system'
  content: ContentBlock[] | string
}

// ── Tool definitions ───────────────────────────────────────────

export type ToolParameter = {
  type: 'string' | 'number' | 'boolean' | 'object' | 'array'
  description?: string
  enum?: string[]
  items?: ToolParameter
  properties?: Record<string, ToolParameter>
  required?: string[]
}

export type ToolDefinition = {
  name: string
  description: string
  parameters: {
    type: 'object'
    properties: Record<string, ToolParameter>
    required?: string[]
    additionalProperties?: false
  }
}

// ── Provider interface ─────────────────────────────────────────

/**
 * Provider-agnostic thinking intensity. Two levels: `'high'` lets the model
 * reason aggressively; `'low'` forces it to commit to output quickly.
 * Undefined = provider default (no explicit thinkingConfig sent).
 *
 * Used by the query loop's empty-response recovery to downshift to `'low'`
 * on retry when the model produced only thinking tokens. See
 * `docs/architecture/engine/query-loop.md` ("Empty-response recovery") and
 * the per-model mapping in `providers/gemini.ts`.
 */
export type ThinkingLevel = 'low' | 'high'

/** Schema presentation only; the executor remains the capability authority. */
export type ToolSchemaRegistrationMode = 'eager' | 'dynamic' | 'native-deferred'
export type ToolSchemaRegistration = {
  mode: 'deferred'
  /** Metadata search bound to the complete admitted registry by the engine. */
  discoveryTool?: 'mcp_search'
  /** Complete capability-filtered, model-visible catalog; no discovery helper.
   * Names remain canonical executor identities, not provider wire aliases. */
  catalog: readonly ToolDefinition[]
  /** Initial/per-send declarations, including the host discovery helper for
   * dynamic drivers. The host preserves array identity as schemas are loaded. */
  active: readonly ToolDefinition[]
}

export type SessionOptions = {
  /** Host-only witness for a tool result batch still owned by the turn's stall watchdog. */
  isToolResultBatchActive?: (callId: string) => boolean
  /** Host-only current input admission; never serialized to a provider. */
  assertInputAuthority?: () => Promise<void>
  model: string
  /**
   * `false` makes this exact registry alias authoritative. The routing
   * provider skips its availability-aware model substitution and fails closed
   * if that alias cannot be served. Omitted means Auto routing may substitute.
   */
  allowProviderFallback?: boolean
  systemPrompt: string
  /** Per-turn system context, separate from the reusable systemPrompt prefix. */
  runtimeSystemContext?: string
  tools?: ToolDefinition[]
  toolRegistration?: ToolSchemaRegistration
  maxTokens?: number
  /** Request-scoped context window for models that are not in the registry. */
  inputTokenLimit?: number
  temperature?: number
  /** Session default thinking level; may be overridden per `send()` call. */
  thinkingLevel?: ThinkingLevel
  /**
   * Cancels every in-flight HTTP call this session makes, including the
   * underlying `fetch` and its body reader. The chat route fires `abort()`
   * on client disconnect — without this plumbed all the way to `fetch`,
   * a hung upstream call holds the request open until Cloud Run's 300s cap
   * truncates it and leaves the session stuck in `status='running'`.
   */
  signal?: AbortSignal
}

/** Internal admission coordination; never emitted as stream content. */
export type HttpRetryWindow = { deadline: number; rateLimited: boolean }

/**
 * The caller's liveness clock (the query loop's stall watchdog). A provider
 * wrapper that does real work before the first chunk (document distillation)
 * touches it while it works, so slow-but-progressing preparation is not
 * mistaken for a stall. Never a reason to emit stream content.
 */
export type ProviderProgress = { touch(kind: string): void }

export type SendOptions = {
  /** Inherits the session admission when omitted. */
  assertInputAuthority?: () => Promise<void>
  signal?: AbortSignal
  progress?: ProviderProgress
  httpRetryWindow?: HttpRetryWindow
  /** Per-call thinking-level override. Falls back to the session default. */
  thinkingLevel?: ThinkingLevel
}

/**
 * A stateful conversation session with an LLM provider.
 * Maintains internal state (e.g., Gemini's thought_signature) across turns.
 */
export type ProviderSession = {
  /**
   * Send messages and stream the response.
   * First call: send initial user message(s).
   * Subsequent calls: send tool results for the previous turn.
   */
  send(messages: Message[], opts?: SendOptions): AsyncIterable<StreamChunk>
}

/** Legacy stateless interface — still useful for single-turn calls */
export type ProviderRequest = {
  /** Host-only current input admission, including each physical retry. */
  assertInputAuthority?: () => Promise<void>
  httpRetryWindow?: HttpRetryWindow
  model: string
  /** See `SessionOptions.allowProviderFallback`. */
  allowProviderFallback?: boolean
  messages: Message[]
  systemPrompt: string
  /** Per-turn system context. Never map this field to a user message. */
  runtimeSystemContext?: string
  tools?: ToolDefinition[]
  toolRegistration?: ToolSchemaRegistration
  maxTokens?: number
  /** Request-scoped context window for models that are not in the registry. */
  inputTokenLimit?: number
  temperature?: number
  thinkingLevel?: ThinkingLevel
  signal?: AbortSignal
  /** See `ProviderProgress`. */
  progress?: ProviderProgress
  /**
   * Advisory HINT ONLY: ask for JSON output (Gemini maps it to
   * `responseMimeType: application/json`). It does **not** constrain the
   * decoder on its own — that requires `responseSchema` below. This was
   * documented as decoder-constraining for months and it is not: malformed
   * JSON kept arriving (2026-07-20, 56 extraction failures in three days).
   * Providers without a JSON mode ignore it, and callers must schema-validate
   * regardless. Ignored when `tools` are present: JSON mode and function
   * calling are mutually exclusive on Gemini.
   * See docs/architecture/brain/ingest-pipeline.md → "Extraction".
   */
  responseFormat?: 'json'
  /**
   * The actual decoder constraint: a JSON Schema supported by the provider
   * (Gemini uses generationConfig.responseJsonSchema, preserving keywords such
   * as additionalProperties). Only meaningful
   * alongside `responseFormat: 'json'`.
   *
   * Deliberately typed as an opaque record rather than a Zod type: the mapping
   * is provider-specific, and each provider takes only the subset it supports.
   * Providers that don't support it ignore it, so this is always additive.
   *
   * Fail-open by contract: a provider that has its schema REJECTED must retry
   * without it rather than fail the call — a bad schema degrades output
   * quality, it must never take the caller offline.
   */
  responseSchema?: Record<string, unknown>
}

export type StreamFn = (request: ProviderRequest) => AsyncIterable<StreamChunk>

export type LLMProvider = {
  name: string
  models: string[]
  /** Per-model presentation support, propagated by routing/wrappers. Omission
   * means eager. Drivers must opt in before the engine builds a deferred plan. */
  toolSchemaMode?(model: string): ToolSchemaRegistrationMode
  /** Read-only descriptive metadata; must not perform I/O or acquire credentials.
   * Omission means unknown ([]), not permission, authentication, or entitlement. */
  supportedThinkingLevels?(model: string, options?: { allowProviderFallback?: boolean }): readonly ThinkingLevel[]
  /** Stateless single-shot streaming (for simple calls) */
  stream: StreamFn
  /** Create a stateful session for multi-turn tool use */
  createSession(options: SessionOptions): ProviderSession
}

// ── Assembled response (after stream completes) ────────────────

export type AssistantResponse = {
  content: ContentBlock[]
  stopReason: StopReason
  usage: TokenUsage
  model: string
}

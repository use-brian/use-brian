import { debugDocumentFlow } from '../../engine/document-flow-debug.js'
import {toolInputTextProblem,isRejectedToolInputPreview} from '../../engine/rejected-tool-input.js'
import { Buffer } from 'node:buffer'
import { MODEL_REGISTRY, providerAliasMap } from '@use-brian/shared/model-registry'
import { renderSystemContext } from '../system-context.js'
import { assertInputAuthority, isInputAuthorityError, registerInputAdmissionOwner } from '../input-authority.js'
import { registeredToolDefinitions, toolDiscoveryInstructions } from '../tool-registration.js'
import { CodexTextReconciler } from './text-reconciler.js'
import { z } from 'zod'
import type {
  ContentBlock,
  LLMProvider,
  Message,
  ProviderRequest,
  ProviderSession,
  SendOptions,
  SessionOptions,
  StreamChunk,
  TokenUsage,
  ToolDefinition,
  ToolSchemaRegistrationMode,
} from '../types.js'
import type { CodexRpcPeer } from './rpc.js'
import { CodexRpcRemoteError } from './rpc.js'
import {
  AgentMessageDeltaNotificationSchema,
  AgentMessageItemSchema,
  ItemCompletedNotificationSchema,
  ItemLifecycleNotificationSchema,
  DynamicToolCallParamsSchema,
  DynamicToolCallResponseSchema,
  ReasoningSummaryTextDeltaNotificationSchema,
  ReasoningTextDeltaNotificationSchema,
  ThreadInjectItemsResponseSchema,
  ThreadStartResponseSchema,
  ThreadTokenUsageUpdatedNotificationSchema,
  ThreadUnsubscribeResponseSchema,
  TurnCompletedNotificationSchema,
  TurnStartResponseSchema,
  type DynamicToolCallParams,
  type DynamicToolCallResponse,
  type ThreadTokenUsageUpdatedNotification,
  type TurnCompletedNotification,
} from './protocol.js'

const MAX_SYSTEM_PROMPT_BYTES = 512 * 1024
const MODEL_ALIASES = providerAliasMap('openai-codex')
// Verified against the pinned runtime's model-specific wire surfaces. GPT-5.2
// accepts registration but exposes no tool_search: deferring would hide tools
// permanently. Unknown/new models stay eager until the offline contract passes.
const NATIVE_DEFERRED_MODELS = new Set(MODEL_REGISTRY
  .filter(row => row.provider === 'openai-codex' && row.codexNativeDeferredTools === true)
  .map(row => row.apiModelId))

export function codexToolSchemaMode(model: string): ToolSchemaRegistrationMode {
  return NATIVE_DEFERRED_MODELS.has(MODEL_ALIASES[model] ?? model) ? 'native-deferred' : 'eager'
}
const MAX_HISTORY_TEXT_FIELD_BYTES = 256 * 1024
// Inference app-server peers use an 8 MiB JSONL frame (process.ts). Keep the
// injected items array below that outer envelope while allowing ordinary
// screenshots to survive multi-request history replay.
const MAX_HISTORY_BATCH_BYTES = 6 * 1024 * 1024
const MAX_HISTORY_MESSAGE_BYTES = MAX_HISTORY_BATCH_BYTES - 2
const MAX_HISTORY_ITEMS = 2_000
const MAX_TOOL_CALLS_PER_BATCH = 64
const MAX_TOOL_OUTPUT_BYTES = 1024 * 1024
const TOOL_BATCH_QUIET_MS = 10
const MAX_QUEUED_DELTA_CHARS = 4_096
const TOOL_RESULT_TIMEOUT_MS = 2 * 60 * 1000
const SESSION_IDLE_UNSUBSCRIBE_MS = 5 * 60 * 1000
const TRUNCATION_MARKER = '\n\n[truncated by Brian at the provider boundary]'

const ToolArgumentsSchema = z.record(z.unknown())

type CodexProviderTransport = {
  rpc: CodexRpcPeer
  cwd: string
}

export type CreateCodexAppServerProviderOptions = {
  transport: CodexProviderTransport
  /** Exact account-scoped model ids returned by Codex model/list. */
  models: readonly string[]
  toolBatchQuietMs?: number
  toolResultTimeoutMs?: number
  sessionIdleUnsubscribeMs?: number
}

type CodexSessionInit = SessionOptions & {
  outputSchema?: Record<string, unknown>
}

type ParkedToolCall = {
  call: DynamicToolCallParams
  resolve: (response: DynamicToolCallResponse) => void
  timeout: ReturnType<typeof setTimeout>
  /** Its tool_use reached a Brian send, so the next send must carry its result. */
  surfaced: boolean
}

type UserInput =
  | { type: 'text'; text: string }
  | { type: 'image'; url: string }
  | { type: 'audio'; url: string }

/**
 * ChatGPT-subscription provider backed by the pinned Codex app-server.
 *
 * The provider never receives OAuth tokens. It speaks only to a process that
 * was started with the hardened inference surface from process.ts.
 */
export function createCodexAppServerProvider(
  options: CreateCodexAppServerProviderOptions,
): LLMProvider {
  const models = uniqueModelIds(options.models)
  const runtime = new CodexProviderRuntime(options.transport, {
    toolBatchQuietMs: positiveInteger(
      options.toolBatchQuietMs,
      TOOL_BATCH_QUIET_MS,
      'toolBatchQuietMs',
    ),
    toolResultTimeoutMs: positiveInteger(
      options.toolResultTimeoutMs,
      TOOL_RESULT_TIMEOUT_MS,
      'toolResultTimeoutMs',
    ),
    sessionIdleUnsubscribeMs: positiveInteger(
      options.sessionIdleUnsubscribeMs,
      SESSION_IDLE_UNSUBSCRIBE_MS,
      'sessionIdleUnsubscribeMs',
    ),
  })

  const createSession = (sessionOptions: CodexSessionInit): CodexProviderSession => {
    if (!models.includes(sessionOptions.model)) {
      throw new Error(
        `[openai-codex] model '${sessionOptions.model}' is not in the authenticated Codex catalog`,
      )
    }
    return runtime.createSession(sessionOptions)
  }

  return registerInputAdmissionOwner({
    name: 'openai-codex',
    models,
    toolSchemaMode: codexToolSchemaMode,

    async *stream(request: ProviderRequest): AsyncIterable<StreamChunk> {
      const session = createSession({
        assertInputAuthority: request.assertInputAuthority,
        model: request.model,
        systemPrompt: request.systemPrompt,
        runtimeSystemContext: request.runtimeSystemContext,
        tools: request.tools,
        toolRegistration: request.toolRegistration,
        maxTokens: request.maxTokens,
        temperature: request.temperature,
        thinkingLevel: request.thinkingLevel,
        signal: request.signal,
        ...(request.responseFormat === 'json' && request.responseSchema
          ? { outputSchema: request.responseSchema }
          : {}),
      })
      try {
        yield* session.send(request.messages, {
          assertInputAuthority: request.assertInputAuthority,
          ...(request.thinkingLevel ? { thinkingLevel: request.thinkingLevel } : {}),
        })
      } finally {
        await session.dispose()
      }
    },

    createSession,
  })
}

class CodexProviderRuntime {
  readonly #transport: CodexProviderTransport
  readonly #toolBatchQuietMs: number
  readonly #toolResultTimeoutMs: number
  readonly #sessionIdleUnsubscribeMs: number
  readonly #sessions = new Map<string, CodexProviderSession>()
  readonly #removers: Array<() => void> = []
  #closedReason: Error | undefined

  constructor(
    transport: CodexProviderTransport,
    options: {
      toolBatchQuietMs: number
      toolResultTimeoutMs: number
      sessionIdleUnsubscribeMs: number
    },
  ) {
    this.#transport = transport
    this.#toolBatchQuietMs = options.toolBatchQuietMs
    this.#toolResultTimeoutMs = options.toolResultTimeoutMs
    this.#sessionIdleUnsubscribeMs = options.sessionIdleUnsubscribeMs

    this.#removers.push(
      transport.rpc.onRequest('item/tool/call', (params) => this.#handleToolCall(params)),
      transport.rpc.onNotification('item/agentMessage/delta', (params) => {
        this.#handleNotification(params, AgentMessageDeltaNotificationSchema, (session, parsed) => {
          session.onTextDelta(parsed.turnId, parsed.itemId, parsed.delta)
        })
      }),
      transport.rpc.onNotification('item/started', (params) => {
        this.#handleNotification(params, ItemLifecycleNotificationSchema, (session, parsed) => {
          if (parsed.item.type === 'agentMessage') session.onMessageStarted(parsed.turnId, parsed.item.id)
        })
      }),
      transport.rpc.onNotification('item/completed', (params) => {
        this.#handleNotification(params, ItemCompletedNotificationSchema, (session, parsed) => {
          if (parsed.item.type === 'agentMessage') {
            session.onMessageCompleted(parsed.turnId, AgentMessageItemSchema.parse(parsed.item))
          }
        })
      }),
      transport.rpc.onNotification('item/reasoning/textDelta', (params) => {
        this.#handleNotification(params, ReasoningTextDeltaNotificationSchema, (session, parsed) => {
          session.onThinkingDelta(parsed.turnId, parsed.delta)
        })
      }),
      transport.rpc.onNotification('item/reasoning/summaryTextDelta', (params) => {
        this.#handleNotification(
          params,
          ReasoningSummaryTextDeltaNotificationSchema,
          (session, parsed) => {
            session.onThinkingDelta(parsed.turnId, parsed.delta)
          },
        )
      }),
      transport.rpc.onNotification('thread/tokenUsage/updated', (params) => {
        this.#handleNotification(
          params,
          ThreadTokenUsageUpdatedNotificationSchema,
          (session, parsed) => {
            session.onUsage(parsed)
          },
        )
      }),
      transport.rpc.onNotification('turn/completed', (params) => {
        this.#handleNotification(params, TurnCompletedNotificationSchema, (session, parsed) => {
          session.onTurnCompleted(parsed)
        })
      }),
      transport.rpc.onClose((reason) => {
        this.#closedReason = reason
        for (const session of this.#sessions.values()) session.onRuntimeClosed(reason)
        this.#sessions.clear()
        for (const remove of this.#removers.splice(0)) remove()
      }),
    )
  }

  createSession(options: CodexSessionInit): CodexProviderSession {
    if (this.#closedReason) throw this.#closedReason
    return new CodexProviderSession(
      this,
      this.#transport,
      options,
      this.#toolBatchQuietMs,
      this.#toolResultTimeoutMs,
      this.#sessionIdleUnsubscribeMs,
    )
  }

  register(threadId: string, session: CodexProviderSession): void {
    if (this.#closedReason) throw this.#closedReason
    if (this.#sessions.has(threadId)) {
      throw new CodexProviderProtocolError('Codex returned a duplicate thread id')
    }
    this.#sessions.set(threadId, session)
  }

  unregister(threadId: string, session: CodexProviderSession): void {
    if (this.#sessions.get(threadId) === session) this.#sessions.delete(threadId)
  }

  async #handleToolCall(params: unknown): Promise<unknown> {
    const parsed = DynamicToolCallParamsSchema.safeParse(params)
    if (!parsed.success) {
      throw new CodexProviderProtocolError('Codex emitted an invalid dynamic tool call')
    }
    const session = this.#sessions.get(parsed.data.threadId)
    if (!session) {
      return DynamicToolCallResponseSchema.parse({
        success: false,
        contentItems: [{ type: 'inputText', text: 'Brian session is no longer available.' }],
      })
    }
    return session.onToolCall(parsed.data)
  }

  #handleNotification<T extends { threadId: string }>(
    params: unknown,
    schema: z.ZodType<T, z.ZodTypeDef, unknown>,
    apply: (session: CodexProviderSession, parsed: T) => void,
  ): void {
    const parsed = schema.safeParse(params)
    if (!parsed.success) {
      const error = new CodexProviderProtocolError('Codex emitted an invalid inference notification')
      for (const session of this.#sessions.values()) session.onRuntimeClosed(error)
      return
    }
    const session = this.#sessions.get(parsed.data.threadId)
    if (session) {
      // JSONL frames can contain the turn/start response and the first
      // notification in one stream chunk. Wait on the explicit turn-start
      // barrier; a single microtask is insufficient because rpc.request()
      // itself adopts the correlated response promise.
      const fail = () => session.onRuntimeClosed(
        new CodexProviderProtocolError('Codex emitted inconsistent response text'),
      )
      void session.whenTurnReady().then(() => {
        if (this.#sessions.get(parsed.data.threadId) !== session) return
        try {
          apply(session, parsed.data)
        } catch {
          // Fail in this reaction, before a coalesced terminal notification can
          // finish the queue. A chained catch runs one microtask too late.
          // Never include model text or item IDs in errors/logs.
          fail()
        }
      }, fail)
    }
  }
}

class CodexProviderSession implements ProviderSession {
  readonly #runtime: CodexProviderRuntime
  readonly #transport: CodexProviderTransport
  readonly #options: CodexSessionInit
  readonly #allowedTools: ReadonlyMap<string, ToolDefinition>
  readonly #dynamicTools: readonly unknown[]
  readonly #toolNamespace: 'brian' | null
  readonly #text = new CodexTextReconciler()
  readonly #toolBatchQuietMs: number
  readonly #toolResultTimeoutMs: number
  readonly #sessionIdleUnsubscribeMs: number

  #threadId: string | undefined
  #activeTurnId: string | undefined
  #turnStartReady: Promise<void> | undefined
  #releaseTurnStart: (() => void) | undefined
  #activeQueue: AsyncStreamQueue | undefined
  #parked = new Map<string, ParkedToolCall>()
  // Codex nests Brian's tools in its `exec` envelope, which hands control back
  // to the model once yield_time_ms (10 s by default) passes with a Brian tool
  // still held. The turn then keeps running - or ends - while no send is open.
  // What it emits meanwhile waits here for the next send instead of vanishing.
  #detached: StreamChunk[] = []
  #detachedEnd: { error?: Error } | undefined
  /** Parked calls already answered by the result timeout; a late result for one is ignored. */
  #expired = new Set<string>()
  /** Model calls Codex made in the gap; billed on the next message_end. */
  #detachedUsage: TokenUsage = emptyUsage()
  #toolBatchTimer: ReturnType<typeof setTimeout> | undefined
  #idleTimer: ReturnType<typeof setTimeout> | undefined
  #abortListener: (() => void) | undefined
  #lastUsage: TokenUsage = emptyUsage()
  #cumulativeUsage: TokenUsage = emptyUsage()
  #sendActive = false
  #disposed = false
  #closedReason: Error | undefined
  #inputCheck: (() => Promise<void>) | undefined

  constructor(
    runtime: CodexProviderRuntime,
    transport: CodexProviderTransport,
    options: CodexSessionInit,
    toolBatchQuietMs: number,
    toolResultTimeoutMs: number,
    sessionIdleUnsubscribeMs: number,
  ) {
    this.#runtime = runtime
    this.#transport = transport
    const mode = codexToolSchemaMode(options.model)
    const runtimeSystemContext = [options.runtimeSystemContext, toolDiscoveryInstructions(options, mode)].filter(Boolean).join('\n\n')
    this.#options = {
      ...options,
      systemPrompt: truncateUtf8(renderSystemContext({ ...options, runtimeSystemContext }), MAX_SYSTEM_PROMPT_BYTES),
      runtimeSystemContext: undefined,
    }
    this.#allowedTools = validateTools(registeredToolDefinitions(options, mode))
    this.#toolNamespace = mode === 'native-deferred' && options.toolRegistration?.mode === 'deferred' ? 'brian' : null
    const eager = new Set(this.#toolNamespace ? options.toolRegistration!.active.map(tool => tool.name) : [])
    const definitions = Array.from(this.#allowedTools.values(), tool => ({
      type: 'function', name: tool.name, description: tool.description, inputSchema: tool.parameters,
      ...(this.#toolNamespace ? { deferLoading: !eager.has(tool.name) } : {}),
    }))
    // Registration is complete and immutable; Codex's metadata-only search
    // loads schemas on demand, never executors or new authority. The original
    // Brian name remains the canonical executor/approval/ledger identity.
    this.#dynamicTools = this.#toolNamespace && definitions.length
      ? [{ type: 'namespace', name: this.#toolNamespace, description: 'Admitted Brian tools', tools: definitions }]
      : definitions
    this.#inputCheck = options.assertInputAuthority
    this.#toolBatchQuietMs = toolBatchQuietMs
    this.#toolResultTimeoutMs = toolResultTimeoutMs
    this.#sessionIdleUnsubscribeMs = sessionIdleUnsubscribeMs

    if (options.signal) {
      const onAbort = () => {
        const error = abortError('Codex app-server turn aborted')
        this.#closedReason = error
        this.#activeQueue?.fail(error)
        this.#failParked('Brian cancelled the tool call.')
        void this.dispose()
      }
      options.signal.addEventListener('abort', onAbort, { once: true })
      this.#abortListener = () => options.signal?.removeEventListener('abort', onAbort)
    }
  }

  send(messages: Message[], opts: SendOptions = {}): AsyncIterable<StreamChunk> {
    return this.#send(messages, opts)
  }

  async *#send(messages: Message[], opts: SendOptions): AsyncIterable<StreamChunk> {
    if (this.#sendActive) {
      throw new CodexProviderProtocolError('Concurrent sends are not supported in one Codex session')
    }
    if (this.#closedReason) throw this.#closedReason
    if (this.#disposed) throw new Error('Codex provider session is disposed')
    if (this.#options.signal?.aborted) throw abortError('Codex app-server turn aborted')

    this.#sendActive = true
    this.#cancelIdleTimer()
    const queue = new AsyncStreamQueue()
    this.#activeQueue = queue
    queue.push({ type: 'message_start', model: this.#options.model })

    try {
      this.#inputCheck = opts.assertInputAuthority ?? this.#inputCheck
      await this.#assertInputAuthority()
      const resumable = Array.from(this.#parked.values()).some((entry) => entry.surfaced)
      const ended = this.#detachedEnd
      if (ended) {
        // The turn finished while Brian held its tool, so the model never saw
        // these results. Its gap output was produced without them; start a
        // fresh turn on the same thread that does see them.
        this.#detachedEnd = undefined
        this.#detached = []
        if (ended.error) throw ended.error
        await this.#startFreshTurn(messages, opts)
      } else if (resumable || this.#detached.length > 0 || this.#answersExpired(messages)) {
        // Validates the batch even with nothing surfaced left (all expired):
        // a result for an unknown call still fails closed.
        this.#resumeParkedTools(messages)
        this.#flushDetached(queue)
      } else {
        await this.#startFreshTurn(messages, opts)
      }
      yield* queue
    } catch (error) {
      this.#failParked('Brian could not resume the tool call.')
      // Gap output belongs to calls that just failed; never replay it later.
      this.#detached = []
      this.#detachedEnd = undefined
      queue.fail(asError(error))
      throw error
    } finally {
      if (this.#activeQueue === queue) this.#activeQueue = undefined
      this.#sendActive = false
    }
  }

  /** Refusal is terminal for this session; cleanup never waits on its own write gate. */
  async #assertInputAuthority(check = this.#inputCheck): Promise<void> {
    if (this.#closedReason) throw this.#closedReason
    if (this.#disposed) throw new Error('Codex provider session is disposed')
    try {
      await assertInputAuthority(check)
      this.#options.signal?.throwIfAborted()
    } catch (error) {
      if (isInputAuthorityError(error)) this.#refuseInputAuthority(asError(error))
      throw error
    }
  }

  #refuseInputAuthority(error: Error): void {
    this.#closedReason ??= error
    this.#detached = []
    this.#detachedEnd = undefined
    this.#activeQueue?.fail(this.#closedReason)
    this.#failParked('Brian session is no longer available.')
    void this.dispose()
  }

  async #proveRpcWrite(originalCheck?: () => Promise<void>): Promise<() => void> {
    const current = this.#inputCheck
    if (originalCheck && originalCheck !== current) await this.#assertInputAuthority(originalCheck)
    await this.#assertInputAuthority(current)
    return () => {
      if (this.#closedReason) throw this.#closedReason
      this.#options.signal?.throwIfAborted()
      if (this.#disposed || this.#inputCheck !== current) {
        const error = Object.assign(new Error('The model context is unavailable.'), { reason: 'authority_changed', retrySafe: false })
        this.#refuseInputAuthority(error)
        throw error
      }
    }
  }

  #rpcWriteOptions() {
    return { signal: this.#options.signal, authorityOwner: this, assertInputAuthority: () => this.#proveRpcWrite() }
  }

  async #startFreshTurn(messages: Message[], opts: SendOptions): Promise<void> {
    // Call ids from an earlier turn can no longer arrive as results.
    this.#expired.clear()
    if (this.#activeTurnId) {
      throw new CodexProviderProtocolError(
        'Cannot start a new Codex turn while the previous turn is still active',
      )
    }

    this.#text.clear()
    let currentMessages = messages
    if (!this.#threadId) {
      if (messages.length === 0) {
        throw new TypeError('The first Codex provider send requires at least one message')
      }
      await this.#startThread()
      const history = messages.slice(0, -1)
      const latest = messages[messages.length - 1]!
      currentMessages = [latest]
      if (latest.role === 'user' && Array.isArray(latest.content)) {
        const previous = history.at(-1)
        const calls = new Set(previous?.role === 'assistant' && Array.isArray(previous.content)
          ? previous.content.flatMap(block => block.type === 'tool_use' ? [block.id] : []) : [])
        const paired = latest.content.filter(block => block.type === 'tool_result' && calls.has(block.toolUseId))
        if (paired.length) {
          // turn/start has no function_call_output input variant. Replay real
          // matched results beside their calls, with any new user text on the wire.
          history.push({ role: 'user', content: paired })
          const remaining = latest.content.filter(block => !paired.includes(block))
          currentMessages = [{ role: 'user', content: remaining.length ? remaining : 'Continue with the preceding tool results.' }]
        }
      }
      await this.#injectHistory(history)
    }

    const input = messagesToUserInput(currentMessages)
    if (input.length === 0) {
      throw new TypeError('Codex provider turn input cannot be empty')
    }
    debugDocumentFlow('codex_turn_wire', { model: this.#options.model, messages: currentMessages, codex: input })
    const thinkingLevel = opts.thinkingLevel ?? this.#options.thinkingLevel
    const params = {
      threadId: this.#threadId,
      input,
      environments: [],
      ...(thinkingLevel ? { effort: mapThinkingLevel(thinkingLevel) } : {}),
    }
    this.#turnStartReady = new Promise<void>((resolve) => {
      this.#releaseTurnStart = resolve
    })
    let response
    try {
      try {
        response = await this.#transport.rpc.request(
          'turn/start',
          {
            ...params,
            ...(this.#options.outputSchema ? { outputSchema: this.#options.outputSchema } : {}),
          },
          TurnStartResponseSchema,
          this.#rpcWriteOptions(),
        )
      } catch (error) {
        // Structured-output schemas are advisory at the provider boundary.
        // Only an invalid-params rejection is retried, once, without the schema;
        // auth, quota, transport, and model errors retain their real failure.
        if (isInputAuthorityError(error) || !(this.#options.outputSchema && isInvalidParamsError(error))) throw error
        response = await this.#transport.rpc.request(
          'turn/start',
          params,
          TurnStartResponseSchema,
          this.#rpcWriteOptions(),
        )
      }
    } catch (error) {
      this.#releaseTurnStart?.()
      this.#releaseTurnStart = undefined
      this.#turnStartReady = undefined
      throw error
    }
    if (response.turn.status !== 'inProgress') {
      this.#releaseTurnStart?.()
      this.#releaseTurnStart = undefined
      this.#turnStartReady = undefined
      throw new CodexProviderProtocolError('Codex did not start the requested turn')
    }
    this.#activeTurnId = response.turn.id
    this.#releaseTurnStart?.()
    this.#releaseTurnStart = undefined
    this.#turnStartReady = undefined
  }

  async #startThread(): Promise<void> {
    const wireModel = MODEL_ALIASES[this.#options.model] ?? this.#options.model
    const response = await this.#transport.rpc.request(
      'thread/start',
      {
        model: wireModel,
        baseInstructions: this.#options.systemPrompt,
        developerInstructions: null,
        dynamicTools: this.#dynamicTools,
        cwd: this.#transport.cwd,
        ephemeral: true,
        allowProviderModelFallback: false,
        approvalPolicy: {
          granular: {
            mcp_elicitations: false,
            request_permissions: false,
            rules: false,
            sandbox_approval: false,
            skill_approval: false,
          },
        },
        approvalsReviewer: 'user',
        sandbox: 'read-only',
        environments: [],
        runtimeWorkspaceRoots: [],
        selectedCapabilityRoots: [],
      },
      ThreadStartResponseSchema,
      this.#rpcWriteOptions(),
    )
    if (response.model !== wireModel) {
      throw new CodexProviderProtocolError('Codex silently substituted the requested model')
    }
    this.#threadId = response.thread.id
    this.#runtime.register(response.thread.id, this)
  }

  async #injectHistory(messages: Message[]): Promise<void> {
    if (messages.length === 0) return
    if (!this.#threadId) throw new CodexProviderProtocolError('Codex thread is not initialized')

    const items = messages.flatMap(messageToInjectedItems)
    if (items.length > MAX_HISTORY_ITEMS) {
      throw new CodexProviderProtocolError(
        `Codex history exceeds the ${MAX_HISTORY_ITEMS}-item provider boundary`,
      )
    }
    debugDocumentFlow('codex_history_wire', { model: this.#options.model, messages, codex: items })
    const batches = batchJsonItems(items, MAX_HISTORY_BATCH_BYTES)
    for (const batch of batches) {
      await this.#transport.rpc.request(
        'thread/inject_items',
        { threadId: this.#threadId, items: batch },
        ThreadInjectItemsResponseSchema,
        this.#rpcWriteOptions(),
      )
    }
  }

  async onToolCall(call: DynamicToolCallParams): Promise<unknown> {
    await this.whenTurnReady()
    if (this.#disposed || this.#closedReason) {
      return failedToolResponse('Brian session is no longer available.')
    }
    const originalCheck = this.#inputCheck
    await this.#assertInputAuthority(originalCheck)
    if (!this.#threadId || call.threadId !== this.#threadId) {
      throw new CodexProviderProtocolError('Codex dynamic tool call targeted the wrong thread')
    }
    if (!this.#activeTurnId || call.turnId !== this.#activeTurnId) {
      throw new CodexProviderProtocolError('Codex dynamic tool call targeted the wrong turn')
    }
    if ((call.namespace ?? null) !== this.#toolNamespace) {
      throw new CodexProviderProtocolError('Codex emitted an unexpected tool namespace')
    }
    if (!this.#allowedTools.has(call.tool)) {
      throw new CodexProviderProtocolError('Codex called a tool outside the Brian allowlist')
    }
    if (this.#parked.has(call.callId)) {
      throw new CodexProviderProtocolError('Codex emitted a duplicate dynamic tool call id')
    }
    if (this.#parked.size >= MAX_TOOL_CALLS_PER_BATCH) {
      throw new CodexProviderProtocolError('Codex dynamic tool batch exceeded its hard limit')
    }
    const args = ToolArgumentsSchema.safeParse(call.arguments)
    if (!args.success) {
      throw new CodexProviderProtocolError('Codex dynamic tool arguments must be an object')
    }
    if(toolInputTextProblem(args.data)){
      // Registered tool identity only, never arguments, paths or credentials.
      // This locates contamination before Brian's executor without rewriting it.
      console.warn('[tool-input] rejected input',{boundary:'codex.dynamic_call',tool:call.tool,
        reason:isRejectedToolInputPreview(args.data)?'non_executable_diagnostic':'unsupported_json_text'})
    }
    // A call made after exec yielded arrives with no send open: park it
    // unsurfaced and hand its tool_use to the next send.
    const queue = this.#activeQueue

    const response = new Promise<DynamicToolCallResponse>((resolve) => {
      const timeout = setTimeout(() => {
        const parked = this.#parked.get(call.callId)
        if (!parked) return
        if (parked.surfaced && this.#options.isToolResultBatchActive?.(call.callId)) {
          timeout.refresh()
          return
        }
        this.#parked.delete(call.callId)
        if (parked.surfaced) {
          this.#expired.add(call.callId)
        } else {
          // Brian never saw it: drop its tool_use so no later send runs a dead call.
          this.#detached = this.#detached.filter((chunk) => !('id' in chunk) || chunk.id !== call.callId)
        }
        parked.resolve(failedToolResponse('Brian timed out waiting for the tool result.'))
      }, this.#toolResultTimeoutMs)
      timeout.unref?.()
      this.#parked.set(call.callId, {
        call: { ...call, arguments: args.data },
        resolve,
        timeout,
        surfaced: queue !== undefined,
      })
    })

    const chunks: StreamChunk[] = [
      { type: 'tool_use_start', id: call.callId, name: call.tool },
      { type: 'tool_use_delta', id: call.callId, input: JSON.stringify(args.data) },
      { type: 'tool_use_end', id: call.callId },
    ]
    if (queue) {
      for (const chunk of chunks) queue.push(chunk)
      this.#scheduleToolBatchEnd()
    } else {
      this.#detached.push(...chunks)
    }

    const result = await response
    if (!originalCheck && !this.#inputCheck) return result
    return this.#transport.rpc.guardResponse(result, () => this.#proveRpcWrite(originalCheck), this)
  }

  async whenTurnReady(): Promise<void> {
    await this.#turnStartReady
  }

  #scheduleToolBatchEnd(): void {
    if (this.#toolBatchTimer) clearTimeout(this.#toolBatchTimer)
    this.#toolBatchTimer = setTimeout(() => {
      this.#toolBatchTimer = undefined
      const queue = this.#activeQueue
      if (!queue || queue.ended) return
      queue.push({
        type: 'message_end',
        stopReason: 'tool_use',
        usage: this.#takeUsage(),
      })
      queue.end()
      if (this.#activeQueue === queue) this.#activeQueue = undefined
    }, this.#toolBatchQuietMs)
    this.#toolBatchTimer.unref?.()
  }

  /** A late result for a timed-out call still belongs to the running turn, not a fresh one. */
  #answersExpired(messages: Message[]): boolean {
    if (!this.#activeTurnId || this.#expired.size === 0) return false
    return messages.some((message) =>
      typeof message.content !== 'string'
      && message.content.some((block) => block.type === 'tool_result' && this.#expired.has(block.toolUseId)))
  }

  #flushDetached(queue: AsyncStreamQueue): void {
    const chunks = this.#detached.splice(0)
    for (const chunk of chunks) queue.push(chunk)
    for (const entry of this.#parked.values()) entry.surfaced = true
    if (chunks.some((chunk) => chunk.type === 'tool_use_end')) this.#scheduleToolBatchEnd()
  }

  #resumeParkedTools(messages: Message[]): void {
    const results = new Map<string, Extract<ContentBlock, { type: 'tool_result' }>>()
    const guidance: string[] = []
    for (const message of messages) {
      const blocks: ContentBlock[] =
        typeof message.content === 'string'
          ? [{ type: 'text', text: message.content }]
          : message.content
      for (const block of blocks) {
        if (block.type === 'tool_result') {
          if (results.has(block.toolUseId)) {
            throw new CodexProviderProtocolError('Duplicate Brian tool result id')
          }
          if (!this.#expired.delete(block.toolUseId)) results.set(block.toolUseId, block)
        } else if (block.type === 'text' && block.text.trim().length > 0) {
          guidance.push(block.text)
        } else if (block.type !== 'text') {
          throw new CodexProviderProtocolError(
            'Only tool results and text guidance may resume a parked Codex turn',
          )
        }
      }
    }

    // Only surfaced calls are answerable here: a call Codex made after exec
    // yielded has not reached Brian yet and is flushed after this resume.
    const parked = Array.from(this.#parked.values()).filter((entry) => entry.surfaced)
    const pendingIds = new Set(parked.map((entry) => entry.call.callId))
    const missing = Array.from(pendingIds).filter((id) => !results.has(id))
    const extra = Array.from(results.keys()).filter((id) => !pendingIds.has(id))
    if (missing.length > 0 || extra.length > 0) {
      throw new CodexProviderProtocolError(
        `Codex tool-result batch mismatch (missing=${missing.length}, extra=${extra.length})`,
      )
    }

    for (const id of pendingIds) this.#parked.delete(id)
    parked.forEach((entry, index) => {
      clearTimeout(entry.timeout)
      const result = results.get(entry.call.callId)
      if (!result) {
        entry.resolve(failedToolResponse('Brian did not return a matching tool result.'))
        return
      }
      if (result.name !== entry.call.tool) {
        entry.resolve(failedToolResponse('Brian returned a result for the wrong tool.'))
        return
      }
      const contentItems: DynamicToolCallResponse['contentItems'] = [
        {
          type: 'inputText',
          text: truncateUtf8(result.content, MAX_TOOL_OUTPUT_BYTES),
        },
      ]
      if (index === parked.length - 1 && guidance.length > 0) {
        contentItems.push({
          type: 'inputText',
          text: truncateUtf8(`Brian guidance:\n${guidance.join('\n\n')}`, MAX_TOOL_OUTPUT_BYTES),
        })
      }
      debugDocumentFlow('codex_tool_wire', { model: this.#options.model, toolName: result.name, messages: [{ role: 'user', content: [result] }], codex: contentItems, error: result.isError === true, truncated: contentItems[0]?.type === 'inputText' && contentItems[0].text !== result.content })
      entry.resolve(
        DynamicToolCallResponseSchema.parse({
          success: result.isError !== true,
          contentItems,
        }),
      )
    })
  }

  onMessageStarted(turnId: string, itemId: string): void {
    if (turnId === this.#activeTurnId && !this.#closedReason && !this.#disposed) this.#text.start(itemId)
  }

  onTextDelta(turnId: string, itemId: string, delta: string): void {
    if (turnId !== this.#activeTurnId || this.#closedReason || this.#disposed) return
    const text = this.#text.delta(itemId, delta)
    if (text) this.#emit({ type: 'text_delta', text })
  }

  onMessageCompleted(turnId: string, item: { id: string; text: string }): void {
    if (turnId !== this.#activeTurnId || this.#closedReason || this.#disposed) return
    const text = this.#text.complete(item)
    if (text) this.#emit({ type: 'text_delta', text })
  }

  onThinkingDelta(turnId: string, delta: string): void {
    if (turnId === this.#activeTurnId) this.#emit({ type: 'thinking_delta', text: delta })
  }

  #emit(chunk: StreamChunk): void {
    if (this.#closedReason || this.#disposed) return
    if (this.#activeQueue) this.#activeQueue.push(chunk)
    else this.#detached.push(chunk)
  }

  onUsage(notification: ThreadTokenUsageUpdatedNotification): void {
    if (notification.turnId !== this.#activeTurnId || this.#closedReason || this.#disposed) return
    const usage = notification.tokenUsage.total
    const mapped: TokenUsage = {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cachedInputTokens,
      cacheWriteTokens: usage.cacheWriteInputTokens,
    }
    // Native schema search can make multiple physical calls within one Brian
    // send. Charge fresh increments of the pinned runtime's thread totals, not
    // only its last call; repeated usage notifications must not double bill.
    const delta: TokenUsage = {
      inputTokens: mapped.inputTokens - this.#cumulativeUsage.inputTokens,
      outputTokens: mapped.outputTokens - this.#cumulativeUsage.outputTokens,
      cacheReadTokens: (mapped.cacheReadTokens ?? 0) - (this.#cumulativeUsage.cacheReadTokens ?? 0),
      cacheWriteTokens: (mapped.cacheWriteTokens ?? 0) - (this.#cumulativeUsage.cacheWriteTokens ?? 0),
    }
    if (Object.values(delta).some(value => value < 0)) {
      throw new CodexProviderProtocolError('Codex emitted decreasing usage totals')
    }
    this.#cumulativeUsage = mapped
    if (this.#activeQueue) this.#lastUsage = addUsage(this.#lastUsage, delta)
    else this.#detachedUsage = addUsage(this.#detachedUsage, delta)
  }

  onTurnCompleted(notification: TurnCompletedNotification): void {
    if (notification.turn.id !== this.#activeTurnId || this.#closedReason || this.#disposed) return
    if (notification.turn.status === 'completed') {
      const snapshots = (notification.turn.items ?? [])
        .filter(item => item.type === 'agentMessage').map(item => AgentMessageItemSchema.parse(item))
      for (const text of this.#text.completeTurn(snapshots)) {
        if (text) this.#emit({ type: 'text_delta', text })
      }
    }
    const queue = this.#activeQueue
    this.#activeTurnId = undefined
    this.#text.clear()

    if (!queue) {
      // The turn ended while Brian held a tool. Codex has already cancelled
      // the pending calls; the next send learns the outcome from #detachedEnd.
      const status = notification.turn.status
      this.#detachedEnd =
        status === 'completed'
          ? {}
          : status === 'failed'
            ? { error: new CodexTurnError() }
            : status === 'interrupted'
              ? { error: new CodexTurnError('Codex app-server turn was interrupted') }
              : { error: new CodexProviderProtocolError('Codex completed a turn with an invalid status') }
      this.#failParked('The Codex turn ended before Brian returned the tool result.')
      return
    }

    if (notification.turn.status === 'failed') {
      const error = new CodexTurnError()
      queue?.fail(error)
      this.#failParked('The Codex turn failed.')
      this.#scheduleIdleUnsubscribe()
      return
    }
    if (notification.turn.status === 'interrupted') {
      const error = this.#options.signal?.aborted
        ? abortError('Codex app-server turn aborted')
        : new CodexTurnError('Codex app-server turn was interrupted')
      queue?.fail(error)
      this.#failParked('The Codex turn was interrupted.')
      this.#scheduleIdleUnsubscribe()
      return
    }
    if (notification.turn.status !== 'completed') {
      queue?.fail(new CodexProviderProtocolError('Codex completed a turn with an invalid status'))
      return
    }

    if (queue && !queue.ended) {
      queue.push({
        type: 'message_end',
        stopReason: 'end_turn',
        usage: this.#takeUsage(),
      })
      queue.end()
    }
    if (this.#activeQueue === queue) this.#activeQueue = undefined
    this.#scheduleIdleUnsubscribe()
  }

  onRuntimeClosed(reason: Error): void {
    if (this.#closedReason) return
    this.#closedReason = reason
    this.#text.clear()
    this.#detached = []
    this.#detachedEnd = undefined
    this.#activeQueue?.fail(reason)
    this.#failParked('Codex app-server stopped before the tool completed.')
    // Protocol failures can close one session while its shared RPC peer stays
    // alive. Do not retain that terminal session/thread after cancelling idle cleanup.
    void this.dispose()
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return
    this.#disposed = true
    this.#text.clear()
    this.#abortListener?.()
    this.#cancelIdleTimer()
    if (this.#toolBatchTimer) clearTimeout(this.#toolBatchTimer)
    this.#toolBatchTimer = undefined
    this.#failParked('Brian closed the Codex session.')
    await this.#interruptActiveTurn()
    await this.#unsubscribe()
  }

  async #interruptActiveTurn(): Promise<void> {
    if (!this.#threadId || !this.#activeTurnId || this.#transport.rpc.closed) return
    const threadId = this.#threadId
    const turnId = this.#activeTurnId
    this.#activeTurnId = undefined
    this.#text.clear()
    try {
      await this.#transport.rpc.request(
        'turn/interrupt',
        { threadId, turnId },
        z.object({}).passthrough(),
        { timeoutMs: 5_000 },
      )
    } catch {
      // Best-effort cancellation; process shutdown remains the outer fallback.
    }
  }

  #scheduleIdleUnsubscribe(): void {
    this.#cancelIdleTimer()
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = undefined
      void this.#unsubscribe()
    }, this.#sessionIdleUnsubscribeMs)
    this.#idleTimer.unref?.()
  }

  #cancelIdleTimer(): void {
    if (this.#idleTimer) clearTimeout(this.#idleTimer)
    this.#idleTimer = undefined
  }

  async #unsubscribe(): Promise<void> {
    if (!this.#threadId) return
    const threadId = this.#threadId
    this.#threadId = undefined
    this.#runtime.unregister(threadId, this)
    if (this.#transport.rpc.closed) return
    try {
      await this.#transport.rpc.request(
        'thread/unsubscribe',
        { threadId },
        ThreadUnsubscribeResponseSchema,
        { timeoutMs: 5_000 },
      )
    } catch {
      // Ephemeral thread cleanup is best effort and never hides turn output.
    }
  }

  #failParked(message: string): void {
    for (const parked of this.#parked.values()) {
      clearTimeout(parked.timeout)
      parked.resolve(failedToolResponse(message))
    }
    this.#parked.clear()
  }

  #takeUsage(): TokenUsage {
    const usage = addUsage(this.#lastUsage, this.#detachedUsage)
    this.#lastUsage = emptyUsage()
    this.#detachedUsage = emptyUsage()
    return usage
  }
}

export class CodexProviderProtocolError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CodexProviderProtocolError'
  }
}

export class CodexTurnError extends Error {
  constructor(message = 'Codex app-server turn failed') {
    super(message)
    this.name = 'CodexTurnError'
  }
}

class AsyncStreamQueue implements AsyncIterable<StreamChunk> {
  #values: StreamChunk[] = []
  #waiters: Array<() => void> = []
  #ended = false
  #error: Error | undefined

  get ended(): boolean {
    return this.#ended
  }

  push(value: StreamChunk): void {
    if (this.#ended) return
    const last = this.#values.at(-1)
    // Notifications keep arriving while the consumer awaits current authority.
    // Combine only queued text; already yielded chunks and tool boundaries
    // remain untouched, and each combined chunk still undergoes authorization.
    if ((value.type === 'text_delta' || value.type === 'thinking_delta')
      && last?.type === value.type && 'text' in last
      && last.text.length + value.text.length <= MAX_QUEUED_DELTA_CHARS) {
      this.#values[this.#values.length - 1] = { ...value, text: last.text + value.text }
      return
    }
    this.#values.push(value)
    this.#wake()
  }

  end(): void {
    if (this.#ended) return
    this.#ended = true
    this.#wake()
  }

  fail(error: Error): void {
    if (this.#ended) return
    this.#error = error
    this.#ended = true
    this.#wake()
  }

  async *[Symbol.asyncIterator](): AsyncIterator<StreamChunk> {
    while (true) {
      while (this.#values.length > 0) yield this.#values.shift()!
      if (this.#error) throw this.#error
      if (this.#ended) return
      await new Promise<void>((resolve) => this.#waiters.push(resolve))
    }
  }

  #wake(): void {
    for (const resolve of this.#waiters.splice(0)) resolve()
  }
}

function validateTools(tools: readonly ToolDefinition[]): ReadonlyMap<string, ToolDefinition> {
  const result = new Map<string, ToolDefinition>()
  for (const tool of tools) {
    if (!/^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$/.test(tool.name)) {
      throw new TypeError(`Invalid Brian dynamic tool name: ${tool.name}`)
    }
    if (result.has(tool.name)) throw new TypeError(`Duplicate Brian dynamic tool: ${tool.name}`)
    if (tool.description.length === 0 || tool.description.length > 16_384) {
      throw new TypeError(`Invalid Brian dynamic tool description: ${tool.name}`)
    }
    result.set(tool.name, tool)
  }
  return result
}

function uniqueModelIds(models: readonly string[]): string[] {
  const result: string[] = []
  const seen = new Set<string>()
  for (const model of models) {
    if (model.length === 0 || model.length > 256) throw new TypeError('Invalid Codex model id')
    if (seen.has(model)) throw new TypeError(`Duplicate Codex model id: ${model}`)
    seen.add(model)
    result.push(model)
  }
  if (result.length === 0) throw new TypeError('Codex provider requires at least one catalog model')
  return result
}

function mapThinkingLevel(level: 'low' | 'high' | undefined): 'low' | 'high' | undefined {
  return level
}

/**
 * The Codex app-server takes `image` and `audio` inline parts and nothing
 * else. An `image` ContentBlock is the engine's carrier for ANY inline media,
 * `application/pdf` included (Gemini's native `inlineData` reader is what that
 * contract was shaped for) — so a PDF arriving here must never be forwarded as
 * `data:application/pdf;base64,…` under an `image` part. GPT cannot decode it,
 * the app-server does not reject it, and the turn proceeds as if the document
 * had been read.
 *
 * `wrapDocumentAdaptation` swaps every PDF to distilled text before dispatch
 * (`providers/document-adaptation.ts`), so this guard is the defense-in-depth
 * layer behind it: it degrades to a typed note the model can report honestly
 * rather than a silent misread. Spec: docs/architecture/engine/file-handling.md.
 */
function codexInlineMediaKind(mimeType: string): 'image' | 'audio' | null {
  if (mimeType.startsWith('image/')) return 'image'
  if (mimeType.startsWith('audio/')) return 'audio'
  return null
}

function undeliverableMediaNote(mimeType: string): string {
  return (
    `[A ${mimeType} attachment could not be delivered to this model and was not converted to text ` +
    `before dispatch. Tell the user plainly that the attachment was not read; do NOT guess at its ` +
    `contents or claim it is still processing.]`
  )
}

function messagesToUserInput(messages: readonly Message[]): UserInput[] {
  const input: UserInput[] = []
  for (const message of messages) {
    const blocks: ContentBlock[] =
      typeof message.content === 'string'
        ? [{ type: 'text', text: message.content }]
        : message.content
    for (const block of blocks) {
      if (block.type === 'text') {
        input.push({ type: 'text', text: truncateUtf8(block.text, MAX_HISTORY_TEXT_FIELD_BYTES) })
      } else if (block.type === 'image') {
        const kind = codexInlineMediaKind(block.mimeType)
        if (kind) {
          input.push({ type: kind, url: `data:${block.mimeType};base64,${block.data}` })
        } else {
          input.push({ type: 'text', text: undeliverableMediaNote(block.mimeType) })
        }
      } else if (block.type === 'tool_result') {
        input.push({
          type: 'text',
          text: truncateUtf8(
            `[Brian tool result: ${block.name}${block.isError ? ' (error)' : ''}]\n${block.content}`,
            MAX_HISTORY_TEXT_FIELD_BYTES,
          ),
        })
      } else {
        input.push({
          type: 'text',
          text: truncateUtf8(
            `[Prior Brian tool call: ${block.name}]\n${JSON.stringify(block.input)}`,
            MAX_HISTORY_TEXT_FIELD_BYTES,
          ),
        })
      }
    }
  }
  return input
}

function messageToInjectedItems(message: Message): unknown[] {
  const blocks: ContentBlock[] =
    typeof message.content === 'string'
      ? [{ type: 'text', text: message.content }]
      : message.content
  const role = message.role === 'system' ? 'developer' : message.role
  const items: unknown[] = []
  const content: unknown[] = []
  let messageBytes = Buffer.byteLength(
    JSON.stringify({ type: 'message', role, content: [] }),
  )

  for (const block of blocks) {
    if (block.type === 'text') {
      messageBytes = appendBoundedHistoryContent(
        role,
        content,
        messageBytes,
        injectedTextPart(role, truncateUtf8(block.text, MAX_HISTORY_TEXT_FIELD_BYTES)),
        HISTORY_CONTENT_OMITTED_NOTE,
      )
    } else if (block.type === 'image') {
      if (message.role === 'assistant') {
        messageBytes = appendBoundedHistoryContent(
          role,
          content,
          messageBytes,
          injectedTextPart(role, `[Prior assistant image: ${block.mimeType}]`),
          HISTORY_CONTENT_OMITTED_NOTE,
        )
      } else if (codexInlineMediaKind(block.mimeType) === 'image') {
        messageBytes = appendBoundedHistoryContent(
          role,
          content,
          messageBytes,
          {
            type: 'input_image',
            image_url: `data:${block.mimeType};base64,${block.data}`,
          },
          HISTORY_IMAGE_OMITTED_NOTE,
        )
      } else {
        // Same guard as `messagesToUserInput`. History replay reaches here, so
        // an undistilled PDF from an older turn degrades to a note rather than
        // a fake image part. Audio has no injected-history part either. The
        // assistant role was already handled above, so this is user/system.
        messageBytes = appendBoundedHistoryContent(
          role,
          content,
          messageBytes,
          injectedTextPart(role, undeliverableMediaNote(block.mimeType)),
          HISTORY_CONTENT_OMITTED_NOTE,
        )
      }
    }
  }

  if (content.length > 0) {
    items.push({
      type: 'message',
      role,
      content,
    })
  }
  for (const block of blocks) {
    if (block.type === 'tool_use') {
      items.push({
        type: 'function_call',
        call_id: block.id,
        name: block.name,
        arguments: truncateUtf8(JSON.stringify(block.input), MAX_HISTORY_TEXT_FIELD_BYTES),
      })
    } else if (block.type === 'tool_result') {
      items.push({
        type: 'function_call_output',
        call_id: block.toolUseId,
        output: truncateUtf8(block.content, MAX_HISTORY_TEXT_FIELD_BYTES),
      })
    }
  }
  return items
}

const HISTORY_IMAGE_OMITTED_NOTE =
  '[An earlier image was omitted from Codex history replay because its inline data exceeded the ' +
  'bounded provider transport budget. Its visual contents are not available in this turn. Ask the ' +
  'user to attach it again if those details are needed.]'

const HISTORY_CONTENT_OMITTED_NOTE =
  '[Additional earlier message content was omitted from Codex history replay because it exceeded ' +
  'the bounded provider transport budget.]'

function injectedTextPart(role: Message['role'] | 'developer', text: string): unknown {
  return role === 'assistant'
    ? { type: 'output_text', text, annotations: [] }
    : { type: 'input_text', text }
}

function appendBoundedHistoryContent(
  role: Message['role'] | 'developer',
  content: unknown[],
  currentMessageBytes: number,
  part: unknown,
  overflowNote: string,
): number {
  const separatorBytes = content.length > 0 ? 1 : 0
  const partBytes = Buffer.byteLength(JSON.stringify(part))
  if (currentMessageBytes + separatorBytes + partBytes <= MAX_HISTORY_MESSAGE_BYTES) {
    content.push(part)
    return currentMessageBytes + separatorBytes + partBytes
  }

  const note = injectedTextPart(role, overflowNote)
  const noteBytes = Buffer.byteLength(JSON.stringify(note))
  if (currentMessageBytes + separatorBytes + noteBytes <= MAX_HISTORY_MESSAGE_BYTES) {
    content.push(note)
    return currentMessageBytes + separatorBytes + noteBytes
  }
  return currentMessageBytes
}

function batchJsonItems(items: readonly unknown[], maxBytes: number): unknown[][] {
  const batches: unknown[][] = []
  let current: unknown[] = []
  let currentBytes = 2
  for (const item of items) {
    const itemBytes = Buffer.byteLength(JSON.stringify(item))
    if (itemBytes + 2 > maxBytes) {
      throw new CodexProviderProtocolError('One Codex history item exceeds the RPC boundary')
    }
    const separatorBytes = current.length > 0 ? 1 : 0
    if (current.length > 0 && currentBytes + separatorBytes + itemBytes > maxBytes) {
      batches.push(current)
      current = []
      currentBytes = 2
    }
    current.push(item)
    currentBytes += (current.length > 1 ? 1 : 0) + itemBytes
  }
  if (current.length > 0) batches.push(current)
  return batches
}

function truncateUtf8(value: string, maxBytes: number): string {
  const bytes = Buffer.from(value)
  if (bytes.length <= maxBytes) return value
  const marker = Buffer.from(TRUNCATION_MARKER)
  const available = Math.max(0, maxBytes - marker.length)
  return `${bytes.subarray(0, available).toString('utf8')}${TRUNCATION_MARKER}`
}

function emptyUsage(): TokenUsage {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
}

function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: (a.cacheReadTokens ?? 0) + (b.cacheReadTokens ?? 0),
    cacheWriteTokens: (a.cacheWriteTokens ?? 0) + (b.cacheWriteTokens ?? 0),
  }
}

function failedToolResponse(message: string): DynamicToolCallResponse {
  return DynamicToolCallResponseSchema.parse({
    success: false,
    contentItems: [{ type: 'inputText', text: message }],
  })
}

function abortError(message: string): Error {
  const error = new Error(message)
  error.name = 'AbortError'
  return error
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

function positiveInteger(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback
  if (!Number.isSafeInteger(resolved) || resolved <= 0) {
    throw new TypeError(`${name} must be a positive integer`)
  }
  return resolved
}

function isInvalidParamsError(error: unknown): boolean {
  return error instanceof CodexRpcRemoteError && error.code === -32602
}

/**
 * The turn kernel: ONE lifecycle for every assistant turn (unified-sessions
 * D14). Every runner (web chat, messaging channels, the public API, A2A /
 * workflow `assistant_call`, resume replay) is a thin adapter: it parses its
 * inbound request, names its principal, assembles its prompt and tools, and
 * hands the kernel a SINK. The kernel owns everything else:
 *
 *   1. admission + the turn lease, per `sessionPolicy(kind).admission`,
 *      heart-beaten and released in `finally` on success, throw and abort;
 *   2. the budget gate;
 *   3. model servability (`ensureServableModel` against the deployment's
 *      configured providers, unless a workspace custom endpoint serves);
 *   4. `queryLoop` under the stall watchdog (`stallIdleMs`, never a wall
 *      clock; CLAUDE.md "Bounding agentic work");
 *   5. final-text selection (`TurnOutputCollector`), sanitized with
 *      `sanitizeDeliveryText` for final-only sinks;
 *   6. the payer/actor of every usage row (`turnUsageRow`).
 *
 * Sinks:
 *   - `sse`     the web chat stream (renders every event itself);
 *   - `adapter` a messaging channel (final text only, sanitized);
 *   - `json`    the public API response (final text only, sanitized);
 *   - `return`  an A2A / workflow callee (final text returned, sanitized);
 *   - `none`    resume replay (persists, delivers nothing).
 *
 * `queryLoop(` is called from here and nowhere else a turn runs (graded by
 * `invariants/turn-kernel`).
 *
 * Spec: docs/architecture/engine/turn-kernel.md.
 *
 * [COMP:api/turn-kernel]
 */
import { CONNECTOR_PREPARATION_UNAVAILABLE } from '../mcp/discovery-diagnostics.js'
import { filterToolsByCapabilities } from '@use-brian/agent-runtime/tools/capability-gate.js'
import { z } from 'zod'
import { NO_TOOL_TIMEOUT } from '@use-brian/agent-runtime/engine/tool-executor.js'
import type { DiscoveredQueryContext } from '@use-brian/agent-runtime/engine/query-loop.js'
import type { ContextScopeAccumulator } from '@use-brian/agent-runtime/security/context-scope.js'
import { queryLoop } from '@use-brian/core/engine/query-loop-defaults.js'
import type { SessionContextAuthority } from '@use-brian/core/memory/session-state-types.js'
import type { QueryOutputProvenance } from '@use-brian/agent-runtime/engine/output-provenance.js'
import {
  assertModelOutputAuthority,
  createLoopInputAdmission,
  CONVERSATION_CONTEXT_TOOL,
  MODEL_HIDDEN_PARAM_MARKER,
  type QueryEvent,
  type QueryLoopOptions,
  type QueryUsageSnapshot,
} from '@use-brian/agent-runtime/engine/query-loop.js'
import { DEFAULT_STALL_IDLE_MS } from '@use-brian/agent-runtime/engine/stall-watchdog.js'
import {
  createTurnOutputCollector,
  type TurnOutputCollector,
  type TurnOutputFormat,
  type TurnOutputSelection,
  type FinalizedOutputSelection,
} from '@use-brian/agent-runtime/engine/turn-output.js'
import type { ContentBlock, Message } from '@use-brian/agent-runtime/providers/types.js'
import { inheritScopeSources } from '@use-brian/agent-runtime/security/source-evidence.js'
import type { ToolContext, Tool } from '@use-brian/agent-runtime/tools/types.js'
import {createTerminalPublicationOwner} from './terminal-publication.js'
import type { NativeReplyRetention } from './native-reply-retention.js'
import { committedTurnCompletion, type BufferedWebPublication } from '../db/conversation-publication-recovery.js'
import { ConversationHistoryUnavailableError } from '../db/conversation-store.js'
import { deliveryFailureAnalytics, isContextVerificationReadFailure, type ContextVerificationUnavailableError } from '../context-scope/delivery-failure.js'
import { sanitizeDeliveryText } from '@use-brian/shared'
import { isPersonalPlan, type ProviderAvailability } from '@use-brian/shared/model-registry'
import { primaryWorkerRuntime, type ResolvedWorkspaceCustomLlm } from '../custom-llm-runtime.js'
import { ensureServableModel } from '../model-resolution.js'
import { admitModelSourceEvidence } from '../application-platform/model-source-authority.js'
import type { SessionPolicy } from '../session-kind.js'
import { assertTurnDeliveryAdmissionCurrent, type TurnDeliveryAdmission } from '../context-scope/admission.js'
import { openTurnAdmissionClosure, type AdmissionClosureStats, type TurnAdmissionClosure } from '../context-scope/admission-closure.js'
import { registerTurnAbort, releaseTurn, startLeaseHeartbeat, takeTurnLease, unregisterTurnAbort,TurnLeaseLostError,TurnStoppedError,turnAbortKind } from './lease.js'
import { captureTurnUsageBilling, type TurnBilling, type TurnUsageBilling, type TurnUsageSettlement, type PriorTurnSpend } from './billing.js'
import { AuthorityChangedError, bindSessionTurnAuthority,isAuthorityChangedError } from '../context-scope/authority-lease.js'
import { bindVerifiedResumeEvidence } from '../context-scope/native-invocation-evidence.js'
import { findSessionTurnLeaseState, type TurnEndReason, type RecoveredTurn } from '../db/sessions.js'
import { registerTurnInbox, type TurnInboxHandle } from '../turn-inbox.js'
import { randomUUID } from 'node:crypto'
import { currentTurnFrame, readTurnSqlLedger, turnSqlRecordingEnabled, withTurnFrame, type TurnSqlLedger } from '../db/turn-sql-accounting.js'
import type { SessionMessage } from '../db/sessions.js'
import { writeTurnPublication, type TurnPublicationRequest } from './publication.js'
import { captureCapabilityComposition, captureCapabilityDiscovery, captureInitialChatArchiveTools, captureInitialKnowledgeSearch, captureInitialMailboxTools, initialCurrentTurnTools, initialWorkspaceChatArchiveTools, prepareConnectorSearch, type TurnCapabilityProfile, type TurnCapabilityRequest, type TurnCapabilityResult } from './capabilities.js'
import { captureTurnHistory, InitialHistoryCaptureInterruptedError, readAutomaticChannelDialogue, readRecentChannelText, recentChannelTextSelectionsCurrent, type CapturedTurnHistory, type RecentChannelTextWitness, type TurnHistoryRequest } from './history.js'
import type { TelegramTextWindow } from '../db/verified-channel-record.js'
import {
  assertInitialReadEvidenceCurrent, assertOriginalReplyInitialReadsAdmitted,
  assertOriginalReplyInitialReadsCurrent, closeInitialReadEvidence,
} from './initial-read-authority.js'
import { resumePredecessorSlotWait, type ResumeSlotWaitOptions } from './resume-recovery.js'
import { composeRecoveryMessage, type ComposeRecoveryMessageResult, type RecoveryPendingTurn } from './recovery-message.js'
import { captureTurnModelPreparation, hasDeferredPdfAttachment, type TurnModelInvocation, type TurnModelServices, type TurnMainModelRequest, type PreparedTurnModel,
  type TurnRunPreparationInput, type PreparedTurnRun, type PreparedBackgroundModel } from './prepare.js'

export type TurnSinkKind = 'sse' | 'adapter' | 'json' | 'return' | 'none'

/** Sinks that deliver only the final text, outside any client render layer. */
const FINAL_ONLY_SINKS: ReadonlySet<TurnSinkKind> = new Set(['adapter', 'json', 'return'])

const CONTINUE_TELEGRAM_TEXT =
  'Once you identify the referenced task and have enough conversation evidence, stop paging and answer or proceed with the task. ' +
  'nextCursor only indicates that older slots are available. ' +
  'If the reference is unresolved or necessary earlier text is missing, follow nextCursor as cursor when available, even when a page contains no excerpts.'
const TELEGRAM_CONTEXT_NEEDS =
  'Use conversation_text (the default) to find an earlier request, reply, or other dialogue. ' +
  'Choose referenced_material for context outside retained dialogue or the complete text ' +
  'of an already located clipped message, or missing_tool for a required capability absent from the current roster. ' +
  'Handle failures from an available tool through its normal error path. ' +
  'Use conversation_wide only for a whole-conversation read, comparison or summary. ' +
  'For any expansion need, identify the specific dependency in target.'
const TELEGRAM_PAST_ATTACHMENT_UNAVAILABLE =
  'Past attachment bytes are not retained in this chat. Use any authorized caption or earlier description, ' +
  'an attachment supplied with the current message, or an independent file available through a permitted reader. ' +
  'If the original is still needed, ask the sender to attach it to a new message.'

function telegramHistoryInput(hasCursor: ((cursor: string) => boolean) | undefined, currentPdfDeferred: boolean) {
  return z.object({
    need: z.enum(['conversation_text', 'attachment', 'referenced_material', 'missing_tool', 'conversation_wide']).optional()
      .describe('Choose conversation_text for dialogue (the default). Specify a concrete target for any other need.'),
    target: z.string().trim().min(1).optional()
      .describe('Omit for conversation_text. For any other need, give a short name or description of the required item, capability, or whole-conversation task.'),
    ...(currentPdfDeferred ? {
      attachmentSource: z.enum(['current', 'previous']).optional()
        .describe('Required with need attachment. Choose current for the PDF supplied with this message or previous for an earlier attachment.'),
    } : {}),
    mode: z.enum(['recent_text', 'full']).optional().describe(`${MODEL_HIDDEN_PARAM_MARKER}Legacy Telegram context mode.`),
    cursor: z.string().uuid().optional().describe(hasCursor
      ? 'Only for continuing conversation_text. Use a nextCursor returned in this turn.'
      : `${MODEL_HIDDEN_PARAM_MARKER}Unavailable without a retained transcript.`),
  }).strict().superRefine(({ mode, need, target, cursor, attachmentSource }, ctx) => {
    if (mode !== undefined && (need !== undefined || target !== undefined)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['mode'], message: 'Use need and target without mode.' })
    }
    const expanding = need !== undefined && need !== 'conversation_text'
    if (expanding && target === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['target'], message: 'Identify the specific material, capability, or whole-conversation task needed.' })
    }
    if (mode === undefined && !expanding && target !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['target'], message: 'Omit target when reading conversation text. Use the returned cursor to continue paging.' })
    }
    if (cursor !== undefined && (mode === 'full' || expanding || !hasCursor?.(cursor))) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['cursor'], message: 'Use a nextCursor returned in this turn for conversation_text. Omit cursor for the newest window or for other needs.' })
    }
    if (currentPdfDeferred && need === 'attachment' && attachmentSource === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['attachmentSource'], message: 'Choose current for the PDF attached to this message or previous for an earlier attachment.' })
    } else if (attachmentSource !== undefined && need !== 'attachment') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['attachmentSource'], message: 'Use attachmentSource only with need attachment.' })
    }
  }).transform(({ mode, need, cursor, attachmentSource }) => mode === 'full' || (need !== undefined && need !== 'conversation_text')
    ? { kind: 'expand' as const, need, attachmentSource }
    : { kind: 'text' as const, cursor })
}

export type TurnSink = {
  kind: TurnSinkKind
  /** Host-only complete admission: live authority, sources and actual recipient.
   * It must validate all accumulated evidence, not only recipient identity.
   * An adapter receives the event kind to identify private processing before
   * its external send. Outward events still require the destination proof.
   * Omission keeps the kernel's current source-delivery validator.
   */
  admitOutput?: (context: ToolContext, eventKind?: QueryEvent['type']) => Promise<void>
  /** Native web's exact destination owner. Input and writes are independent. */
  permissionContext?: TurnDeliveryAdmission
  /** The original sink owns its fixed destination and admits newly accumulated
   * evidence. Native SSE presentation checks local ownership, not its audience. */
  originalReply?: true
  /** Observational timing only; mutation of authority/evidence refuses output. */
  onOutputAuthorityTiming?: (milliseconds:number)=>void
  /** An original SSE sink acknowledges this exact delta synchronously after
   * physically presenting it. Stop preserves the contiguous displayed prefix. */
  onEvent?: (event: QueryEvent, provenance?: QueryOutputProvenance, acknowledgePresentedText?: () => void) => void | Promise<void>
  /** SSE display only: final text is selected, but cleanup/publication still follow. */
  onReplyTextComplete?: () => void
  /**
   * Runs after a clean loop while the lease is still held: flush buffered
   * turns, persist the reply. A throw here still releases the lease.
   */
  afterLoop?: (result: TurnLoopResult) => void | Promise<void>
}

/** The kernel's typed refusal: render it on the sink; nothing ran. */
export class TurnRefusal extends Error {
  constructor(readonly code: 'turn_in_flight' | 'room_turn_wait_timeout' | 'budget_blocked', message?: string) {
    super(message ?? code)
    this.name = 'TurnRefusal'
  }
}

export type TurnModel = {
  provider: QueryLoopOptions['provider']
  model: string
  /**
   * The deployment's configured providers, or `undefined` in a test harness.
   * A REQUIRED key: a runner that forgets it lets the kernel serve a model no
   * configured provider can serve (the executor's hard-coded `gemini-flash`).
   */
  configuredProviders: ProviderAvailability | undefined
  /**
   * What `resolveWorkspaceCustomLlm` returned for this turn (`null` = none
   * applies). A REQUIRED key, so a runner cannot silently skip the workspace
   * custom endpoint (CLAUDE.md "Workspace custom LLM must reach every channel
   * turn").
   */
  customLlm: ResolvedWorkspaceCustomLlm | null
}

export type TurnLoopResult = {
  /** The final-text selection, before sanitization. */
  selection: TurnOutputSelection
  /** The sanitized final text for a final-only sink; null otherwise or when empty. */
  finalText: string | null
  aborted: boolean
}

const finalizedOutputs = new WeakMap<TurnLoopResult, { output: FinalizedOutputSelection; signal: AbortSignal }>()
/** Actual kernel result only. Metadata is not a terminal intent or publication grant. */
export function finalizedTurnOutput(result: TurnLoopResult): FinalizedOutputSelection | null {
  const bound = finalizedOutputs.get(result)
  return bound && !bound.signal.aborted ? structuredClone(bound.output) : null
}

export type AssistantTurnLoopInput = {
  sessionId: string
  policy: Pick<SessionPolicy, 'admission'>
  sink: TurnSink
  abortController: AbortController
  model: TurnModel
  /** The assembled loop, minus what the kernel owns (model, liveness, abort). */
  loop: Omit<QueryLoopOptions, 'provider' | 'model' | 'stallIdleMs' | 'dispatchOutput' | 'observeUsage'>
  /** Throws `TurnRefusal('budget_blocked')` (or anything) to stop before the loop. */
  budget?: () => Promise<void>
  /** Output collector format for the final-only selection. */
  outputFormat?: TurnOutputFormat
  /** The stall window; defaults to `DEFAULT_STALL_IDLE_MS`. Derived, never an env knob. */
  stallIdleMs?: number
}

/** The served model: the custom endpoint as resolved, else a servable registry model. */
export function servedTurnModel(model: TurnModel): string {
  if (model.customLlm || !model.configuredProviders) return model.model
  return ensureServableModel(model.model, model.configuredProviders)
}

type OpenAssistantTurnParams = Pick<AssistantTurnLoopInput, 'sessionId' | 'policy' | 'abortController'> & {
  waitForSlot?: (sessionId: string, opts?:{signal?:AbortSignal}) => Promise<boolean>
  resumeRecovery?: { workspaceId: string; approvalId: string; options?: ResumeSlotWaitOptions }
  assistantId?: string
  startedAt?: Date
  /** Notification after an actual atomic stale takeover; never a claim decision. */
  onReclaimed?: (outcome:RecoveredTurn) => void
  /** The adapter's request ledger; the first owner it opens adopts its identity. */
  sqlScope?: TurnSqlScope
}
/** Durable completion state of the owner's reply publication (plan section 3.3). */
export type TurnCompletionState = Readonly<{
  /** One completion identity per owner, bound to its session and lease token.
   * The shared-web buffered root's operation id, which SQL persists with the
   * terminal fact; otherwise minted by the owner and persisted by the 8277
   * completion header when the reply publication carries its lane and input. */
  operationId: string
  durable: boolean
  state: 'unpublished' | 'committed' | 'refused' | 'uncertain'
  publishedReply: boolean
}>
/** The owner's closed set of SQL accounting frame ids (turn-kernel.md
 * "Per-turn SQL accounting phases"). Ids are fixed so fingerprints compare
 * across turns; nesting records where a nested effect ran. */
export const TURN_SQL_FRAMES = ['admission', 'lease_heartbeat', 'preparation', 'provider_loop', 'model_input',
  'output_admission', 'tool_effect', 'publication', 'follow_up', 'settlement'] as const
export type TurnSqlFrameId = typeof TURN_SQL_FRAMES[number]
type TurnSqlFrame = <T>(frameId: TurnSqlFrameId, fn: () => T) => T
/** Enter a frame only while recording is enabled; otherwise run `fn` directly. */
function turnSqlFrame(turnId: string): TurnSqlFrame {
  return (frameId, fn) => turnSqlRecordingEnabled() ? withTurnFrame({ turnId, frameId }, fn) : fn()
}
/** The adapter's own frame around the owner (request parsing, session lookup,
 * authored input, classification, delivery). Not an owner phase. */
export const TURN_SQL_ADAPTER_FRAME = 'adapter'
/** One request's SQL ledger identity, minted before the owner exists so the
 * adapter's work and the owner's phases share one ledger. Data, never authority. */
export type TurnSqlScope = Readonly<{ sqlTurnId: string; run<T>(fn: () => T): T }>
const consumedSqlScopes = new WeakSet<TurnSqlScope>()
export function openTurnSqlScope(): TurnSqlScope {
  const sqlTurnId = randomUUID()
  return Object.freeze({ sqlTurnId,
    run: <T>(fn: () => T): T => turnSqlRecordingEnabled() ? withTurnFrame({ turnId: sqlTurnId, frameId: TURN_SQL_ADAPTER_FRAME }, fn) : fn() })
}

/** Values only the original owner's `prepareRun` supplies to its run. */
const PREPARED_RUN_KEYS = ['systemPrompt', 'runtimeSystemContext', 'messages', 'tools', 'maxTokens', 'inputTokenLimit', 'takeDiscoveredContext', 'initialToolLoader', 'initialPreparationTools'] as const

/** The turn attempted only owner-bound history and capability preparation. */
export class PreActionConversationHistoryUnavailableError extends Error {
  constructor(cause: ConversationHistoryUnavailableError | ContextVerificationUnavailableError) {
    super('Conversation history could not be verified before action execution.', { cause })
    this.name = 'PreActionConversationHistoryUnavailableError'
  }
}
type PreparedRunKey = typeof PREPARED_RUN_KEYS[number]
type KernelLoop = AssistantTurnLoopInput['loop']
/** A prepared run's loop: the owner supplies tools, prompt, messages, runtime
 * context and model limits. `routineCalendarRead.calendarTools` names bound
 * candidates; the owner substitutes their adopted snapshots. */
export type PreparedOwnedLoop = Omit<KernelLoop, PreparedRunKey> & { [K in PreparedRunKey]?: never }
export type OwnedLoopParams = Omit<AssistantTurnLoopInput, 'sessionId' | 'policy' | 'abortController' | 'model' | 'loop'> & {
  /** Every lane, durable resume included, runs only its owner's prepared run. */
  loop: PreparedOwnedLoop
}
/** What an adapter may observe of its private prepared run. Data only; no
 * authority, no adopted tool Map and nothing `run` would accept back. */
export type PreparedTurnRunView = Readonly<{
  /** Existing reply-grounding seed material (web/channel ordering preserved). */
  grounding: PreparedTurnRun['grounding']
  /** True only when the adopted tool derives unchanged from exactly this bound candidate. */
  adoptsTool(name: string, candidate: Tool): boolean
  /** Analytics-only copy of the adopted provider messages, without source bindings. */
  messageSnapshot(): Message[]
}>

function adoptedRoutine(routine: QueryLoopOptions['routineCalendarRead'], prepared: PreparedTurnRun) {
  if (!routine) return undefined
  return { ...routine, calendarTools: new Map([...routine.calendarTools].map(([name, candidate]) => {
    if (!prepared.adoptsTool(name, candidate)) throw Object.assign(new Error('The routine calendar tool is not the adopted original.'), { reason: 'authority_changed' as const, retrySafe: false })
    return [name, prepared.tools.get(name)!] as const
  })) }
}

/** The existing kernel owns the complete lease lifetime, including recovery.
 * The token identifies writes; it never proves permission to perform them. */
class AssistantTurnOwner {
  private readonly terminal
  private readonly stopHeartbeat: () => void
  private closing: Promise<boolean> | undefined
  private closed = false
  private ran = false
  private finalizingReply = false
  private finalizationBegun = false
  private publishedReply = false
  private savedClosingReply?: SessionMessage
  private bufferedPublicationBound=false
  private publicationOperationId: string = randomUUID()
  private publicationState: TurnCompletionState['state'] = 'unpublished'
  private replyPublicationStarted = false
  private completionRecorded = false
  private sinkKind: TurnSinkKind | undefined
  private lastResult: TurnLoopResult | undefined
  private outputCollector: TurnOutputCollector | undefined
  private readonly results=new WeakSet<TurnLoopResult>()
  private modelPreparation: ReturnType<typeof captureTurnModelPreparation> | undefined
  private modelPreparations: Promise<unknown>[] = []
  private preparedMainModel: PreparedTurnModel | undefined
  private mainPreparationStarted = false
  private backgroundPreparationStarted = false
  private preparedBackgroundModel: PreparedBackgroundModel | undefined
  private recoveryContext: ToolContext | undefined
  private originalLoopInput: (() => Promise<void>) | undefined
  private originalReplyRetention: NativeReplyRetention | undefined
  private recoveryMessage: Promise<ComposeRecoveryMessageResult | null> | undefined
  private recoveryPreparationReceipts = new Set<string>()
  private potentialToolEffect = false
  private pendingToolEffects = 0
  private interactiveToolDispatchClosed = false
  get toolEffectMayHaveExecuted(): boolean { return this.potentialToolEffect || this.pendingToolEffects > 0 }
  bindModelPreparation(invocation: TurnModelInvocation, services: TurnModelServices): void {
    if (this.modelPreparation || this.ran || this.closed) throw new Error('Model preparation must bind once before running.')
    const execution = invocation.execution
    this.disposeSessionTurnAuthority = bindSessionTurnAuthority(execution.security.authority,
      { sessionId: this.params.sessionId, assistantId: execution.assistant.id, token: this.token },
      invocation.toolProfile === 'web' ? { execution, canRefresh: () => !this.didRelease && !this.closed && !this.runDrained
        && !this.params.abortController.signal.aborted && !this.interactiveToolDispatchClosed && !this.toolEffectMayHaveExecuted } : undefined)
    const recovery = this.params.resumeRecovery
    this.retainedPreparationAccumulator = invocation.scopeAccumulator
    if (recovery && invocation.toolProfile === 'resume' && execution.identity.kind === 'system'
      && execution.identity.purpose === 'session_resume' && execution.identity.jobId === recovery.approvalId
      && execution.security.access.workspaceId === recovery.workspaceId
      && execution.lifecycle.sessionId === this.params.sessionId && execution.assistant.id === this.params.assistantId) {
      bindVerifiedResumeEvidence(execution, this.token, async () => {
        const signal = this.params.abortController.signal
        signal.throwIfAborted()
        const lease = await findSessionTurnLeaseState(this.params.sessionId)
        if (this.didRelease || lease?.status !== 'running' || lease.turnLeaseToken !== this.token) throw new TurnLeaseLostError()
        signal.throwIfAborted()
      })
    }

    this.modelPreparation = captureTurnModelPreparation(invocation, services,
      { sessionId: this.params.sessionId, assistantId: this.params.assistantId, signal: this.params.abortController.signal,
        notePotentialEffect: () => {
          if (this.interactiveToolDispatchClosed) throw new Error('The interactive turn no longer accepts tool effects.')
          this.potentialToolEffect = true
        },
        effect: (operation, mayMutate) => {
          if (this.didRelease || this.closed && (!this.ran || this.runDrained)) return Promise.reject(new Error('The original turn is closed.'))
          if (mayMutate && this.interactiveToolDispatchClosed) return Promise.reject(new Error('The interactive turn no longer accepts tool effects.'))
          if (mayMutate) this.pendingToolEffects++
          const effect = this.frame('tool_effect', () => Promise.resolve().then(operation)).finally(() => {
            if (mayMutate) this.pendingToolEffects--
          })
          this.modelPreparations.push(effect)
          return effect
        } })
    // A callee composes its roster before binding; the profile must match the lane.
    if (this.capabilityProfile && this.capabilityProfile !== this.modelPreparation.lane) throw capabilityProfileChanged()
    // The turn's admission closure, bound to this invocation's lease and
    // disposed with the turn (turn-kernel.md "Per-turn admission closure").
    this.admissionClosure = openTurnAdmissionClosure(invocation.execution)
    this.preBindCapabilities()
  }
  private admissionClosure: TurnAdmissionClosure | undefined
  private disposeSessionTurnAuthority:(()=>void)|undefined
  /** What the turn's admission closure proved and shared; data, never authority. */
  admissionClosureStats(): AdmissionClosureStats | undefined { return this.admissionClosure?.stats() }
  private capabilityProfile: TurnCapabilityProfile | undefined
  private capabilityTools: Map<string, Tool> | null = null
  /** The turn's capability roster under the original owner (M3 catalog port).
   * Today it delegates unchanged to the entrypoint's existing composition. */
  prepareCapabilities(request: TurnCapabilityRequest): Promise<TurnCapabilityResult> {
    if (this.capabilityProfile || this.preparationLocked || this.closed) throw new Error('Capability preparation is unavailable or already started.')
    if (this.modelPreparation && this.modelPreparation.lane !== request.profile) throw capabilityProfileChanged()
    this.capabilityProfile = request.profile
    const { tools, compose } = captureCapabilityComposition(request)
    const prepared = this.frame('preparation', () => Promise.resolve().then(compose)).then(result => {
      this.capabilityTools = tools
      this.preBindCapabilities()
      return result
    })
    this.modelPreparations.push(prepared)
    return prepared
  }
  /** Opportunistic: `prepareRun` reuses these original-invocation wrappers. A
   * Stop or authority change here leaves binding (and refusal) to `prepareRun`. */
  private preBindCapabilities(): void {
    if (!this.modelPreparation || !this.capabilityTools || this.params.abortController.signal.aborted) return
    try { this.modelPreparation.tools(this.capabilityTools) } catch { /* prepareRun refuses */ }
  }
  /** Bind tools created after preparation (a later activation) through the
   * same captured invocation and tool scope; allowed while the owner is open. */
  activateAndBind(candidates: ReadonlyMap<string, Tool>): Map<string, Tool> {
    if (!this.modelPreparation || this.closed) throw new Error('Activation binding requires the open original turn.')
    return this.modelPreparation.tools(candidates)
  }
  prepareBackgroundModel(request: { model?: string; configuredDefault?: boolean }) {
    if (!this.modelPreparation || this.backgroundPreparationStarted || this.closed) throw new Error('Background model preparation is unavailable or already started.')
    this.backgroundPreparationStarted = true
    const preparation = this.modelPreparation, original = { ...request }
    const prepared = this.frame('preparation', () => Promise.resolve().then(() => preparation.background(original)).then(background => {
      this.preparedBackgroundModel = background
      return background
    }))
    this.modelPreparations.push(prepared)
    return prepared
  }
  prepareMainModel(request: TurnMainModelRequest): Promise<PreparedTurnModel> {
    if (!this.modelPreparation || this.mainPreparationStarted || this.ran || this.closed) throw new Error('Main model preparation is unavailable or already started.')
    this.mainPreparationStarted = true
    const preparation = this.modelPreparation, original = structuredClone(request)
    const prepared = this.frame('preparation', () => Promise.resolve().then(() => preparation.main(original)).then(value => {
      if (!value.refusal && value.imageRoute !== 'refuse') this.preparedMainModel = value
      return value
    }))
    this.modelPreparations.push(prepared)
    return prepared
  }
  /** The selection used by the suspended call, including a discovered Research route. */
  checkpointModelSelection() {
    const model = this.preparedMainModel
    if (!model) throw new Error('A checkpoint requires a prepared main model.')
    if (isPersonalPlan(model.model)) throw new Error('Personal subscription turns cannot be resumed.')
    return { selectedTier: model.logicalTier, selectedCustomModel: model.customLlm?.selector,
      selectedLegacyByo: model.usedLegacyByoKey }
  }
  prepareTools(candidates: ReadonlyMap<string, Tool>): Map<string, Tool> {
    if (!this.modelPreparation || this.ran && !this.discovering || this.closed) throw new Error('Tool preparation requires the original prepared turn.')
    return this.modelPreparation.tools(candidates)
  }
  private retainedPreparationAccumulator: ContextScopeAccumulator | undefined
  private historyPreparationStarted = false
  /** The main-turn history read under the original invocation: once per owner,
   * before run preparation. Returns one captured admitted history frame (data,
   * never a permission); the reader's own admitted query decides visibility. */
  prepareHistory(request: TurnHistoryRequest): Promise<CapturedTurnHistory> {
    const preparation = this.modelPreparation
    if (!preparation || this.historyPreparationStarted || this.preparationLocked || this.closed) {
      throw new Error('History preparation is unavailable or already started.')
    }
    preparation.assertHistoryAuthority(request.native)
    // History may confirm the original binding, never replace it. Lanes without
    // history retain the accumulator adopted with their model invocation.
    const accumulator = request.native?.accumulator ?? request.evidence
    if (accumulator && this.retainedPreparationAccumulator && accumulator !== this.retainedPreparationAccumulator) {
      throw new Error('History must retain the original turn accumulator.')
    }
    this.retainedPreparationAccumulator ??= accumulator
    this.historyPreparationStarted = true
    const read = captureTurnHistory(preparation.sessionId, request), native = request.native
    const prepared = this.frame('preparation', () => Promise.resolve().then(read).then(history => {
      // A replaced authority or a Stop during the read refuses its result.
      preparation.assertHistoryAuthority(native)
      return history
    }))
    this.modelPreparations.push(prepared)
    return prepared
  }
  private discovering = false
  private get preparationLocked(): boolean {
    return (this.runPreparationStarted || this.ran) && !this.discovering
  }
  private takeDiscoveredContext: QueryLoopOptions['takeDiscoveredContext']
  private initialPreparationTools?: Set<Tool>
  private initialToolLoader?: Tool
  private runPreparationStarted = false
  private preparedRun: PreparedTurnRun | undefined
  /** Final assembly under the original invocation and prepared main model. The
   * input is captured synchronously; admission, Brief and placement follow.
   * The adopted run stays private and is consumed only by `run`. */
  prepareRun(input: TurnRunPreparationInput): Promise<PreparedTurnRunView> {
    if (!this.modelPreparation || this.runPreparationStarted || this.ran || this.closed) throw new Error('Run preparation is unavailable or already started.')
    const model = this.preparedMainModel
    if (!model) throw new Error('The original main model has not been prepared.')
    this.runPreparationStarted = true
    const preparation = this.modelPreparation
    const discover = input.contextDiscovery
    const loadAvailableTools = input.loadAvailableTools === true
    if ((loadAvailableTools || input.loadToolRoster) && (!discover || (preparation.lane !== 'web' && preparation.lane !== 'channel'))) throw capabilityProfileChanged()
    const capabilityDiscovery = input.capabilityDiscovery
    if (capabilityDiscovery && (!discover || preparation.lane !== 'channel')) throw capabilityProfileChanged()
    const telegramHistory = input.telegramHistory && {
      ...input.telegramHistory,
      window: {...input.telegramHistory.window},
      source: input.telegramHistory.source.kind === 'native'
        ? {...input.telegramHistory.source, authority: {...input.telegramHistory.source.authority}}
        : {...input.telegramHistory.source},
    }
    const mailbox = input.initialMailboxCapabilities
    const knowledge = input.initialKnowledgeCapabilities
    const chatArchive = input.initialChatArchiveReads
    const workspaceArchive = input.initialWorkspaceChatArchiveReads
    if (workspaceArchive && (!discover || preparation.lane !== 'channel' || chatArchive)) throw capabilityProfileChanged()
    if (mailbox && !discover) throw new Error('Initial mailbox reads require an attended context-discovery frame.')
    if (knowledge && !discover) throw new Error('Initial Knowledge reads require an attended context-discovery frame.')
    if (telegramHistory && (!discover || preparation.lane !== 'channel')) throw new Error('Recent channel text requires attended channel context discovery.')
    if (input.recentConversation && (!discover || telegramHistory)) {
      throw new Error('Recent conversation requires one history reader for the attended session.')
    }
    let recentConversation = input.recentConversation
    let initial = input
    const deferredReadNames: string[] = []
    let referencedRun: PreparedTurnRun | undefined
    let preparationTools: Tool[] = []
    let initialToolLoader: Tool | undefined
    if (discover) {
      if (input.messages.length !== 1 || input.messages[0]?.role !== 'user') {
        throw new Error('The initial context-discovery frame requires one current user message.')
      }
      const lane = preparation.lane
      if (lane !== 'web' && lane !== 'channel' && lane !== 'public') {
        throw new Error('Context discovery requires an attended turn with an owner-managed tool roster.')
      }
      let ready: DiscoveredQueryContext | undefined
      let continuationModel: PreparedTurnModel | undefined
      let loading: Promise<void> | undefined
      // A cursor only addresses a page issued by this turn. In-flight reads
      // share one promise and the existing turn/tool budget bounds the chain.
      const recentPages = telegramHistory && new Map<string | undefined, { window: TelegramTextWindow; result?: ReturnType<typeof readRecentChannelText>; nextCursor?: string }>([
        [undefined, { window: telegramHistory.window }],
      ])
      const recentSelections: RecentChannelTextWitness[] = []
      let continuedRecentText = false
      let failure: { error: unknown; optional?: { need: 'referenced_material' | 'missing_tool'; evidence: string } } | undefined
      if (telegramHistory?.source.kind === 'native') {
        preparation.assertHistoryAuthority(telegramHistory.source.authority)
        if (telegramHistory.source.authority.accumulator !== this.retainedPreparationAccumulator) {
          throw new Error('Recent channel text must retain the original turn accumulator.')
        }
      }
      if (telegramHistory?.source.kind === 'stored' && telegramHistory.source.sessionId !== this.params.sessionId) {
        throw new Error('Recent channel text must retain the original turn session.')
      }
      const paged = telegramHistory && telegramHistory.source.kind !== 'unavailable'
      const permitsOptionalHistory = telegramHistory?.source.kind === 'native' && !input.conversationReference && !preparation.projectBound
      const pastAttachmentUnavailable = telegramHistory?.retainedAttachmentBytes === 'unavailable'
      const currentPdfDeferred = pastAttachmentUnavailable && hasDeferredPdfAttachment(input.messages, model)
      const currentMediaSupplied = pastAttachmentUnavailable && input.messages.some(message =>
        Array.isArray(message.content) && message.content.some(block => block.type === 'image'))
      const attachmentLimit = pastAttachmentUnavailable
        ? [TELEGRAM_PAST_ATTACHMENT_UNAVAILABLE,
          'Use conversation_text for any retained descriptions.',
          !currentPdfDeferred && currentMediaSupplied ? 'Use the attachment already supplied with the current message directly.' : '',
        ].filter(Boolean).join(' ')
        : 'Choose attachment for a needed file or media.'
      const attachmentGuidance = currentPdfDeferred ? `${attachmentLimit} With need attachment, use attachmentSource: current for the PDF in this message and attachmentSource: previous for an earlier file.` : attachmentLimit
      const discoveryInput = telegramHistory ? telegramHistoryInput(
        paged && recentPages ? cursor => recentPages.has(cursor) : undefined, currentPdfDeferred) : z.object({}).strict(
          `${CONVERSATION_CONTEXT_TOOL} accepts no arguments. Retry ${CONVERSATION_CONTEXT_TOOL} with {}.`)
      this.takeDiscoveredContext = ({ failedDuringPreparationOnly, failedHistoryAfterReads }) => {
        const error = failure?.error
        if (failure?.optional && failedHistoryAfterReads && !this.toolEffectMayHaveExecuted
          && failure.optional.evidence === JSON.stringify(this.retainedPreparationAccumulator?.evidence)) {
          const admitted = this.preparedRun!
          const tools = new Map<string, Tool>()
          this.interactiveToolDispatchClosed = true
          this.preparedRun = { ...admitted, tools, adoptsTool: () => false }
          console.info('[turn-owner] optional initial history capture interrupted', { sessionId: this.params.sessionId, ...deliveryFailureAnalytics(error) })
          return { provider: model.provider, model: servedTurnModel(model), systemPrompt: admitted.systemPrompt,
            runtimeSystemContext: [admitted.runtimeSystemContext,
              'The optional history lookup was interrupted. Answer from the available messages and completed read results. If the missing material matters, ask for the specific detail needed. No write ran in this turn.'].filter(Boolean).join('\n\n'),
            messages: admitted.messages, tools, answerAfterHistoryInterruption: true }
        }
        if (lane === 'channel' && failedDuringPreparationOnly && !this.toolEffectMayHaveExecuted && (error instanceof ConversationHistoryUnavailableError
          || isContextVerificationReadFailure(error) && error.verificationPhase === 'conversation_history_capture')) {
          throw new PreActionConversationHistoryUnavailableError(error)
        }
        if (failure) throw failure.error
        const next = ready
        if (next && continuationModel) {
          const previous = this.preparedMainModel!
          // A newly selected route can fall back to a different payer later,
          // even if its current model label and key source still match.
          if (this.usageSnapshot && continuationModel !== previous) {
            this.spendBoundaries.push({ spend: this.usageSnapshot, keySource: this.observedKey ?? previous.providerKeySource, nextTier: continuationModel.logicalTier })
            this.observedKey = undefined
          }
          this.preparedMainModel = continuationModel
        }
        ready = undefined
        return next
      }
      const readPage = async (cursor: string | undefined, signal: AbortSignal) => {
        const page = recentPages?.get(cursor)
        if (!telegramHistory || !recentPages || !page) throw new Error('The conversation context cursor is unavailable.')
        const continued = cursor !== undefined
        continuedRecentText ||= continued
        page.result ??= this.frame('preparation', async () => {
          const startedAt = performance.now()
          const selection = await readRecentChannelText(telegramHistory.source, page.window, signal, continued)
            .finally(() => telegramHistory.onReadTiming?.(performance.now() - startedAt))
          signal.throwIfAborted()
          if (selection.available) {
            recentSelections.push(selection.witness)
            if (recentSelections.length === 1) telegramHistory.bindSelection({
              async isCurrent() {
                // A progress write can check while a later page is acquired.
                // Recheck the expanded set together if a page arrives mid-read.
                for (;;) {
                  const witnesses = [...recentSelections]
                  const checkContinuation = continuedRecentText
                  if (!await recentChannelTextSelectionsCurrent(telegramHistory.source, witnesses, checkContinuation)) return false
                  if (witnesses.length === recentSelections.length && checkContinuation === continuedRecentText) return true
                }
              },
            })
            if (selection.nextBeforeSequence !== undefined) {
              page.nextCursor = randomUUID()
              recentPages.set(page.nextCursor, { window: {
                beforeSequence: selection.nextBeforeSequence, includeUnaddressedDialogue: page.window.includeUnaddressedDialogue,
              } })
            }
          }
          return selection
        })
        const selection = await page.result
        signal.throwIfAborted()
        return { selection, nextCursor: page.nextCursor }
      }
      if (paged && telegramHistory.window.beforeSequence > 1) {
        recentConversation = () => readAutomaticChannelDialogue<string | undefined>(undefined, async cursor => {
          // A recorded group can have stronger speaker/lease requirements for
          // continuation. Keep its admitted first page when that grant is absent.
          if (cursor !== undefined && !continuedRecentText && telegramHistory.source.kind === 'native'
            && telegramHistory.source.groupCredential
            && !await recentChannelTextSelectionsCurrent(telegramHistory.source, recentSelections, true)) {
            return { selection: { available: false, quote: undefined } }
          }
          return readPage(cursor, this.params.abortController.signal)
        })
      }
      const loadToolRoster = preparation.projectBound ? undefined : input.loadToolRoster
      let loadedTools: Promise<void> | undefined
      let connectorLoadUnavailable = false
      let searchConnectors: ReturnType<typeof prepareConnectorSearch>
      let quotePending = input.conversationReference === 'message'
      const loadTools = loadToolRoster && (async (context: ToolContext, query?: string) => {
        const signal = context.abortSignal
        signal.throwIfAborted()
        preparation.assertLoopContext(context)
        if (context.scopeAccumulator !== this.retainedPreparationAccumulator) throw new AuthorityChangedError()
        // A full frame requested in the same tool batch wins in either order.
        loadedTools ??= loading ?? this.frame('preparation', async () => {
          this.discovering = true
          try {
            const current = this.preparedRun!
            const roster = await loadToolRoster()
            connectorLoadUnavailable = Boolean(roster.catalogIncomplete && !roster.search)
            const admittedTools = filterToolsByCapabilities(new Map(roster.tools), roster.activeCapabilities)
            signal.throwIfAborted()
            preparation.assertLoopContext(context)
            const run = await preparation.captureRun({
              systemPrompt: current.systemPrompt, messages: current.messages,
              candidateTools: admittedTools,
              trustedContributions: [{ name: 'runtime', content: current.runtimeSystemContext },
                ...(roster.guidance ? [{ name: 'tools', content: roster.guidance }] : [])],
            }, model, this.retainedPreparationAccumulator)()
            signal.throwIfAborted()
            preparation.assertLoopContext(context)
            const readers = preparation.captureWorkerReaders(admittedTools)
            const tools = new Map([...current.tools].filter(([name]) => name !== 'loadAvailableTools' && !roster.tools.has(name)))
            for (const [name, tool] of run.tools) tools.set(name, tool)
            const search = roster.search
            if (search && search === roster.tools.get('mcp_search')) {
              const bound = preparation.tools(new Map([['mcp_search', search]])).get('mcp_search')!
              if (run.adoptsTool('mcp_search', bound)) searchConnectors = prepareConnectorSearch(run.tools.get('mcp_search'), tools,
                roster.activeCapabilities)
            }
            referencedRun = undefined
            this.preparedRun = { ...run, tools }
            ready = { provider: model.provider, model: servedTurnModel(model), systemPrompt: run.systemPrompt,
              runtimeSystemContext: run.runtimeSystemContext, messages: run.messages, tools, keepDiscovery: true,
              context: { requestTools: readers, activeCapabilities: new Set(roster.activeCapabilities) } }
          } catch (error) {
            failure = { error }
            throw error
          } finally { this.discovering = false }
        })
        await loadedTools
        signal.throwIfAborted()
        if (connectorLoadUnavailable && !loading) return { data: CONNECTOR_PREPARATION_UNAVAILABLE, meta: { recoveryPreparationOnly: true } }
        if (query && !loading) {
          if (!searchConnectors) return { data: 'No authorized connector search is available in this chat.', meta: { recoveryPreparationOnly: true } }
          preparation.assertLoopContext(context)
          let result
          try { result = await searchConnectors(query, context) }
          catch (error) { failure = { error }; throw error }
          signal.throwIfAborted()
          await preparation.assertCurrent()
          preparation.assertLoopContext(context)
          return result
        }
        return { data: 'Connected tools are loaded. Search for the operation and use its returned invocation route.'
          + (telegramHistory ? ' If a required Brian tool is still missing after searching, request missing_tool again for its additional context.' : ''),
          meta: { recoveryPreparationOnly: true } }
      })
      const discoveryTool: Tool = {
        name: CONVERSATION_CONTEXT_TOOL,
        description: telegramHistory
          ? `Read retained conversation text and the available quoted message, or prepare specific additional material required for the task.${pastAttachmentUnavailable ? ` ${attachmentGuidance}` : ''}${paged ? ` ${CONTINUE_TELEGRAM_TEXT}` : ''} Use available lookup tools for public links in the returned text.`
          : 'Load permitted conversation history, referenced material, and native tools that need additional context. Call with {} (no arguments) when the request depends on earlier work.',
        inputSchema: discoveryInput,
        isReadOnly: true, isConcurrencySafe: false, requiresConfirmation: false,
        timeoutMs: NO_TOOL_TIMEOUT,
        execute: async (input, toolContext) => {
          const signal = toolContext.abortSignal
          signal.throwIfAborted()
          if (loadTools && !loading && !loadedTools && !quotePending && input.kind === 'expand' && input.need === 'missing_tool') return loadTools(toolContext)
          if (pastAttachmentUnavailable && input.kind === 'expand' && input.need === 'attachment' && input.attachmentSource !== 'current') {
            return { data: { status: 'unavailable', reason: 'attachment_not_retained', detail: attachmentLimit } }
          }
          if (telegramHistory && recentPages && input.kind === 'text') {
            const assertBound = () => {
              preparation.assertLoopContext(toolContext)
              if (toolContext.scopeAccumulator !== this.retainedPreparationAccumulator) throw new AuthorityChangedError(false)
            }
            assertBound()
            const { selection, nextCursor } = await readPage(input.cursor, signal)
            assertBound()
            const quote = selection.quote ? { quote: selection.quote } : undefined
            if (!selection.available) return { data: { messages: [], ...quote, scope: 'Retained conversation history is unavailable in this chat.' } }
            if (selection.verifiedReference) quotePending = false
            if (selection.verifiedReference && referencedRun && !loading) {
              const run = referencedRun
              referencedRun = undefined
              this.preparedRun = run
              ready = { provider: model.provider, model: servedTurnModel(model), systemPrompt: run.systemPrompt,
                runtimeSystemContext: run.runtimeSystemContext, messages: run.messages, tools: new Map(run.tools),
                keepDiscovery: true }
            }
            return {
              data: {
                scope: nextCursor
                  ? `Retained conversation text excerpts. ${CONTINUE_TELEGRAM_TEXT}`
                  : 'Retained conversation text excerpts. No earlier retained window remains. If an earlier reference is still unresolved, explain the limitation or ask a focused clarification.',
                ...(nextCursor ? { nextCursor } : {}),
                messages: selection.messages.map(({ role, text }) => ({ role, text })),
                ...structuredClone(quote),
              },
              scopeEvidence: { sources: structuredClone(selection.sources) },
            }
          }
          const optionalNeed = permitsOptionalHistory && input.kind === 'expand' && (input.need === 'referenced_material' || input.need === 'missing_tool')
            ? input.need : undefined
          const accumulator = this.retainedPreparationAccumulator
          const originalEvidence = optionalNeed && accumulator ? JSON.stringify(accumulator.evidence) : undefined
          loading ??= this.frame('preparation', async () => {
            this.discovering = true
            try {
              const discovered = await discover(signal)
              signal.throwIfAborted()
              const frame = pastAttachmentUnavailable ? {
                ...discovered, trustedContributions: [...discovered.trustedContributions ?? [],
                  { name: 'attachment_retention', content: TELEGRAM_PAST_ATTACHMENT_UNAVAILABLE }],
              } : discovered
              // Snapshot the adapter's messages, scoped tools and prompt now, before
              // a model promotion can yield to another task.
              const assemble = preparation.captureRun(frame, model, this.retainedPreparationAccumulator)
              const readers = frame.context?.requestTools && preparation.captureWorkerReaders(frame.context.requestTools)
              if (frame.mainModel && isPersonalPlan(model.model)) throw new Error('Personal subscription turns cannot switch models.')
              const nextModel = frame.mainModel ? await preparation.main(structuredClone(frame.mainModel)) : model
              if (nextModel.refusal || nextModel.imageRoute === 'refuse') throw new Error('The discovered turn model is unavailable.')
              const run = await assemble()
              signal.throwIfAborted()
              preparation.assertLoopContext(toolContext)
              const context = frame.context
              const previousWorker = toolContext.workerRuntime
              const inheritsWorkspaceRoute = !previousWorker || (previousWorker.provider === (model.customLlm?.primary?.provider ?? model.customLlm?.provider)
                && previousWorker.model === model.customLlm?.selector)
              // A spawned worker inherits the promoted workspace selection. An
              // Auto continuation clears its old pin and restores worker defaults.
              let workerRuntime = previousWorker
              if (frame.mainModel && inheritsWorkspaceRoute) {
                workerRuntime = primaryWorkerRuntime(nextModel.customLlm)
              }
              ready = {
                provider: nextModel.provider, model: servedTurnModel(nextModel), systemPrompt: run.systemPrompt,
                runtimeSystemContext: run.runtimeSystemContext, messages: run.messages, tools: new Map(run.tools),
                maxTokens: nextModel.maxTokens, inputTokenLimit: nextModel.inputTokenLimit,
                maxTurns: frame.maxTurns, maxToolCalls: frame.maxToolCalls, suppressIntermediateText: frame.suppressIntermediateText,
                workerDrainPrompt: frame.workerDrainPrompt, planNudgeCap: frame.planNudgeCap, groundingGate: frame.groundingGate,
                toolSelection: frame.toolSelection, routineCalendarRead: adoptedRoutine(frame.routineCalendarRead, run),
                context: {
                  ...(readers ? { requestTools: readers } : {}),
                  ...(context?.activeCapabilities ? { activeCapabilities: new Set(context.activeCapabilities) } : {}),
                  ...(context?.preferredChannel !== undefined ? { preferredChannel: context.preferredChannel } : {}),
                  ...(context?.workflowProposalReceipt ? { workflowProposalReceipt: context.workflowProposalReceipt } : {}),
                  ...(context?.researchMode !== undefined ? { researchMode: context.researchMode } : {}),
                  workerRuntime: context?.workerRuntime ?? workerRuntime,
                },
              }
              this.preparedRun = run
              continuationModel = nextModel
            } catch (error) {
              failure = { error }
              if (optionalNeed && error instanceof InitialHistoryCaptureInterruptedError && isContextVerificationReadFailure(error)
                && !this.historyPreparationStarted && !this.toolEffectMayHaveExecuted && accumulator && toolContext.scopeAccumulator === accumulator
                && originalEvidence !== undefined && originalEvidence === JSON.stringify(accumulator.evidence)) {
                failure = { error, optional: { need: optionalNeed, evidence: originalEvidence } }
                return
              }
              throw error
            } finally { this.discovering = false }
          })
          await loading
          signal.throwIfAborted()
          if (failure?.optional) {
            try {
              await preparation.assertCurrent()
              preparation.assertLoopContext(toolContext)
            } catch (error) {
              failure = { error }
              throw error
            }
            return { data: { status: 'unavailable', reason: 'history_capture_interrupted', need: failure.optional.need },
              isError: true, meta: { recoveryPreparationOnly: true } }
          }
          return { data: 'The permitted conversation context and available tools are ready.', meta: { recoveryPreparationOnly: true } }
        },
      }
      const capabilityTool = capabilityDiscovery && captureCapabilityDiscovery(async context => {
        preparation.assertLoopContext(context)
        if (context.scopeAccumulator !== this.retainedPreparationAccumulator) throw new AuthorityChangedError()
        return capabilityDiscovery()
      }, preparation.assertCurrent, preparation.tools, () => {
        if (searchConnectors) return 'search'
        const loader = this.initialToolLoader
        if (loader && this.preparedRun?.tools.get(loader.name) === loader) return loadTools ? 'query' : 'empty'
      })
      if (loadAvailableTools || (loadTools && telegramHistory && !input.conversationReference)) {
        initialToolLoader = { ...discoveryTool, name: 'loadAvailableTools', inputSchema: loadTools
          ? z.object({ query: z.string().trim().min(1).max(500).optional().describe('Service, operation and account keywords, or an exact tool name.') }).strict()
          : z.object({}).strict('loadAvailableTools accepts no arguments. Retry loadAvailableTools with {}.'),
          ...(loadTools ? { execute: ({ query }, context) => loadTools(context, query) } : {}),
          description: loadTools
            ? 'For a requested action or data read in a connected service, search by operation and account. Returns parameter schemas and invocation routes and loads the permitted tools. Match the requested account to its listed route. If the intended account is ambiguous, ask which one to use.'
            : 'Call with {} (no arguments) to load permitted tools. Then search them for the operation and its invocation route.' }
      }
      preparationTools = [discoveryTool, ...(initialToolLoader ? [initialToolLoader] : []), ...(capabilityTool ? [capabilityTool] : [])]
      const ownerTools = [...preparationTools,
        ...(chatArchive && !input.conversationReference && lane === 'channel' ? captureInitialChatArchiveTools(input.candidateTools, preparation.assertCurrent, chatArchive) : []),
        ...(mailbox ? captureInitialMailboxTools(lane, mailbox, preparation.assertCurrent) : []),
        ...(knowledge && lane !== 'public' ? [captureInitialKnowledgeSearch(lane, knowledge, preparation.assertCurrent)] : [])]
      const ownerNames = new Set(ownerTools.map(tool => tool.name))
      const tools = new Map([[discoveryTool.name, discoveryTool]])
      if (input.conversationReference !== 'context') {
        for (const read of initialCurrentTurnTools(input.candidateTools)) {
          if (ownerNames.has(read.name)) continue
          tools.set(read.name, read)
          if (input.conversationReference === 'message') deferredReadNames.push(read.name)
        }
      }
      for (const tool of ownerTools) tools.set(tool.name, tool)
      const browserDiscoveryHint = !input.conversationReference && input.candidateTools.has('browserNavigate')
        ? `For a page that needs live interaction (forms, filters, checking availability through a search form), call ${CONVERSATION_CONTEXT_TOOL}${telegramHistory ? ' with need missing_tool and name the interaction required in target' : ' first'} to check for permitted browser tools. A static URL read cannot do those actions, even if the user gave the link.`
        : ''
      const referenceHint = input.conversationReference === 'message' && telegramHistory
        ? `This message replies to a retained message. Call ${CONVERSATION_CONTEXT_TOOL} with need conversation_text to resolve the quote. Use available lookup tools for public links in the quoted text.`
        : input.conversationReference === 'context'
          ? `This message has a conversation reference that needs separate context. Call ${CONVERSATION_CONTEXT_TOOL}${telegramHistory ? ' with need referenced_material and identify the reference in target' : ' with {}'} before answering.`
          : ''
      initial = { ...input, candidateTools: tools,
        trustedContributions: [...input.trustedContributions ?? [], { name: 'context_discovery',
          content: [
            `For a self-contained request, answer using the current message and any available tools. You can use tool results in subsequent calls. Call ${CONVERSATION_CONTEXT_TOOL}${telegramHistory ? '' : ' with {}'} when the messages already supplied do not resolve a reference or you need more conversation history, referenced material or a native tool.`,
            telegramHistory ? TELEGRAM_CONTEXT_NEEDS : '',
            telegramHistory ? attachmentGuidance : '',
            paged ? CONTINUE_TELEGRAM_TEXT : '',
            referenceHint,
            browserDiscoveryHint,
            initialToolLoader ? `For a requested action or data read in a connected service, if offered, use ${initialToolLoader.name}${loadTools ? ' with the operation and account in query' : ' with {}'}. Earlier dialogue may identify the source. Once loaded, follow the returned invocation route or use mcp_search if available.` : '',
            capabilityTool ? `When the user asks whether you can see, read, or search a source, explain any explicit audience limit that applies to that request. Otherwise check this chat's access with ${capabilityTool.name} using the source and requested operation, unless the operation is already available to use. Your initial tool list is partial. Describe the access you verified. Read the source itself when the user asks for its contents.` : '',
          ].filter(Boolean).join(' ') }] }
    }
    const assemble = preparation.captureRun(initial, model, this.retainedPreparationAccumulator, Boolean(discover),
      workspaceArchive && !input.conversationReference ? () => initialWorkspaceChatArchiveTools(workspaceArchive) : undefined, recentConversation)
    const prepared = this.frame('preparation', () => Promise.resolve().then(assemble).then((run): PreparedTurnRunView => {
      if (discover) this.initialPreparationTools = new Set(preparationTools.flatMap(tool => run.tools.get(tool.name) ?? []))
      if (initialToolLoader) this.initialToolLoader = run.tools.get(initialToolLoader.name)
      if (deferredReadNames.length) {
        referencedRun = run
        const tools = new Map(run.tools)
        for (const name of deferredReadNames) tools.delete(name)
        this.preparedRun = { ...run, tools, adoptsTool: (name, candidate) => tools.has(name) && run.adoptsTool(name, candidate) }
      } else this.preparedRun = run
      const current = () => this.preparedRun!
      return Object.freeze({ get grounding() { return current().grounding },
        adoptsTool: (name: string, candidate: Tool) => current().adoptsTool(name, candidate),
        messageSnapshot: () => structuredClone(current().messages) })
    }))
    this.modelPreparations.push(prepared)
    return prepared
  }
  private readonly spendBoundaries: PriorTurnSpend[] = []
  private observedKey?: 'platform' | 'user'
  private observeSpend(snapshot: QueryUsageSnapshot) {
    const model = this.preparedMainModel
    if (model?.profileFallback?.serving) {
      const key = model.providerKeySource
      if (this.usageSnapshot && this.observedKey && (this.observedKey !== key || this.usageSnapshot.model !== snapshot.model)) {
        this.spendBoundaries.push({ spend: this.usageSnapshot, keySource: this.observedKey, nextTier: model.logicalTier })
      }
      this.observedKey = key
    }
    this.usageSnapshot = structuredClone(snapshot)
  }
  private billing: ReturnType<typeof captureTurnUsageBilling> | undefined
  private usageSettlement: Promise<TurnUsageSettlement> | undefined
  private running: Promise<TurnLoopResult> | undefined
  private runDrained = false
  private producerOutcome: 'completed' | 'failed' | undefined
  registerUsageBilling(registration: TurnUsageBilling): void {
    if (this.billing || this.ran || this.closed) throw new Error('Turn billing must be registered once before running.')
    // Main selection binds once. Read only that original producer's live key
    // fact at settlement; route/store/registration mutations cannot redirect it.
    this.billing = captureTurnUsageBilling(registration, () => this.observedKey ?? this.preparedMainModel?.providerKeySource)
  }
  settleUsage(): Promise<TurnUsageSettlement> {
    if ((this.ran && !this.runDrained && this.producerOutcome !== 'completed') || (!this.ran && !this.closed)) {
      return Promise.reject(new Error('Turn usage is not terminal yet.'))
    }
    return this.usageSettlement ??= Promise.resolve().then(() => this.billing?.(this.usage, this.spendBoundaries) ?? { status: this.usage ? 'not_configured' as const : 'no_usage' as const })
  }
  private usageSnapshot:QueryUsageSnapshot|null=null
  get usage():QueryUsageSnapshot|null{return this.usageSnapshot?structuredClone(this.usageSnapshot):null}
  private textComplete = false
  private didRelease = false
  private endReason: TurnEndReason | undefined
  private input: TurnInboxHandle | undefined
  private readonly frame: TurnSqlFrame
  constructor(private readonly params: OpenAssistantTurnParams, readonly token: string,readonly turnId:string|null,
    /** Opaque SQL-accounting ledger identity; not the lease token and never a permission. */
    readonly sqlTurnId: string = randomUUID()) {
    this.frame = turnSqlFrame(sqlTurnId)
    this.terminal=createTerminalPublicationOwner(token,params.abortController.signal)
    const stop = () => params.abortController.abort(new TurnStoppedError())
    const lost = () => params.abortController.abort(new TurnLeaseLostError())
    registerTurnAbort(params.sessionId, token, stop)
    // Timers keep the frame they were created in: every tick is liveness work.
    this.stopHeartbeat = this.frame('lease_heartbeat', () => startLeaseHeartbeat({ sessionId: params.sessionId, token,
      onLost: lost, onCancelRequested: stop }))
  }
  /** Immutable per-turn SQL ledger snapshot (recording on only); data, never authority. */
  sqlLedger(): TurnSqlLedger | undefined { return readTurnSqlLedger(this.sqlTurnId) }
  get released(): boolean { return this.didRelease }
  get completionReason():TurnEndReason|undefined{return this.endReason}
  get abortKind():'stop'|'lease_lost'|'abort'|null{
    return this.terminal.isStopped() ? 'stop' : turnAbortKind(this.params.abortController.signal)
  }
  openInput(): Pick<TurnInboxHandle, 'port'> {
    if (this.closed) throw new Error('This turn has already closed.')
    this.input ??= registerTurnInbox(this.params.sessionId, { assistantId: this.params.assistantId })
    return { port: this.input.port }
  }
  async run(params: OwnedLoopParams): Promise<TurnLoopResult> {
    if (this.closed || this.ran) throw new Error('This turn has already run or closed.')
    if ('model' in params) throw new Error('The original owner supplies the prepared main model.')
    const model = this.preparedMainModel
    if (!model || !this.modelPreparation) throw new Error('The original main model has not been prepared.')
    const supplied: PreparedOwnedLoop = params.loop, prepared = this.preparedRun
    if (!this.runPreparationStarted) throw new Error('The original run has not been prepared.')
    if (!prepared) throw new Error('The original run preparation has not finished.')
    if (PREPARED_RUN_KEYS.some(key => key in supplied)) throw new Error('The original owner supplies the prepared run.')
    this.modelPreparation.assertLoopContext(supplied.context)
    const take = this.takeDiscoveredContext
    const takeDiscoveredContext: QueryLoopOptions['takeDiscoveredContext'] = take && (proof => {
      const next = take(proof)
      if (!next || next.keepDiscovery || next.answerAfterHistoryInterruption) return next
      next.routineCalendarRead ??= adoptedRoutine(supplied.routineCalendarRead, this.preparedRun!)
      next.toolSelection ??= supplied.toolSelection
      return next
    })
    const routine = !take ? adoptedRoutine(supplied.routineCalendarRead, prepared) : undefined
    const loop: KernelLoop = { ...supplied, routineCalendarRead: routine, toolSelection: take ? undefined : supplied.toolSelection, takeDiscoveredContext, initialPreparationTools: this.initialPreparationTools, initialToolLoader: this.initialToolLoader, systemPrompt: prepared.systemPrompt, runtimeSystemContext: prepared.runtimeSystemContext,
      messages: inheritScopeSources([...prepared.messages], prepared.messages), tools: new Map(prepared.tools),
      ...(prepared.maxTokens !== undefined ? { maxTokens: prepared.maxTokens } : {}),
      ...(prepared.inputTokenLimit !== undefined ? { inputTokenLimit: prepared.inputTokenLimit } : {}) }
    this.ran = true
    this.sinkKind = params.sink.kind
    this.recoveryContext = { ...supplied.context }
    const collector = createTurnOutputCollector({ format: params.outputFormat })
    this.outputCollector = collector
    // Install the drain promise before a synchronous budget/host hook can finish.
    const interactiveSink = params.sink.kind === 'adapter' || params.sink.kind === 'sse'
    const observeInteractiveEvent = (event: QueryEvent) => {
      if (event.type === 'tool_result' && event.metaByToolUseId) {
        for (const [id, meta] of Object.entries(event.metaByToolUseId)) {
          if (meta.recoveryPreparationOnly === true) this.recoveryPreparationReceipts.add(id)
        }
      }
    }
    this.running = Promise.resolve().then(() => runAssistantTurnLoop(collector, { ...params,
      model: { provider: model.provider, model: model.model, configuredProviders: model.configuredProviders, customLlm: model.customLlm },
      loop, sessionId: this.params.sessionId,
      policy: this.params.policy, abortController: this.params.abortController },
      result => { this.results.add(result); this.lastResult = result }, snapshot => this.observeSpend(snapshot),
      outcome => {
        this.producerOutcome = outcome
        if (outcome === 'failed' && interactiveSink) this.interactiveToolDispatchClosed = true
      }, this.frame, interactiveSink ? observeInteractiveEvent : undefined,
      (admission, retain) => { this.originalLoopInput = admission; this.originalReplyRetention = retain?.(this.token) }))
      .catch(error => {
        this.producerOutcome = 'failed'
        if (interactiveSink) this.interactiveToolDispatchClosed = true
        throw error
      }).finally(() => { this.runDrained = true })
    return this.running
  }

  /** Reconcile the original approval after claim and before replaying its outcome. */
  async hasCommittedResumePublication(): Promise<boolean> {
    const recovery = this.params.resumeRecovery
    if (!recovery || this.closed || this.ran) throw new Error('Resume recovery requires its original turn owner before execution.')
    const signal = this.params.abortController.signal
    signal.throwIfAborted()
    const completed = await this.frame('admission', () => committedTurnCompletion({
      workspaceId: recovery.workspaceId,
      sessionId: this.params.sessionId,
      input: { kind: 'approval', ref: recovery.approvalId },
    }))
    signal.throwIfAborted()
    return completed !== null
  }

  /** A presentation view of this owner's admitted events, never a delivery grant. */
  selectedOutput(format?: TurnOutputFormat): TurnOutputSelection {
    const selection = this.outputCollector?.select(format)
    return selection ? structuredClone(selection) : { kind: 'empty', reason: 'no_model_output' }
  }

  /** Original-loop continuation only. A new turn receives its own initial proof. */
  async admitOriginalLoopInput(): Promise<void> {
    this.params.abortController.signal.throwIfAborted()
    if (this.closed || !this.originalLoopInput) throw new AuthorityChangedError()
    await this.originalLoopInput()
  }

  /** One interactive synthesis, from this turn's already paired tool results. */
  recoverInteractiveReply(request: {
    reason: 'failed' | 'empty'
    pendingAssistantTurns: readonly RecoveryPendingTurn[]
    userText: string
    channelType: string
    authorizeDestination: () => Promise<void>
    permissionContext?: TurnDeliveryAdmission
    recordUsage: (result: ComposeRecoveryMessageResult) => Promise<void>
  }): Promise<ComposeRecoveryMessageResult | null> {
    const { reason, pendingAssistantTurns, userText, channelType, authorizeDestination, permissionContext, recordUsage } = request
    const signal = this.params.abortController.signal
    const model = this.preparedBackgroundModel, modelId = model?.model, context = this.recoveryContext
    if (isPersonalPlan(this.preparedMainModel?.model)) return Promise.resolve(null)
    if (this.closed || this.abortKind || this.recoveryMessage || !model || !modelId || !context
      || (this.sinkKind !== 'sse' && this.sinkKind !== 'adapter')) return Promise.resolve(null)
    if (reason === 'empty') {
      const selection = this.selectedOutput()
      if (selection.kind !== 'empty' || selection.reason !== 'tools_only') return Promise.resolve(null)
    }
    const assertDestination = async () => {
      signal.throwIfAborted()
      if (permissionContext) {
        if (this.sinkKind !== 'sse') throw new AuthorityChangedError()
        assertTurnDeliveryAdmissionCurrent(permissionContext, context)
        await this.admitOriginalLoopInput()
      } else {
        await authorizeDestination()
        await assertInitialReadEvidenceCurrent(context.executionContext)
      }
      signal.throwIfAborted()
    }
    this.recoveryMessage = this.frame('follow_up', () => composeRecoveryMessage({
      provider: model.provider, model: modelId, pendingAssistantTurns, userText, channelType, signal,
      maxTokens: model.maxTokens, inputTokenLimit: model.inputTokenLimit,
      toolEffectMayHaveExecuted: this.toolEffectMayHaveExecuted,
      preparationReceipts: this.recoveryPreparationReceipts,
      beforeDispatch: () => this.frame('model_input', async () => {
        signal.throwIfAborted()
        if (!permissionContext) await admitModelSourceEvidence(context, 'context')
        await assertDestination()
      }),
    }).then(async recovered => {
      if (!recovered) return null
      await recordUsage(recovered)
      if (permissionContext) {
        signal.throwIfAborted()
        await permissionContext.authorizeBufferedDelivery(context)
        await this.admitOriginalLoopInput()
      } else await assertDestination()
      return recovered
    }))
    return this.recoveryMessage
  }

  /** Presentation is distinct from durable publication. */
  announceTextCompletion(announce: () => void): void {
    if (this.textComplete) return
    this.textComplete = true
    announce()
  }
  beginFinalization(result: TurnLoopResult, providerFailed: boolean): boolean {
    this.finalizationBegun = true
    this.finalizingReply = result.selection.kind === 'text' && !result.aborted && !providerFailed && this.producerOutcome !== 'failed'
    const actual=finalizedOutputs.get(result)
    this.terminal.finalize(this.finalizingReply&&this.results.has(result)&&actual&&actual.signal===this.params.abortController.signal&&!actual.signal.aborted?actual.output:null)
    return this.finalizingReply && !this.params.abortController.signal.aborted
  }
  bindBufferedPublication(root:BufferedWebPublication,authority:SessionContextAuthority):void {
    if (this.replyPublicationStarted) throw new Error('The buffered root must bind before reply publication.')
    this.terminal.bindRoot(root,authority.execution)
    this.bufferedPublicationBound=true
    this.publicationOperationId = root.operationId
  }
  hasCommittedTerminalReply():boolean{return this.terminal.isCommitted()}
  /** The owner's one publication path for every lane (turn-kernel.md "Reply
   * publication"). The owner pins its lease token (or the stopped token for a
   * stopped streaming buffer), binds the terminal fact and records completion
   * state; the adapter supplies rows, its write and its authority bracket.
   * `afterCommit` runs the adapter's saved events and delivery policy. Admitted
   * native original replies do not renew permissions here; other lanes retain
   * their live policy. A reply counts as published only after it returns. */
  async publish(request: TurnPublicationRequest & {
    /** Index of the reply row in `rows`; default the last assistant row, `null` none. */
    replyRowIndex?: number | null
    afterCommit?: (rows: SessionMessage[]) => Promise<void>
  }): Promise<SessionMessage[]> {
    if (this.didRelease || this.closed) throw new Error('The original turn is closed.')
    if (request.disposition === 'reply') {
      if (this.replyPublicationStarted) throw new Error('This turn has already published its reply.')
      this.replyPublicationStarted = true
      if (!this.finalizationBegun && this.lastResult) this.beginFinalization(this.lastResult, false)
    }
    const signal = this.params.abortController.signal
    // A final-only or persisted-only sink delivered nothing; a stopped buffer is
    // never published for it. A streaming sink finalizes under the stopped token.
    if (signal.aborted && this.sinkKind && this.sinkKind !== 'sse') signal.throwIfAborted()
    // Keep interrupted transcript rows and receipts without certifying a completed reply.
    const publication = this.producerOutcome === 'failed' ? { ...request, completion: undefined } : request
    const write = async () => {
      const admittedReply = request.native && 'derivation' in request.write ? this.originalReplyRetention : undefined
      // Already-admitted native replies retain the original proof and lineage.
      // Other lanes still acquire current retention authority independently.
      if (!admittedReply) await assertInitialReadEvidenceCurrent(this.recoveryContext?.executionContext)
      return writeTurnPublication({ sessionId: this.params.sessionId, token: this.token, stopped: signal.aborted,
        operationId: this.publicationOperationId, admittedReply,
        bindTerminal: (root, authority, values, ordinals) => this.terminal.bind(root, authority.execution, values, ordinals) }, publication)
    }
    const inPublication = () => { const frame = currentTurnFrame(); return frame?.turnId === this.sqlTurnId && frame.frameId === 'publication' }
    let rows: SessionMessage[]
    try {
      rows = await (inPublication() ? write() : this.frame('publication', write))
    } catch (error) {
      if (request.disposition === 'reply') {
        this.publicationState = (error as { operationMayHaveExecuted?: unknown })?.operationMayHaveExecuted === true ? 'uncertain' : 'refused'
      }
      throw error
    }
    if (request.disposition === 'closing') {
      // A closing row cannot certify the primary publication. Remember its
      // identity only for the route's confirmation of delivered synthesis.
      const row = rows.length === 1 ? rows[0] : undefined
      const content = row?.content as ContentBlock[] | undefined
      this.savedClosingReply = row?.role === 'assistant' && Array.isArray(content) && content.length === 1
        && content[0].type === 'text' && content[0].text.trim() ? row : undefined
      return rows
    }
    this.publicationState = 'committed'
    // The 8277 header committed with these rows: the identity is now durable.
    if (publication.completion && rows.length) this.completionRecorded = true
    if (rows.length && request.afterCommit) {
      if (request.measure) await request.measure('publication_after_commit_delivery', () => request.afterCommit!(rows))
      else await request.afterCommit(rows)
    }
    if (!this.bufferedPublicationBound) {
      let index = request.replyRowIndex
      if (index === undefined) { index = null; for (let i = request.rows.length - 1; i >= 0; i--) if (request.rows[i]!.role === 'assistant') { index = i; break } }
      const content = index === null ? null : rows[index]?.content as ContentBlock[] | undefined
      this.publishedReply = !!content && this.finalizingReply && !content.some(block => block.type === 'tool_use')
        && content.some(block => block.type === 'text' && block.text.trim().length > 0)
    }
    return rows
  }
  /** Completion identity and state of the reply publication; data, never authority. */
  get completion(): TurnCompletionState {
    return Object.freeze({ operationId: this.publicationOperationId, durable: this.bufferedPublicationBound || this.completionRecorded,
      state: this.publicationState, publishedReply: this.isPublishedReply() })
  }
  isPublishedReply(): boolean { return (this.bufferedPublicationBound?this.terminal.isCommitted():this.publishedReply) && !this.params.abortController.signal.aborted }
  notice(error: unknown, deliveredSynthesis?: SessionMessage): { code: string; message: string } | null {
    if (!isAuthorityChangedError(error) || error.operationMayHaveExecuted !== false || this.params.abortController.signal.aborted) return null
    if (!this.isPublishedReply() && (!deliveredSynthesis || deliveredSynthesis !== this.savedClosingReply)) return null
    return { code: 'post_reply_authority_changed',
      message: 'Your reply was saved. Some follow-up processing stopped because access changed. Your next message will use the current permissions.' }
  }
  /** Source-proof reads also lock rows; follow-up starts only after commit. */
  async afterReplyPublication<T>(publish: () => Promise<void>, followUp: () => Promise<T>): Promise<T> {
    await publish()
    return this.frame('follow_up', followUp)
  }
  private disposeAdmissionClosure(): void {
    const closure = this.admissionClosure
    if (!closure) return
    this.admissionClosure = undefined
    const stats = closure.stats()
    closure.dispose()
    if (stats.proofs || stats.sharedProofs || stats.discoveries) console.info('[turn-owner] admission closure', { sessionId: this.params.sessionId, ...stats })
  }
  finish(reason: TurnEndReason = 'completed'): Promise<boolean> {
    if (this.closing) return this.closing
    if (this.didRelease) return this.settleUsage().then(() => true)
    this.closed = true
    this.endReason ??= this.abortKind === 'stop' ? 'stopped_by_user' : reason
    this.closing = this.frame('settlement', async () => {
      try {
        // Configuration preparation belongs to this same operation lifetime.
        await Promise.allSettled(this.modelPreparations)
        // Failure of output/run cannot discard already observed spend.
        await this.running?.catch(() => {})
        await this.recoveryMessage?.catch(() => {})
        this.terminal.close()
        this.input?.close()
        this.input = undefined
        await this.settleUsage()
      } finally {
        closeInitialReadEvidence(this.recoveryContext?.executionContext)
        this.disposeAdmissionClosure()
        this.disposeSessionTurnAuthority?.();this.disposeSessionTurnAuthority=undefined
        this.stopHeartbeat()
        unregisterTurnAbort(this.params.sessionId, this.token)
        // A Stop may arrive while producer cleanup/accounting is awaited.
        // It remains distinct from lease loss and the database classifies final state.
        if (this.abortKind === 'stop') this.endReason = 'stopped_by_user'
        // A failed database release retains exact-token retry ownership.
        this.didRelease = await releaseTurn(this.params.sessionId, this.token, this.endReason!, result => { this.endReason = result.reason })
      }
      return this.didRelease
    }).finally(() => { this.closing = undefined })
    return this.closing
  }
}
export type AssistantTurn = AssistantTurnOwner

export async function openAssistantTurn(params: OpenAssistantTurnParams): Promise<AssistantTurn> {
  const scope = params.sqlScope && !consumedSqlScopes.has(params.sqlScope) ? params.sqlScope : undefined
  const sqlTurnId = scope?.sqlTurnId ?? randomUUID(), frame = turnSqlFrame(sqlTurnId)
  const recovery = params.resumeRecovery
  const resumeRecovery = recovery && { ...recovery, options: { ...recovery.options } }
  const onReclaimed = (recovered: RecoveredTurn) => {
    try { frame('admission', () => params.onReclaimed?.(recovered)) }
    catch (error) { console.error('[turn-owner] stale recovery notification failed:', error) }
  }
  const waitForSlot = resumeRecovery
    ? resumePredecessorSlotWait({ approvalId: resumeRecovery.approvalId, options: resumeRecovery.options, onReclaimed })
    : params.waitForSlot
  const slot = await frame('admission', () => takeTurnLease({ sessionId: params.sessionId, admission: params.policy.admission,
    waitForSlot, idleOnly: !!resumeRecovery, assistantId: params.assistantId, startedAt: params.startedAt, signal: params.abortController.signal }))
  if (!slot.taken) throw new TurnRefusal(slot.code)
  const owner = new AssistantTurnOwner({ ...params, resumeRecovery }, slot.token, slot.turnId ?? null, sqlTurnId)
  if (scope) consumedSqlScopes.add(scope)
  if (slot.reclaimed && slot.recovered) onReclaimed(slot.recovered)
  if(params.abortController.signal.aborted){await owner.finish('failed');params.abortController.signal.throwIfAborted()}
  return owner
}

async function runAssistantTurnLoop(collector: TurnOutputCollector, params: AssistantTurnLoopInput,onResult?:(result:TurnLoopResult)=>void,observeUsage?:(snapshot:QueryUsageSnapshot)=>void,onProducerTerminal?:(outcome: 'completed' | 'failed')=>void,
  frame: TurnSqlFrame = (_id, fn) => fn(), onAdmittedEvent?: (event: QueryEvent) => void,
  onLoopInputAdmission?: (admit: () => Promise<void>, retain?: (token: string) => NativeReplyRetention | undefined) => void): Promise<TurnLoopResult> {
  const original = {
    execution: params.loop.context.executionContext,
    authority: params.loop.context.authority,
    accumulator: params.loop.context.scopeAccumulator,
  }
  const recordOutputTiming=(context:ToolContext,started:number)=>{
    const evidence=JSON.stringify(context.scopeAccumulator?.evidence)
    params.sink.onOutputAuthorityTiming?.(Date.now()-started)
    if(context.executionContext!==original.execution||context.authority!==original.authority
      ||context.scopeAccumulator!==original.accumulator||JSON.stringify(context.scopeAccumulator?.evidence)!==evidence){
      throw Object.assign(new Error('The output timing observer changed authority.'),{reason:'authority_changed' as const,retrySafe:false})
    }
  }
  const permissions = params.sink.permissionContext
  const originalReply = params.sink.originalReply ? {
    sink: params.sink, kind: params.sink.kind, admit: params.sink.admitOutput, send: params.sink.onEvent,
  } : undefined
  const assertPermissionContextBinding = (context: ToolContext) => {
    if (originalReply && (params.sink !== originalReply.sink || params.sink.kind !== originalReply.kind
      || (originalReply.kind !== 'sse' && originalReply.kind !== 'adapter' && originalReply.kind !== 'json') || !originalReply.admit
      || params.sink.admitOutput !== originalReply.admit || params.sink.onEvent !== originalReply.send)) {
      throw new AuthorityChangedError()
    }
    if (permissions) {
      if (params.sink.kind !== 'sse' || params.sink.permissionContext !== permissions
        || params.sink.admitOutput !== (originalReply ? permissions.authorizeBufferedDelivery : permissions.authorizeDelivery)) {
        throw new AuthorityChangedError()
      }
      assertTurnDeliveryAdmissionCurrent(permissions, context)
    }
  }
  const assertSinkOutputAuthority = async (context: ToolContext, eventKind?: QueryEvent['type']): Promise<void> => {
    assertPermissionContextBinding(context)
    const started=Date.now()
    if (!params.sink.admitOutput) {
      await admitModelSourceEvidence(context, params.sink.kind === 'return' || params.sink.kind === 'none' ? 'context' : 'deliver')
      return
    }
    const assertIdentity = () => {
      if (!original.execution || !original.authority || !original.accumulator
        || original.authority !== original.execution.security.authority
        || context.executionContext !== original.execution || context.authority !== original.authority
        || context.scopeAccumulator !== original.accumulator) {
        throw Object.assign(new Error('The sink context authority changed.'), { reason: 'authority_changed' as const, retrySafe: false })
      }
    }
    assertIdentity()
    try {
      if ((params.sink.kind === 'adapter' || params.sink.kind === 'json') && eventKind) await params.sink.admitOutput(context, eventKind)
      else await params.sink.admitOutput(context)
    } finally { recordOutputTiming(context,started) }
    assertIdentity()
    assertPermissionContextBinding(context)
  }
  // Text of the current model round that was admitted AND delivered to the
  // streaming sink. A Stop closes the producer mid-round, so the loop never
  // yields that round's `assistant_turn`; the owner records it at the Stop exit.
  let deliveredRoundText = ''
  let offeredRoundLength = 0
  let roundNumber = 0
  let producerFailed = false
  const result = await frame('provider_loop', async (): Promise<TurnLoopResult> => {
    if (params.budget) await params.budget()
    // Loop and sink failures propagate unchanged: the runner's own error path
    // renders them. The lease is released in `finally` either way.
    const nativeLoop = !!(originalReply && permissions)
    let admitLoopInput: (current: ToolContext) => Promise<void>
    const admitOutput = async (current: ToolContext, admitted?: () => void, eventKind?: QueryEvent['type']) => {
      const execution = current.executionContext, accumulator = current.scopeAccumulator
      if(params.loop.context.admitModelOutput){
        await current.authority?.assertCurrent()
        await params.loop.context.admitModelOutput(current)
      }
      if (current.executionContext !== execution || current.scopeAccumulator !== accumulator) {
        throw Object.assign(new Error('The model context authority changed.'), { reason: 'authority_changed' as const,retrySafe: false })
      }
      if (nativeLoop) {
        await assertSinkOutputAuthority(current, eventKind)
        await admitLoopInput(current)
      } else if (originalReply) {
        // A retained read may enroll new evidence while its check is pending.
        // Obtain both proofs for the same data before fencing physical output.
        for (let attempt = 0; ; attempt++) {
          const checkedEvidence = JSON.stringify(current.scopeAccumulator?.evidence)
          await assertSinkOutputAuthority(current, eventKind)
          await assertOriginalReplyInitialReadsCurrent(current.executionContext)
          if (JSON.stringify(current.scopeAccumulator?.evidence) === checkedEvidence) break
          if (attempt > 0) throw new AuthorityChangedError()
        }
      } else {
        await assertSinkOutputAuthority(current, eventKind)
        await assertInitialReadEvidenceCurrent(current.executionContext)
      }
      admitted?.()
    }
    const admitInput = (current: ToolContext) => frame('model_input', async () => {
        const execution = current.executionContext, accumulator = current.scopeAccumulator
        assertPermissionContextBinding(current)
        if (permissions?.authorizePageModelInput) {
          const at = Date.now()
          const admitted = await permissions.authorizePageModelInput(current)
          if (admitted) {
            recordOutputTiming(current, at)
            assertPermissionContextBinding(current)
            await assertInitialReadEvidenceCurrent(current.executionContext)
            return
          }
        }
        if(params.loop.context.admitModelInput){
          await current.authority?.assertCurrent()
          await params.loop.context.admitModelInput(current)
        }
        if (current.executionContext !== execution || current.scopeAccumulator !== accumulator) {
          throw Object.assign(new Error('The model context authority changed.'), { reason: 'authority_changed' as const,retrySafe: false })
        }
        await admitModelSourceEvidence(current, 'context')
        await assertInitialReadEvidenceCurrent(current.executionContext)
      })
    admitLoopInput = nativeLoop
      ? createLoopInputAdmission(admitInput, assertPermissionContextBinding)
      : admitInput
    const context = { ...params.loop.context,
      abortSignal: params.loop.context.abortSignal
        ? AbortSignal.any([params.loop.context.abortSignal, params.abortController.signal])
        : params.abortController.signal,
      admitModelInput: admitLoopInput, admitModelOutput: admitOutput }
    const deliver = (current: ToolContext, event?: QueryEvent, provenance?: QueryOutputProvenance): Promise<void> => frame('output_admission', async () => {
      if (event?.type === 'error') {
        producerFailed = true
        onProducerTerminal?.('failed')
      }
      if (params.abortController.signal.aborted) return
      const callback = params.sink.admitOutput
      const sink = params.sink.onEvent
      const outputHook = params.loop.context.admitModelOutput
      let evidence: string | undefined
      const checked = { ...current, admitModelOutput: async (value: ToolContext) => {
        const capture = () => { evidence = JSON.stringify(value.scopeAccumulator?.evidence) }
        await admitOutput(value, capture, event?.type)
      } }
      await assertModelOutputAuthority(checked, {
        assertCurrent() {
          assertPermissionContextBinding(current)
          if (originalReply && !nativeLoop) assertOriginalReplyInitialReadsAdmitted(current.executionContext)
          if (current.executionContext !== original.execution || current.authority !== original.authority
            || checked.executionContext !== original.execution || checked.authority !== original.authority
            || checked.scopeAccumulator !== original.accumulator
            || original.execution && original.execution.security.authority !== original.authority
            || current.scopeAccumulator !== original.accumulator || JSON.stringify(current.scopeAccumulator?.evidence) !== evidence
            || params.sink.admitOutput !== callback || params.sink.onEvent !== sink
            || params.loop.context.admitModelOutput !== outputHook) {
            throw Object.assign(new Error('The output context changed during admission.'), { reason: 'authority_changed' as const, retrySafe: false })
          }
        },
        dispatch() {
          if (!event || params.abortController.signal.aborted) return
          collector.observe(event, provenance)
          onAdmittedEvent?.(event)
          if (event.type === 'turn_complete') onProducerTerminal?.('completed')
          if (params.sink.kind === 'sse' && originalReply && event.type === 'text_delta') {
            const { text } = event
            const round = roundNumber, start = offeredRoundLength
            offeredRoundLength += text.length
            return sink?.(event, provenance, () => {
              if (round === roundNumber && start === deliveredRoundText.length && !params.abortController.signal.aborted) {
                deliveredRoundText += text
              }
            })
          }
          return Promise.resolve(sink?.(event, provenance)).then(() => {
            if (params.sink.kind !== 'sse') return
            if (originalReply) {
              // The sink may drain pending text while handling a boundary.
              // Ignore completions from the previous round after it finishes.
              if (!params.abortController.signal.aborted && (event.type === 'assistant_turn'
                || event.type === 'tool_start' || event.type === 'turn_input' || event.type === 'grounding_nudge')) {
                roundNumber++
                offeredRoundLength = 0
                deliveredRoundText = ''
              }
              return
            }
            if (event.type === 'text_delta') deliveredRoundText += event.text
            else if (event.type === 'assistant_turn' || event.type === 'tool_start') deliveredRoundText = ''
            if (event.type === 'turn_complete'
              && !params.abortController.signal.aborted && collector.select().kind === 'text') {
              params.sink.onReplyTextComplete?.()
            }
          })
        },
      })
    })
    try {
      if (nativeLoop) {
        await admitLoopInput(context)
        onLoopInputAdmission?.(() => admitLoopInput(context), token => permissions!.retainAdmittedReply(context, token))
      }
      for await (const _event of queryLoop({
        ...params.loop,
        context,
        observeUsage,
        dispatchOutput: deliver,
        provider: params.model.provider,
        model: servedTurnModel(params.model),
        stallIdleMs: params.stallIdleMs ?? DEFAULT_STALL_IDLE_MS,
      })) {
        throw new Error('A kernel-owned loop must dispatch through its output operation.')
      }
    } catch (error) {
      // A Stop that lands inside an awaited output admission surfaces as that
      // admission's refusal (the admission refuses an aborted lifecycle). It is
      // the same Stop exit, not a failure: the delivered round is still recorded
      // below and publication keeps its structural/lease fences. An effect that may have
      // executed keeps its uncertainty and propagates unchanged.
      const uncertain = (error as { operationMayHaveExecuted?: unknown } | null)?.operationMayHaveExecuted === true
      if (turnAbortKind(params.abortController.signal) !== 'stop' || uncertain) throw error
    }
    const selection = collector.select()
    const finalText = !producerFailed && FINAL_ONLY_SINKS.has(params.sink.kind) && selection.kind === 'text'
      ? sanitizeDeliveryText(selection.text) || null
      : null
    const result: TurnLoopResult = { selection, finalText, aborted: params.abortController.signal.aborted }
    // Stop exit (chat-app.md "Stopping a turn": streamed text is kept): hand the
    // streaming sink the record of the round it already delivered, so its
    // stopped buffer publishes it as the stopped reply. Content-free of anything
    // new: exactly the admitted, delivered text. Not a terminal or success fact.
    if (result.aborted && params.sink.kind === 'sse' && turnAbortKind(params.abortController.signal) === 'stop'
      && deliveredRoundText.trim() && params.sink.onEvent) {
      await params.sink.onEvent({ type: 'assistant_turn', toolResults: [],
        response: { content: [{ type: 'text', text: deliveredRoundText }], stopReason: 'incomplete',
          usage: { inputTokens: 0, outputTokens: 0 }, model: servedTurnModel(params.model) } })
      deliveredRoundText = ''
    }
    if (!result.aborted) {
      await deliver(context)
      const finalized = collector.finalizedSelection()
      if (!params.abortController.signal.aborted && finalized) finalizedOutputs.set(result, { output: finalized, signal: params.abortController.signal })
    }
    return result
  })
  onResult?.(result)
  const afterLoop = params.sink.afterLoop
  if (afterLoop) await frame('publication', () => afterLoop(result))
  return result
}

function capabilityProfileChanged(): Error {
  return Object.assign(new Error('The capability profile does not match the original turn invocation.'), { reason: 'authority_changed' as const, retrySafe: false })
}

/** A usage row's identity columns, from the turn's resolved billing (D2). */
export function turnUsageIdentity(billing: TurnBilling): { userId: string; actorUserId?: string } {
  return billing.actorUserId
    ? { userId: billing.payerUserId, actorUserId: billing.actorUserId }
    : { userId: billing.payerUserId }
}

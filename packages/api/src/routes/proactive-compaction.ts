/**
 * Proactive compaction — shared across all channel routes.
 *
 * Checks whether the conversation history exceeds the token threshold
 * for the user's plan tier + channel class. If so, extracts memories
 * from the about-to-be-compacted portion (safety net), then compacts
 * the conversation down to a summary + recent turns. When the caller
 * passes `profile: 'multi-topic'`, each topic section emitted by the
 * LLM becomes an `episodic_memories` row.
 *
 * Used by: chat.ts (web), channel-pipeline.ts (Telegram BYO, Slack,
 * WhatsApp), telegram.ts (official bot), scheduling/executor.ts (cron,
 * which passes `unconditional: true` to force compaction every run).
 *
 * See docs/architecture/context-engine/compaction.md.
 */

import { MODEL_MAP } from '../model-resolution.js'
import { sanitize as sanitizeAnalytics } from '@use-brian/core/analytics/logger.js'
import { isTopicIdentity } from '@use-brian/core/memory/topic-identity.js'
import {
  needsCompaction,
  compactionThreshold,
  compactConversation,
  extractMemoriesBeforeCompaction,
  createCompactionCircuitBreaker,
  estimateTokens,
} from '@use-brian/agent-runtime/compaction/compact.js'
import { ensureToolResultPairing } from '@use-brian/agent-runtime/engine/tool-pairing.js'
import {
  fitMessagesToBudget,
  resolveInputTokenLimit,
  MODEL_CONTEXT_FIT_RATIO,
  isContextOverflowError,
} from '@use-brian/agent-runtime/providers/context-budget.js'
import {
  ContextScopeAccumulator,
  scopeEvidenceFromRows,
} from '@use-brian/agent-runtime/security/context-scope.js'
import { DerivedScopeError } from '@use-brian/agent-runtime/security/derived-scope.js'
import { executionToolContext } from '@use-brian/agent-runtime/security/execution-context.js'
import {
  boundScopeSources,
  bindScopeSources,
} from '@use-brian/agent-runtime/security/source-evidence.js'
import type { AnalyticsLogger } from '@use-brian/core/analytics/logger.js'
import type { EpisodicStore, EpisodicMemoryRecord } from '@use-brian/core/memory/episodic-types.js'
import type {
  SessionStateStore,
  SessionContextAuthority,
} from '@use-brian/core/memory/session-state-types.js'
import type { MemoryStore } from '@use-brian/core/memory/types.js'
import type { UsageStore } from '@use-brian/agent-runtime/billing/cost-tracker.js'
import type {
  CompactionTier,
  CompactionProfile,
  ChannelClass,
  EpisodeSection,
  CompactionTopicGroup,
} from '@use-brian/agent-runtime/compaction/compact.js'
import type { Message, LLMProvider, TokenUsage } from '@use-brian/agent-runtime/providers/types.js'
import type { ExecutionContext } from '@use-brian/agent-runtime/security/execution-context.js'
import type { CurrentAuthorityBoundary } from '@use-brian/agent-runtime/tools/types.js'
import {
  setCompactSummaryAndBoundary, readCompactSummary, toStampedMessages,
} from '../db/sessions.js'

/**
 * Retention for resolved/cancelled session_state rows. Dropped by
 * `sessionStateStore.purgeResolvedOlderThan()` when proactive compaction
 * runs. 24h keeps a full day's resolved commitments visible to the model
 * (so it knows "you already confirmed earlier today") without letting the
 * block grow unboundedly across idle sessions.
 */
const SESSION_STATE_RESOLVED_TTL_MS = 24 * 60 * 60 * 1000
import type { Session, SessionMessage } from '../db/sessions.js'
import { recordOverheadUsage } from './_overhead-usage.js'
import type { ChatEpisodeIngestor } from '../ingest-port.js'
import { isAuthorityChangedError } from '../context-scope/authority-lease.js'
import { assertInitialReadEvidenceCurrent } from '../turn/initial-read-authority.js'
import { admitModelInput } from '../context-scope/admission.js'
import type {ConversationFrame} from '../db/conversation-store.js'
import {readPrivateTranscript,PRIVATE_TRANSCRIPT_INSTRUCTION} from '../db/private-transcript.js'
import { getApplicationExecutionBinding } from '../application-platform/execution-context.js'

/**
 * Hard cap on the persisted `sessions.compact_summary` text. Acts as a
 * backstop so a runaway summarizer can't grow the prepended system message
 * across turns until it dominates the context window. 8K chars ≈ 2K tokens
 * at the worst (CJK); real summaries today run 1–2K chars. If we blow past
 * this regularly, the summarizer needs tuning, not the cap.
 */
const COMPACT_SUMMARY_MAX_CHARS = 8_000

/**
 * How many compactions an episodic row must survive (neither evicted for
 * zero access nor already promoted) before it graduates to long-term
 * `memories`. Kept deliberately small — the signal is already gated by
 * access_count >= 1 at every survival check, so 3 means "accessed at
 * least once after each of three compactions". Tune down for shorter
 * runways, up for stricter promotion.
 */
const EPISODIC_PROMOTION_THRESHOLD = 3

/**
 * Fraction of the effective compaction threshold that the verbatim recent
 * tail may occupy after compaction. Derived from the trigger rather than an
 * absolute number so the tail scales with the window it sits under: Pro web
 * 9,000 tokens, Standard web 6,300, messaging half of each. It replaced a
 * fixed `KEEP_RECENT = 6` message count on 2026-09-17 — a count is blind to
 * size (six messages can weigh 1k or 30k tokens). Not an env knob: raising
 * it raises every post-compaction turn's input bill linearly.
 */
export const RECENT_TAIL_BUDGET_RATIO = 0.15

/** Token budget for the verbatim tail preserved after compaction. */
export function recentTailBudgetTokens(tier: CompactionTier, channelClass?: ChannelClass): number {
  return Math.round(compactionThreshold(tier, channelClass) * RECENT_TAIL_BUDGET_RATIO)
}

export interface RecentSplitOptions {
  /** Token budget for the verbatim tail. See `recentTailBudgetTokens`. */
  tailBudgetTokens: number
}

/**
 * Find an index that splits the conversation into a "compactable" head and a
 * "recent" tail such that the tail starts with a plain user TEXT message
 * (not a tool_result). Gemini rejects contents that don't start with a user
 * message once the `system` boundary marker is skipped by the provider.
 *
 * The tail is sized by TOKENS: walk back from the end accumulating
 * `estimateTokens` per message (CJK-aware) and anchor at the earliest plain
 * user text message that keeps the tail within `tailBudgetTokens`.
 *
 * Floor: the tail always includes the previous turn pair — the plain user
 * text message before the current one, plus everything after it (that
 * turn's reply, tool rounds included) — even when that exceeds the budget.
 * Follow-up deixis ("that", "the source of your search") points at the last
 * exchange, which is the whole reason the tail exists; a floor the budget
 * could cut would reintroduce the 2026-04-09 web-search regression.
 *
 * Invariant: the **current user turn** (the last plain user text message) is
 * always in `recent`, never in `compactable`. Otherwise the model would have
 * nothing to respond to after compaction replaces the head.
 *
 * Returns the index where the tail begins. Callers should treat this as:
 *   compactable = messages.slice(0, splitIdx)
 *   recent      = messages.slice(splitIdx)
 */
export function findRecentSplit(messages: Message[], options: RecentSplitOptions): number {
  if (messages.length === 0) return 0

  // Locate the current user turn. Split must stay at or before this index.
  let lastUserIdx = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isPlainUserTextMessage(messages[i])) {
      lastUserIdx = i
      break
    }
  }
  if (lastUserIdx < 0) return 0 // no user anchor — degenerate, keep all as recent

  // Floor anchor: the previous plain user text message (previous turn pair).
  let floorIdx = lastUserIdx
  for (let i = lastUserIdx - 1; i >= 0; i--) {
    if (isPlainUserTextMessage(messages[i])) {
      floorIdx = i
      break
    }
  }

  // Budget anchor: earliest plain user text message whose tail fits.
  let budgetIdx = lastUserIdx
  let tailTokens = 0
  for (let i = messages.length - 1; i >= 0; i--) {
    tailTokens += estimateTokens([messages[i]])
    if (tailTokens > options.tailBudgetTokens) break
    if (isPlainUserTextMessage(messages[i])) budgetIdx = i
  }

  const idx = Math.min(budgetIdx, floorIdx)

  // A walk-back that reaches idx=0 leaves `compactable` empty — which the
  // caller's unconditional path used to collapse into a lone boundary
  // message, dropping the current user turn. Snap forward so prior messages
  // flow into `compactable`: to the floor (previous turn pair) when it sits
  // past the head, else to the current turn alone. An empty head means
  // nothing to summarize, so the floor yields only when it IS the head.
  if (idx === 0 && lastUserIdx > 0) {
    return floorIdx > 0 ? floorIdx : lastUserIdx
  }
  return idx
}

function isPlainUserTextMessage(msg: Message): boolean {
  if (msg.role !== 'user') return false
  if (typeof msg.content === 'string') return true
  if (!Array.isArray(msg.content)) return false
  // A plain user turn has at least one text/image block and no tool_result.
  // A turn consisting solely of tool_result blocks is the "user" half of the
  // model's tool-calling round-trip and cannot anchor the tail.
  let hasText = false
  let hasToolResult = false
  for (const block of msg.content) {
    if (block.type === 'tool_result') hasToolResult = true
    else if (block.type === 'text' || block.type === 'image') hasText = true
  }
  return hasText && !hasToolResult
}

export type ProactiveCompactionParams = {
  /**
   * Raw `session_messages` rows loaded from the DB (post-compact-boundary,
   * with real sequence_nums). The function owns stamping and
   * tool-result-pairing internally so the boundary-cursor math can run
   * against a known mapping between paired `Message[]` indices and DB
   * rows.
   */
  sessionMessages: SessionMessage[]
  /** User's timezone for message-stamping. Callers should pass the channel user's tz (falling back to 'UTC'). */
  timezone: string
  /**
   * `sender_user_id` → display name, for multi-participant sessions. Forwarded
   * verbatim to `toStampedMessages`, which labels each human turn so the model
   * can tell teammates apart in a workspace-shared chat. Omitted (the common
   * case) on every single-participant session. Assembly-time only — nothing
   * here is written back to `session_messages`.
   */
  senderNames?: ReadonlyMap<string, string>
  /**
   * Multi-assistant rooms (multiplayer chat T9): `sender_assistant_id` →
   * display name + the assistant RUNNING this turn. Forwarded verbatim to
   * `toStampedMessages`, which labels foreign-assistant turns `[Name]:` so
   * the answering model never mistakes another assistant's words for its
   * own. Omitted everywhere else. Assembly-time only.
   */
  assistantVoices?: {
    names: ReadonlyMap<string, string>
    currentAssistantId: string
  }
  /**
   * Session row, needed for `compactSummary` (prepended in-memory as a
   * system message) and `compactBoundarySequence` (used as the expected
   * value for the optimistic-concurrency guard).
   */
  session: Session
  tier: CompactionTier
  /**
   * Channel class — drives threshold multiplier via needsCompaction()
   * and is logged for analytics. Defaults to 'web' when omitted so
   * callers that haven't been updated still get the legacy behavior.
   */
  channelClass?: ChannelClass
  /**
   * Compaction prompt profile. 'linear' (default) uses the classic
   * 6-section summary. 'multi-topic' clusters the conversation by
   * topic and emits one episodic-memory row per topic.
   */
  profile?: CompactionProfile
  /**
   * When true, skip the `needsCompaction` check and always compact.
   * Used by the cron scheduler which compacts before every run
   * regardless of token count.
   */
  unconditional?: boolean
  provider: LLMProvider
  /** Model selector for both pre-compaction extraction and summarization. */
  model?: string
  /** Declared provider context limit; defaults to the selected model registry limit. */
  inputTokenLimit?: number
  modelTier?: string
  providerKeySource?: 'user' | 'platform'
  systemPrompt: string
  assistantId: string
  /** Channel user — owns memory, sessions, episodic rows. */
  userId: string
  /**
   * Assistant owner — pays for LLM usage. Overhead rows (compaction,
   * extraction) attribute cost against this ID so the owner's budget
   * absorbs the auxiliary calls rather than the (often shadow) channel
   * user. See docs/architecture/channels/channel-user-identity.md
   * → "Billing split".
   */
  ownerId: string
  channelType: string
  memoryStore: MemoryStore
  /**
   * Required when profile === 'multi-topic'. If omitted with a
   * multi-topic profile, episode sections are logged but not
   * persisted — caller is assumed to have opted out of the episodic
   * tier (e.g. cron sessions where only the active summary matters).
   */
  episodicStore?: EpisodicStore
  /**
   * Optional session-state store. When provided, proactive compaction
   * piggy-backs a cheap housekeeping pass that hard-deletes resolved/
   * cancelled `session_state` rows older than
   * `SESSION_STATE_RESOLVED_TTL_MS` (24h). Open rows are never touched.
   */
  sessionStateStore?: SessionStateStore
  analytics?: AnalyticsLogger
  /**
   * Compaction circuit breaker. Opens after consecutive NON-overflow
   * compaction failures (systemic — e.g. provider outage), at which point an
   * over-limit session degrades to a deterministic fit-to-budget trim instead
   * of hammering the summariser. Overflow failures never open it (the budget
   * wrapper handles those). Defaults to a process-wide singleton; tests inject
   * their own so the state is isolated.
   */
  circuitBreaker?: ReturnType<typeof createCompactionCircuitBreaker>
  /**
   * Optional usage store for attributing the summariser + extractor LLM
   * calls as `overhead:compaction` / `overhead:extraction` rows. When
   * omitted, tokens are silently consumed (legacy behaviour). See
   * docs/platform/cost-and-pricing.md → "Overhead accounting".
   */
  usageStore?: UsageStore
  /**
   * Optional ID of the user message that triggered this turn. When set,
   * the recorded overhead rows link back to it via
   * `usage_tracking.user_message_id`, so the admin "cost per user
   * message" view rolls up compaction cost under the same turn.
   */
  userMessageId?: string
  /**
   * Company-brain ingest (WU-3.6 — `ingest.md` §"Pipeline A — chat
   * compaction checkpoint"). When both are set, the just-compacted
   * conversation window is ingested as a `web_chat` Episode and run
   * through Pipeline B, so the brain learns from live chat — not only the
   * connector batch poller. Optional: cron / channel callers without a
   * workspace-scoped assistant pass neither and skip the extraction.
   */
  workspaceId?: string
  chatEpisodeIngestor?: ChatEpisodeIngestor
  /** Immutable session scope copied to the compaction Episode. */
  compartments?: string[]
  projectIds?: string[]
  /**
   * False for conversation-only external guests. Compaction may still replace
   * old turns with a session summary, but it must not extract memories, emit
   * brain Episodes, or persist/promote episodic rows.
   */
  persistLongTermContext?: boolean
  /**
   * False for an audience-isolated turn whose filtered history may be
   * summarized in-memory but must neither trust nor replace the session's
   * durable summary/boundary.
   */
  persistSessionSummary?: boolean
  /** Sticky live turn authority for every derived read/write boundary. */
  authority?: CurrentAuthorityBoundary
  /** The already-resolved R1 actor and complete host-owned model evidence. */
  modelContext?: { execution: ExecutionContext; accumulator: ContextScopeAccumulator }
  /** Complete canonical data, not a dispatch/publication authorization receipt. */
  conversationFrame?: ConversationFrame
  readCompleteRecord?: (authority: SessionContextAuthority) => Promise<SessionMessage[]>
}

export type ProactiveCompactionResult = {
  /** The (possibly compacted) message array to send to the query loop. */
  messages: Message[]
  /** Whether compaction actually ran. */
  compacted: boolean
  /** Persisted episodic rows (empty for linear profile or when store was omitted). */
  episodes: EpisodeSection[]
}

/**
 * Run proactive compaction if the conversation exceeds the tier+channel
 * threshold. Returns the (possibly compacted) message array ready to hand
 * to the query loop. Safe to call unconditionally — returns a
 * summary-prepended pass-through if compaction isn't needed.
 *
 * Invariant after persistence: `sessions.compact_boundary_sequence` is
 * the `sequence_num` of the first NON-compactable (recent) DB row.
 * Together with `sessions.compact_summary` (the plain-text summary
 * replacing everything before that seq) this partitions
 * `session_messages` cleanly and avoids the mid-turn orphan-head race
 * that produced the Gemini 400 "function call turn" bug.
 */
/** Plain text of a session_messages row (`content` is a string or ContentBlock[]). */
function rowText(m: SessionMessage): string {
  const content: unknown = m.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .filter((b: { type?: string }) => b.type === 'text')
      .map((b: { text?: string }) => b.text ?? '')
      .join(' ')
  }
  return ''
}

/**
 * Process-wide compaction circuit breaker. A single shared instance means a
 * systemic summariser outage trips once and degrades every session to the
 * deterministic trim, rather than each session re-discovering the outage.
 * Reset on the first success. Overridable per-call via `params.circuitBreaker`
 * for test isolation.
 */
const defaultCompactionBreaker = createCompactionCircuitBreaker()

export async function runProactiveCompaction(
  params: ProactiveCompactionParams,
): Promise<ProactiveCompactionResult> {
  const {
    sessionMessages: suppliedRows, timezone, senderNames, assistantVoices, session,
    tier, provider, systemPrompt,
    assistantId, userId, ownerId, channelType,
    memoryStore, episodicStore, sessionStateStore, analytics,
    channelClass, profile, unconditional,
    usageStore, userMessageId,
    workspaceId, chatEpisodeIngestor,
  } = params
  let sessionMessages = suppliedRows
  const persistLongTermContext = params.persistLongTermContext !== false
  const persistSessionSummary = params.persistSessionSummary !== false
  const compactionModel = params.model ?? MODEL_MAP.pro
  const usageAttribution = { modelTier: params.modelTier, providerKeySource: params.providerKeySource }
  const binding = params.modelContext
  const execution = binding?.execution, accumulator = binding?.accumulator
  const authority = params.authority, assertCurrent = authority?.assertCurrent, execute = authority?.execute
  const executeWithAuthority = execute?.bind(authority)
  const inputAuthority = execution?.security.authority, assertInputCurrent = inputAuthority?.assertCurrent
  const applicationBinding = execution ? getApplicationExecutionBinding(execution) : undefined
  const modelContext = execution ? {
    ...executionToolContext(execution, { appId: 'Use Brian' }),
    scopeAccumulator: accumulator!,
  } : undefined
  const unavailable = (): never => {
    throw Object.assign(new Error('The model context is unavailable.'), { reason: 'authority_changed', retrySafe: false })
  }
  const assertModelBinding = () => {
    if (params.authority !== authority || authority?.assertCurrent !== assertCurrent || authority?.execute !== execute
      || params.modelContext !== binding) unavailable()
    if (!modelContext) {
      if (binding || sessionMessages.some((row) => boundScopeSources(row).length > 0)) unavailable()
      return
    }
    if (binding!.execution !== execution || binding!.accumulator !== accumulator
      || !(accumulator instanceof ContextScopeAccumulator)
      || execution!.security.authority !== inputAuthority || inputAuthority?.assertCurrent !== assertInputCurrent
      || getApplicationExecutionBinding(execution!) !== applicationBinding) unavailable()
  }
  // Only canonical native callers may assemble already admitted bytes without
  // another full graph proof. No permission result survives this operation.
  const nativeAssembly = !!execution && Object.isFrozen(execution) && Object.isFrozen(execution.security)
    && Object.isFrozen(execution.identity) && Object.isFrozen(execution.security.access)
    && authority === inputAuthority && !applicationBinding
    && execution.identity.kind === 'attended' && execution.identity.principal.kind === 'workspace_member'
    && (execution.identity.principal.authenticationKind === 'native_session' || execution.identity.principal.authenticationKind === 'verified_channel')
    && execution.identity.principal.userId === execution.security.access.userId
    && execution.security.access.userId === userId && execution.assistant.id === assistantId
    && execution.security.access.assistantId === assistantId && execution.lifecycle.sessionId === session.id
    && execution.ownership.kind === 'workspace' && execution.ownership.workspaceId === execution.security.access.workspaceId
    && !execution.surface.systemRead && !execution.surface.clientSelfMemory && !execution.security.access.systemRead
  const assertModelInput = async () => {
    assertModelBinding()
    if (!modelContext) return
    await assertInputCurrent!.call(inputAuthority)
    assertModelBinding()
    await admitModelInput(modelContext)
    await assertInitialReadEvidenceCurrent(execution)
    assertModelBinding()
  }
  const guarded = async <T>(operation: () => Promise<T>): Promise<T> => {
    await assertModelInput()
    try {
      const result = await (executeWithAuthority ? executeWithAuthority(operation) : operation())
      await assertModelInput()
      return result
    } catch (error) {
      if (error instanceof DerivedScopeError) throw Object.assign(error, { reason: 'authority_changed' as const, retrySafe: false })
      throw error
    }
  }

  assertModelBinding()
  await assertCurrent?.call(authority)
  assertModelBinding()
  // Private dialogue is authoritative independently of an old generated
  // summary. Rebuild from its complete transcript without admitting that
  // summary's obsolete source graph, including when the graph is unavailable.
  const recoveredTranscript = persistSessionSummary && binding
    ? params.readCompleteRecord
      ? await params.readCompleteRecord(binding)
      : params.conversationFrame
      ? params.conversationFrame.privateTranscript(binding)
      : await readPrivateTranscript(binding, session.id, 2147483647)
    : null
  const priorSummary = !recoveredTranscript && persistSessionSummary
    ? await readCompactSummary(session.id, binding) : null
  if (recoveredTranscript && recoveredTranscript !== suppliedRows) {
    const merged = new Map(recoveredTranscript.map(row => [row.id, row]))
    for (const row of suppliedRows) merged.set(row.id, row)
    sessionMessages = bindScopeSources([...merged.values()].sort((a,b) => a.sequenceNum-b.sequenceNum),
      [...boundScopeSources(recoveredTranscript), ...boundScopeSources(suppliedRows)])
  }
  assertModelBinding()
  if (priorSummary) sessionMessages = suppliedRows.filter(row => row.sequenceNum >= priorSummary.boundarySequence)
  else if (!recoveredTranscript && persistSessionSummary && binding && session.compactBoundarySequence !== null) {
    throw Object.assign(new DerivedScopeError('scope_source_changed'), { reason: 'authority_changed' as const, retrySafe: false })
  }
  if (modelContext) modelContext.scopeAccumulator.note(scopeEvidenceFromRows(sessionMessages))
  if (!nativeAssembly) await assertModelInput()

  const breaker = params.circuitBreaker ?? defaultCompactionBreaker
  const sessionId = session.id

  // 1. Stamp (strictly 1:1 with sessionMessages — toStampedMessages maps
  // each DB row to one Message). We compute the split on THIS array so
  // the DB-row ↔ in-memory-index mapping stays trivial. Pairing is
  // applied separately, downstream, to each half.
  const stamped = toStampedMessages(sessionMessages, timezone, senderNames, assistantVoices) as Message[]

  // 2. Prepend the existing compact summary as a system message so the
  // model sees prior context on every turn. `findRecentSplit` treats
  // role='system' as a non-anchor, so a prepended system row at index 0
  // never gets chosen as the tail anchor.
  const summaryPrepended = priorSummary !== null
  const stampedWithSummary: Message[] = priorSummary
    ? [bindScopeSources({ role: 'system', content: priorSummary.summary }, boundScopeSources(priorSummary)), ...stamped]
    : stamped

  // 3. Fast path: no compaction needed — return the pass-through with
  // the summary prepended + pairing applied so the caller's queryLoop
  // still sees a well-formed history.
  if (!unconditional && !needsCompaction(stampedWithSummary, tier, channelClass)) {
    const passthrough = summaryPrepended
      ? [stampedWithSummary[0], ...ensureToolResultPairing(stamped)]
      : ensureToolResultPairing(stamped)
    return { messages: passthrough, compacted: false, episodes: [] }
  }
  if (nativeAssembly) await assertModelInput()

  // Compaction IS needed. Set up the deterministic fallback + auto-heal
  // accounting shared by every exit below. The fallback fits history to the
  // model window WITHOUT an LLM call — the anti-wedge guarantee: a turn never
  // receives over-limit history, even when the summariser is unavailable.
  // All turn models are Gemini (Anthropic is the outage-only fallback), so the
  // Gemini frontier window is the hard limit that would 400 the next turn.
  const modelHardLimit = params.inputTokenLimit ?? resolveInputTokenLimit(compactionModel)
  const fitBudget = Math.floor(modelHardLimit * MODEL_CONTEXT_FIT_RATIO)
  const preTokens = estimateTokens(stampedWithSummary)
  const wasOverLimit = preTokens > modelHardLimit
  const emitAutohealIfOverLimit = (healedVia: 'compaction' | 'mechanical_trim', compacted: boolean): void => {
    if (!wasOverLimit) return
    analytics?.logEvent({
      userId, assistantId, sessionId,
      eventName: 'session_autohealed', channelType,
      metadata: {
        pre_tokens: preTokens,
        model_limit: modelHardLimit,
        compacted,
        healed_via: sanitizeAnalytics(healedVia),
      },
    })
  }
  const trimmedFallback = (): ProactiveCompactionResult => ({
    messages: ensureToolResultPairing(fitMessagesToBudget(stampedWithSummary, fitBudget).messages),
    compacted: false,
    episodes: [],
  })

  // Breaker open (compaction failing systemically) → skip the LLM summarise
  // and degrade to the deterministic trim. Never pass through full history.
  if (breaker.isOpen) {
    emitAutohealIfOverLimit('mechanical_trim', false)
    return trimmedFallback()
  }

  try {
    // 4. Split only real DB rows. A prepended summary must not change the
    // current-user anchor, unconditional head snap or sequence-number mapping.
    const firstRecentDbIdx = findRecentSplit(stamped, {
      tailBudgetTokens: recentTailBudgetTokens(tier, channelClass),
    })

    const stampedCompactable = stamped.slice(0, firstRecentDbIdx)
    const stampedRecent = stamped.slice(firstRecentDbIdx)

    // The prior certified summary represents older, no-longer-loaded rows.
    // Preserve its content and evidence without treating it as a DB anchor.
    const compactableForLLM = priorSummary ? [stampedWithSummary[0], ...stampedCompactable] : stampedCompactable

    // Derive membership only from the already admitted, compactable DB rows.
    // Tool results (represented as user messages) continue the annotated turn;
    // a genuine unclassified user turn breaks inheritance.
    const compactedRows = sessionMessages.slice(0, firstRecentDbIdx)
    const topicGroups: CompactionTopicGroup[] | undefined = profile === 'multi-topic'
      && compactedRows.some(row => typeof row.topicLabel === 'string' && isTopicIdentity(row.topicLabel))
      ? [] : undefined
    if (topicGroups) {
      const byKey = new Map<string, CompactionTopicGroup>()
      let currentKey: string | undefined
      compactedRows.forEach((row, index) => {
        // Inspect original admitted blocks: stamping can prepend text to tool results.
        const content = row.content
        const toolContext = Array.isArray(content) && content.length > 0
          && content.every(block => block.type === 'tool_result')
        const userTurn = row.role === 'user' && !toolContext
        if (userTurn) currentKey = typeof row.topicLabel === 'string' && row.topicLabel.trim()
          && row.topicLabel !== '(uncategorized)' ? row.topicLabel : undefined
        if (!currentKey) return
        let group = byKey.get(currentKey)
        if (!group) {
          group = { topicLabel: currentKey, messageIndexes: [], messageSpan: {
            fromSequence: row.sequenceNum, toSequence: row.sequenceNum, turnCount: 0,
          } }
          byKey.set(currentKey, group)
          topicGroups.push(group)
        }
        group.messageIndexes.push(index + (priorSummary ? 1 : 0))
        group.messageSpan.toSequence = row.sequenceNum
        if (userTurn) group.messageSpan.turnCount++
      })
    }

    // Degenerate: nothing new to summarize. Return the pass-through
    // unchanged — no boundary update, no LLM spend.
    if (stampedCompactable.length === 0) {
      const passthrough = summaryPrepended
        ? [stampedWithSummary[0], ...ensureToolResultPairing(stamped)]
        : ensureToolResultPairing(stamped)
      return { messages: passthrough, compacted: false, episodes: [] }
    }

    // 5. Cursor — seq of the first recent DB row, or one past the last
    // row when everything got compacted and nothing is left on the
    // recent side.
    let newCursor: number
    if (firstRecentDbIdx < sessionMessages.length) {
      newCursor = sessionMessages[firstRecentDbIdx].sequenceNum
    } else {
      newCursor = sessionMessages[sessionMessages.length - 1].sequenceNum + 1
    }

    // 7. Pre-compaction memory extraction — safety net for facts not
    // yet saved via saveMemory. Runs regex + cheap LLM pass.
    // Best-effort: extraction failure must not block compaction, except
    // authority loss, which always aborts the turn.
    if (persistLongTermContext && modelContext) {
      let reportedUsage: { model: string | null; usage: TokenUsage | null } | undefined
      try {
        const existingIndex = await guarded(() => memoryStore.getIndex(modelContext.executionContext!.security.access))
        modelContext.scopeAccumulator.note(scopeEvidenceFromRows(existingIndex))
        await assertModelInput()
        const existingSummaries = existingIndex.map((m) => m.summary)
        const extracted = await guarded(async () => {
          const result = await extractMemoriesBeforeCompaction({
          provider,
          model: compactionModel,
          messages: compactableForLLM,
          existingMemories: existingSummaries,
          assertInputAuthority: assertModelInput,
          sourceEvidence: modelContext.scopeAccumulator.evidence.sources,
          })
          reportedUsage = { model: result.model, usage: structuredClone(result.usage) }
          return result
        })
        for (const fact of extracted.facts) {
          // Post-Phase-4 (retire-memory-type): no `type` field on the
          // memory write. The fact's categorical signal (if any) can
          // be moved to tags on a future extractor pass.
          await guarded(() => memoryStore.create({
            assistantId,
            userId,
            summary: fact.summary,
            confidence: fact.confidence,
            source: 'pre-compaction',
            sourceSessionId: sessionId,
            sensitivity: 'internal',
            createdByUserId: userId,
            createdByAssistantId: assistantId,
            workspaceId: modelContext.executionContext!.security.access.workspaceId,
            compartments: modelContext.scopeAccumulator.compartments,
            projectIds: modelContext.scopeAccumulator.projectIds,
            derivation: { producer: 'compaction:extraction', sources: modelContext.scopeAccumulator.evidence.sources ?? [] },
            derivationTarget: { userId, assistantId: modelContext.executionContext!.assistant.kind === 'primary' ? null : assistantId },
          }))
        }
        if (extracted.facts.length > 0) {
          analytics?.logEvent({
            userId, assistantId, sessionId,
            eventName: 'memory_pre_compaction_extracted', channelType,
            metadata: { count: extracted.facts.length },
          })
        }
      } catch (err) {
        if (isAuthorityChangedError(err)) throw err
        console.error('[pre-compaction extraction] Failed:', err)
      } finally {
        if (reportedUsage) await recordOverheadUsage({
          usageStore, userId: ownerId, actorUserId: userId,
          assistantId, sessionId, userMessageId, ...reportedUsage,
          source: 'overhead:extraction', triggerKey: 'pattern_extractor', ...usageAttribution,
        })
      }
    }

    // 8. Summarize. Capture returned spend before the closing authority
    // check; a refusal still withholds every summary/derived-content write.
    let compactResult: Awaited<ReturnType<typeof compactConversation>>
    let reportedCompactionUsage: { model: string; usage: TokenUsage } | undefined
    try {
      compactResult = await guarded(async () => {
        const result = await compactConversation({
          provider, model: compactionModel, messages: compactableForLLM, topicGroups,
          useEpisodicTopicIndex: persistSessionSummary && persistLongTermContext && !!episodicStore,
          systemPrompt: modelContext?.scopeAccumulator.evidence.sources?.some(source => source.resourceKind === 'private_transcript')
            ? systemPrompt + '\n' + PRIVATE_TRANSCRIPT_INSTRUCTION : systemPrompt,
          profile, channelClass, assertInputAuthority: assertModelInput,
        })
        reportedCompactionUsage = { model: result.model, usage: structuredClone(result.usage) }
        return result
      })
    } finally {
      if (reportedCompactionUsage) await recordOverheadUsage({
        usageStore, userId: ownerId, actorUserId: userId,
        assistantId, sessionId, userMessageId, ...reportedCompactionUsage,
        source: 'overhead:compaction', triggerKey: 'compaction_full', ...usageAttribution,
      })
    }

    // Defensive cap: if the summarizer exceeded the budget (unusual for
    // a 4K-token output cap but possible with CJK + multi-topic), hard-
    // truncate and log so the cap firing shows up in Cloud Run.
    const rawSummaryText = extractSummaryText(compactResult.boundaryMessage.content)
    const summaryText = capSummary(rawSummaryText, COMPACT_SUMMARY_MAX_CHARS)
    if (summaryText.length < rawSummaryText.length) {
      console.warn(
        `[compaction] summary cap fired for session ${sessionId}: ${rawSummaryText.length} → ${summaryText.length} chars`,
      )
    }

    // 9. Persist atomically with the concurrency guard. If the guard
    // fails (someone else compacted the same session between our read
    // and write), discard our summary and fall through with the
    // pass-through — the other compaction already trimmed the history.
    const published = persistSessionSummary
      ? await guarded(() => setCompactSummaryAndBoundary(
          sessionId, summaryText, newCursor, priorSummary?.boundarySequence ?? (recoveredTranscript ? session.compactBoundarySequence : null),
          binding ? { authority: binding, derivation: {
            producer: 'compaction:session-summary', sources: boundScopeSources(compactResult.boundaryMessage),
          } } : undefined,
        ))
      : null
    if (persistSessionSummary && !published) {
      console.warn(`[compaction] lost race for session ${sessionId} (cursor moved by concurrent turn)`)
      analytics?.logEvent({
        userId, assistantId, sessionId,
        eventName: 'compaction_lost_race', channelType,
        metadata: {
          expected_cursor: session.compactBoundarySequence ?? -1,
          attempted_cursor: newCursor,
        },
      })
      // Reload the session to pick up the winner's summary; re-prepend
      // and return as pass-through. We skip episodic persistence too
      // since the winner has already done it.
      const winner = await guarded(() => readCompactSummary(sessionId, binding))
      if (!winner) throw Object.assign(new DerivedScopeError('scope_source_changed'), { reason: 'authority_changed' as const, retrySafe: false })
      const winnerTail = stamped.filter((_, index) => sessionMessages[index].sequenceNum >= winner.boundarySequence)
      const pairedAll = ensureToolResultPairing(winnerTail)
      const messagesForFallback: Message[] = [
        bindScopeSources({ role: 'system', content: winner.summary }, boundScopeSources(winner)), ...pairedAll,
      ]
      return { messages: messagesForFallback, compacted: false, episodes: [] }
    }

    // 9b. Company-brain ingest — extract a `web_chat` Episode from the
    // just-compacted window so the brain learns from live chat, not only
    // the connector batch poller (ingest.md §"Pipeline A — chat
    // compaction checkpoint"). This is awaited so the live authority
    // boundary encloses every derived write. Ordinary failures remain
    // best-effort; authority loss always aborts. Only runs for a
    // workspace-scoped assistant.
    if (persistLongTermContext && chatEpisodeIngestor && workspaceId) {
      const compactedRows = sessionMessages.filter((m) => m.sequenceNum < newCursor)
      if (compactedRows.length > 0) {
        const content = compactedRows
          .map(rowText)
          .filter((t) => t.trim().length > 0)
          .join('\n\n')
        if (content.trim().length > 0) {
          try {
            await guarded(() => chatEpisodeIngestor({
            workspaceId,
            userId,
            assistantId,
            sessionId,
            content,
            occurredAt: compactedRows[0]!.createdAt,
            messageIdRange: [
              compactedRows[0]!.id,
              compactedRows[compactedRows.length - 1]!.id,
            ],
            compartments: params.compartments,
            projectIds: params.projectIds,
            llm: {
              provider,
              model: compactionModel,
              modelTier: params.modelTier,
              providerKeySource: params.providerKeySource,
            },
            }))
          } catch (err) {
            if (isAuthorityChangedError(err)) throw err
            console.error('[compaction] chat episode ingest failed:', err)
          }
        }
      }
    }

    // 10. Episodic lifecycle housekeeping — only runs after we claimed
    // the cursor, so at most one turn does this per compaction.
    let housekeepingStats = { promoted: 0, evicted: 0, kept: 0 }
    if (persistLongTermContext && episodicStore) {
      try {
        housekeepingStats = await houseKeepEpisodic({
          episodicStore, memoryStore,
          sessionId, assistantId, userId, contextAuthority: binding,
          authority: {
            assertCurrent: async () => { await params.authority?.assertCurrent(); await assertModelInput() },
            execute: guarded,
          },
        })
      } catch (err) {
        if (isAuthorityChangedError(err)) throw err
        console.error('[compaction] episodic housekeeping failed')
      }
    }

    // 10b. Session-state decay — drop resolved rows older than 24h in the
    // same housekeeping window as episodic. Open rows are load-bearing and
    // never touched here. See docs/architecture/context-engine/session-state.md.
    if (persistLongTermContext && sessionStateStore) {
      try {
        const cutoff = new Date(Date.now() - SESSION_STATE_RESOLVED_TTL_MS)
        const purged = await guarded(() => sessionStateStore.purgeResolvedOlderThan(sessionId, cutoff, binding))
        if (purged > 0) {
          analytics?.logEvent({
            userId, assistantId, sessionId,
            eventName: 'session_state_decay', channelType,
            metadata: { purged },
          })
        }
      } catch (err) {
        if (isAuthorityChangedError(err)) throw err
        console.error('[compaction] session-state decay failed')
      }
    }

    const episodes = persistLongTermContext ? (compactResult.episodes ?? []) : []
    if (episodes.length > 0 && episodicStore) {
      for (const ep of episodes) {
        try {
          await guarded(() => episodicStore.create({
            userId, assistantId, sessionId,
            topicLabel: ep.topicLabel,
            summary: ep.summary,
            authority: binding, derivation: { producer: 'compaction:episodic-memory', sources: boundScopeSources(ep) },
            messageSpan: {
              fromSequence: ep.messageSpan.fromSequence,
              toSequence: ep.messageSpan.toSequence,
              turnCount: ep.messageSpan.turnCount,
            },
          }))
        } catch (err) {
          if (isAuthorityChangedError(err)) throw err
          console.error('[compaction] Failed to persist episodic row')
        }
      }
      analytics?.logEvent({
        userId, assistantId, sessionId,
        eventName: 'episodic_memories_emitted', channelType,
        metadata: { count: episodes.length },
      })
    }

    if (housekeepingStats.promoted > 0 || housekeepingStats.evicted > 0) {
      analytics?.logEvent({
        userId, assistantId, sessionId,
        eventName: 'episodic_housekeeping', channelType,
        metadata: {
          promoted: housekeepingStats.promoted,
          evicted: housekeepingStats.evicted,
          kept: housekeepingStats.kept,
        },
      })
    }

    // 11. Build the return messages: fresh summary prepended, recent
    // tail repaired (in case the split broke a tool_use / tool_result
    // pair across the boundary).
    const compactedMessages: Message[] = [
      bindScopeSources({ role: 'system', content: summaryText }, boundScopeSources(published ?? compactResult.boundaryMessage)),
      ...ensureToolResultPairing(stampedRecent),
    ]

    console.log(
      `[compaction] Session ${sessionId}: ${compactResult.tokensBefore} → ${compactResult.tokensAfter} tokens, ` +
      (persistSessionSummary ? `cursor → ${newCursor}` : 'ephemeral audience summary') +
      (episodes.length > 0 ? ` (${episodes.length} episodic rows)` : ''),
    )

    analytics?.logEvent({
      userId, assistantId, sessionId,
      eventName: 'compaction_triggered', channelType,
      metadata: {
        type: sanitizeAnalytics(unconditional ? 'unconditional' : 'proactive'),
        profile: sanitizeAnalytics(profile ?? 'linear'),
        channel_class: sanitizeAnalytics(channelClass ?? 'web'),
        pre_tokens: compactResult.tokensBefore,
        post_tokens: compactResult.tokensAfter,
        episode_count: episodes.length,
      },
    })

    breaker.recordSuccess()
    emitAutohealIfOverLimit('compaction', true)
    await params.authority?.assertCurrent()
    return { messages: compactedMessages, compacted: true, episodes }
  } catch (err) {
    if (isAuthorityChangedError(err)) throw err
    console.error('[compaction] Failed:', err)
    // Overflow failures are handled deterministically by the budget wrapper +
    // the trim fallback below — not a systemic outage, so they must NOT open
    // the breaker. Everything else (provider 5xx, persistence failure) counts.
    if (!isContextOverflowError(err)) breaker.recordFailure()
    analytics?.logEvent({
      userId, assistantId, sessionId,
      eventName: 'compaction_error', channelType,
      metadata: { error_type: sanitizeAnalytics('compaction_failed') },
    })
    // Degrade to a deterministic fit-to-budget trim (NOT full history) so the
    // following turn can't 400 on an over-limit prompt.
    emitAutohealIfOverLimit('mechanical_trim', false)
    return trimmedFallback()
  }
}

/**
 * Extract plain text from a `compactConversation` boundary message. The
 * summarizer returns a `Message` whose `content` is either a string or
 * a `ContentBlock[]`; we always want just the text here so the column
 * stores something the loader can round-trip as a system message.
 */
function extractSummaryText(content: Message['content']): string {
  if (typeof content === 'string') return content
  return content
    .filter((b) => b.type === 'text')
    .map((b) => (b.type === 'text' ? b.text : ''))
    .join('')
}

/**
 * Hard-truncate the summary text if it exceeds `maxChars`. Keeps the
 * head (where the highest-signal "current user request" / "decisions"
 * bullets live in the 6-section prompt) and drops the tail. A follow-up
 * compaction naturally rebuilds the full summary from recent context
 * plus whatever survives here.
 */
function capSummary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const marker = '\n\n[summary truncated at cap]'
  return text.slice(0, Math.max(0, maxChars - marker.length)) + marker.slice(0, maxChars)
}

type HouseKeepParams = {
  episodicStore: EpisodicStore
  memoryStore: MemoryStore
  sessionId: string
  assistantId: string
  userId: string
  contextAuthority?: SessionContextAuthority
  authority?: CurrentAuthorityBoundary
}

type HouseKeepStats = {
  promoted: number
  evicted: number
  kept: number
}

/**
 * Reconcile the session's prior episodic rows against their access
 * history. Runs once per successful compaction, before the current
 * compaction's new rows are written.
 *
 *   access_count == 0                       → evict (cold)
 *   survival_count + 1 >= PROMOTION_THRESH  → promote to `memories`
 *   otherwise                                → bump survival_count
 *
 * Promotions write a `context`-type memory with source
 * 'episodic-graduation' carrying the episodic row's own summary as
 * `detail`. The summary itself is derived so the memory index stays
 * scannable. The original episodic parent/payload remain as certified ancestry while
 * retirement removes the topic from active episodic recall.
 *
 * Idempotent-on-failure: per-row errors are logged and skipped so
 * a single bad row never blocks the rest of the pass.
 *
 * Exported for unit testing.
 */
export async function houseKeepEpisodic(
  params: HouseKeepParams,
): Promise<HouseKeepStats> {
  const context = params.contextAuthority
  if (!context) throw Object.assign(new DerivedScopeError('scope_evidence_missing'), { reason: 'authority_changed' as const, retrySafe: false })
  const guarded = async <T>(operation: () => Promise<T>): Promise<T> => {
    await context.execution.security.authority.assertCurrent()
    try {
      const value = await (params.authority ?? context.execution.security.authority).execute(operation)
      await context.execution.security.authority.assertCurrent()
      return value
    } catch (error) {
      if (error instanceof DerivedScopeError) throw Object.assign(error, { reason: 'authority_changed' as const, retrySafe: false })
      throw error
    }
  }
  const rows = await guarded(() => params.episodicStore.listBySession(params.sessionId, context))
  // Each deterministic maturity decision consumes only its own admitted row.
  // Siblings are not model inputs or ancestors of one another's publication.
  // The canonical promoter still includes the complete actual turn closure.
  await context.execution.security.authority.assertCurrent()
  const toEvict: EpisodicMemoryRecord[] = []
  const toPromote: EpisodicMemoryRecord[] = []
  const toKeep: EpisodicMemoryRecord[] = []

  for (const row of rows) {
    if (row.accessCount === 0) {
      toEvict.push(row)
    } else if (row.survivalCount + 1 >= EPISODIC_PROMOTION_THRESHOLD) {
      toPromote.push(row)
    } else {
      toKeep.push(row)
    }
  }

  // Publication and retirement are one canonical transaction. Retain the
  // original certified parent/payload so the new memory's source stays current.
  let promoted = 0
  for (const row of toPromote) {
    try {
      if (!params.episodicStore.promote) throw new DerivedScopeError('scope_evidence_missing')
      const result = await guarded(() => params.episodicStore.promote!(row.id, context))
      if (result.created) promoted++
    } catch (err) {
      if (err instanceof DerivedScopeError || isAuthorityChangedError(err)) throw Object.assign(err, { reason: 'authority_changed' as const, retrySafe: false })
      console.error('[compaction] Failed to promote episodic row')
    }
  }

  // Evict: hard delete. Failures are non-fatal — a stuck cold row just
  // gets another chance next compaction.
  let evicted = 0
  for (const row of toEvict) {
    try {
      await guarded(() => params.episodicStore.deleteById(row.id, context))
      evicted++
    } catch (err) {
      if (isAuthorityChangedError(err)) throw err
      console.error('[compaction] Failed to evict episodic row')
    }
  }

  // Bump survival on kept rows (batched).
  try {
    await guarded(() => params.episodicStore.incrementSurvivalCount(toKeep.map((r) => r.id), context))
  } catch (err) {
    if (isAuthorityChangedError(err)) throw err
    console.error('[compaction] Failed to bump survival_count')
  }

  return { promoted, evicted, kept: toKeep.length }
}

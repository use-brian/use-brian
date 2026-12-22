import { bindProviderConversationTurn, withProviderConversationEvidence } from '../context-scope/provider-conversation-evidence.js'
import { assertTelegramConversationCurrent, TelegramConversationUnavailableError } from '../telegram-conversation-context.js'
import { recordingInputScope, type RecordingAdmission } from '../channel-recording.js'
import { assembleTurnPublication } from '../turn/publication.js'
import { createTurnTiming } from './turn-timings.js'
import { acquireChannelSlot } from '../turn/concurrency.js'
import { isInputAuthorityError } from '@use-brian/agent-runtime/providers/input-authority.js'
import { admitCurrentAuthoredInput } from './attended-session-context.js'
import { routeAttendedTurn } from './attended-turn-routing.js'
import { createAttendedDeliveryAudienceAuthorizer, pinAttendedOriginalChannelRecipient } from '../context-scope/attended-audience.js'
import { bindVerifiedTelegramEvidence, bindVerifiedThreadRoomEvidence } from '../context-scope/native-invocation-evidence.js'
import { bindTelegramKnowledgeGroup, telegramKnowledgeGroup } from '../context-scope/telegram-knowledge-audience.js'
import { bindScopeSources } from '@use-brian/agent-runtime/security/source-evidence.js'
import { resourceScopeKey } from '@use-brian/agent-runtime/security/derived-scope.js'
import type { InitialReadRequest, TurnCapabilityRequest } from '../turn/capabilities.js'
import { captureProjectedGroupText, readAutomaticChannelDialogue, readRecentChannelText, readRecentTurnHistory, recentChannelTextSelectionsCurrent, type RecentChannelTextWitness, type TelegramHistorySource } from '../turn/history.js'
import type { BoundTelegramHistorySelection, TurnRunPreparationInput } from '../turn/prepare.js'
import { channelConnectorDisplayName } from '../db/channel-connector-provider.js'
import { CONNECTOR_PREPARATION_UNAVAILABLE } from '../mcp/discovery-diagnostics.js'
import type { SurfaceCapabilities, SurfaceCapabilityOptions } from '../mcp/surface.js'
import { createOriginalReplyAdmission } from '../turn/original-reply-admission.js'
import { assertOriginalReplyInitialReadsCurrent, assertInitialReadEvidenceCurrent, retainInitialReadEvidence } from '../turn/initial-read-authority.js'
import { runTurnSessionStateDiff } from '../turn/session-state.js'
import { withTurnInference } from '../turn/runtime.js'
import { PER_TURN_FILES_INDEX_CAP, PER_TURN_INDEX_CAP } from '../turn/index-caps.js'
import { hasWorkspaceConversationAudience, policyFor } from '../session-kind.js'
import { narrowConnectorTurnScope, resolveConnectorNativeTurnScopeSystem } from '../context-scope/connector-exposure.js'
import { mayReadGroupContext, roomTurnShape, telegramInputClassificationCurrent, telegramRoomInput } from '../channel-room/turn.js'
import { appendChannelRoomMessage, claimChannelRoomTurn } from '../channel-room/messages.js'
import { admitRoomInputScope, captureChannelRoomInput, claimRoomHydration, findOrCreateChannelRoom, resolveRoomBinding, roomInputScope, roomSpeakerLabel } from '../channel-room/room.js'
import { waitForTurnSlot } from '../turn/lease.js'
import { openAssistantTurn, openTurnSqlScope, PreActionConversationHistoryUnavailableError, TurnRefusal, type AssistantTurn, type TurnSqlScope } from '../turn/kernel.js'

/** The reply when a channel message waited out another turn on its session. */
const CHANNEL_TURN_BUSY_NOTICE = "I'm still finishing your previous message. Send this one again once I've replied."
import { renderSystemContext } from '@use-brian/agent-runtime/providers/system-context.js'
/**
 * Shared channel message processing pipeline.
 *
 * Eliminates the ~350 lines of duplicated processMessage logic across
 * WhatsApp, Telegram, Slack, and Feishu/Lark routes. Each channel provides a thin
 * `ChannelHooks` implementation for channel-specific rendering (typing,
 * confirmations, response delivery, tool status).
 *
 * The pipeline handles: session creation → budget check → pattern extraction →
 * message persistence → history loading → memory context → system prompt →
 * pending messages → tool setup → MCP + skills → preflight → query loop →
 * cost tracking → memory nudge.
 *
 * See docs/architecture/channels/adapter-pattern.md.
 */

import { createTurnLedger } from '../ledger/recorder.js'
import { getLedgerPayloadStore } from '../ledger/runtime.js'
import { sanitize as sanitizeAnalytics } from '@use-brian/core/analytics/logger.js'
import {
  buildEmailDraftAnchorPrompt,
  formatActiveEmailDraftContext,
} from '@use-brian/core/crm/email-drafts.js'
import { buildMemoryContext } from '@use-brian/core/memory/context-builder.js'
import { fetchEpisodicContext } from '@use-brian/core/memory/episodic-context.js'
import { runMemoryNudge } from '@use-brian/core/memory/nudge.js'
import { buildSessionStateBlock } from '@use-brian/core/memory/session-state-context.js'
import { createSessionStateTools } from '@use-brian/core/memory/session-state-tools.js'
import { createMemoryTools } from '@use-brian/core/memory/tools.js'
import {
  prepareSlashCommand,
  resolveNativeSlashCommand,
  buildSlashCommandBlock,
  buildWorkflowSlashCommandBlock,
} from '@use-brian/core/skills/slash-command.js'
import { buildPreflightPrompt } from '@use-brian/core/workers/preflight.js'
import { runTurnPreflight } from '../turn/preflight.js'
import { createOrdinaryWebSearchBudget } from '@use-brian/core/tools/base/web-search.js'
import { recordedWorkflowHandoff } from '../workflow/recorded-proposals.js'
import { latestWorkflowProposalReceipt } from '@use-brian/core/workflow/tools.js'
import { AttachmentCollector } from '@use-brian/core/workspace-files/attachments.js'
import { buildWorkspaceFilesContext, selectWorkspaceFilesContextRows } from '@use-brian/core/workspace-files/context-builder.js'
import { buildUploadPolicyBlock } from '@use-brian/core/workspace-files/upload-policy-block.js'
import { calculateCost } from '@use-brian/agent-runtime/billing/cost-tracker.js'
import { modelToCompactionTier } from '@use-brian/agent-runtime/compaction/compact.js'
import type { QueryEvent } from '@use-brian/agent-runtime/engine/query-loop.js'
import {
  matchesDisputedFigure,
  buildDisputeContextNote,
} from '@use-brian/agent-runtime/engine/grounding-gate.js'
import { createConfirmationResolver } from '@use-brian/agent-runtime/mcp/types.js'
import { collectStream } from '@use-brian/agent-runtime/providers/accumulator.js'
import { summarizeProviderError } from '@use-brian/agent-runtime/providers/provider-error-summary.js'
import { pinAccessCeiling } from '@use-brian/agent-runtime/security/access-ceiling.js'
import { CompartmentAccumulator } from '@use-brian/agent-runtime/security/compartments.js'
import {
  ContextScopeAccumulator,
  scopeEvidenceFromRows,
} from '@use-brian/agent-runtime/security/context-scope.js'
import { EvidenceAccumulator } from '@use-brian/agent-runtime/security/evidence.js'
import { executionToolContext, type ExecutionContext } from '@use-brian/agent-runtime/security/execution-context.js'
import { SensitivityAccumulator } from '@use-brian/agent-runtime/security/sensitivity.js'
import { boundScopeSources } from '@use-brian/agent-runtime/security/source-evidence.js'
import { formatAssistantQuestion } from '@use-brian/agent-runtime/tools/base/ask-question.js'
import { filterToolsByCapabilities } from '@use-brian/agent-runtime/tools/capability-gate.js'
import type { RealtimeThreadTarget } from '@use-brian/core/ingest/realtime-thread-targets.js'
import type { FilesApi } from '@use-brian/core/workspace-files/api.js'
import type { OutboundAttachment } from '@use-brian/core/workspace-files/attachments.js'
import { resolveBrandContext } from '../brand/prompt-context.js'
import type { IncomingMessage, OutgoingDocument, OutgoingAction, TelegramDispatchScope } from '@use-brian/channels'
import { isTelegramThreadNotFoundError } from '@use-brian/channels'
import type { ChannelInteractionScope } from '@use-brian/core/mcp/channel-confirmations.js'
import type { ChannelQuestionStore } from '../workflow/channel-questions.js'
import { channelConfirmations, ROOM_INTERACTION_SENDER } from './channel-interactions.js'
import { channelQuestionActions } from './channel-questions.js'
import { resolveChannelAnswerContext, type AdmittedChannelMessage } from './channel-message-admission.js'
import { parseFollowUps, resolveCharter, sanitizeDeliveryText } from '@use-brian/shared'
import { loadDecisionPlaybookContext } from '../decision-learning/playbook-context.js'
import { runProactiveCompaction } from './proactive-compaction.js'
import { notifyBrainWriteIfMatch } from '../brain-stream/notify.js'
import { recordOverheadUsage } from './_overhead-usage.js'
import { recordExternalCostFromMeta } from '../billing-external.js'
import {
  acceptedGoalIdsFromToolResults,
  GOAL_ACCEPTED_CHANNEL_MESSAGE,
} from '../goals/acknowledgement.js'
import {
  CHANNEL_INCOMPLETE_TURN_NOTICE,
  ChannelPlanRequiredError,
  ChannelTurnIncompleteError,
  CONTEXT_NOT_AVAILABLE_MESSAGE,
  CUSTOM_MODEL_ENDPOINT_FALLBACK_NOTICE,
  CUSTOM_MODEL_QUOTA_FALLBACK_NOTICE,
  CUSTOM_MODEL_IMAGE_FALLBACK_NOTICE,
  CUSTOM_MODEL_IMAGE_REJECTION,
} from './_channel-error-text.js'
import { decideImageTurnRoute, turnHasInlineImage } from '../custom-llm-runtime.js'
import { resolveReplyText } from './_reply-context.js'
import {
  buildSplitSystemPrompt,
  formatPrivateRuntimeContext,
  speakerIdentityFromUser,
} from './_prompt-builder.js'
import { getEvolution as getWorkspaceMemoryEvolution } from '../db/workspace-memory-evolution-store.js'
import { getBrainEvolution } from '../db/workspace-brain-evolution-store.js'
import { resolvePresenceTimezone } from '../auth/client-timezone.js'
import type { AnalyticsLogger } from '@use-brian/core/analytics/logger.js'
import type { CapabilityStore } from '@use-brian/core/authorization/types.js'
import type { CrmEmailDraftStore } from '@use-brian/core/crm/email-drafts.js'
import type { KnowledgeStoreInterface } from '@use-brian/core/knowledge/types.js'
import type { EpisodicStore } from '@use-brian/core/memory/episodic-types.js'
import type { SessionStateStore } from '@use-brian/core/memory/session-state-types.js'
import type { MemoryStore } from '@use-brian/core/memory/types.js'
import type { GDriveFilesStore } from '@use-brian/core/tools/base/gdrive-files.js'
import type { UsageStore } from '@use-brian/agent-runtime/billing/cost-tracker.js'
import type { McpSettingsStore, ConfirmationResolver } from '@use-brian/agent-runtime/mcp/types.js'
import type {
  ContentBlock,
  LLMProvider,
  Message,
  TokenUsage,
} from '@use-brian/agent-runtime/providers/types.js'
import type { AccessCeiling } from '@use-brian/agent-runtime/security/access-ceiling.js'
import type { ScopeEvidence } from '@use-brian/agent-runtime/security/context-scope.js'
import type { Tool, ToolResultMeta } from '@use-brian/agent-runtime/tools/types.js'

import { mintActorMediaToken } from '../media-token.js'
import { findUserById, getConversationSpeakerNames } from '../db/users.js'
import { type PublishSessionEvent, noopPublishSessionEvent } from '../session-event-port.js'
import {
  createTurnStreamPublisher,
  publishRoomTurnActivity,
  publishTurnCompleted,
} from '../session-live-publisher.js'
import {
  findOrCreateSession, addSessionMessage, readSessionMessageScopeSource, setSessionMessageChannelId, type Session,
  getSessionMessages, getPreferredChannel,
  coalesceConsecutiveUserMessages,
  markDowngradeNoticeSent, clearDowngradeNotice,
} from '../db/sessions.js'
import { resolveChatModelSelection, wouldBudgetDowngradeAffectModel, chatTierBudget, backgroundModelFor } from '../model-resolution.js'
import type { ConnectorStore } from '../db/connector-store.js'
import type { AssistantConnectorStore } from '../db/assistant-connector-store.js'
import type { SkillStore, WorkspaceSkillStore } from '../db/skill-store.js'
import { createKnowledgeRepoWriter } from '../knowledge/repo-writer.js'
import { createDbKnowledgeStore } from '../db/knowledge-store.js'
import { createDbWorkspaceSkillStore } from '../db/skill-store.js'
import { createDbWorkspaceSkillEnablementStore } from '../db/workspace-skill-enablement-store.js'
import { createSyncCredentialProvider } from '../knowledge/sync-credentials.js'
import { buildBrowserEscalationPrompt, buildUnavailableCapabilitiesPrompt, injectSkills, checkUsageBudget } from './route-helpers.js'
import type { CreditBudgetGate } from './route-helpers.js'
import { getConnectorUserId, getWorkspacePurpose, getWorkspacePlan, getWorkspaceRoleSystem } from '../db/workspace-store.js'
import {
  ContextNotAvailableError,
  formatActiveWorkspaceContext,
  noteAutomaticScopeEvidence,
  turnOutputWrite,
  resolveTurnScopeSystem,
  sessionMessageInputScope,
  type ResolvedTurnScope,
  type ResolveTurnScopeInput,
  automaticContextAccess,
} from '../context-scope/resolve-turn-scope.js'
import { intersectExecutionDestinations, resolveExecutionContextSystem } from '../context-scope/execution-context.js'
import { AuthorityChangedError, isAuthorityChangedError } from '../context-scope/authority-lease.js'
import {
  createDeliveryAudienceAuthorizer,
  admitCurrentDeliveryEvidence, pinOriginalReplyRecipients,
  createDeliveryAudienceEnvelopeResolver,
  DeliveryAudienceUnverifiedError,
  isDeliveryAudienceUnverifiedError,
} from '../context-scope/delivery-authority.js'
import { assertScopeEvidenceFitsCeiling, scopeEvidenceFailureOf, validateAudienceScopeEvidence } from '../context-scope/caller-evidence.js'
import { deliveryFailureAnalytics, isContextVerificationReadFailure } from '../context-scope/delivery-failure.js'
import type { ChannelIntegrationStore } from '../db/channel-integrations.js'
import { conversationAnchorWriteAdmissionActive, legacySessionDestination, verifiedChannelPublicationActive } from '../db/conversation-visibility.js'
import { bindVerifiedChannelSelection, channelEvidenceFitsEnvelope, pinVerifiedChannelPublication, readVerifiedChannelEnvelope, readVerifiedChannelRecordIds, type ChannelRecordAddress } from '../db/verified-channel-record.js'
import { commitTransaction, getPool, rollbackAndRelease } from '../db/client.js'
import {
  buildChannelSessionKey,
  listPendingRecordingConfirmationsForSession,
} from '../db/pending-recording-confirmations-store.js'
import { billingPartyForAssistant } from '../billing-party.js'
import { promotePastedText, shouldPromotePaste } from '../files/paste-promotion.js'
import type { ArtifactPromoter } from '../files/artifact-promote.js'
import { appendInboundChatArchive, appendOutboundChatArchive, persistInboundChatArchive } from '../chat-archive/live-writer.js'
import { isRegistryModelAvailable, registryRow } from '@use-brian/shared/model-registry'
import type { ProviderAvailability } from '@use-brian/shared/model-registry'
import { buildWorkspaceNativeSlashCommands } from './native-slash-commands.js'
import { beginResearchActivity, captureResearchFollowupForMessage, createResearchDeliveryDeps } from '../research/runtime.js'
import { createResearchTurnObserver, recordResearchDelivery } from '../research/delivery.js'
import type { ResearchActivity } from '../db/research-store.js'



// ── Channel hooks ────────────────────────────────────────────────

export type ChannelQuestion = { question: string; options?: string[] }

/** An adapter refused the current destination before attempting the reply. */
export class ChannelReplyWithheldError extends Error {
  constructor(cause: unknown) {
    super('The channel withheld the reply before delivery.', { cause })
  }
}

/** Only terminal engine questions may replace the buffered conversational draft. */
export function deliverChannelResponse(
  hooks: Pick<ChannelHooks, 'sendResponse'>,
  text: string,
  documents?: OutgoingDocument[],
  question?: ChannelQuestion,
  notice?: string | null,
  actions?: OutgoingAction[],
  telegramDispatch?: TelegramDispatchScope,
) {
  // Some hooks ignore the structured third argument. Always include every option
  // in text; capable adapters may additionally render buttons.
  const body = question ? formatAssistantQuestion(question) : text
  const message = notice ? `${notice}\n\n${body}` : body
  if (telegramDispatch) return hooks.sendResponse(message, documents, question, actions, telegramDispatch)
  return actions === undefined ? hooks.sendResponse(message, documents, question)
    : hooks.sendResponse(message, documents, question, actions)
}

/**
 * Channel-specific rendering callbacks. The pipeline calls these
 * at the appropriate points — channels implement them.
 *
 * All hooks are optional except `sendResponse` and `sendError`.
 * Missing hooks = no-op (e.g., WhatsApp has no tool status display).
 *
 * **Streaming vs final-only channels.** Two delivery models share this
 * interface:
 *  - **Final-only** (Telegram, Slack, WhatsApp, Feishu/Lark): the pipeline buffers
 *    text into a single string and calls `sendResponse(fullText)` once
 *    on `turn_complete`. These channels leave `onTextDelta` /
 *    `onCitation` unimplemented.
 *  - **Streaming** (web SSE): every `text_delta` and `citation` event
 *    surfaces live via the corresponding hook. `sendResponse` is still
 *    called at `turn_complete` so the channel can perform any terminal
 *    bookkeeping (persist, emit `done`), but the streamed text is
 *    already on the wire — implementations typically no-op the text
 *    body and just emit the terminal marker.
 *
 * The pipeline calls both in order; channels opt in to whichever fits.
 */
type ChannelToolProgress = Extract<QueryEvent, { type: 'tool_start' | 'tool_input' | 'tool_result' }>
type DispatchChannelToolProgress = (write: (telegramDispatch?: TelegramDispatchScope) => Promise<void>) => Promise<void>

export type ChannelDeliveryAuthority = {
  assertCurrent(): Promise<void>
  assertRecipientCurrent(): Promise<void>
  assertActionCurrent(): Promise<void>
  assertRetryCurrent(): Promise<void>
}

export type ChannelHooks = {
  /** Admit the captured provider account and addressed thread before starting the reply. */
  admitOriginalReplyTransport?(): Promise<void>
  /** Bind the original reply and independent action checks to the transport. */
  bindDeliveryAuthority?(authority: ChannelDeliveryAuthority): void

  /** Fixed acknowledgement of an explicit Stop, after cancellation took effect. */
  sendStopped?(): Promise<void>

  /** Called once after admission, before classification and context setup. */
  onProcessingStart?(): Promise<void>

  /** Called on `status` events from the query loop (e.g., "Researching..."). */
  onStatus?(message: string, telegramDispatch?: TelegramDispatchScope): Promise<void>
  /** Fixed provider activity indicator without model text. */
  onStatusActivity?(): Promise<void>

  /**
   * Called on every `text_delta` event from the query loop. Streaming
   * channels (web SSE) emit each chunk as it arrives; final-only
   * channels (Telegram, Slack, WhatsApp, Feishu/Lark) leave this unimplemented and
   * receive the accumulated text via `sendResponse` instead.
   */
  onTextDelta?(text: string): Promise<void>

  /**
   * Called on `citation` events. Streaming channels render these as
   * separate UI elements (web shows source chips). Final-only channels
   * either inline the citation into the text body (Slack does this in
   * `sendResponse`) or skip them entirely.
   *
   * `sources` shape mirrors what the query loop yields — typically an
   * array of `{ uri, title?, snippet? }`.
   */
  onCitation?(sources: unknown[]): Promise<void>

  /**
   * Called on `tool_start`. The pipeline emits this before
   * `onToolInput`; channels that show a tool timeline use this to
   * append a row in pending state.
   */
  onToolStart?(id: string, name: string): Promise<void>

  /** Called on `tool_input`. */
  onToolInput?(id: string, name: string, input: Record<string, unknown>): Promise<void>

  /** Called on `tool_result`. */
  onToolResult?(results: ContentBlock[]): Promise<void>

  /** Owns the local tool timeline and dispatches each external write through the pipeline. */
  onToolProgress?(event: ChannelToolProgress, dispatch: DispatchChannelToolProgress): Promise<void>

  /** Called once when a confirmed goal has been armed and kicked off. */
  onGoalAccepted?(message: string, goalId: string, telegramDispatch?: TelegramDispatchScope): Promise<void>

  /**
   * Called immediately after the inbound user message is persisted to
   * `session_messages`. Streaming channels use this to surface the
   * DB-assigned id to the client so it can attach feedback / edit /
   * retry actions to that specific user turn (the web chat panel reads
   * `id` from this event). Final-only channels (Telegram, Slack, Feishu/Lark,
   * WhatsApp) typically don't need this — actions on individual user
   * messages aren't part of their UI affordance.
   *
   * `sequenceNum` and `content` are included so collaborative-session
   * channels (web draft sessions) can publish a `user_message_saved`
   * draft-bus event with everything peer viewers need to render the
   * new turn without re-querying.
   */
  onUserMessageSaved?(message: {
    id: string
    sequenceNum: number
    content: ContentBlock[]
  }): Promise<void>

  /**
   * Called once per assistant message persisted by `flushBufferedTurns`.
   * Same use case as `onUserMessageSaved`: streaming channels surface
   * the DB id so the client can attach actions (regenerate, copy,
   * thumbs-up). Multi-turn loops (tool_use → tool_result → assistant
   * text) fire this once per buffered assistant turn that gets flushed.
   *
   * Includes `sequenceNum` + `content` for the same reason as
   * `onUserMessageSaved`.
   */
  onAssistantMessageSaved?(message: {
    id: string
    sequenceNum: number
    content: ContentBlock[]
  }): Promise<void>

  /**
   * Called on `tool_confirmation_required`. The channel must render the
   * confirmation prompt. The shared interaction registry owns the resolver
   * and handles normalized text/buttons before a route acquires the chat lock.
   *
   * `displayLines` carries human-readable prompt rows when the tool
   * pre-formatted them (e.g. `deleteMemory` resolves ids → summaries).
   * `allowPersistentApproval` is true only for MCP tools — built-in tools
   * should render Allow/Deny only.
   */
  onConfirmationRequired(
    request: {
      toolCallId: string
      toolName: string
      serverName: string
      input: Record<string, unknown>
      description: string
      displayLines?: string[]
      allowPersistentApproval?: boolean
    },
    resolver: ConfirmationResolver,
    telegramDispatch?: TelegramDispatchScope,
  ): Promise<void>

  /**
   * Deliver the final response text for one turn. Called on `turn_complete`.
   * The optional question carries validated terminal choices, never tool-input narration.
   * `text` may be empty — the channel decides how to handle that
   * (e.g., react with thumbsup, or do nothing).
   *
   * `documents` carries outbound file attachments (`sendFile` tool) with
   * bytes already resolved from GCS — the channel forwards them on the
   * `OutgoingMessage` and the adapter delivers them after the text chunks.
   * Channels that can't deliver documents ignore the argument (the
   * `sendFile` tool already refused on those channels, so it stays empty).
   *
   * Channels that talk to messaging platforms (Slack, Telegram, Feishu/Lark) MAY
   * return `{ channelMessageId }` — the platform-native id the
   * adapter received from its send call. The pipeline stamps it onto
   * the most-recently-persisted assistant `session_messages` row so
   * later reaction handlers can map a Slack or Feishu/Lark reaction or Telegram
   * `message_reaction` update back to the assistant turn it
   * reacted to. Channels that don't have a stable platform id
   * (web streaming, scheduled-job executor) return `void`.
   */
  sendResponse(text: string, documents?: OutgoingDocument[], question?: ChannelQuestion, actions?: OutgoingAction[],
    telegramDispatch?: TelegramDispatchScope): Promise<{ channelMessageId?: string } | void>
  /**
   * Called the FIRST time a session observes the budget-downgraded state.
   * Subsequent downgrade turns are suppressed by the pipeline so the chat
   * isn't spammed. Return the channel-native message id of the pinned
   * notice (Telegram) to persist for later unpin, or null when the channel
   * doesn't pin. See `onBudgetOk` for the matching clear-on-ok hook.
   */
  onDowngraded?(resetsAt: string | null): Promise<string | null>

  /**
   * Called when the budget has returned to ok AND this session previously
   * delivered a downgrade notice that now needs clearing. Receives the pin
   * message id persisted by `onDowngraded` so pinning channels can unpin.
   * Channels that don't pin can ignore the argument.
   */
  onBudgetOk?(pinMessageId: string | null): Promise<void>

  /** Called on `error` events from the query loop or budget-blocked. */
  sendError(error: Error, telegramDispatch?: TelegramDispatchScope): Promise<void>

  /**
   * Called once in the `finally` block. Clean up typing indicators,
   * status messages, abort controller registrations, etc.
   */
  onCleanup?(): Promise<void>
}

// ── Pipeline params ──────────────────────────────────────────────

export type ChannelPipelineParams = AdmittedChannelMessage & {
  recording?: RecordingAdmission
  /** Newly admitted shared provider context; recorder/Brain consent stays separate. */
  conversationContext?: Session
  /** Identity of the exact Telegram integration accepted by its signed webhook. */
  telegramProviderIdentity?: NonNullable<Session['providerContextIdentity']>

  /**
   * Background-lane model, resolved once at boot against the configured
   * providers. Omitted = fall back to the literal, which is only servable
   * where a Google credential exists.
   */
  backgroundModel?: string
  /** Shared provider-neutral classifier cascade; absent preserves legacy calls. */
  decisionRuntime?: import('@use-brian/core/decisions/hydra.js').DecisionExecutionPort
  // ── Identity ──
  /** The user whose session this is (channel user or owner). */
  userId: string
  /**
   * The assistant's PERSONAL owner — `assistants.owner_user_id`, which the
   * ownership XOR flip (migration 089) made **NULL for every workspace-owned
   * assistant**. Every caller passes `assistant.ownerUserId` straight through,
   * so this is null on the majority of production assistants and the type must
   * say so: it was declared `string` for months while carrying null, which is
   * how the overhead rows below ended up violating `usage_tracking.user_id`'s
   * NOT NULL constraint on every official-Telegram turn.
   *
   * It is NOT the paying party. Anything that bills, or that writes a row with
   * a user column, must use `billingUserId` (resolved once below via
   * `billingPartyForAssistant`, which consults `workspaces.owner_user_id`).
   * `ownerId` survives only as the personal-owner input to that resolution.
   */
  ownerId: string | null
  /** The assistant record. */
  assistant: {
    id: string
    name: string
    /** NULL for workspace-owned assistants — see `ownerId` above. */
    ownerUserId: string | null
    workspaceId: string | null
    /** Layer 2 custom instructions set by the assistant owner. */
    systemPrompt: string | null
    /** Max sensitivity this assistant is allowed to read. See sensitivity.md. */
    clearance: 'public' | 'internal' | 'confidential'
    /**
     * Compartment grant (MLS category axis). NULL/absent = universe. Optional
     * because BYO-channel loaders (slack/telegram-byo/whatsapp) don't yet
     * select it — those turns default to universe until their loaders carry it
     * (web chat / public API / REST / brain explorer already enforce). See
     * docs/plans/compartment-axis.md.
     */
    compartments?: string[] | null
    /** Auto-stamp compartments on writes this assistant authors (⊆ compartments). */
    defaultCompartments?: string[]
    teamScopeMode?: 'legacy' | 'all' | 'assigned'
    defaultWorkspaceGroupId?: string | null
    projectScopeMode?: 'all' | 'assigned'
    defaultProjectId?: string | null
    /** Drives the primary widen in the universal access predicate. */
    kind: 'primary' | 'standard' | 'app'
  }
  /**
   * Whether the channel user is identified (linked account or matched email).
   * Controls pattern extraction and memory context.
   * WhatsApp/Web always true; Telegram/Slack/Feishu-Lark may be false for shadow users.
   */
  isIdentified: boolean
  /**
   * Explicitly allowlisted outside guest. This is narrower than
   * `isIdentified=false`: anonymous group participants keep the existing
   * channel behavior, while an external guest gets persona + isolated session
   * chat only. Workspace context, tools, and persistence are withheld unless
   * the connector-only opt-in below is set.
   */
  externalGuest?: boolean
  /**
   * The sender reached Brian through their own verified linked account for
   * this provider (the same Telegram account connected to their Brian
   * account), not a shadow, merged-guest or allowlist identity. Only such a
   * workspace member receives their personal context in an approved group.
   * See scoped-context.md -> "Personal context in approved groups".
   */
  senderLinkedIdentity?: boolean
  /** Original explicit Feishu account link, captured by the authenticated adapter. */
  linkedFeishuAccountId?: string
  linkedFeishuAccountGeneration?: string
  linkedFeishuAccountAssistantId?: string | null
  /**
   * Explicit owner opt-in for an external guest to use the connected tools
   * enabled for this assistant. Does not relax memory, workspace-file, skill,
   * private-context, or long-term-persistence boundaries.
   */
  externalGuestConnectorTools?: boolean
  /**
   * Connector enablement for this channel. Both legacy `sender` and `assistant`
   * settings retain the actual sender's current native Department/Project floor;
   * `disabled` removes connector tools. A toggle cannot release staff authority.
   */
  connectorAuthority?: 'sender' | 'assistant' | 'disabled'
  /**
   * Live validity of a revocable channel credential this turn's identity rests
   * on (WeChat: the durable binding receipt). Threaded into the execution
   * context, so the authority lease re-checks it at every tool, write,
   * confirmation and delivery boundary; false invalidates the turn for good.
   * See scoped-context.md → "Channel credential receipts".
   */
  credentialCurrent?: () => Promise<boolean>
  /** Exact original account link for archive access at its matching private Telegram destination. */
  initialChatArchiveRecipientCurrent?: () => Promise<boolean>
  telegramHistoryRecipientCurrent?: () => Promise<boolean>
  groupSpeakerLinkCurrent?: () => Promise<boolean>
  checkCreditBudget?: CreditBudgetGate

  // ── Channel context ──
  /** Authenticated transport scope used for pre-lock interaction handling. */
  interactionScope?: ChannelInteractionScope
  incomingMessage?: IncomingMessage
  /** Database integration UUID used by durable workflow deliveries. */
  questionIntegrationId?: string
  /** Set only after a provider route authenticates and resolves a native ask
   * binding. Its label is conversation content, never a workflow command. */
  conversationalAnswer?: boolean
  workflowCallback?: { data: string; messageId: string }
  questionStore?: ChannelQuestionStore
  channelType: 'whatsapp' | 'telegram' | 'slack' | 'discord' | 'email' | 'msteams' | 'wechat' | 'custom' | 'feishu'
  /** Physical provider destination used for delivery and connector actions. */
  channelId: string
  /**
   * Conversation id used for session-scoped storage/state when narrower than
   * the provider destination. Threaded Slack and Feishu pass
   * `<channelId>:thread:<threadRoot>` while delivery keeps the bare channel id.
   * Defaults to `channelId` for channels without thread-scoped sessions.
   */
  sessionChannelId?: string
  /**
   * The acting user's channel-native id captured from the inbound webhook —
   * WhatsApp phone, Telegram `@handle`, Slack user id, or Feishu/Lark open id. Forwarded to
   * the channel capability surface as the `X-UseBrian-Actor-Id` for opted-in connectors.
   * Optional: absent (or a Telegram user with no @username) ⇒ no native id is
   * sent (channel + email + userId still are). See tool-hooks.md.
   */
  actorChannelId?: string | null
  /** Provider-resolved display label for this exact sender; not an account mutation. */
  actorDisplayName?: string | null
  /**
   * Pin the per-turn media token to a specific recording episode. Set by the
   * WhatsApp video auto-turn to the episode it fired for, so media-fetching
   * connectors (e.g. the highlights MCP) act on THAT video rather than the
   * user's latest. Absent (interactive chat, non-video turns) ⇒ latest.
   */
  mediaEpisodeId?: string | null
  /** The incoming message text (used for pattern extraction & preflight). */
  messageText: string
  /**
   * Pre-built user content blocks. Channels that support file uploads
   * (Slack) build these before calling the pipeline.
   */
  userContentBlocks: ContentBlock[]
  /**
   * Bounded context read from the current provider conversation before this
   * turn (for example, Slack's visible thread during an empty-session
   * cutover). It is untrusted material the user can see, so it joins the
   * user-visible context envelope on the newest user turn. It must never enter
   * private runtime/system context and is not persisted as authored session
   * history by this pipeline.
   */
  providerVisibleContext?: string | null
  /** Exact provider quotes missing from this session. Read once after audience
   * admission and keep them on the user turn across context discovery. */
  readProviderReplyContext?: (sessionId: string) => Promise<string | null>
  /**
   * Read the provider-visible history of this group conversation, once, when
   * the turn lands in a channel room that has not been hydrated yet
   * (unified-sessions D16). The result joins the user-visible context envelope
   * of that one turn exactly like `providerVisibleContext`. Absent on
   * transports whose bots cannot read history (Telegram, WhatsApp).
   */
  readProviderHistory?: () => Promise<string | null>
  /**
   * The adapter's raw inbound message text (`incoming.text`) BEFORE any
   * attachment-context prefix or voice-transcript wrapper was prepended.
   * When present, over the paste-promotion threshold, and `artifactPromoter`
   * is wired, the pipeline promotes it to a durable workspace_files artifact
   * and rewrites `messageText` + `userContentBlocks` to carry the manifest +
   * head excerpt instead of the blob. Absent (or below threshold) ⇒ the turn
   * is untouched. See large-content-artifacts §Phase 3.2 +
   * use-brian/packages/api/src/files/paste-promotion.ts.
   */
  rawUserText?: string
  /** Whether this is a group chat (affects context assembly). */
  isGroupChat: boolean
  /**
   * Channel-native ID of the message the user is replying to, if any.
   * Telegram passes `reply_to_message.message_id`; Slack passes
   * `thread_ts`; Feishu/Lark passes `parent_id`/`root_id`; WhatsApp passes the quoted message ID. The pipeline
   * resolves this to text via resolveReplyText().
   */
  replyToMessageId?: string | number | null
  /**
   * Active channel-neutral target resolved by the inbound route. It bypasses
   * addressing only; task tools separately enforce its bound lineage + rules.
   */
  realtimeThreadTarget?: RealtimeThreadTarget | null
  /**
   * Raw channel payload — used by resolveReplyText for Telegram so it
   * can read `reply_to_message.text` directly without a DB lookup.
   */
  replyRaw?: unknown
  /**
   * Channel-native ID of THIS incoming message. Persisted on the user
   * row so future replies targeting this message can resolve back to
   * its text via channel_message_id lookup. Slack: `ts`; WhatsApp:
   * message id; Telegram: message_id.
   */
  incomingChannelMessageId?: string | number | null
  /**
   * Parsed provider message for the shared local archive normalizer. Keeping
   * this at the common pipeline boundary prevents per-adapter
   * archive writers. Raw provider payloads are discarded by the normalizer.
   */
  archiveIncoming?: IncomingMessage
  /** The route already enqueued this inbound archive row before invoking the pipeline. */
  archiveInboundAlreadyPersisted?: boolean
  /** Exact connector backing this route, when known. */
  archiveConnectorInstanceId?: string | null
  /** Exact active channel integration used by this inbound conversation. */
  channelIntegrationId?: string
  /** Store used to revalidate the integration's external audience binding. */
  channelIntegrationStore?: ChannelIntegrationStore
  /**
   * Per-channel-instance document capability (custom bridges declare it in
   * their state report). Threaded onto ToolContext so the `sendFile` gate can
   * admit a bridge that proved it delivers files — see
   * `ToolContext.channelDocumentsSupported`.
   */
  channelDocumentsSupported?: boolean

  // ── Model ──
  /** The model alias string from the assistant record. */
  modelAlias: string | undefined
  /**
   * When true, runs an adaptive research-intent classifier on the incoming
   * message before resolving the model. If the classifier flags the message
   * as research-warranting AND the workspace plan permits the `research`
   * alias (paid tiers only), the model upgrades to research-tier and the
   * loop gets the research budget (100 turns / 100 tool calls). Skipped on
   * short messages, free plans, and when no message text is present.
   *
   * Channels (Telegram / Slack / Feishu-Lark / WhatsApp) opt in here because they have no
   * manual toggle. The web chat route runs its own adaptive path in
   * `routes/chat.ts` against the same classifier.
   */
  adaptiveResearchEnabled?: boolean

  // ── Abort ──
  /** External abort controller — wired into the query loop context. */
  abortController: AbortController

  // ── Stores & services ──
  provider: LLMProvider
  /** Live application-provider availability and preference. */
  configuredProviders?: ProviderAvailability
  /** OSS workspace custom endpoint default for user-facing channel turns. */
  resolveWorkspaceCustomLlm?: import('../custom-llm-runtime.js').WorkspaceCustomLlmResolver
  createTurnConnectorAudit?: import('../connector-action-port.js').CreateTurnConnectorAudit
  /**
   * Session live-event bus publish — the Live watch pane's feed
   * (docs/architecture/features/live-work.md §5.2): every channel turn
   * publishes throttled `turn_stream` snapshots + activity events through
   * the shared `session-live-publisher`, between the `running`/`idle`
   * bookends. Optional ONLY for unit tests: like `resolveWorkspaceCustomLlm`
   * above, this param must be threaded by hand at every
   * `processChannelMessage` call site AND every mount in both editions'
   * entrypoints — an omitted optional param degrades by writing nothing
   * down, the exact `channel-custom-llm-wiring` failure shape. No-op when
   * unset.
   */
  publishSessionEvent?: PublishSessionEvent
  systemPrompt: string
  tools: Map<string, Tool>
  memoryStore: MemoryStore
  usageStore?: UsageStore
  analytics?: AnalyticsLogger
  connectorStore?: ConnectorStore
  mcpSettingsStore?: McpSettingsStore
  assistantConnectorStore?: AssistantConnectorStore
  /** Stage 4 of the team-connector promotion: enables team-exposure grant consumption. */
  connectorGrantStore?: import('../db/connector-grant-store.js').ConnectorGrantStore
  /** Stage 5: enables team-native connector_instance consumption. */
  connectorInstanceStore?: import('../db/connector-instance-store.js').ConnectorInstanceStore
  workspaceToolPolicyStore?: import('../db/workspace-tool-policy-store.js').WorkspaceToolPolicyStore
  knowledgeStore?: KnowledgeStoreInterface
  /** Workspace capture categories; absent/empty keeps interactive KB writes dark. */
  knowledgeCaptureRuleStore?: import('../knowledge/capture-rules.js').KnowledgeCaptureRuleStore
  gdriveFilesStore?: GDriveFilesStore
  /** Workspace files store (Q3 §10). When set + the assistant has the
   *  `files` capability + `assistant.workspaceId` is bound, the
   *  `# Workspace Files` L1 block is injected. Optional. */
  workspaceFilesStore?: import('@use-brian/core/workspace-files/types.js').WorkspaceFilesStore
  /** Files orchestration API. When set, the pipeline wires a per-turn
   *  `AttachmentCollector` into the tool context (enabling `sendFile`) and
   *  resolves collected attachments to bytes (`readBytes`) at
   *  `turn_complete` for document delivery. Absent (dev without a blob
   *  client) → `sendFile` errors honestly on its missing-collector gate. */
  filesApi?: FilesApi
  /** Upload-cache reader, so a photo just attached to this turn can be
   *  promoted on demand (Shopify product images). Chat/channel paths only. */
  readCachedFile?: (id: string, ctx: import('@use-brian/agent-runtime/security/access-context.js').AccessContext) => Promise<import('@use-brian/core/files/types.js').CachedFile | null>
  /**
   * Promotes an over-threshold paste to a durable workspace_files artifact
   * (large-content-artifacts §Phase 3.2, decision D6). Wired once at boot from
   * the channel route options. Absent/null ⇒ pastes pass through untouched.
   * See use-brian/packages/api/src/files/artifact-promote.ts.
   */
  artifactPromoter?: ArtifactPromoter | null
  skillStore?: SkillStore
  /**
   * Workspace-skill surface for `injectSkills`. Both were absent here until
   * mig 492, which meant messaging channels could only see the legacy
   * slug-keyed skill toggles — never the `workspace_skill_enablement`
   * allowlist, and never the `all_assistants` flag. A workspace skill that was
   * plainly enabled in the web app was simply not offered on Telegram.
   */
  workflowStore?: import('@use-brian/core/workflow/types.js').WorkflowStore
  workspaceSkillStore?: WorkspaceSkillStore
  workspaceSkillEnablementStore?: import('../db/workspace-skill-enablement-store.js').WorkspaceSkillEnablementStore
  workspaceSkillFilesStore?: import('../db/workspace-skill-files-store.js').WorkspaceSkillFilesStore
  invocationBuffer?: import('@use-brian/core/skills/invocation-buffer.js').SkillInvocationBuffer
  workerManager?: import('@use-brian/core/workers/worker.js').WorkerManager
  episodicStore?: EpisodicStore
  sessionStateStore?: SessionStateStore
  /** Canonical CRM email drafts and per-conversation active anchor. */
  crmEmailDraftStore?: CrmEmailDraftStore
  capabilityStore: CapabilityStore

  // ── Channel hooks ──
  hooks: ChannelHooks

  /**
   * Mutable ref populated by the pipeline after session creation.
   * Channels that need the session ID in hooks (e.g., WhatsApp confirmation
   * store) pass an empty object and read `.id` after the pipeline fills it.
   */
  sessionRef?: { id?: string }

  /**
   * Per-message author for collaborative `mode='draft'` sessions.
   * Stamped on both the user message and any assistant messages
   * persisted from this turn so peer viewers in the team's draft
   * session see "alice asked, bob refined" style attribution.
   * Other channels (and personal sessions) leave this null. See
   * `docs/architecture/feed/draft-sessions.md`.
   */
  senderUserId?: string | null

  /**
   * Voice-transcription result that ran BEFORE the pipeline (channels
   * transcribe up-front so the transcript is part of `messageText`).
   * Usage is recorded here as `overhead:transcription` once we have a
   * stored user_message_id.
   */
  voiceTranscriptionUsage?: {
    usage: TokenUsage | null
    model: string
    /** Duration of the voice note, when the channel handler measured it. */
    audioSeconds?: number
  } | null
}

// ── Large-paste intercept ────────────────────────────────────────

/**
 * Central large-paste promotion (large-content-artifacts §Phase 3.2, decision
 * D6). A giant text paste arriving over any messaging channel is promoted to a
 * durable workspace_files artifact; the returned `messageText` +
 * `userContentBlocks` carry the manifest + head excerpt in place of the blob,
 * so neither the persisted user turn nor the LLM input inlines the raw content.
 *
 * Returns the inputs untouched (a paste is never lost) when there is no
 * `rawUserText`, no promoter, no workspace, the paste is below the token
 * threshold, promotion fails, or `rawUserText` is not the literal tail of
 * `messageText` (a shape we can't splice — the adapter prefixed a voice
 * transcript or edit wrapper). The rebuilt `userContentBlocks` reaches BOTH
 * the stored row and the LLM turn because the pipeline re-reads the persisted
 * user message from the DB before the query loop.
 *
 * Tagged `[COMP:api/channel-paste-promotion]`.
 */
export async function promoteChannelPaste(input: {
  rawUserText: string | undefined
  messageText: string
  userContentBlocks: ContentBlock[]
  workspaceId: string | null
  actingUserId: string
  assistantId: string
  artifactPromoter: ArtifactPromoter | null | undefined
  channelType: string
}): Promise<{ messageText: string; userContentBlocks: ContentBlock[] }> {
  const { rawUserText, messageText, userContentBlocks, workspaceId, artifactPromoter } = input
  if (!rawUserText || !artifactPromoter || !workspaceId || !shouldPromotePaste(rawUserText)) {
    return { messageText, userContentBlocks }
  }
  if (!messageText.endsWith(rawUserText)) {
    console.warn(
      `[${input.channelType}] paste-promotion: message text does not end with the raw paste; keeping original`,
    )
    return { messageText, userContentBlocks }
  }
  try {
    const promoted = await promotePastedText({
      text: rawUserText,
      workspaceId,
      actingUserId: input.actingUserId,
      assistantId: input.assistantId,
      promote: artifactPromoter,
    })
    if (!promoted) return { messageText, userContentBlocks }
    const splice = (s: string): string => s.slice(0, s.length - rawUserText.length) + promoted.replaced
    return {
      messageText: splice(messageText),
      userContentBlocks: userContentBlocks.map((block) =>
        block.type === 'text' && block.text.endsWith(rawUserText)
          ? { ...block, text: splice(block.text) }
          : block,
      ),
    }
  } catch (err) {
    console.error(`[${input.channelType}] paste-promotion failed (keeping original):`, err)
    return { messageText, userContentBlocks }
  }
}

/** Empty-delivery notice when the owner has no potential tool effect. */
export const EMPTY_DELIVERY_NOTICE =
  'I could not produce a reply to that message. Please send it again, or rephrase it.'

/**
 * Connector access for a channel turn. Normal channel users keep the existing
 * connector path. An explicit external guest needs the integration owner's
 * opt-in because the tools act through credentials granted to the routed
 * assistant rather than credentials owned by the guest.
 */
export function connectorToolsAllowedForChannelTurn(
  externalGuest: boolean,
  externalGuestConnectorTools: boolean | undefined,
): boolean {
  return !externalGuest || externalGuestConnectorTools === true
}

/**
 * Does this transcript row count as audience evidence for a channel turn?
 * In a group, a row carrying a provider message id was already shown to the
 * group, so it can never be more restricted than the group's audience: its
 * stamp is the room's read floor, not something the turn read. That holds for
 * the inbound message as much as for history. Counting it made a room whose
 * floor was fixed above the group's approval (by whichever bot created it)
 * refuse every turn, 2026-10-13.
 */
export function countsAsGroupAudienceEvidence(
  row: { channelMessageId: string | null },
  isGroupChat: boolean,
): boolean {
  return !isGroupChat || row.channelMessageId === null
}

/** Preserve canonical identity and labels while retaining this delivery's
 * richer attachment blocks. Only already-admitted history may be overlaid. */
export function overlayCurrentRoomMessage<T extends { id: string; content: unknown }>(
  readableRows: readonly T[], current: { id: string; content: unknown },
): T[] | null {
  if (!readableRows.some(row => row.id === current.id)) return null
  const overlaid = readableRows.map(row => {
    if (row.id !== current.id) return row
    const overlay = { ...row, content: current.content }
    return bindScopeSources(overlay, boundScopeSources(row))
  })
  return bindScopeSources(overlaid, boundScopeSources(readableRows))
}

/** Keep exact-audience transcript history without laundering hidden results. */
export async function filterChannelHistoryForAudience<T extends {
  channelMessageId: string | null
}>(params: {
  rows: readonly T[]
  group: boolean
  ceiling?: AccessCeiling
  readerCeiling?: AccessCeiling
  validate?: (evidence: ScopeEvidence, ceiling: AccessCeiling) => Promise<unknown>
  propagateVerificationFailures?: boolean
}): Promise<T[]> {
  if (!params.group || !params.ceiling) return [...params.rows]
  const validate = params.validate ?? validateAudienceScopeEvidence
  const verifiedFor = async (row: T, ceiling: AccessCeiling): Promise<boolean> => {
    try {
      await validate(scopeEvidenceFromRows([row]), ceiling)
      return true
    } catch (error) {
      const diagnostic = scopeEvidenceFailureOf(error)
      if (params.propagateVerificationFailures && (!diagnostic || diagnostic === 'verification_error' || diagnostic === 'source_unverifiable')) throw error
      return false
    }
  }
  const decisions = await Promise.all(params.rows.map(async (row) => {
    if (params.readerCeiling) {
      if (!boundScopeSources(row).length) return false
      if (!await verifiedFor(row, params.readerCeiling)) return false
    }
    if (row.channelMessageId !== null) return true
    if (!boundScopeSources(row).length) return false
    return verifiedFor(row, params.ceiling!)
  }))
  return params.rows.filter((_, index) => decisions[index])
}

type ConnectorTurnScopeResolver = (
  input: ResolveTurnScopeInput,
) => Promise<ResolvedTurnScope>

/**
 * A connector toggle/room cannot replace the authenticated sender. Resolve its
 * current native floor and retain the narrower turn/audience/credential envelope.
 */
export async function resolveConnectorTurnScopeForChannelTurn(
  input: {
    /** Legacy setting retained for call compatibility; it never widens authority. */
    useAssistantConnectorAuthority: boolean
    dataTurnScope: ResolvedTurnScope
    userId: string
    assistant: ResolveTurnScopeInput['assistant']
    workspaceId: string | null
    session: ResolveTurnScopeInput['session']
  },
  resolveScope: ConnectorTurnScopeResolver = facts => resolveConnectorNativeTurnScopeSystem(facts, resolveTurnScopeSystem),
): Promise<ResolvedTurnScope> {
  if (!input.workspaceId) return input.dataTurnScope
  const initiator = await resolveScope({
    userId: input.userId,
    assistant: input.assistant,
    workspaceId: input.workspaceId,
    session: input.session,
    memberMode: 'member',
  })
  if (initiator.access.userId !== input.userId || initiator.access.workspaceId !== input.workspaceId
    || initiator.access.assistantId !== input.assistant.id) throw new Error('connector_actor_mismatch')
  return narrowConnectorTurnScope(input.dataTurnScope, initiator)
}

// ── Pipeline ─────────────────────────────────────────────────────

type ChannelSpeakerAccount = {
  provenance: 'registered' | 'shadow' | 'unknown'
  name: string | null
  email: string | null
}

/**
 * Account facts safe to present to the model and opted-in connectors. A
 * cached channel profile email does not prove a registered sign-in account.
 * See channel-user-identity.md, "Non-member senders".
 */
export function resolveChannelSpeakerAccount(user: {
  authProvider: string | null
  name: string | null
  email: string | null
} | null | undefined): ChannelSpeakerAccount {
  const provenance = user?.authProvider === 'channel'
    ? 'shadow'
    : ['email', 'google', 'oidc'].includes(user?.authProvider ?? '') ? 'registered' : 'unknown'
  return {
    provenance,
    name: provenance === 'registered' || !user?.name?.includes('@') ? user?.name ?? null : null,
    email: provenance === 'registered' ? user?.email ?? null : null,
  }
}

/**
 * Private-runtime block for a sender who is not a member of the assistant's
 * workspace. Model-facing (system channel), never delivered verbatim; keeps
 * the wording plain because the model paraphrases it to the user.
 * Exported for `[COMP:api/channel-pipeline/non-member-sender]`.
 */
export function buildNonMemberSenderBlock(args: {
  channelType: string
  senderAccount: ChannelSpeakerAccount
  /** Legacy call compatibility only. Enablement cannot create native staff authority. */
  assistantConnectorTools?: boolean
}): string {
  const { provenance, email: accountEmail, name: senderName } = args.senderAccount
  const who = accountEmail
    ? `${senderName ? `${senderName} <${accountEmail}>` : accountEmail}`
    : (senderName ?? 'this sender')
  const identity = provenance === 'registered'
    ? `Their ${args.channelType} account resolves to ${accountEmail ? `the registered Use Brian account ${accountEmail}` : 'a registered Use Brian account'}, and that account is not a member of this workspace.`
    : `Their ${args.channelType} account could not be matched to a member of this workspace. ${provenance === 'shadow' ? 'It is represented by a channel-only identity, not a verified Use Brian sign-in account.' : 'Its Use Brian sign-in identity has not been verified.'}`
  return (
    '# Sender is not a workspace member\n\n' +
    `You are answering ${who}, who is NOT a member of this assistant's workspace. ` +
    'Every workspace-native read (workflows, tasks, pages, brain, contacts, deals) will come back empty or "not found" for them. ' +
    'That is an access boundary, not a missing record: do NOT report "no workflows", "no tasks", "not found" or "not visible in this workspace" as fact, do not ask them to open a different workspace, and do not retry lookups. ' +
    'A channel connector setting does not grant this sender staff authority. Do not use protected connectors or claim that enabled assistant tools are available to them. ' +
    `If they ask about workspace-native data or ask you to act on it, tell them plainly: ${identity} ` +
    (provenance === 'registered' ? '' : 'Do not disclose a channel profile email, present it as their Use Brian sign-in account, or tell an admin to invite it. ') +
    'Give verified linking as the primary remedy: sign in to the Use Brian account they normally use, then link this ' +
    `${args.channelType} account from Settings -> Account -> Connected accounts and re-send the message. ` +
    'The linked account must be a workspace member; linking does not itself grant membership. ' +
    'An alternative is for a workspace admin to invite their confirmed actual Use Brian sign-in email. Ask them to confirm that email rather than guessing from a channel profile. ' +
    'Everything they say in this chat is still answerable from what they provide here.'
  )
}

/**
 * Everything the pipeline owes the rest of the system for one `tool_result`
 * event: the realtime brain repaint, the `tool_executed` analytics row, and the
 * external-API cost row.
 *
 * The last two did not exist here at all. `tool_executed` was emitted ONLY by
 * `routes/chat.ts` (with `channelType` hardcoded to `'web'`) and by the callee
 * executor, so every messaging channel wrote NOTHING per tool call while
 * genuinely running tools: between 2026-08-12 and 2026-08-19, Telegram logged
 * 123 turns and 0 tool events and Slack 52 turns and 0, against 142 persisted
 * session messages carrying `tool_use` blocks on those same Telegram sessions.
 * Nothing surfaced it, because a missing row looks exactly like a tool that was
 * never called — so the admin per-tool rollups, the sentiment stores, and the
 * product-sentiment tool all reported "channels never use tools" as fact.
 *
 * The same blindness cost real money. `recordExternalCostFromMeta` is the ONE
 * seam that turns `ToolResult.meta.externalCost_*` into a billable row, and the
 * channel lane never called it: an identical `webSearch` billed the workspace
 * from web chat and nothing at all from Telegram.
 *
 * Two identities, deliberately different, mirroring the split the main turn
 * already makes at `turn_complete`:
 *
 *  - **analytics → `userId`** (the channel user). These are activity events;
 *    per-user monitoring must see the person who actually typed.
 *  - **usage → `billingUserId`** (the workspace / personal owner). Spend
 *    follows the payer, never the possibly-shadow chatter.
 *
 * `channelType` is always the pipeline's real channel. Hardcoding `'web'` is
 * what made the chat route's rows unusable for answering "which channel uses
 * which tool" in the first place.
 *
 * Metadata mirrors the chat + executor shape exactly - `tool_name`, `success`,
 * a conditional short `error_message`, then the tool's own `ToolResultMeta` -
 * so an admin rollup can treat a channel row and a web row identically. Never
 * tool input or output content. Preflight calls also carry worker attribution.
 *
 * Synchronous and total: analytics logging and cost metering are both
 * fire-and-forget by construction, so a metering failure can never fail the
 * user's turn.
 *
 * [COMP:api/channel-tool-observability]
 */
export function recordChannelToolResults(input: {
  results: ContentBlock[]
  metaByToolUseId?: Record<string, ToolResultMeta>
  analytics: AnalyticsLogger | undefined
  usageStore: UsageStore | undefined
  /** Channel user — the analytics actor. */
  userId: string
  /** Resolved billing party — pays for external API spend. */
  billingUserId: string
  assistantId: string
  sessionId: string
  workspaceId: string | null
  /**
   * Folds the tool's external spend into the SAME credit unit as the turn that
   * spent it: the credit derivation groups by `COALESCE(user_message_id, id)`,
   * so a stamped row adds COGS visibility without adding a credit. The chat
   * route stamps it too - this is parity, not a new policy.
   */
  userMessageId: string
  userPlan: string
  channelType: string
  workerId?: string
  /** The current channel owner awaits these already-observed tool costs. */
  pendingUsage?: Promise<void>[]
}): void {
  for (const block of input.results) {
    if (block.type !== 'tool_result') continue
    // Realtime parity with the web chat lane (realtime-sync): a brain write
    // from a Telegram / Slack / Feishu-Lark / WhatsApp turn must repaint an open brain page
    // the same way a web-chat write does. Same fire-and-forget map lookup
    // chat.ts uses.
    notifyBrainWriteIfMatch(input.workspaceId, block.name, block.isError ?? false)

    const toolMeta = input.metaByToolUseId?.[block.toolUseId]
    const extraMeta: Record<string, ReturnType<typeof sanitizeAnalytics> | number | boolean> = {}
    if (toolMeta) {
      for (const [k, v] of Object.entries(toolMeta)) {
        extraMeta[k] = typeof v === 'string' ? sanitizeAnalytics(v) : v
      }
    }
    input.analytics?.logEvent({
      userId: input.userId,
      assistantId: input.assistantId,
      sessionId: input.sessionId,
      eventName: 'tool_executed',
      channelType: input.channelType,
      metadata: {
        tool_name: sanitizeAnalytics(block.name),
        success: !(block.isError ?? false),
        ...(block.isError
          ? { error_message: sanitizeAnalytics(block.content.replace(/\s+/g, ' ').trim().slice(0, 200)) }
          : {}),
        ...extraMeta,
        ...(input.workerId ? {
          in_worker: true, worker_id: sanitizeAnalytics(input.workerId), phase: sanitizeAnalytics('preflight'),
        } : {}),
      },
    })
    const externalUsage = recordExternalCostFromMeta({
      toolMeta,
      usageStore: input.usageStore,
      userId: input.billingUserId,
      assistantId: input.assistantId,
      sessionId: input.sessionId,
      userMessageId: input.userMessageId,
      userPlan: input.userPlan,
      channelType: input.channelType,
      analytics: input.analytics,
    })
    input.pendingUsage?.push(externalUsage)
  }
}

export async function processChannelMessage(params: ChannelPipelineParams): Promise<void> {
  // Inference wiring resolves through the turn kernel's boot registration when
  // a route did not thread it (CLAUDE.md: "Workspace custom LLM must reach
  // every channel turn").
  params = withTurnInference(params)
  // Split-admission routes have already sent handled replies. A stopped turn
  // must not re-enter admission or start conversational work after media intake.
  if (params.admittedAnswerContext?.kind === 'handled' || params.abortController.signal.aborted) return
  const transportHooks = params.hooks
  let processingStarted = false
  let cleanupCalled = false
  let channelStopRequested = false
  const hooks: ChannelHooks = {
    ...transportHooks,
    async onProcessingStart() {
      // A provider can create its status before failing its start request.
      // Even that partial start belongs to this invocation's cleanup.
      processingStarted = true
      await transportHooks.onProcessingStart?.()
    },
    async onCleanup() {
      if (cleanupCalled) return
      cleanupCalled = true
      await transportHooks.onCleanup?.()
    },
  }
  const messageId = params.incomingMessage?.messageId ?? params.incomingChannelMessageId
  const unregister = params.interactionScope ? channelConfirmations.registerTurn(
    params.interactionScope, params.abortController, {
      messageId: messageId == null ? undefined : String(messageId),
      onAbort: () => {
        channelStopRequested = true
        return transportHooks.sendStopped?.() ?? transportHooks.sendResponse('Stopped.')
      },
      // A room's turn records who addressed it: they (or an admin) answer
      // its confirmations, while any reader may Stop it.
      ...(params.interactionScope.senderId === ROOM_INTERACTION_SENDER && params.actorChannelId
        ? { addresserId: params.actorChannelId }
        : {}),
    },
  ) : undefined
  // One SQL ledger spans this adapter and its owner (turn-kernel.md
  // "Per-turn SQL accounting phases"); recording off, it enters no frame.
  const sqlScope = openTurnSqlScope()
  let releaseSlot: (() => void) | undefined
  try {
    // Register Stop before queuing, but defer context and model work until admission.
    const slot = acquireChannelSlot(params.abortController.signal)
    if (slot) {
      try { releaseSlot = await slot }
      catch (error) { if (params.abortController.signal.aborted) return; throw error }
      if (params.abortController.signal.aborted) return
    }
    const run = () => sqlScope.run(() => processChannelMessageTurn({ ...params, hooks }, () => channelStopRequested, sqlScope))
    const providerRoom = params.conversationContext
    const identity = providerRoom?.providerContextIdentity
    const providerSender = params.incomingMessage?.userId
    const epoch = providerRoom?.providerContextGeneration
    if (providerRoom?.workspaceId && identity && epoch != null &&
      identity.integrationId === params.channelIntegrationId && providerSender && messageId != null &&
      params.channelType === 'telegram' && params.isGroupChat && params.isIdentified && params.senderLinkedIdentity &&
      providerRoom.channelId === params.channelId && providerRoom.assistantId === params.assistant.id &&
      providerRoom.workspaceId === params.assistant.workspaceId) {
      await withProviderConversationEvidence({
        workspaceId: providerRoom.workspaceId, actorId: params.userId, sessionId: providerRoom.id,
        assistantId: providerRoom.assistantId, address: providerRoom.channelId, integrationId: identity.integrationId,
        botId: identity.botId, epoch, speakerId: String(providerSender), incomingId: String(messageId),
        assertCurrent: () => assertTelegramConversationCurrent(providerRoom),
      }, run)
    } else await run()
  } finally {
    releaseSlot?.()
    try {
      if (processingStarted) await hooks.onCleanup?.()
    } finally {
      unregister?.()
    }
  }
}

async function processChannelMessageTurn(params: ChannelPipelineParams, channelStopRequested: () => boolean, sqlScope?: TurnSqlScope): Promise<void> {
  const turnStartedAt = new Date()
  const timing = createTurnTiming()
  const {
    userId, ownerId, assistant, isIdentified,
    channelType, channelId, actorChannelId, actorDisplayName, mediaEpisodeId, isGroupChat,
    modelAlias, adaptiveResearchEnabled, abortController,
    provider, systemPrompt, tools: inputTools, memoryStore, usageStore,
    analytics, connectorStore, mcpSettingsStore, assistantConnectorStore, connectorGrantStore, connectorInstanceStore, workspaceToolPolicyStore,
    knowledgeStore, knowledgeCaptureRuleStore, gdriveFilesStore, skillStore,
    workspaceSkillStore, workspaceSkillEnablementStore, workerManager,
    episodicStore, sessionStateStore, workspaceFilesStore, filesApi, readCachedFile,
    replyToMessageId, replyRaw, incomingChannelMessageId,
    voiceTranscriptionUsage,
    senderUserId,
    hooks,
    capabilityStore,
  } = params
  let tools = inputTools
  const incoming = params.incomingMessage ?? params.archiveIncoming
  const questionBinding = params.interactionScope && incoming ? {
    integrationId: params.interactionScope.integrationId,
    assistantId: assistant.id, userId, incoming,
    sessionId: params.interactionScope.sessionId,
  } : undefined
  const answerContext = await resolveChannelAnswerContext(params, questionBinding)
  if (abortController.signal.aborted) return
  if (answerContext.kind === 'handled') { await hooks.sendResponse(answerContext.reply); return }
  const questionAnswer = answerContext.questionAnswer
  const sessionChannelId = params.sessionChannelId ?? channelId
  // A group bound to the assistant's workspace is ONE room every sender
  // shares (unified-sessions §4.4, D15); anything else keeps its per-user row.
  const roomBinding = params.recording || params.conversationContext ? null : await resolveRoomBinding({
    assistant, channelType, channelIntegrationId: params.channelIntegrationId, isGroupChat,
  })
  const room = params.conversationContext ?? params.recording?.session ?? (roomBinding
    ? (await findOrCreateChannelRoom({
        ...roomBinding,
        assistantId: assistant.id,
        channelType,
        channelId: sessionChannelId,
        starterUserId: userId,
      })).room
    : null)
  const privateRecording = params.recording?.policy.destination === 'personal'
  // A sender who is not a member is a GUEST of a room (D1): answered at the
  // room's clearance, never isolated into the conversation-only guest lane.
  const externalGuest = roomTurnShape({
    inRoom: room !== null, isGroupChat, senderIsWorkspaceMember: false,
    senderLinkedIdentity: false, externalGuest: params.externalGuest === true, memberMode: undefined,
  }).externalGuest
  const publishSessionEvent = params.publishSessionEvent ?? noopPublishSessionEvent
  const externalGuestConnectorTools = externalGuest && params.externalGuestConnectorTools === true
  const connectorAuthority = params.connectorAuthority ?? 'sender'
  let connectorToolsAllowed = connectorAuthority !== 'disabled'
    && connectorToolsAllowedForChannelTurn(externalGuest, params.externalGuestConnectorTools)
  let useAssistantConnectorAuthority = connectorAuthority === 'assistant'
    || externalGuestConnectorTools
  // `messageText` + `userContentBlocks` are `let` — the large-paste intercept
  // below may rewrite them to a manifest + head excerpt before anything reads
  // them (classifier, persist, query loop).
  let messageText = questionAnswer ?? params.messageText
  let userContentBlocks = questionAnswer === undefined ? params.userContentBlocks
    : params.userContentBlocks.map(block => block.type === 'text' ? { ...block, text: questionAnswer! } : block)

  const refuseUnavailableContext = async (cause: ContextNotAvailableError | 'record_unreadable' | 'room_audience_mismatch', sessionId?: string) => {
    const diagnostic = typeof cause === 'string' ? { reason: cause } : { axis: cause.axis, reason: cause.reason }
    // Give operators a way to distinguish the refusing gate without exposing
    // Telegram addresses, message content, or inaccessible context to the chat.
    console.warn(`[${channelType}] channel context unavailable`, { sessionId, ...diagnostic })
    try {
      await hooks.sendError(new Error(CONTEXT_NOT_AVAILABLE_MESSAGE))
    } finally {
      await hooks.onCleanup?.()
    }
  }
  // ── Session ──
  const linkedFeishu = channelType === 'feishu' && !isGroupChat && isIdentified && assistant.workspaceId
    && params.linkedFeishuAccountId && params.linkedFeishuAccountGeneration && params.linkedFeishuAccountAssistantId !== undefined
    && actorChannelId && params.channelIntegrationId
    ? { accountLinkId: params.linkedFeishuAccountId, linkedAtGeneration: params.linkedFeishuAccountGeneration,
      linkedAssistantId: params.linkedFeishuAccountAssistantId, providerUserId: actorChannelId, integrationId: params.channelIntegrationId }
    : undefined
  let session: Session
  try {
    const address = { assistantId: assistant.id, userId, channelType, channelId: sessionChannelId,
      ...(isGroupChat ? { providerGroup: true } : {}) }
    if (linkedFeishu && params.credentialCurrent && !await params.credentialCurrent()) {
      throw new ContextNotAvailableError('workspace', 'not_a_member')
    }
    session = room ?? (linkedFeishu
      ? await findOrCreateSession({ ...address, workspaceId: assistant.workspaceId }, linkedFeishu)
      : await findOrCreateSession(address))
  } catch (err) {
    if (!(err instanceof ContextNotAvailableError)) throw err
    return refuseUnavailableContext(err)
  }
  const deliverResponse = hooks.sendResponse
  // Resolve credential/billing ownership before constructing execution facts.
  // It remains attribution only and never substitutes for the channel actor.
  const billingUserId = await billingPartyForAssistant({
    id: assistant.id,
    ownerUserId: assistant.workspaceId ? null : ownerId,
    workspaceId: assistant.workspaceId ?? null,
  })
  const senderWorkspaceRole = assistant.workspaceId
    ? await getWorkspaceRoleSystem(userId, assistant.workspaceId, true)
    : null
  const recordAddress: ChannelRecordAddress | null = assistant.workspaceId && !privateRecording && conversationAnchorWriteAdmissionActive()
    ? {session:{id:session.id,channelType:session.channelType,channelId:session.channelId},
        workspaceId:assistant.workspaceId,assistantId:assistant.id,userId,member:senderWorkspaceRole!==null,room:room!==null,
        integrationId:params.channelIntegrationId}
    : null
  const recordEnvelope = recordAddress ? await readVerifiedChannelEnvelope(recordAddress) : null
  if (recordAddress && !recordEnvelope) return refuseUnavailableContext('record_unreadable', session.id)
  // A provider-visible original post need not raise its own group's delivery
  // ceiling. Its exact row must nevertheless remain readable across effects.
  let currentGroupInput: (() => Promise<boolean>) | undefined
  let recentTextSelection: BoundTelegramHistorySelection | undefined
  const recordCurrent = async () => {
    const current = currentGroupInput ? await currentGroupInput()
      : !recordAddress || !recordEnvelope || !!await readVerifiedChannelEnvelope(recordAddress,recordEnvelope.version)
    return current && (!recentTextSelection || await recentTextSelection.isCurrent())
  }
  const channelWrite = !params.recording && recordAddress && recordEnvelope && verifiedChannelPublicationActive()
    ? {address:recordAddress,version:recordEnvelope.version,visibility:recordEnvelope.visibility} : undefined
  const memberMode = assistant.workspaceId === null
    ? undefined
    : senderWorkspaceRole === null
      ? 'external' as const
      : 'member' as const
  const senderIsWorkspaceMember = assistant.workspaceId === null
    ? isIdentified
    : senderWorkspaceRole !== null
  // The room's departures from a per-user group turn, in one graded table.
  const roomShape = roomTurnShape({
    inRoom: room !== null,
    isGroupChat,
    senderIsWorkspaceMember,
    senderLinkedIdentity: params.senderLinkedIdentity === true,
    externalGuest: params.externalGuest === true,
    memberMode,
  })
  let authorizeDeliveryAudience = createDeliveryAudienceAuthorizer({
    integrationStore: params.channelIntegrationStore,
  })
  const resolveDeliveryAudienceEnvelope = createDeliveryAudienceEnvelopeResolver({
    integrationStore: params.channelIntegrationStore,
  })
  // One audience definition for every surface (L16): a provider-group turn is
  // a shared audience even on a per-sender row.
  const turnPolicy = policyFor(session, { providerGroup: isGroupChat })
  const audienceInput = {
    workspaceId: assistant.workspaceId ?? '',
    assistantId: assistant.id,
    userId,
    channelType,
    channelId,
    sessionChannelId,
    channelIntegrationId: params.channelIntegrationId,
    recipientType: turnPolicy.deliveryCeiling.recipientType,
    // A DM from a non-member goes back to that same guest, judged as the
    // guest the turn ran as - never as a member lookup that cannot succeed.
    recipientMode: memberMode === 'external' ? 'external' as const : 'member' as const,
    // The verified sender of this group message gets their own personal
    // context here; see `groupSpeakerCeiling`.
    // D3: no speaker's personal context ever loads in a converged room.
    groupSpeaker: roomShape.groupSpeaker,
  }
  const audienceEnvelope = isGroupChat && assistant.workspaceId
    ? await resolveDeliveryAudienceEnvelope(audienceInput)
    : null
  if (audienceEnvelope && !audienceEnvelope.allowed) {
    throw new DeliveryAudienceUnverifiedError(audienceEnvelope.detail, audienceEnvelope.diagnostic, audienceEnvelope)
  }
  // Only the unchanged authored bytes of this provider delivery have independent
  // input authority. A resolved question, attachment or thread context has its
  // own provenance and cannot inherit the plain-text label.
  const authoredTelegramText = channelType === 'telegram' && (params.conversationContext || privateRecording) && questionAnswer === undefined
    && !params.workflowCallback && !params.conversationalAnswer && !params.providerVisibleContext && !params.realtimeThreadTarget
    && incoming?.text === messageText && userContentBlocks.length === 1 && userContentBlocks[0]?.type === 'text'
    && userContentBlocks[0].text === messageText ? incoming : undefined
  const groupInput = audienceEnvelope?.allowed ? telegramRoomInput(audienceEnvelope, authoredTelegramText) : undefined
  const unapprovedGroup = audienceEnvelope?.allowed === true && audienceEnvelope.source === 'public'
  const realtimeThreadTarget = unapprovedGroup ? undefined : params.realtimeThreadTarget
  const taskAuthority = realtimeThreadTarget
    ? {
        kind: 'realtime_thread_target' as const,
        targetId: realtimeThreadTarget.id,
        channelType: realtimeThreadTarget.channelType,
        channelRef: realtimeThreadTarget.conversationRef,
        threadRef: realtimeThreadTarget.threadRef,
        taskIds: realtimeThreadTarget.taskIds,
        expiresAt: realtimeThreadTarget.expiresAt.toISOString(),
      }
    : undefined

  const publicAudienceTurn = Boolean(params.conversationContext) || privateRecording || unapprovedGroup
  const currentAudienceMaximum = audienceEnvelope?.allowed
    ? async (): Promise<AccessCeiling | null> => {
        const current = await resolveDeliveryAudienceEnvelope(audienceInput)
        if (groupInput?.classification && !telegramInputClassificationCurrent(groupInput.classification, current)) return null
        return current.allowed && current.source === audienceEnvelope.source
          && current.ceiling.userId === audienceEnvelope.ceiling.userId
          && current.bindingRevision === audienceEnvelope.bindingRevision ? { ...current.ceiling, userId } : null
      }
    : undefined
  const isolatedAudience = externalGuest || publicAudienceTurn
  const audienceSystemPrompt = publicAudienceTurn
    ? `You are ${assistant.name}, a helpful assistant in a public group conversation. ` +
      'Use general knowledge and only information already visible in this conversation. ' +
      'Do not imply access to private workspace information or connected tools.' +
      (unapprovedGroup ? ' When asked to perform a workspace action, explain that a workspace owner or admin must approve this group for workspace access first.' : '')
    : systemPrompt
  if (publicAudienceTurn) {
    // An unapproved shared audience gets conversation only. Connected tools
    // and workspace-native capabilities remain unavailable until an owner or
    // admin approves an explicit envelope.
    connectorToolsAllowed = false
    useAssistantConnectorAuthority = false
  }
  let dataTurnScope
  let executionContext: ExecutionContext
  const storedDestination = recordEnvelope ? {
    clearance: recordEnvelope.cap, compartments: recordEnvelope.compartments, projectIds: recordEnvelope.projects,
  } : assistant.workspaceId && !privateRecording ? legacySessionDestination(session) : undefined
  const approvedDestination = audienceEnvelope?.allowed ? audienceEnvelope.ceiling : undefined
  const destination = storedDestination && approvedDestination
    ? intersectExecutionDestinations(storedDestination, approvedDestination)
    : storedDestination ?? approvedDestination
  try {
    const resolved = await resolveExecutionContextSystem({
      userId,
      assistant: {
        ...assistant,
        compartments: assistant.compartments ?? null,
      },
      workspaceId: assistant.workspaceId,
      session,
      // A room answers at the room's clearance whoever addresses it (D1): the
      // assistant's own ceilings, capped by the group's approved audience.
      memberMode: roomShape.memberMode,
      ignoreSessionBinding: isGroupChat,
      // A group reads only rows the whole group may see (decision D4),
      // unless the envelope names the speaker: a linked member speaking in
      // an approved group also reads their own personal rows.
      sharedAudience: !turnPolicy.context.personalMemory && !(audienceEnvelope?.allowed && audienceEnvelope.ceiling.userId),
      identity: senderIsWorkspaceMember
        ? { kind: 'attended', principal: { kind: 'workspace_member', userId, authenticationKind: 'verified_channel' } }
        : {
            kind: 'attended',
            principal: {
              kind: 'verified_channel_guest',
              userId,
              provider: channelType,
              externalId: actorChannelId ?? channelId,
            },
          },
      ownership: assistant.workspaceId
        ? { kind: 'workspace', workspaceId: assistant.workspaceId }
        : { kind: 'personal', ownerUserId: billingUserId },
      lifecycle: {
        abortSignal: abortController.signal,
        sessionId: session.id,
        channelType,
        channelId,
      },
      attribution: { billingUserId },
      sessionAuthority: privateRecording ? undefined : session,
      destination,
      credentialCurrent: params.conversationContext || recordAddress || isGroupChat && assistant.workspaceId && !privateRecording ? async () => {
        if(params.credentialCurrent && !await params.credentialCurrent())return false
        if (params.conversationContext) await assertTelegramConversationCurrent(params.conversationContext)
        return recordCurrent()
      } : params.credentialCurrent,
      ...(audienceEnvelope?.allowed
        ? {
            maximumAccess: {
              ...audienceEnvelope.ceiling,
              // Access-ceiling intersection is actor-preserving. Recipient
              // anonymity remains enforced by the separate delivery check.
              userId,
            },
            maximumAccessCurrent: currentAudienceMaximum,
          }
        : {}),
    })
    dataTurnScope = resolved.turnScope
    executionContext = resolved.executionContext
  } catch (err) {
    if (!(err instanceof ContextNotAvailableError)) throw err
    return refuseUnavailableContext(err, session.id)
  }
  if (room && groupInput && !(await mayReadGroupContext(pinAccessCeiling(dataTurnScope.access), groupInput.ceiling))) {
    return refuseUnavailableContext('room_audience_mismatch', session.id)
  }
  const providerInputId = incomingChannelMessageId ?? params.incomingMessage?.messageId
  if (room && providerInputId != null && !(await claimChannelRoomTurn({
    sessionId: room.id, assistantId: assistant.id, channelMessageId: String(providerInputId),
  }))) {
    await hooks.onCleanup?.()
    return
  }
  const scopeAccumulator = new ContextScopeAccumulator({
    compartments: dataTurnScope.writeCompartments,
    projectIds: dataTurnScope.writeProjectIds,
  })
  const authoredScope = params.recording ? recordingInputScope(params.recording) : room && assistant.workspaceId
    ? roomInputScope(room, assistant.workspaceId, groupInput?.ceiling)
    : sessionMessageInputScope({
        scope: dataTurnScope,
        workspaceId: assistant.workspaceId,
        userId,
        sharedAudience: hasWorkspaceConversationAudience(recordEnvelope?.visibility) || !turnPolicy.context.personalMemory,
      })
  const inputMessageScope = recordAddress && !recordAddress.member && !room && authoredScope
    ? {...authoredScope,userId:null,sensitivity:'public' as const,compartments:[],projectIds:[]} : authoredScope
  const outputMessageScope = room && !params.recording && assistant.workspaceId && audienceEnvelope?.allowed && destination
    ? roomInputScope(room, assistant.workspaceId, { ...audienceEnvelope.ceiling, ...destination }) : inputMessageScope
  if (room && !params.recording && outputMessageScope) await admitRoomInputScope(room, outputMessageScope)
  // Native history/parent admission keys on sessions.workspace_id. A projected
  // null (legacy personal resume before backfill) must not take that path.
  // Readers that omit the field keep the ownership-only gate.
  const nativeTranscriptAuthority = !privateRecording && executionContext.ownership.kind === 'workspace'
    && executionContext.identity.kind === 'attended'
    && executionContext.identity.principal.kind === 'workspace_member'
    && (session.workspaceId === undefined || session.workspaceId === executionContext.ownership.workspaceId)
    ? { execution: executionContext, accumulator: scopeAccumulator } : undefined
  // The native transcript credential admits the entire room. A turn admitted
  // only to separately classified text must select provider-visible messages
  // through the verified record and the per-row reader/audience projection.
  const roomHistoryCeiling = room && audienceEnvelope?.allowed ? {
    ...audienceEnvelope.ceiling, clearance: (room.effectiveClearance ?? 'internal') as AccessCeiling['clearance'],
    compartments: room.contextCompartments, projectIds: room.contextProjectId ? [room.contextProjectId] : [],
  } : undefined
  const textOnlyHistory = !!(roomHistoryCeiling && groupInput?.classification
    && !await mayReadGroupContext(pinAccessCeiling(dataTurnScope.access), roomHistoryCeiling))
  // Public conversation access admits the room's visible text. The native
  // classifier's body and annotation domains require separate workspace access.
  const projectRoomHistory = textOnlyHistory || Boolean(recordEnvelope && room && unapprovedGroup)
  const historyAuthority = projectRoomHistory ? undefined : nativeTranscriptAuthority
  // The owner's publication takes the native authority separately from the write.
  const publicationWrite = () => turnOutputWrite({ producer: `turn:${channelType}`, accumulator: scopeAccumulator, envelope: outputMessageScope })
  if (nativeTranscriptAuthority) {
    if (recordAddress && recordEnvelope) bindVerifiedChannelSelection(executionContext,{address:recordAddress,version:recordEnvelope.version})
    if (channelType === 'telegram' && room && isGroupChat && isIdentified && params.senderLinkedIdentity
      && params.channelIntegrationId && audienceEnvelope?.allowed && audienceEnvelope.source === 'binding') {
      bindVerifiedTelegramEvidence(executionContext)
    }
    if (recordEnvelope && room && isGroupChat && isIdentified && params.channelIntegrationId
      && audienceEnvelope?.allowed && audienceEnvelope.source === 'binding') {
      bindVerifiedThreadRoomEvidence(executionContext)
    }
    authorizeDeliveryAudience = createAttendedDeliveryAudienceAuthorizer(executionContext, {
      integrationStore: params.channelIntegrationStore,
    })
  }
  const authority = executionContext.security.authority
  const originalIdentity = executionContext.identity
  const originalOwnership = executionContext.ownership
  const assertLiveDestination = async (checkLease = !nativeTranscriptAuthority) => {
    if (params.conversationContext) await assertTelegramConversationCurrent(params.conversationContext)
    // The native authorizer owns the same original lease at entry and return.
    if (checkLease) await authority.assertCurrent()
    if ((recordEnvelope || currentGroupInput || recentTextSelection) && !await recordCurrent()) throw new AuthorityChangedError(false)
  }
  const assertActionAudience = (): Promise<void> => timing.time('audience_check', async () => {
    await admitCurrentDeliveryEvidence(scopeAccumulator, async evidence => {
      abortController.signal.throwIfAborted()
      await assertLiveDestination()
      if (recordEnvelope && !channelEvidenceFitsEnvelope(recordEnvelope, evidence)) {
        throw new DeliveryAudienceUnverifiedError(undefined, 'source_unverifiable')
      }
      const decision = await authorizeDeliveryAudience({ ...audienceInput, scopeEvidence: evidence })
      if (!decision.allowed) throw new DeliveryAudienceUnverifiedError(decision.detail, decision.diagnostic, decision)
      return decision.evidence
    }, () => {
      abortController.signal.throwIfAborted()
      if (recordEnvelope && !channelEvidenceFitsEnvelope(recordEnvelope, scopeAccumulator.evidence)) {
        throw new DeliveryAudienceUnverifiedError(undefined, 'source_reclassified')
      }
    })
  })
  const originalChannel = executionContext.lifecycle.channelId
  const originalSession = executionContext.lifecycle.sessionId
  const originalIntegration = params.channelIntegrationId
  const originalMessage = params.incomingMessage?.messageId
  const originalProviderChannel = params.incomingMessage?.channelId
  function assertReplyBinding() {
    if (executionContext.security.authority !== authority || executionContext.identity !== originalIdentity
      || executionContext.ownership !== originalOwnership || executionContext.lifecycle.channelId !== originalChannel
      || executionContext.lifecycle.sessionId !== originalSession || params.channelIntegrationId !== originalIntegration
      || (params.sessionChannelId ?? params.channelId) !== sessionChannelId || params.incomingMessage?.messageId !== originalMessage
      || params.incomingMessage?.channelId !== originalProviderChannel
      || params.channelId !== channelId || params.channelType !== channelType || params.hooks.sendResponse !== deliverResponse) {
      throw new AuthorityChangedError(false)
    }
  }
  let proveReplySources: ((evidence: ScopeEvidence) => Promise<ScopeEvidence>) | undefined
  const assertDeliveryAudience = createOriginalReplyAdmission({
    accumulator: scopeAccumulator,
    assertBound() {
      abortController.signal.throwIfAborted()
      assertReplyBinding()
    },
    admitEvidence: evidence => timing.time('audience_check', async () => {
      if (recordEnvelope && !channelEvidenceFitsEnvelope(recordEnvelope, evidence)) {
        throw new DeliveryAudienceUnverifiedError(undefined, 'source_unverifiable')
      }
      if (!proveReplySources) {
        await assertLiveDestination(true)
        await hooks.admitOriginalReplyTransport?.()
        const dependencies = { integrationStore: params.channelIntegrationStore }
        proveReplySources = nativeTranscriptAuthority
          ? await pinAttendedOriginalChannelRecipient(executionContext, audienceInput, dependencies)
          : await pinOriginalReplyRecipients(audienceInput, dependencies)
      }
      return proveReplySources(evidence)
    }),
  })
  const archiveRecipientCurrent = params.initialChatArchiveRecipientCurrent
  const assertArchiveRecipientCurrent = async () => {
    if (!archiveRecipientCurrent || !await archiveRecipientCurrent()
      || executionContext.security.authority !== authority || executionContext.identity !== originalIdentity
      || executionContext.ownership !== originalOwnership) throw new AuthorityChangedError(false)
  }
  const assertSelectedSourcesCurrent = async () => {
    if (currentGroupInput && !await currentGroupInput() || recentTextSelection && !await recentTextSelection.isCurrent()) {
      throw new AuthorityChangedError(false)
    }
  }
  const assertRetainedSourceEvidenceCurrent = async () => {
    if (proveReplySources && scopeAccumulator.evidence.sources?.length) {
      await admitCurrentDeliveryEvidence(scopeAccumulator, proveReplySources)
    }
  }
  const checkTelegramDispatch = async () => {
    await assertDeliveryAudience()
    await assertOriginalReplyInitialReadsCurrent(executionContext)
    abortController.signal.throwIfAborted()
  }
  const assertReplySourcesCurrent = async () => {
    await assertDeliveryAudience()
    await assertInitialReadEvidenceCurrent(executionContext)
    await assertSelectedSourcesCurrent()
    await assertRetainedSourceEvidenceCurrent()
    abortController.signal.throwIfAborted()
  }
  hooks.bindDeliveryAuthority?.({
    assertCurrent: assertReplySourcesCurrent,
    async assertRecipientCurrent() {
      assertReplyBinding()
      if (!proveReplySources) await assertLiveDestination(true)
    },
    assertActionCurrent: assertActionAudience,
    assertRetryCurrent: assertReplySourcesCurrent,
  })
  const telegramDispatch = (assertCurrent = checkTelegramDispatch): TelegramDispatchScope | undefined => {
    if (channelType !== 'telegram') return
    return {
      assertCurrent,
      assertRetryCurrent: assertReplySourcesCurrent,
    }
  }
  const emitStatus = async (message: string, protectedOutput = false) => {
    if (hooks.onStatusActivity) return hooks.onStatusActivity()
    if (!hooks.onStatus) return
    const check = telegramDispatch(protectedOutput ? assertReplySourcesCurrent : checkTelegramDispatch)
    if (protectedOutput && !check && !hooks.bindDeliveryAuthority) await assertReplySourcesCurrent()
    return check ? hooks.onStatus(message, check) : hooks.onStatus(message)
  }
  const sendTurnError = (error: Error) => telegramKnowledgeGroup(executionContext)
    ? hooks.sendError(error, {}) : hooks.sendError(error)
  /**
   * Every pre-generation audience check refuses the same way: one analytics
   * row and a reply to the person waiting. A refusal that escapes instead
   * unwinds into the channel route's detached catch and the person hears
   * nothing at all (the compaction-time check did exactly that until
   * 2026-10-03). Returns false when the turn must stop.
   */
  const deliveryAudienceAdmitsTurn = async (afterSlotWait = false): Promise<boolean> => {
    try {
      if (afterSlotWait) {
        if (executionContext.security.authority !== authority || executionContext.identity !== originalIdentity || executionContext.ownership !== originalOwnership) throw new AuthorityChangedError(false)
        await authority.assertCurrent()
      }
      await assertDeliveryAudience()
      return true
    } catch (err) {
      if (abortController.signal.aborted && err === abortController.signal.reason) return false
      if (!isAuthorityChangedError(err) && !isDeliveryAudienceUnverifiedError(err)) throw err
      console.warn(`[${channelType}] channel turn refused before generation:`, (err as Error).name,
        isDeliveryAudienceUnverifiedError(err) ? err.diagnostic ?? '' : '')
      // A refusal that ends the turn before any reply is exactly the one that
      // must leave a row: without it the only trace is a console line, and the
      // incident is invisible to the id-keyed SQL triage path.
      analytics?.logEvent({
        userId, assistantId: assistant.id, sessionId: session.id,
        eventName: 'chat_route_error', channelType,
        metadata: {
          error_type: sanitizeAnalytics((err as Error).name),
          stage: sanitizeAnalytics('pre_generation'),
          ...Object.fromEntries(Object.entries(deliveryFailureAnalytics(err)).map(([key, value]) => [key, sanitizeAnalytics(value)])),
          ...(isDeliveryAudienceUnverifiedError(err) && err.diagnostic
            ? { denial_diagnostic: sanitizeAnalytics(err.diagnostic) }
            : {}),
        },
      })
      if (!abortController.signal.aborted) {
        await hooks.sendError(err)
      }
      await hooks.onCleanup?.()
      return false
    }
  }

  const filterNativeRecord = async <T extends { id: string }>(rows: readonly T[]): Promise<T[]> => {
    if (!recordAddress || !recordEnvelope) return [...rows]
    const allowed = await readVerifiedChannelRecordIds(recordAddress,recordEnvelope.version,rows.map(row=>row.id))
    if (!allowed) throw new AuthorityChangedError(false)
    return rows.filter(row=>allowed.has(row.id))
  }
  const filterHistoryForAudience = async <T extends {
    id: string; channelMessageId: string | null
  }>(rows: readonly T[], propagateVerificationFailures?: boolean): Promise<T[]> => filterChannelHistoryForAudience({
    rows:await filterNativeRecord(rows),
    group: turnPolicy.deliveryCeiling.recipientType === 'group',
    ceiling: audienceEnvelope?.allowed ? audienceEnvelope.ceiling : undefined,
    propagateVerificationFailures,
    ...(room && audienceEnvelope?.allowed ? { readerCeiling: { ...pinAccessCeiling(dataTurnScope.access), userId: '',
      ...(dataTurnScope.access.departmentRead ? { departmentRead: { ...dataTurnScope.access.departmentRead, userId: '' } } : {}) } } : {}),
  })

  const storedTelegramHistory: Extract<TelegramHistorySource, {kind:'stored'}> = {
    kind: 'stored', sessionId: session.id, isGroupChat,
    assertCurrent: () => authority.assertCurrent(),
    project: rows => filterHistoryForAudience(rows, true),
    sources: rows => rows.filter(row => countsAsGroupAudienceEvidence(row, isGroupChat)).flatMap(boundScopeSources),
  }

  // Expose session ID to channel hooks (e.g., WhatsApp confirmation store)
  if (params.sessionRef) params.sessionRef.id = session.id

  // ── Budget gate — billing party pays ──
  // Post-089: billingPartyForAssistant is the single source of truth
  // for the paying user (team owner for team assistants, personal owner
  // otherwise). See docs/architecture/integrations/mcp.md.
  //
  // This is also the ONLY non-null user id this pipeline has. `ownerId` is
  // `assistants.owner_user_id`, NULL on every workspace-owned assistant since
  // the 089 ownership XOR flip, so a row written with `userId: ownerId` dies on
  // `usage_tracking.user_id`'s NOT NULL constraint for the majority of
  // production assistants — which is exactly what every `overhead:classifier`
  // row on official Telegram did until this was resolved here. Nothing below
  // may write a user column from `ownerId`; use `billingUserId`. It cannot be
  // null: `billingPartyForAssistant` throws when an assistant has neither a
  // workspace nor a personal owner, and it throws HERE, before the first
  // overhead call, rather than at a silent per-row catch.
  let budgetStatus: 'ok' | 'downgraded' | 'blocked' = 'ok'
  // Billing is per-workspace (migration 143) — the plan + budget windows
  // are the assistant's workspace's.
  const workspacePlan = assistant.workspaceId
    ? await getWorkspacePlan(assistant.workspaceId)
    : 'free'
  if (usageStore && assistant.workspaceId) {
    const gate = await checkUsageBudget(assistant.workspaceId, workspacePlan, params.checkCreditBudget)
    budgetStatus = gate.status
    if (gate.status === 'blocked') {
      await hooks.sendError(new ChannelPlanRequiredError())
      return
    }
    if (
      gate.status === 'downgraded'
      && !session.downgradeNoticeSent
      && wouldBudgetDowngradeAffectModel(modelAlias, workspacePlan)
    ) {
      const pinMessageId = (await hooks.onDowngraded?.(gate.resetsAt)) ?? null
      await markDowngradeNoticeSent(session.id, pinMessageId)
    } else if (gate.status === 'ok' && session.downgradeNoticeSent) {
      await hooks.onBudgetOk?.(session.downgradeNoticePinMessageId)
      await clearDowngradeNotice(session.id)
    }
  }
  // Progress starts only after native authority, audience and budget admission,
  // but before any auxiliary model call or context/tool preparation.
  if (abortController.signal.aborted) return
  if (!(await deliveryAudienceAdmitsTurn())) return
  if (abortController.signal.aborted) return
  // The original kernel owner covers setup as well as the main loop. A
  // competing request must not perform auxiliary inference/tools while it waits.
  let turnOwner: AssistantTurn
  try {
    turnOwner = await openAssistantTurn({ sessionId: session.id, policy: turnPolicy,
      abortController, assistantId: assistant.id, startedAt: turnStartedAt, waitForSlot: waitForTurnSlot,
      onReclaimed: outcome => publishTurnCompleted({ sessionId: session.id, senderUserId: null,
        publishSessionEvent, turnId: outcome.turnId, reason: outcome.reason }),
      sqlScope,
    })
  } catch (error) {
    if (!(error instanceof TurnRefusal)) {
      if (!abortController.signal.aborted) throw error
      await hooks.onCleanup?.()
      return
    }
    if (!abortController.signal.aborted) await hooks.sendResponse(CHANNEL_TURN_BUSY_NOTICE)
    await hooks.onCleanup?.()
    return
  }
  let turnFailed = true
  const pendingUsage: Promise<void>[] = []
  let captureFollowup: (() => Promise<void>) | undefined
  let userMessageIdForUsage: string | undefined
  let preparationUsageSettled = false
  const settlePreparationUsage = async () => {
    if (preparationUsageSettled) return
    preparationUsageSettled = true
    if (voiceTranscriptionUsage) await recordOverheadUsage({
      usageStore, userId: billingUserId, actorUserId: userId,
      assistantId: assistant.id, sessionId: session.id, userMessageId: userMessageIdForUsage,
      model: voiceTranscriptionUsage.model, usage: voiceTranscriptionUsage.usage,
      source: 'overhead:transcription', triggerKey: 'voice_message_transcription',
      ...(voiceTranscriptionUsage.audioSeconds !== undefined ? { audioSeconds: voiceTranscriptionUsage.audioSeconds } : {}),
    })
  }
  try {
  // Preserve the original execution lease across a slot wait; claiming is not
  // fresh permission and does not enroll facts read after a revocation.
  if (abortController.signal.aborted || !(await deliveryAudienceAdmitsTurn(true))) return
  if (abortController.signal.aborted) return
  await hooks.onProcessingStart?.()
  if (abortController.signal.aborted) return
  if (recordEnvelope && nativeTranscriptAuthority && audienceEnvelope?.allowed && audienceEnvelope.source === 'binding') {
    bindProviderConversationTurn(executionContext, turnOwner.token, recordEnvelope.version)
    const telegram = params.telegramProviderIdentity
    if (channelType === 'telegram' && room && isGroupChat && isIdentified && params.senderLinkedIdentity
        && recordAddress?.member && executionContext.security.access.sharedAudience && !audienceEnvelope.ceiling.userId
        && telegram && telegram.integrationId === params.channelIntegrationId
        && session.channelId === channelId && incoming?.channelId === channelId && incoming.messageId && incoming.userId) {
      bindTelegramKnowledgeGroup(executionContext, {
        sessionId: session.id, address: channelId, integrationId: telegram.integrationId, botId: telegram.botId,
        generation: telegram.generation, envelopeVersion: recordEnvelope.version, lease: turnOwner.token,
        speakerId: incoming.userId, incomingId: incoming.messageId,
      })
    }
  }

  turnOwner.bindModelPreparation({ kind: 'execution', toolProfile: 'channel', execution: executionContext, scopeAccumulator, assertCurrent: assertDeliveryAudience },
    { provider: provider, configuredProviders: params.configuredProviders,
          resolveWorkspaceCustomLlm: params.resolveWorkspaceCustomLlm?.bind(params) ?? null,
          resolveLegacyByoKey: null,
          buildLegacyByoProvider: null })
  const loadBackground = async () => {
    const model = await turnOwner.prepareBackgroundModel(params.backgroundModel === undefined
      ? { configuredDefault: true } : { model: params.backgroundModel })
    const attribution = { modelTier: 'standard', providerKeySource: model.providerKeySource }
    return { backgroundLlmRuntime: model.customLlm, backgroundProvider: model.provider,
      backgroundLaneModel: model.model!, backgroundUsageAttribution: attribution }
  }
  let background: ReturnType<typeof loadBackground> | undefined
  const getBackground = () => background ??= loadBackground()
  // ── Large-paste promotion (large-content-artifacts §Phase 3.2) ──
  // Runs before the message is classified, persisted, or fed to the model, so
  // a giant paste never reaches the classifier or the query loop as a blob.
  // Failure keeps the original text. See `promoteChannelPaste` above.
  if (!isolatedAudience) {
    ;({ messageText, userContentBlocks } = await promoteChannelPaste({
      rawUserText: params.rawUserText,
      messageText,
      userContentBlocks,
      workspaceId: assistant.workspaceId,
      actingUserId: userId,
      assistantId: assistant.id,
      artifactPromoter: params.artifactPromoter,
      channelType,
    }))
  }

  // Persist authored input before deriving native topic/reply annotations.
  let createdUserMessage = true
  const persistUserMessage = async (client?: Parameters<typeof addSessionMessage>[1]) => {
    const input = {
      sessionId: session.id,
      role: 'user' as const,
      content: params.conversationContext ? userContentBlocks.map(block => block.type === 'text' ? block
        : { type: 'text' as const, text: `[${block.type}]` }) : userContentBlocks,
      replyToText: null,
      topicLabel: null,
      topicConfidence: null,
      channelMessageId: (room ? providerInputId : incomingChannelMessageId) != null
        ? String(room ? providerInputId : incomingChannelMessageId) : null,
      senderUserId: roomShape.attributeSenders ? userId : senderUserId ?? null,
      scope: inputMessageScope,
      inputClassification: params.conversationContext ? groupInput?.classification : undefined,
      ...(params.conversationContext?.providerContextIdentity && params.conversationContext.providerContextGeneration != null
        ? { providerContext: { identity: params.conversationContext.providerContextIdentity, generation: params.conversationContext.providerContextGeneration } } : {}),
    }
    const write = async (db?: Parameters<typeof addSessionMessage>[1]) => {
      if (channelWrite && db) {
        const floor = await pinVerifiedChannelPublication(db,channelWrite,turnOwner.token)
        if (!input.scope || !channelEvidenceFitsEnvelope(floor,input.scope)
          || hasWorkspaceConversationAudience(floor.visibility) && input.scope.userId!==null) throw new AuthorityChangedError(false)
      }
      if (!room) return addSessionMessage(input,db)
      const result = await appendChannelRoomMessage(input,db)
      createdUserMessage = result.created
      return result.message
    }
    if (!channelWrite || client) return write(client)
    const tx = await getPool().connect()
    try {
      await tx.query('BEGIN')
      const message = await write(tx)
      await commitTransaction(tx)
      return message
    } finally { await rollbackAndRelease(tx) }
  }
  const persistInboundMessage = async () => params.archiveIncoming && !params.archiveInboundAlreadyPersisted
    ? await persistInboundChatArchive({
        source: channelType,
        // `billingUserId`, not `ownerId`: the archive's `LiveArchiveContext`
        // declares `ownerUserId: string`, and on a workspace-owned assistant
        // `ownerId` is NULL. It survives that today (the binding resolves off
        // `workspaceId`, and `connector_instance.created_by` / the outbox's
        // `owner_user_id` are both nullable) — but it was writing a null into a
        // field typed non-null, and the workspace owner is the correct value.
        ownerUserId: billingUserId,
        workspaceId: assistant.workspaceId,
        connectorInstanceId: params.archiveConnectorInstanceId,
        assistantId: assistant.id,
        assistantName: assistant.name,
        conversationId: channelId,
        message: params.archiveIncoming,
      }, persistUserMessage)
    : await persistUserMessage()
  const userMessageRow = await persistInboundMessage()
  userMessageIdForUsage = userMessageRow.id

  const recorder = params.recording
  const installation = params.telegramProviderIdentity
  const workflowTurn = channelType === 'telegram' && recorder ? recordedWorkflowHandoff(tools,
    !isolatedAudience && recorder.policy.destination === 'workspace' && recorder.policy.enabled
    && recorder.workspaceId === assistant.workspaceId && recorder.session.id === session.id
    && recorder.policy.sessionId === session.id && recorder.policy.conversationId === channelId
    && recordEnvelope && installation && installation.integrationId === params.channelIntegrationId
    && isIdentified && senderIsWorkspaceMember && params.senderLinkedIdentity && incoming?.userId
    && incoming.channelId === channelId && incoming.messageId && incoming.messageId === userMessageRow.channelMessageId
    && (!isGroupChat || audienceEnvelope?.allowed && audienceEnvelope.source === 'binding') ? {
      workspaceId: recorder.workspaceId, sessionId: session.id, assistantId: assistant.id, actorId: userId,
      policyId: recorder.policy.id, sequence: userMessageRow.sequenceNum, messageId: incoming.messageId,
      replyTo: (replyRaw as { reply_to_message?: {forum_topic_created?: unknown} } | undefined)?.reply_to_message?.forum_topic_created
        ? null : replyToMessageId == null ? null : String(replyToMessageId),
      authoredText: incoming.telegramDecisionText,
      binding: { ...installation, address: channelId, revision: recorder.policy.revision, speakerId: incoming.userId,
        audience: audienceEnvelope?.allowed ? audienceEnvelope.bindingRevision ?? null : null, envelope: recordEnvelope?.version ?? null },
      execution: executionContext, assertCurrent: async () => {
        await assertActionAudience()
        const link = params.groupSpeakerLinkCurrent ?? params.telegramHistoryRecipientCurrent
        if (link && !await link()) throw new AuthorityChangedError(false)
      },
    } : undefined) : undefined
  if (workflowTurn) {
    tools = workflowTurn.tools
    await workflowTurn.reject()
  }

  const preparedModel = await turnOwner.prepareMainModel({ kind: 'channel', requestedAlias: modelAlias,
    plan: workspacePlan, budgetStatus, hasImage: turnHasInlineImage(userContentBlocks) })
  const { logicalModel, logicalTier, model, imageRoute } = preparedModel
  // The authored input is already durable when the selected model declines an image.
  let imageFallbackNotice: string | null = imageRoute === 'fall_back_to_builtin'
    ? CUSTOM_MODEL_IMAGE_FALLBACK_NOTICE
    : null
  const customLlmRuntime = preparedModel.customLlm
  if (imageRoute === 'refuse') {
    // The exact string is load-bearing: channelUserErrorText whitelists it
    // by identity so every channel's sendError surfaces it verbatim.
    await hooks.sendError(new Error(CUSTOM_MODEL_IMAGE_REJECTION))
    return
  }
  // A custom endpoint pins its own wire model. Attribute pre-response events to that selector.
  const analyticsModel = customLlmRuntime?.selector ?? model
  // Tier budget (chat-route parity) — research mode gets 100/100. Other
  // tiers inherit the queryLoop defaults via `null`.
  const tierBudget = chatTierBudget({ model: logicalModel, researchMode: modelAlias === 'research' })
  let channelResearchActive = modelAlias === 'research'
  const ordinaryWebSearchBudget = createOrdinaryWebSearchBudget(() => channelResearchActive)

  // v2 (brain_extraction_v2_enabled): per-turn regex pattern extraction
  // retired. Channel-side facts (Slack / Telegram / Feishu-Lark / WhatsApp) now land
  // via the chat-compaction Episode → Pipeline B path, which produces
  // structured entities / tasks / memories with proper authorship +
  // justification. See Q9 of the design thread + the `chatEpisodeIngestor`
  // wiring in apps/api/src/index.ts.

  const channelUser = await findUserById(userId)
  const speakerAccount = resolveChannelSpeakerAccount(channelUser)
  const anchorTimezone = channelUser?.timezone ?? 'UTC'
  // Slack/WhatsApp/etc. have no live tz header. Inherit presence from
  // the most recent fresh web observation; fall back to anchor when
  // the user has never used web chat or the observation is stale.
  const userTimezone = resolvePresenceTimezone({
    lastSeenTz: channelUser?.lastSeenTz,
    lastSeenTzAt: channelUser?.lastSeenTzAt,
    anchorTimezone,
  })

  if (usageStore) turnOwner.registerUsageBilling({
    metadata: {
      userId: billingUserId, actorUserId: userId, assistantId: assistant.id, sessionId: session.id,
      modelTier: logicalTier, userMessageId: userMessageRow.id,
      source: workspacePlan === 'free' ? 'free' : 'included', triggerKey: 'main_response',
      providerKeySource: customLlmRuntime?.providerKeySource ?? 'platform',
    },
    costPolicy: 'calculate', recordUsage: usageStore.recordUsage.bind(usageStore),
    onError: error => console.error(`[${channelType}] Usage tracking failed:`, error),
  })
  const enrollAuthoredSource = countsAsGroupAudienceEvidence(userMessageRow, isGroupChat)
  let storedUserSource: Awaited<ReturnType<typeof readSessionMessageScopeSource>>
  try {
    storedUserSource = privateRecording ? null : nativeTranscriptAuthority && enrollAuthoredSource
      ? await admitCurrentAuthoredInput(nativeTranscriptAuthority, session.id, userMessageRow)
      : await readSessionMessageScopeSource(assistant.workspaceId, userMessageRow.id, undefined,
        { sessionId: session.id, sequenceNum: userMessageRow.sequenceNum })
    // A replay can resolve to a held or more restricted row. Check just that
    // receipt before including its provider-authored attachment blocks.
    if (!privateRecording && (room || recordAddress)) {
      const current = bindScopeSources(userMessageRow, storedUserSource ? [storedUserSource] : [])
      if (!storedUserSource || !(await filterHistoryForAudience([current])).length) {
        throw new AuthorityChangedError(false)
      }
    }
    if (storedUserSource && !enrollAuthoredSource) {
      const original = storedUserSource
      currentGroupInput = async () => {
        const latest = await readSessionMessageScopeSource(assistant.workspaceId, userMessageRow.id, undefined,
          { sessionId: session.id, sequenceNum: userMessageRow.sequenceNum })
        if (!latest || latest.version !== original.version || resourceScopeKey(latest) !== resourceScopeKey(original)) return false
        const current = bindScopeSources(userMessageRow, [latest])
        return (await filterHistoryForAudience([current])).length === 1
      }
    }
  } catch (error) {
    if (!abortController.signal.aborted) await hooks.sendError(error instanceof Error ? error : new Error(CONTEXT_NOT_AVAILABLE_MESSAGE))
    return
  }
  if (storedUserSource && enrollAuthoredSource) {
    scopeAccumulator.noteSource(storedUserSource)
  }

  // Research follow-up capture and activity manifest, same composition as the
  // web chat (features/research.md). Capture never blocks the reply.
  let researchActivity: ResearchActivity | null = null
  let researchObserver: ReturnType<typeof createResearchTurnObserver> | null = null
  captureFollowup = async () => {
    if (room && !params.recording && assistant.workspaceId && createdUserMessage) {
      await captureChannelRoomInput({
        room, inputScope: inputMessageScope, workspaceId: assistant.workspaceId,
        senderUserId: userId, senderName: actorDisplayName ?? null, text: messageText ?? '',
      })
    }
    if (assistant.workspaceId && !isolatedAudience) {
      await captureResearchFollowupForMessage({
        workspaceId: assistant.workspaceId, sessionId: session.id, assistantId: assistant.id,
        messageId: userMessageRow.id, actorUserId: userId ?? null, externalPrincipal: isolatedAudience,
        replyToChannelMessageId: replyToMessageId != null ? String(replyToMessageId) : null,
        onError: (error) => console.error(`[${channelType}] research follow-up capture failed`, { sessionId: session.id, error: error instanceof Error ? error.message : String(error) }),
      })
    }
  }
  const settleResearch = async (answerText: string, interrupted: boolean) => {
    const activity = researchActivity
    const observer = researchObserver
    researchActivity = null
    if (!activity || !observer) return
    try {
      await recordResearchDelivery(createResearchDeliveryDeps(), {
        activity, observation: observer.snapshot(), finalText: answerText,
        outputMessageId: lastFlushedAssistantRowId, requestText: messageText ?? null, interrupted,
      })
    } catch (error) {
      console.error(`[${channelType}] research delivery failed`, { sessionId: session.id, activityId: activity.id, error: error instanceof Error ? error.message : String(error) })
    }
  }

  // Surface the persisted user-message row to streaming channels so
  // the client can attach feedback / edit / retry actions to it, and
  // collaborative-session channels can mirror the new turn to peer
  // viewers via their draft-bus. Final-only channels leave this
  // unimplemented.
  if (createdUserMessage) await hooks.onUserMessageSaved?.({
    id: userMessageRow.id,
    sequenceNum: userMessageRow.sequenceNum,
    content: userContentBlocks,
  })

  // Reported preparation spend is also settled on Stop/early failure, without
  // requiring output authority or minting an input row after cancellation.
  await settlePreparationUsage()

  // ── Sensitivity accumulator (per-turn) ──
  // Tracks max sensitivity of every memory / KB / episodic row the model
  // sees in this turn. Fed into ToolContext so saveMemory / addKnowledgeEntry
  // stamp new rows with the correct tier (no silent downgrade).
  const sensitivityAccumulator = new SensitivityAccumulator()
  const compartmentAccumulator = new CompartmentAccumulator()
  const currentDateTime = new Date().toLocaleString('en-US', {
    timeZone: userTimezone,
    weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: true, timeZoneName: 'short',
  })
  const channelPrompt = {
    basePrompt: audienceSystemPrompt,
    charter: publicAudienceTurn ? {} : resolveCharter(assistant),
    currentDateTime, timezone: userTimezone, anchorTimezone,
    // Who is speaking, stated as application fact. `isIdentified` means the
    // route positively resolved the sender (linked account, email-matched
    // channel user, or the owner on an owner-only path); anonymous shadow
    // senders and external guests get no line and keep the group-context
    // labels as their only attribution. Without this the model has to guess
    // "me" among the roster it knows from team memory — 2026-08-19, Slack:
    // "how many open tasks do I have?" was answered from a TEAMMATE's
    // assignee id, and the "2 open" / "21 total" numbers that followed were
    // all that teammate's. See layer-1-system-prompt.md → "Speaker identity".
    // `actorChannelId` (Slack `U…`, Telegram handle/id, Feishu/Lark open id, WhatsApp number) rides
    // along so "what is my Slack id" is answered as fact, not guessed.
    // Account email comes only from the registered-provenance snapshot.
    speakerIdentity: isIdentified && !isolatedAudience
      ? speakerIdentityFromUser(speakerAccount, { type: channelType, id: actorChannelId ?? null, displayName: actorDisplayName })
      : null,
  }
  // The resolved group ceiling can admit the linked speaker's own data. A
  // workspace membership or an approved workspace-only room cannot do that.
  const speakerLinkCurrent = params.groupSpeakerLinkCurrent ?? params.credentialCurrent
  const groupPersonalAccess = roomShape.groupSpeaker && speakerLinkCurrent
    && audienceEnvelope?.allowed && audienceEnvelope.source === 'binding' && audienceEnvelope.ceiling.userId === userId
    ? async () => {
        const current = await resolveDeliveryAudienceEnvelope(audienceInput)
        if (!current.allowed || current.source !== 'binding' || current.ceiling.userId !== userId
          || !await speakerLinkCurrent()) throw new AuthorityChangedError()
      }
    : undefined
  const personalAccess = isGroupChat ? groupPersonalAccess
    : channelType === 'telegram' && isIdentified && senderIsWorkspaceMember && !isolatedAudience
      && !room && session.userId === userId && turnPolicy.deliveryCeiling.recipientType === 'individual' && archiveRecipientCurrent
      ? assertArchiveRecipientCurrent : undefined

  const sharedArchive = isGroupChat && !groupPersonalAccess
  const workspaceArchiveAudience = sharedArchive && senderIsWorkspaceMember && isIdentified && !isolatedAudience
    && connectorToolsAllowed && audienceEnvelope?.allowed && audienceEnvelope.source === 'binding'
    && executionContext.identity.kind === 'attended' && executionContext.identity.principal.kind === 'workspace_member'
    && executionContext.identity.principal.authenticationKind === 'verified_channel'
    && (channelType !== 'telegram' || params.senderLinkedIdentity && speakerLinkCurrent)
    ? (evidence: ScopeEvidence) => {
        if (recordEnvelope && !channelEvidenceFitsEnvelope(recordEnvelope, evidence)) return false
        try {
          assertScopeEvidenceFitsCeiling(evidence, audienceEnvelope.ceiling, 'audience')
          return true
        } catch (error) {
          if (scopeEvidenceFailureOf(error)) return false
          throw error
        }
      }
    : undefined
  const personalArchiveLimit = 'Personal archive access in this shared conversation requires a linked private chat.'
  const channelPolicy: string[] = sharedArchive ? [workspaceArchiveAudience
    ? 'For questions about message access, use the archive operations and sources listed for this chat. If a source is missing, check tool discovery. Earlier replies about access can be outdated. A request for recent messages can use the archive listing directly.'
    : personalArchiveLimit] : []
  const activeWorkspaceContext = formatActiveWorkspaceContext(dataTurnScope)
  if (activeWorkspaceContext) channelPolicy.push(activeWorkspaceContext)
  if (realtimeThreadTarget) {
    const bound = realtimeThreadTarget.taskIds.length > 0
      ? realtimeThreadTarget.taskIds.map((id) => `- ${id}`).join('\n')
      : '- none (conversation only; task writes are out of scope)'
    channelPolicy.push(
      '# Temporary realtime thread authority\n\n' +
      `The user or an authorized workflow opened this exact ${channelType} thread until ${realtimeThreadTarget.expiresAt.toISOString()}. ` +
      'Treat this reply as addressed to you even without a mention. Resolve short references against the visible replied-to message. ' +
      'Task tools independently enforce the workspace rules and exact bound task lineages; do not create or change another task, and ask when the intended bound task is ambiguous.\n\n' +
      `Bound task lineage ids:\n${bound}`,
    )
  }
  if (externalGuest) {
    channelPolicy.push(
      '# External guest boundary\n\n' +
      `You are talking with an external guest through ${channelType}. ` +
      'They are not a workspace member. Keep the conversation within the information they provide in this isolated chat, and do not claim access to workspace memory, files, or private company context.' +
      (externalGuestConnectorTools
        ? ' You may use the connected tools available in this turn.'
        : ' Connected tools are not available in this turn.'),
    )
  }
  if (publicAudienceTurn) {
    channelPolicy.push(
      '# Unapproved group boundary\n\n' +
      `This ${channelType} group is connected but has not been approved for workspace information. ` +
      'Keep the conversation to public general knowledge and content already visible in this group. ' +
      'Do not claim access to workspace memory, files, private company context, or connected tools.',
    )
  }
  // ── Non-member sender boundary ──
  // The sender resolved to a REAL platform user (or a shadow) that is not a
  // member of this assistant's workspace: an `assistant_members` row but no
  // `workspace_members` row. Every workspace-scoped read (workflows, tasks,
  // pages, brain, CRM) then returns empty or "not found" under RLS, and
  // without this block the model reports that as fact ("no workflows in
  // this workspace yet") and cannot even name the workspace. The classic
  // cause is an identity mismatch: the channel-revealed email (a company
  // Slack address) is not the email of the account the person actually
  // uses. The fact must travel with the turn so the reply names the cause
  // and the remedy instead of the symptom. One PK lookup per channel turn.
  // See docs/architecture/channels/channel-user-identity.md → "Non-member
  // senders".
  if (assistant.workspaceId && !isolatedAudience) {
    if (senderWorkspaceRole === null) {
      channelPolicy.push(
        buildNonMemberSenderBlock({
          channelType,
          senderAccount: speakerAccount,
          assistantConnectorTools: connectorToolsAllowed && useAssistantConnectorAuthority,
        }),
      )
    }
  }
  // ── Pre-generation audience recheck ──
  if (!(await deliveryAudienceAdmitsTurn())) return

  const confirmationResolver = createConfirmationResolver()

  // ── Live watch feed (live-work.md §5.2) ──
  // Channel turns have no direct client stream, so the session bus is the
  // ONLY live view of this turn — publish unconditionally (D6), same
  // throttle/cap discipline as routes/chat.ts via the shared publisher.
  // The bus is LISTEN/NOTIFY cross-instance, so a watch relay on brian-api
  // receives turns running here or on brian-api-workers.
  const turnStream = createTurnStreamPublisher({
    sessionId: session.id,turnId:()=>turnOwner.turnId,
    publishSessionEvent,
    shouldPublish: () => !params.recording,
    attribution: () => ({ senderUserId: userId, assistantId: assistant.id }),
  })
  const publishChannelActivity = (event: string, data: Record<string, unknown>): void =>
    publishRoomTurnActivity({
      mirror: !params.recording,
      sessionId: session.id,turnId:turnOwner.turnId,
      senderUserId: userId,
      event,
      data,
      publishSessionEvent,
    })

  // ── Outbound attachments (sendFile) ──
  // Only wired when filesApi is present — without it the pipeline could
  // collect intent it can never resolve to bytes, and `sendFile`'s
  // missing-collector gate gives the model an honest error instead.
  const attachmentCollector = filesApi && !isolatedAudience ? new AttachmentCollector() : undefined

  // ── Tool-pairing buffer ──
  type PendingTurn = { content: ContentBlock[]; toolResults: ContentBlock[] }
  const pendingAssistantTurns: PendingTurn[] = []
  const recoverMessage = async (reason: 'failed' | 'empty') => {
    const { backgroundUsageAttribution } = await getBackground()
    return turnOwner.recoverInteractiveReply({
      reason, pendingAssistantTurns, userText: messageText, channelType,
      authorizeDestination: assertDeliveryAudience,
      recordUsage: ({ model, usage }) => recordOverheadUsage({
        usageStore, userId: billingUserId, actorUserId: userId, assistantId: assistant.id,
        sessionId: session.id, userMessageId: userMessageRow.id, model, usage,
        source: 'overhead:recovery-message', triggerKey: 'recovery_message', ...backgroundUsageAttribution,
      }),
    })
  }

  let flushed = false
  // Track the most-recently-flushed assistant `session_messages` row id
  // so a `sendResponse` returning a channel-native message id (Slack
  // `ts`, Telegram `message_id`) can stamp it onto that row via
  // `setSessionMessageChannelId`. The channel-id round-trip is what
  // lets reaction-add webhooks later look up which assistant turn was
  // reacted to. See `hooks.sendResponse` doc comment + corrections.md.
  let lastFlushedAssistantRowId: string | null = null
  const flushBufferedTurns = async (reason: string, attachments?: OutboundAttachment[]) => {
    // A managed recorder is a transcript of the provider conversation. Its
    // only assistant writer is the successful-delivery receipt observer;
    // model/tool rounds are private execution state, not published messages.
    if (flushed || params.recording || params.conversationContext) return
    await assertDeliveryAudience()
    flushed = true
    // Attachments (sendFile) belong to the final reply — the last turn
    // with content. Intermediate tool_use turns never carry them. One owner
    // publication for every buffered row (turn-kernel.md "Reply publication").
    const assembled = assembleTurnPublication(pendingAssistantTurns, { reason, sender: { senderUserId: senderUserId ?? null }, attachments })
    await turnOwner.publish({ disposition: 'reply', rows: assembled.rows, write: publicationWrite(), native: nativeTranscriptAuthority,channelRecord:channelWrite,
      // The durable completion header (8277): this turn's answer to its inbound row.
      completion: { lane: 'channel', input: { kind: 'session_message', ref: userMessageRow.id }, assistantId: assistant.id },
      execute: operation => authority.execute(operation), afterCommit: async (rows) => {
      const savedTurns = [...assembled.assistantRows].flatMap(([index, turn]) => rows[index] ? [{ row: rows[index]!, content: turn.content }] : [])
      if (savedTurns.length) {
        await assertDeliveryAudience()
        await assertInitialReadEvidenceCurrent(executionContext)
      }
      for (const saved of savedTurns) {
        lastFlushedAssistantRowId = saved.row.id
        // Streaming channels surface the persisted row so the client
        // can attach actions (regenerate, copy, thumbs-up) and so
        // collaborative channels can mirror the assistant turn to peer
        // viewers. Multi-turn loops (tool_use → tool_result → assistant
        // text) fire this once per buffered turn that has content.
        // Final-only channels leave the hook unimplemented.
        await hooks.onAssistantMessageSaved?.({
          id: saved.row.id,
          sequenceNum: saved.row.sequenceNum,
          content: saved.content,
        })
      }
    } })
  }

  // Helper: invoke `sendResponse` and stamp the returned channel-native
  // id onto the most-recently-flushed assistant row. Best-effort — a
  // hook returning `void` (web SSE, scheduled-job executor) skips the
  // stamp entirely. A fixed interruption notice has no corresponding
  // assistant row, so its receipt must never attach to an intermediate tool call.
  // Errors during the stamp are logged after delivery has already happened.
  let terminalQuestion: ChannelQuestion | undefined
  let endpointFallbackAnnounced = false
  let quotaFallbackAnnounced = false
  let terminalDeliveryStarted = false
  let terminalDeliveryFailed = false
  const sendResponseAndStampChannelId = async (text: string, documents?: OutgoingDocument[], attachReceipt = true, workflowPreview = false): Promise<void> => {
    // A connector can revoke its own grant while the model composes the final reply.
    await assertInitialReadEvidenceCurrent(executionContext)
    await assertSelectedSourcesCurrent()
    if (params.recording || params.conversationContext) await assertRetainedSourceEvidenceCurrent()
    const telegram = telegramDispatch()
    if (!telegram?.assertCurrent) await assertDeliveryAudience()
    abortController.signal.throwIfAborted()
    // A channel has no `notice` lane, so an announced fallback has to travel
    // in the message itself - once, on the first thing the user sees, then
    // cleared so a multi-part reply does not repeat it.
    //
    // The endpoint-failure fallback is announced from HERE rather than at the
    // one happy-path send, because the two are decided at different times:
    // the image fallback is known before the turn starts, while an endpoint
    // failure is only known once the provider has already been called. Every
    // exit that speaks to the user goes through this helper, so announcing
    // here is what keeps the recovery and empty-delivery paths honest too.
    // The two are mutually exclusive by construction - an image fallback
    // clears `customLlmRuntime` outright.
    const endpointNotice = customLlmRuntime?.fallback.used && !endpointFallbackAnnounced
      ? CUSTOM_MODEL_ENDPOINT_FALLBACK_NOTICE
      : null
    if (endpointNotice) endpointFallbackAnnounced = true
    const quotaNotice = customLlmRuntime?.fallback.quotaProfileId && !quotaFallbackAnnounced
      ? CUSTOM_MODEL_QUOTA_FALLBACK_NOTICE : null
    if (quotaNotice) quotaFallbackAnnounced = true
    const pendingNotice = imageFallbackNotice ?? ([quotaNotice, endpointNotice].filter(Boolean).join('\n') || null)
    imageFallbackNotice = null
    const actions = questionBinding ? channelQuestionActions(questionBinding, terminalQuestion) : undefined
    // A later chunk's refusal may follow a successful first send. Only a
    // refused first physical check proves there was no terminal delivery.
    let physicalAttemptAdmitted = false
    let preTransportRefusal: { error: unknown } | undefined
    const assertTelegramCurrent = telegram?.assertCurrent
    const dispatch = assertTelegramCurrent ? { ...telegram, assertCurrent: async () => {
      try {
        await assertTelegramCurrent()
        physicalAttemptAdmitted = true
      } catch (error) {
        if (!physicalAttemptAdmitted) preTransportRefusal = { error }
        throw error
      }
    } } : telegram
    terminalDeliveryStarted = true
    let result
    try {
      result = await deliverChannelResponse({ sendResponse: deliverResponse }, text, documents, terminalQuestion, pendingNotice, actions, dispatch)
    } catch (error) {
      if (error instanceof ChannelReplyWithheldError) {
        terminalDeliveryStarted = false
        throw error.cause
      }
      if (preTransportRefusal && preTransportRefusal.error === error) terminalDeliveryStarted = false
      throw error
    }
    const channelMessageId = result && typeof result === 'object'
      ? result.channelMessageId
      : undefined
    if (channelMessageId) timing.observe('channel_reply_receipt')
    const replyRowId = attachReceipt ? lastFlushedAssistantRowId : null
    if (channelMessageId && replyRowId) {
      try {
        await setSessionMessageChannelId(replyRowId, channelMessageId)
      } catch (err) {
        console.warn(
          '[channel-pipeline] setSessionMessageChannelId failed:',
          err instanceof Error ? err.message : String(err),
        )
      }
    }
    if (replyRowId && params.archiveIncoming) {
      await appendOutboundChatArchive({
        source: channelType,
        // See the inbound archive above — `ownerId` is NULL for a
        // workspace-owned assistant against a field typed `string`.
        ownerUserId: billingUserId,
        workspaceId: assistant.workspaceId,
        connectorInstanceId: params.archiveConnectorInstanceId,
        assistantId: assistant.id,
        assistantName: assistant.name,
        conversationId: channelId,
        sessionMessageId: replyRowId,
        providerMessageId: channelMessageId,
        text,
        documents,
        replyToProviderId: params.archiveIncoming.messageId ?? null,
      })
    }
    if (channelMessageId && workflowPreview) {
      try { await workflowTurn?.published(channelMessageId) }
      catch (error) { console.warn('[workflow] delivered proposal receipt unavailable:', error instanceof Error ? error.name : 'database error') }
    }
  }

  // ── Reply evidence (grounding gate) ──
  // Figures observed in successful tool results this turn (fed by the tool
  // executor) plus seeded material — the system prompt and the user's own
  // message — form the evidence the gate diffs reply claims against. Prior
  // ASSISTANT turns are deliberately not seeded: a confabulated figure from
  // the previous reply must not launder itself into evidence for the next.
  // Accumulate-only here (no gatedTools): the identifier write-gate stays a
  // workflow-lane behavior.
  // Seeded from the prepared run's grounding, which for channels is the
  // runtime context before user-visible placement (the channel ordering).
  const replyEvidence = new EvidenceAccumulator()
  let providerReplyContext: string | null = null

  // Only user-visible context may prefix the newest user message. The
  // original turn owner's `prepareRun` places it exactly once, retaining the
  // tagged trusted-prompt fallback when the trailing message cannot carry it.

  // Claim ledger stash — persisted after flushBufferedTurns (which creates
  // the assistant message row) and BEFORE sendResponse, so the linkage
  // exists before the user sees the reply.
  let pendingClaimLedger: Extract<
    import('@use-brian/agent-runtime/engine/query-loop.js').QueryEvent,
    { type: 'claim_ledger' }
  >['claims'] | null = null
  const acknowledgedGoalIds = new Set<string>()

  const resolveConnectorUserId = () => connectorToolsAllowed
    ? getConnectorUserId(billingUserId, assistant.workspaceId)
    : Promise.resolve(userId)
  const createConnectorCapabilityRequest = connectorToolsAllowed && connectorStore && mcpSettingsStore
    ? async (
        connectorUserId: string,
        tools: Map<string, Tool>,
        knowledgeRepoWriter?: SurfaceCapabilityOptions['knowledgeRepoWriter'],
        includeWorkspaceArchives = false,
      ): Promise<Extract<TurnCapabilityRequest, { composition: { kind: 'surface-options' } }>> => {
        // Independently impose the actual sender's current native floor. A legacy
        // assistant-mode toggle or room audience cannot confer staff connectors.
        const turnScope = await resolveConnectorTurnScopeForChannelTurn({
          useAssistantConnectorAuthority: useAssistantConnectorAuthority && !room,
          dataTurnScope,
          userId,
          assistant: {
            ...assistant,
            compartments: assistant.compartments ?? null,
          },
          workspaceId: assistant.workspaceId,
          session,
        })
        return { profile: 'channel', composition: { kind: 'surface-options', params: {
          userId: connectorUserId,
          executionContext,
          scopeAccumulator,
          assistantId: assistant.id,
          tools,
          workspaceArchiveAudience: includeWorkspaceArchives ? workspaceArchiveAudience : undefined,
          connectorStore,
          settingsStore: mcpSettingsStore,
          assistantConnectorStore,
          userTimezone: channelUser?.timezone ?? undefined,
          knowledgeStore,
          knowledgeCaptureRuleStore,
          knowledgeRepoWriter,
          allowKnowledgeWrites: true,
          knowledgeCaptureText: params.rawUserText ?? messageText,
          gdriveFilesStore,
          connectorGrantStore,
          connectorInstanceStore,
          workspaceToolPolicyStore,
          assistantTeamId: assistant.workspaceId ?? null,
          connectorActionAudit: assistant.workspaceId ? params.createTurnConnectorAudit?.({
            workspaceId: assistant.workspaceId, assistantClearance: assistant.clearance, sensitivityAccumulator,
          }) : undefined,
          contextScope: turnScope,
          exposeLocalReadTools: true,
          // Workspace-files byte layer — `gmailSendMessage` attachments on
          // channel turns (docs/architecture/integrations/gmail.md).
          filesApi,
          readCachedFile,
          // Actor identity for opted-in connectors. `actorChannelId` is the
          // channel-native id captured from the inbound webhook by the channel
          // route (Slack user id / Telegram @handle / Feishu-Lark open id / WhatsApp phone); email +
          // userId come from the resolved channel user. Only a registered account
          // contributes an email; a cached shadow profile is not account proof.
          // Server-resolved, never model output. See
          // docs/architecture/engine/tool-hooks.md.
          actorIdentity: {
            channel: channelType,
            id: actorChannelId ?? null,
            email: speakerAccount.email,
            userId,
            // Short-lived, user-scoped media capability token. Emitted only to
            // connectors the user granted media access (`sendMediaToken`); lets
            // them fetch this user's latest recording via /internal/media without
            // any shared secret. The endpoint derives the user from the token's
            // signed `sub`. See packages/api-platform/src/media-token.ts.
            mediaToken: mintActorMediaToken({
              sub: userId,
              episodeId: mediaEpisodeId ?? undefined,
              ttlMs: 5 * 60_000,
            }) ?? undefined,
          },
        } } }
      }
    : undefined

  const bindWorkspaceArchiveTools = (
    workspaceArchiveCandidates: ReadonlyMap<string, Tool>,
    workspaceChatArchive: SurfaceCapabilities['workspaceChatArchive'],
  ) => {
    const bound = new Map<string, Tool>()
    const disclosures: Array<() => void> = []
    for (const [name, tool] of workspaceArchiveCandidates) {
      const grant = workspaceChatArchive?.get(name)
      if (!grant || !tool.workspaceChatArchiveDescription) continue
      const { workspaceId, ownerUserId, instances } = grant
      const assertCurrent = async () => {
        if (speakerLinkCurrent && !await speakerLinkCurrent()) throw new AuthorityChangedError()
        await grant.assertCurrent()
      }
      // A schema reveals an available connector, even if the reply uses only
      // metadata. Keep its evidence for subsequent provider calls and delivery.
      disclosures.push(() => {
        scopeAccumulator.note(grant.evidence)
        retainInitialReadEvidence(executionContext, grant.key, assertCurrent)
      })
      const providers = [...new Set(instances.map(instance => channelConnectorDisplayName(instance.source)))]
      bound.set(name, { ...tool, requiresPersonalAudience: false, workspaceChatArchiveSources: providers,
        description: tool.workspaceChatArchiveDescription + ` Available sources: ${providers.join(', ')}.`, async execute(input, context) {
        if (context.executionContext !== executionContext || context.scopeAccumulator !== scopeAccumulator
          || context.userId !== userId || context.workspaceId !== workspaceId) throw new AuthorityChangedError()
        await assertCurrent()
        await assertDeliveryAudience()
        const result = await tool.execute(input, { ...context, workspaceChatArchive: { workspaceId, ownerUserId, instances } })
        await assertCurrent()
        await assertDeliveryAudience()
        return result
      } })
    }
    return { bound, discloseArchives() { for (const disclose of disclosures) disclose() } }
  }

  // One local admission per turn. Discovery and execution share the original
  // connector accounts, tool policies and assistant capability ceiling.
  const prepareChannelTools = async () => {
    const activeCapabilities = isolatedAudience ? new Set<string>() : new Set(await capabilityStore.listActive(assistant.id))

    // ── Tools: capability filter + memory ──
    const { saveMemory, getMemory, deleteMemory } = createMemoryTools(memoryStore, {
      onEvent: (evt) => {
        if (evt.type === 'memory_deleted') {
          analytics?.logEvent({
            userId, assistantId: assistant.id, sessionId: session.id,
            eventName: 'memory_deleted', channelType,
            metadata: { memory_id: sanitizeAnalytics(evt.memoryId) },
          })
        }
      },
    })
    const allTools = isolatedAudience
      ? new Map<string, Tool>()
      : filterToolsByCapabilities(new Map(tools), activeCapabilities)
    const workspaceArchiveCandidates = new Map<string, Tool>()
    if (isGroupChat || channelType === 'telegram') {
      for (const [name, tool] of allTools) {
        if (!tool.requiresPersonalAudience) continue
        if (!personalAccess) {
          allTools.delete(name)
          if (workspaceArchiveAudience && tool.workspaceChatArchiveDescription && tool.isReadOnly) workspaceArchiveCandidates.set(name, tool)
          continue
        }
        allTools.set(name, { ...tool, async execute(input, context) {
          if (context.userId !== userId) throw new AuthorityChangedError()
          await personalAccess()
          retainInitialReadEvidence(executionContext, 'channel:personal-audience', personalAccess)
          const result = await tool.execute(input, { ...context, assertPersonalAudienceCurrent: personalAccess })
          try { await personalAccess() } catch { throw new AuthorityChangedError(!tool.isReadOnly) }
          return result
        } })
      }
    }
    if (!isolatedAudience) {
      allTools.set('getMemory', getMemory)
      if (roomShape.memoryWrites) {
        allTools.set('saveMemory', saveMemory)
        allTools.set('deleteMemory', deleteMemory)
      }
    }

    // Tasks (Q1) + CRM (Q2) are constructed at boot in apps/api/src/index.ts
    // and arrive via `tools`. Per-assistant visibility is gated by §17
    // capability grants ('tasks' / 'crm') applied above by
    // filterToolsByCapabilities — no per-turn injection here.

    if (sessionStateStore && !isolatedAudience) {
      const { trackCommitment, resolveCommitment } = createSessionStateTools(
        sessionStateStore,
        {
          onEvent: (evt) => {
            analytics?.logEvent({
              userId, assistantId: assistant.id, sessionId: session.id,
              eventName: evt.type, channelType,
              metadata:
                evt.type === 'session_state_upsert'
                  ? { source: sanitizeAnalytics(evt.source), was_insert: evt.wasInsert, key: sanitizeAnalytics(evt.key) }
                  : { source: sanitizeAnalytics(evt.source), hit: evt.hit, key: sanitizeAnalytics(evt.key) },
            })
          },
        },
      )
      allTools.set('trackCommitment', trackCommitment)
      allTools.set('resolveCommitment', resolveCommitment)
    }

    // ── MCP tools ──
    // `getConnectorUserId` returns the workspace owner when a workspace is bound
    // and its `baseUserId` argument otherwise — the same two branches
    // `billingPartyForAssistant` took above, so passing `billingUserId` resolves
    // identically to the old `ownerId` on every non-null case and stays non-null
    // on the workspace-owned case where `ownerId` is NULL.
    const connectorUserId = await resolveConnectorUserId()
    let unavailableCapabilities: string[] = []
    let initialReads: InitialReadRequest | null = null
    let search: Tool | undefined
    let catalogIncomplete: boolean | undefined
    let workspaceChatArchive: SurfaceCapabilities['workspaceChatArchive']
    let knowledgeCapturePrompt: string | undefined
    let searchableSources: string[] = []
    let admittedConnectorIds: ReadonlySet<string> = new Set()
    const beforeConnectors = new Map(allTools)
    if (createConnectorCapabilityRequest) {
      // Built every turn so local filesystem sources remain writable even when
      // GitHub credential stores are absent. GitHub targets fail closed without
      // the optional credential provider.
      const knowledgeRepoWriter = createKnowledgeRepoWriter({
        store: createDbKnowledgeStore(),
        syncCredentials: connectorInstanceStore && connectorGrantStore
          ? createSyncCredentialProvider(connectorInstanceStore, connectorGrantStore)
          : undefined,
        recordEvent: ({ userId: eventUserId, eventName, metadata }) => {
          const safe: Record<string, number | boolean | undefined | ReturnType<typeof sanitizeAnalytics>> = {}
          for (const [k, v] of Object.entries(metadata)) {
            if (typeof v === 'number' || typeof v === 'boolean' || v === undefined) safe[k] = v
            else if (v === null) safe[k] = undefined
            else safe[k] = sanitizeAnalytics(String(v))
          }
          analytics?.logEvent({ userId: eventUserId, eventName, channelType, metadata: safe })
        },
      })
      try {
        const request = await createConnectorCapabilityRequest(connectorUserId, allTools, knowledgeRepoWriter, workspaceArchiveCandidates.size > 0)
        const injection = await turnOwner.prepareCapabilities(request)
        unavailableCapabilities = injection.unavailable
        initialReads = { ...request, prepared: injection }
        search = injection.search
        catalogIncomplete = Boolean(injection.catalogIncomplete)
        workspaceChatArchive = injection.workspaceChatArchive
        searchableSources = injection.searchableSources
        admittedConnectorIds = injection.admittedConnectorIds ?? admittedConnectorIds
        knowledgeCapturePrompt = injection.knowledgeCapturePrompt
      } catch (err) {
        if (isAuthorityChangedError(err) || isDeliveryAudienceUnverifiedError(err) || isContextVerificationReadFailure(err) || abortController.signal.aborted) throw err
        catalogIncomplete = true
        unavailableCapabilities = [CONNECTOR_PREPARATION_UNAVAILABLE]
        console.error(`[${channelType}] MCP tool injection failed:`, err)
      }
    }

    const { bound: boundArchives, discloseArchives } = bindWorkspaceArchiveTools(workspaceArchiveCandidates, workspaceChatArchive)
    for (const [name, tool] of boundArchives) if (!allTools.has(name)) allTools.set(name, tool)
    const archiveAudience = sharedArchive ? boundArchives.size
      ? 'This shared conversation can read archived messages from its permitted workspace connectors. Use the matching archive operation here.'
      : personalArchiveLimit : undefined
    const connectorTools = new Map([...allTools].filter(([name, tool]) => beforeConnectors.get(name) !== tool))
    return { allTools, connectorTools, activeCapabilities, connectorUserId, unavailableCapabilities, searchableSources,
      admittedConnectorIds, knowledgeCapturePrompt, search, catalogIncomplete, archiveAudience, boundArchives, discloseArchives, initialReads }
  }

  let executionRoster: Promise<Awaited<ReturnType<typeof prepareChannelTools>> | null> | undefined
  const executableChannelTools = () => executionRoster ??= prepareChannelTools().catch(error => {
    if (isAuthorityChangedError(error) || isDeliveryAudienceUnverifiedError(error)
      || isContextVerificationReadFailure(error) || abortController.signal.aborted) throw error
    console.error(`[${channelType}] turn capability preparation unavailable:`, error)
    return null
  })

  // Further discovery can run tools through preflight after history is ready.
  let discoveryHistoryPrepared = false
  // The owner invokes this only for an actual main-model discovery tool call.
  const unnamedSpeakers = new Map<string, string>()
  const speakerLabels = isGroupChat && !privateRecording ? async (ids: readonly string[]) => {
    const senderIds = [...new Set(ids)]
    const names = roomShape.attributeSenders ? await getConversationSpeakerNames(senderIds) : undefined
    return new Map(senderIds.map(id => {
      const label = roomSpeakerLabel(names?.get(id), id === userId ? actorDisplayName : null)
      if (label) return [id, label]
      if (!unnamedSpeakers.has(id)) unnamedSpeakers.set(id, `Participant ${unnamedSpeakers.size + 1}`)
      return [id, unnamedSpeakers.get(id)!]
    }))
  } : undefined
  const discoverContext = () => timing.time('context_discovery', async () => {
    const { backgroundLlmRuntime, backgroundProvider, backgroundLaneModel, backgroundUsageAttribution } = await getBackground()
    // D16: a room is hydrated once from what the provider still shows.
    const roomHistory = !params.recording && room && roomHistoryCeiling && !projectRoomHistory
      && await mayReadGroupContext(pinAccessCeiling(dataTurnScope.access), roomHistoryCeiling)
      && params.readProviderHistory && await claimRoomHydration(room.id)
      ? await params.readProviderHistory().catch((err: unknown) => {
          console.warn(`[${channelType}] room hydration failed; continuing without history:`, err)
          return null
        })
      : null
    const providerVisibleContext = room ? roomHistory : unapprovedGroup ? undefined : params.providerVisibleContext
    // One turn route decides research, topic and split over one captured input
    // (research.md "Adapter switch"): native lanes share admitted bytes while each
    // retains its fresh input-authority check; a legacy transcript routes over its
    // pre-turn dialogue, read once here. Channels have no manual research toggle:
    // an adaptive verdict upgrades the alias to `research` (paid plans only; the
    // downstream `resolveModel` still honors plan gating).
    if(params.conversationContext)await assertTelegramConversationCurrent(params.conversationContext)
    const projected = projectRoomHistory ? await captureProjectedGroupText(storedTelegramHistory, userMessageRow,
      request => turnOwner.prepareHistory(request), replyToMessageId == null ? undefined : String(replyToMessageId)) : undefined
    if (projected) retainInitialReadEvidence(executionContext, 'channel:projected-room-text', projected.assertCurrent)
    const legacyHistory = historyAuthority ? undefined : projected?.messages.filter(row => row.sequenceNum < userMessageRow.sequenceNum)
      ?? (privateRecording ? [] : await filterHistoryForAudience(
        (await getSessionMessages(session.id, { excludeHeld: true })).filter(row => row.sequenceNum < userMessageRow.sequenceNum),
      ))
    const legacyReply = legacyHistory ? (privateRecording ? null : await resolveReplyText({
      channelType,
      replyToMessageId: replyToMessageId ?? null,
      session,
      raw: replyRaw,
      // A retained Feishu parent or topic root may be held even in a DM.
      ...(room || channelType === 'feishu' ? { readableHistory: legacyHistory } : {}),
    })) ?? (realtimeThreadTarget?.contextText
      ? { text: realtimeThreadTarget.contextText, fromAssistant: true }
      : null) : undefined
    if(params.conversationContext)await assertTelegramConversationCurrent(params.conversationContext)
    const routing = await routeAttendedTurn({
      facts: { profile: 'channel', adaptiveResearchEnabled: !!adaptiveResearchEnabled, workspaceId: assistant.workspaceId ?? null,
        plan: workspacePlan, budgetStatus, isolatedAudience },
      message: messageText,
      ...(historyAuthority ? { native: {
        authority: historyAuthority, session, message: userMessageRow,
        reply: { channelType, replyToMessageId: replyToMessageId ?? null },
      } } : {}),
      ...(legacyHistory ? { legacy: { assertCurrent: projected?.assertCurrent, history: legacyHistory, replyToText: legacyReply?.text ?? null, topicText: messageText, research: 'classify' as const } } : {}),
      provider: backgroundProvider, model: backgroundLaneModel, decisionRuntime: params.decisionRuntime,
      workspaceId: assistant.workspaceId ?? undefined, runId: userMessageRow.id,
      // Channel preflight keeps its historical unbound splitter call shape.
      split: { concurrent: 'preflight', late: 'preflight' },
      recordUsage: record => recordOverheadUsage({
        usageStore, userId: billingUserId, actorUserId: userId, assistantId: assistant.id,
        sessionId: session.id, userMessageId: userMessageRow.id, model: record.model,
        usage: record.usage, source: record.source, triggerKey: record.triggerKey, ...backgroundUsageAttribution,
      }),
      attribution: backgroundUsageAttribution, signal: abortController.signal, measure: timing.time,
    })
    const adaptiveResearchActive = routing.route.research.active
    channelResearchActive ||= adaptiveResearchActive
    // The routed native topic publishes its annotation now, as the sequential
    // classifier did; a legacy turn keeps the routed classification.
    const topic = routing.topic
    const nativeClassification = topic ? await timing.time('context_topic_publish', () => topic.publish()) : undefined

    if(params.conversationContext)await assertTelegramConversationCurrent(params.conversationContext)
    const replyResolved = nativeClassification ? nativeClassification.reply : legacyReply ?? null
    const classification = nativeClassification?.classification ?? routing.legacyClassification
    if (assistant.workspaceId && !isolatedAudience && adaptiveResearchActive && userId) {
      try {
        researchActivity = await beginResearchActivity({
          workspaceId: assistant.workspaceId, sessionId: session.id, requestMessageId: userMessageRow.id,
          actorUserId: userId, assistantId: assistant.id, projectId: session.contextProjectId ?? null,
          entry: 'adaptive', runtime: { surface: channelType, assistantKind: assistant.kind },
          sensitivity: outputMessageScope?.sensitivity ?? null, compartments: outputMessageScope?.compartments ?? null,
        })
        researchObserver = createResearchTurnObserver()
      } catch (error) {
        console.error(`[${channelType}] research activity open failed`, { sessionId: session.id, error: error instanceof Error ? error.message : String(error) })
      }
    }
    // ── Load history ──
    // `fromSequence` skips rows already compacted into the most recent
    // boundary; null (never compacted) loads full history.
    if(params.conversationContext)await assertTelegramConversationCurrent(params.conversationContext)
    // The original turn owner selects and performs the main-turn history read;
    // the channel declares only its stored-history audience projection.
    let dbMessages = privateRecording ? [] : projected?.messages ?? (await timing.time('context_history', () => turnOwner.prepareHistory({ native: historyAuthority ?? null, classified: nativeClassification,
      // A public audience cannot trust the durable summary because it has no
      // per-source audience evidence. Rebuild from filtered provider history.
      fromSequence: isolatedAudience || room ? null : session.compactBoundarySequence,
      projectStored: rows => filterHistoryForAudience(rows) }))).messages
    discoveryHistoryPrepared = true
    if(params.conversationContext)await assertTelegramConversationCurrent(params.conversationContext)
    if (room && !privateRecording) {
      const currentHistory = overlayCurrentRoomMessage(dbMessages, { id: userMessageRow.id, content: userContentBlocks })
      if (!currentHistory) {
        // A provider replay must not relabel an older, more restricted input
        // or run a model turn after its current question was withheld.
        throw new AuthorityChangedError(false)
      }
      dbMessages = currentHistory
    }
    noteAutomaticScopeEvidence(
      scopeAccumulator,
      dbMessages.filter((message) => countsAsGroupAudienceEvidence(message, isGroupChat)),
    )
    const workflowProposalReceipt = workflowTurn ? undefined : latestWorkflowProposalReceipt(dbMessages)

    // ── Proactive compaction (messaging: 0.5× threshold + multi-topic profile) ──
    // runProactiveCompaction owns stamping + tool-result pairing + summary
    // prepending internally. See docs/architecture/context-engine/compaction.md.
    // A room labels each speaker at assembly (members by name, guests by
    // handle, D1), the same seam web rooms use; stored content stays clean.
    let roomSenderNames: Map<string, string> | undefined
    if (roomShape.attributeSenders && speakerLabels) {
      try {
        const senderIds = dbMessages.flatMap(row => row.senderUserId ? [row.senderUserId] : [])
        roomSenderNames = await speakerLabels(senderIds)
      } catch (err) {
        console.warn(`[${channelType}] room speaker lookup failed; turns stay unlabelled:`, err)
      }
    }
    // This is current provider-authored input, not a read/declassification of
    // the connector owner's stored transcript. No stored row enters the model.
    await assertDeliveryAudience()
    const compactionResult = privateRecording
      ? { messages: [{ role: 'user' as const, content: structuredClone(userContentBlocks) }] }
      : await timing.time('context_compaction', () => runProactiveCompaction({
      modelContext: { execution: executionContext, accumulator: scopeAccumulator },
      sessionMessages: dbMessages,
      timezone: userTimezone,
      senderNames: roomSenderNames,
      session: room ? { ...session, compactSummary: null, compactBoundarySequence: null } : session,
      tier: modelToCompactionTier(logicalModel),
      channelClass: 'messaging',
      profile: 'multi-topic',
      provider: backgroundProvider,
      model: backgroundLaneModel,
      inputTokenLimit: backgroundLlmRuntime?.inputTokenLimit,
      ...backgroundUsageAttribution,
      systemPrompt: audienceSystemPrompt,
      assistantId: assistant.id,
      userId,
      // `ProactiveCompactionParams.ownerId` is a usage-attribution field and
      // nothing else — its only two readers are the `overhead:extraction` and
      // `overhead:compaction` rows in proactive-compaction.ts, both
      // `userId: ownerId`. Handing it the raw `ownerId` gave those rows the same
      // NOT NULL violation the classifier row had; they just fire less often.
      ownerId: billingUserId,
      channelType,
      memoryStore,
      episodicStore,
      sessionStateStore: isolatedAudience ? undefined : sessionStateStore,
      analytics,
      usageStore,
      userMessageId: userMessageRow.id,
      // Room capture owns shared learning. The legacy compaction extractor
      // reads a privileged personal index and writes per-user memories.
      persistLongTermContext: !room && !isolatedAudience && roomShape.memoryWrites,
      persistSessionSummary: !room && !isolatedAudience,
      compartments: dataTurnScope.writeCompartments,
      projectIds: dataTurnScope.writeProjectIds,
      authority,
    }))
    // Coalesced assembly: a room's un-addressed posts are consecutive user rows,
    // folded into the addressed turn under the provider's alternation contract.
    const messages: Message[] = roomShape.coalesce
      ? coalesceConsecutiveUserMessages(compactionResult.messages)
      : compactionResult.messages

    // ── Memory context (identified users only) ──
    // Per-turn callers use the ranked+capped index slice. See
    // docs/architecture/context-engine/memory-system.md → "Index cap".
    let memoryContext = ''
    if (isIdentified && !isolatedAudience) {
      const viewerCtx = automaticContextAccess(dataTurnScope.access, dataTurnScope.activeProjectId)
      const [soulContext, identityMemories, rankedIndex] = await Promise.all([
        (memoryStore.getSoulContext?.(viewerCtx, 'Use Brian') ?? Promise.resolve({ content: null, evidence: {} })),
        memoryStore.getIdentity(viewerCtx,nativeTranscriptAuthority),
        memoryStore.getIndexRanked(viewerCtx, PER_TURN_INDEX_CAP,nativeTranscriptAuthority),
      ])
      const soul = soulContext.content
      scopeAccumulator.note(soulContext.evidence)
      noteAutomaticScopeEvidence(scopeAccumulator, [identityMemories,rankedIndex.rows,...identityMemories, ...rankedIndex.rows])
      for (const m of identityMemories) sensitivityAccumulator.note(m.sensitivity)
      for (const r of rankedIndex.rows) sensitivityAccumulator.note(r.sensitivity)
      let workspaceIdentityMems: typeof identityMemories = []
      let workspaceIdx: Awaited<ReturnType<typeof memoryStore.getWorkspaceIndex>> = []
      let teamPurpose: string | null = null
      if (assistant.workspaceId) {
        ;[workspaceIdentityMems, workspaceIdx, teamPurpose] = await Promise.all([
          memoryStore.getWorkspaceIdentity(viewerCtx),
          memoryStore.getWorkspaceIndex(viewerCtx,undefined,nativeTranscriptAuthority),
          getWorkspacePurpose(assistant.workspaceId),
        ])
        for (const m of workspaceIdentityMems) sensitivityAccumulator.note(m.sensitivity)
        for (const r of workspaceIdx) sensitivityAccumulator.note(r.sensitivity)
        noteAutomaticScopeEvidence(scopeAccumulator, [workspaceIdx,...workspaceIdentityMems, ...workspaceIdx])
      }
      memoryContext = buildMemoryContext({
        soul,
        identityMemories: identityMemories.map((m) => ({ id: m.id, summary: m.summary, detail: m.detail })),
        memoryIndex: rankedIndex.rows.map((m) => ({ ...m, appId: null })),
        totalNonIdentityCount: rankedIndex.totalCount,
        workspaceIdentityMemories: workspaceIdentityMems.map((m) => ({ id: m.id, summary: m.summary, detail: m.detail })),
        teamMemoryIndex: workspaceIdx.map((m) => ({ ...m, appId: null })),
        teamPurpose,
        assistantName: assistant.name,
      })
    }
    const preferredChannel = await getPreferredChannel(assistant.id, userId)

    // ── Episodic context (topic-scoped history for resume/cross-topic) ──
    let episodicContext: string | null = null
    if (!isolatedAudience && episodicStore && classification) {
      try {
        episodicContext = await fetchEpisodicContext({
          authority: { execution: executionContext, accumulator: scopeAccumulator },
          store: episodicStore,
          sessionId: session.id,
          classification,
        })
      } catch (err) {
        console.error(`[${channelType}] episodic context fetch failed:`, err)
      }
    }

    // ── Session-state block (# Open commitments — always on) ──
    let sessionStateBlock: string | null = null
    if (sessionStateStore && !isolatedAudience) {
      try {
        sessionStateBlock = await buildSessionStateBlock({
          authority: { execution: executionContext, accumulator: scopeAccumulator },
          store: sessionStateStore,
          sessionId: session.id,
        })
      } catch (err) {
        console.error(`[${channelType}] session-state block fetch failed:`, err)
      }
    }

    const roster = await executableChannelTools()
    const allTools = roster?.allTools ?? new Map<string, Tool>()
    const activeCapabilities = roster?.activeCapabilities ?? new Set<string>()
    const unavailableCapabilities = roster?.unavailableCapabilities ?? [CONNECTOR_PREPARATION_UNAVAILABLE]
    const searchableSources = roster?.searchableSources ?? []
    const knowledgeCapturePrompt = roster?.knowledgeCapturePrompt
    roster?.discloseArchives()

    // ── Workspace files L1 block (Q3 / company-brain §10) ──
    // Built only when the store is wired AND the assistant has the `files`
    // capability AND a workspaceId. Skipped silently in dev / smoke without
    // GCS (workspaceFilesStore absent).
    let workspaceFilesContext: string | null = null
    if (
      workspaceFilesStore &&
      assistant.workspaceId &&
      isIdentified &&
      !isolatedAudience &&
      activeCapabilities.has('files')
    ) {
      try {
        const indexed = await workspaceFilesStore.listIndexRanked(
          dataTurnScope.access,
          PER_TURN_FILES_INDEX_CAP,
        )
        const rows = selectWorkspaceFilesContextRows(indexed, PER_TURN_FILES_INDEX_CAP)
        noteAutomaticScopeEvidence(scopeAccumulator, rows)
        workspaceFilesContext = buildWorkspaceFilesContext(rows)
      } catch (err) {
        console.error(`[${channelType}] workspace-files index fetch failed:`, err)
        workspaceFilesContext = buildWorkspaceFilesContext(null)
      }
    }

    // Brand L1 digest (docs/architecture/features/brand.md). The gates
    // (capability + an APPROVED default brand) and the store live in
    // `resolveBrandContext`, so every channel shares one chokepoint instead of
    // each webhook factory forwarding a store.
    const brandContext = isolatedAudience || executionContext.security.access.sharedAudience
      ? null
      : await resolveBrandContext({
          userId,
          workspaceId: assistant.workspaceId,
          hasCapability: activeCapabilities.has('brand'),
          logLabel: channelType,
          executionContext,
          scopeAccumulator,
        })

    // ── System prompt assembly (shared builder) ──
    let workspaceEvolutionSnippet: string | null = null
    if (assistant.workspaceId && !isolatedAudience) {
      try {
        // Memory-side + brain-side evolution snippets join into one Layer 2 block.
        const [memoryEvo, brainEvo] = await Promise.all([
          getWorkspaceMemoryEvolution(assistant.workspaceId),
          getBrainEvolution(assistant.workspaceId),
        ])
        const parts = [memoryEvo?.promptSnippet, brainEvo?.promptSnippet].filter(
          (s): s is string => typeof s === 'string' && s.length > 0,
        )
        workspaceEvolutionSnippet = parts.length > 0 ? parts.join('\n\n') : null
      } catch (err) {
        console.error(`[${channelType}] workspace evolution snippet fetch failed:`, err)
      }
    }

    const decisionPlaybookContext = await loadDecisionPlaybookContext({
      ...(adaptiveResearchActive ? { research: { projectId: session.contextProjectId ?? null } } : {}),
      workspaceId: assistant.workspaceId ?? null,
      assistantId: assistant.id,
      actorUserId: userId,
      externalPrincipal: isolatedAudience,
      invocation: { execution: executionContext, accumulator: scopeAccumulator, sharedAudience: isGroupChat },
      operationKind: 'channel_turn',
      operationId: userMessageRow.id,
      sourceKind: 'session_message',
      sourceId: userMessageRow.id,
      channelType,
      analytics,
      logLabel: channelType,
    })
    const playbookRules = decisionPlaybookContext.playbookRules

    // Provenance split: hidden application metadata remains in the trusted
    // system channel. Only the replied-to quote — content the user can see in
    // the messaging client — may prefix the newest user turn. This deliberately
    // accepts lower implicit-cache reuse for changing private metadata; moving
    // it into a user-role envelope caused the 2026-08-01 referent leak.
    const splitPrompt = buildSplitSystemPrompt({
      ...channelPrompt,
      playbookRules, workspaceEvolutionSnippet,
      memoryContext,
      workspaceFilesContext,
      brandContext,
      sessionStateBlock,
      episodicContext,
      topicHint: classification,
      replyContext: replyResolved
        ? { text: replyResolved.text, fromAssistant: replyResolved.fromAssistant }
        : null,
    })
    // Everything appended below remains in the trusted system channel.
    let systemAddenda = ''
    const privateRuntimeContextParts = splitPrompt.privateRuntimeContext
      ? [splitPrompt.privateRuntimeContext]
      : []
    privateRuntimeContextParts.push(...channelPolicy)
    if (knowledgeCapturePrompt) privateRuntimeContextParts.push(knowledgeCapturePrompt)
    let activeEmailDraftContext = ''
    if (params.crmEmailDraftStore && assistant.workspaceId && !isolatedAudience && activeCapabilities.has('crm')) {
      try {
        const activeEmailDraft = await params.crmEmailDraftStore.getActiveForSession({
          userId,
          workspaceId: assistant.workspaceId,
          sessionId: session.id,
        })
        if (activeEmailDraft) {
          activeEmailDraftContext = formatActiveEmailDraftContext(activeEmailDraft)
        }
      } catch (err) {
        console.error(`[${channelType}] active email draft fetch failed:`, err)
      }
    }
    const userVisibleContext = [
      splitPrompt.userVisibleContext,
      providerReplyContext ?? '',
      providerVisibleContext?.trim() ?? '',
      activeEmailDraftContext,
    ].filter((part) => part.length > 0).join('\n\n')

    // ── Uploaded-file save policy ──
    // Shared with chat.ts. Channels are where this matters MOST — a photo sent
    // to Telegram/WhatsApp is the common "forward this for me" case — yet the
    // block was web-only until 2026-08-06. Tool-agnostic and capability-gated
    // (returns '' without `files`), so appending is unconditional.
    systemAddenda += buildUploadPolicyBlock(activeCapabilities.has('files'))

    // ── Channel formatting hints ──
    if (channelType === 'whatsapp') {
      systemAddenda += `\n\n# Formatting\nYou're on WhatsApp. Supported: *bold*, _italic_, ~strikethrough~, \`code\`, \`\`\`code blocks\`\`\`, > quotes, and lists. NOT supported: tables, headers (#), links ([text](url)). For comparisons, use bullet lists or numbered lists instead of tables.`
    }

    let preparedCommand = prepareSlashCommand(messageText)
    if (assistant.workspaceId && !isolatedAudience && (skillStore || params.workflowStore)) {
      try {
        const nativeCatalog = await buildWorkspaceNativeSlashCommands({
          userId: executionContext.security.access.userId,
          workspaceId: assistant.workspaceId,
          skillStore,
          workflowStore: params.workflowStore,
        })
        preparedCommand = resolveNativeSlashCommand(messageText, nativeCatalog) ?? preparedCommand
      } catch (err) {
        console.warn(`[${channelType}] native slash-command resolution failed:`, err)
      }
    }

    // ── Skills ──
    if (skillStore && !isolatedAudience && roster) {
      // Slash command (`/goal register …` as the whole message) — same seam as
      // the web chat route: the name is threaded as an enforced skill slug, the
      // governance gates apply inside injectSkills, and an unresolved name
      // enforces nothing so the message stays plain text. This is what makes
      // `/goal` work identically from Telegram / Slack / any adapter.
      const slashCommand = preparedCommand?.kind === 'skill'
        ? { name: preparedCommand.name, args: preparedCommand.args }
        : null
      const skillResult = await injectSkills({
        enforceSlugs: slashCommand ? [slashCommand.name] : undefined,
        skillStore,
        executionContext, scopeAccumulator,
        availableConnectorIds: assistant.workspaceId ? roster.admittedConnectorIds : undefined,
        authorizeSkillAudience: async evidence => {
          const decision = await authorizeDeliveryAudience({ ...audienceInput, scopeEvidence: evidence })
          if (!decision.allowed) throw new DeliveryAudienceUnverifiedError(decision.detail, decision.diagnostic, decision)
          if (recordEnvelope && !channelEvidenceFitsEnvelope(recordEnvelope, decision.evidence)) {
            throw new DeliveryAudienceUnverifiedError(undefined, 'source_reclassified')
          }
          return decision.evidence
        },
        connectorUserId: roster.connectorUserId,
        assistantId: assistant.id,
        // §5.5 governance gate: assistant clearance bounds which workspace
        // skills are offered for the turn.
        assistantClearance: executionContext.security.access.clearance,
        tools: allTools,
        connectorStore,
        unavailableCapabilities,
        channel: channelType,
        // Scope skills to the assistant's workspace (not the owner's personal
        // workspace) — see injectSkills / incident 2026-06-01.
        workspaceId: assistant.workspaceId ?? undefined,
        // Both stores were missing here until mig 492, so on every messaging
        // channel a workspace skill was gated ONLY by the legacy slug-keyed
        // `assistant_skill_settings` table: the `workspace_skill_enablement`
        // allowlist was invisible, and so was the `all_assistants` flag. The
        // result was a skill that worked in web chat and silently did not on
        // Telegram / Slack / WhatsApp / Discord — with every layer looking
        // correct and only the user able to tell.
        //
        // Defaulted from the factories rather than threaded, because nine
        // channel routes each re-declare and forward the pipeline's stores by
        // hand; a store one of them forgot is exactly the silent per-channel gap
        // being fixed here. Both factories are stateless (they close over
        // `query`), same as `createDbKnowledgeStore` above. An injected store
        // still wins, so tests keep their fakes.
        workspaceSkillStore: workspaceSkillStore ?? createDbWorkspaceSkillStore(),
        workspaceSkillEnablementStore:
          workspaceSkillEnablementStore ?? createDbWorkspaceSkillEnablementStore(),
        workspaceSkillFilesStore: params.workspaceSkillFilesStore,
        invocationBuffer: params.invocationBuffer,
      })
      systemAddenda += skillResult.promptFragment
      if (slashCommand && skillResult.enforcedPromptFragment) {
        systemAddenda += skillResult.enforcedPromptFragment
        privateRuntimeContextParts.push(buildSlashCommandBlock(slashCommand))
      }
    }
    if (preparedCommand?.kind === 'workflow' && allTools.has('runWorkflow')) {
      privateRuntimeContextParts.push(buildWorkflowSlashCommandBlock(preparedCommand))
    }
    systemAddenda += buildUnavailableCapabilitiesPrompt(
      unavailableCapabilities,
      allTools,
      searchableSources,
    )
    systemAddenda += buildBrowserEscalationPrompt(allTools)
    systemAddenda += buildEmailDraftAnchorPrompt(allTools)

    // ── Pre-flight-confirm reply correlation (channel-recording-preflight-confirm §6) ──
    // If a big recording in THIS conversation is awaiting the user's confirmation,
    // inject a context note so the model can interpret the reply and call
    // `confirmRecordingProcessing` with the right recordingId. The note carries the
    // file label, duration, credit cost, and the default blueprint id so the model
    // can map "yes / the default" to the right choice. Per-turn dynamic injection —
    // not in Layer 1 (the tool name only appears here, when a pending row exists).
    if (!isolatedAudience) {
      try {
        const channelSessionKey = buildChannelSessionKey({
          channel: channelType,
          channelId: sessionChannelId,
          userId,
        })
        const pendingRecordings = await listPendingRecordingConfirmationsForSession(channelSessionKey)
        if (pendingRecordings.length > 0) {
          const lines = pendingRecordings.map((p) => {
            const mins = Math.max(1, Math.ceil(p.durationSeconds / 60))
            const labelPart = p.fileLabel ? ` ("${p.fileLabel}")` : ''
            const creditWord = p.surchargeCredits === 1 ? 'credit' : 'credits'
            const defaultPart = p.defaultBlueprintSlug
              ? ` Default blueprint id (use this if the user says "yes" or "the default"): ${p.defaultBlueprintSlug}.`
              : ' No workspace default blueprint is set.'
            return `- recordingId: ${p.recordingId}${labelPart} — about ${mins} min, costs ${p.surchargeCredits} ${creditWord} to process.${defaultPart}`
          })
          systemAddenda +=
            `\n\n# Recording awaiting confirmation\n` +
            `The user dropped ${pendingRecordings.length === 1 ? 'a recording' : 'recordings'} that ${pendingRecordings.length === 1 ? 'is' : 'are'} held until they confirm processing (it would incur a credit surcharge). ` +
            `When the user replies about it, call \`confirmRecordingProcessing\` with the matching recordingId and their choice: a blueprint id to shape a brief, "ingest-only" to just file the transcript, or "cancel" to skip it.\n` +
            lines.join('\n')
        }
      } catch (err) {
        console.error(`[${channelType}] pending recording confirmation lookup failed:`, err)
      }
    }

    // ── Preflight research ──
    // The turn route made the split call (non-isolated messages over 40
    // characters); preflight takes the routed tasks after a fresh split-lane
    // proof and never classifies again.
    let preflightContext = ''
    if (routing.route.split) {
      try {
        const preflightTools = turnOwner.prepareTools(allTools)
        const preflight = await timing.time('context_preflight', () => runTurnPreflight({
          provider: backgroundProvider, model: backgroundLaneModel, message: messageText, tools: preflightTools,
          classify: async () => ({ tasks: await routing.consumeSplit(), usage: null, model: null }),
          // Discovery, a read (and an optional detail read), then synthesis.
          maxWorkerTurns: 4,
          context: {
            ...executionToolContext(executionContext, { appId: 'Use Brian' }),
            executionContext,
            channelSessionId: sessionChannelId,
            userMessageId: userMessageRow.id,
            userMessageText: messageText,
            taskAuthority,
            userTimezone,
            workerRuntime: { provider: backgroundProvider, model: backgroundLaneModel,
              modelTier: backgroundUsageAttribution.modelTier,
              providerKeySource: backgroundUsageAttribution.providerKeySource },
            abortSignal: abortController.signal,
            requestTools: preflightTools,
            ordinaryWebSearchBudget,
            activeCapabilities,
            sensitivity: sensitivityAccumulator,
            compartmentAccumulator,
            scopeAccumulator,
            activeGroupId: dataTurnScope.activeGroupId,
            activeProjectId: dataTurnScope.activeProjectId,
            turnLedger: createTurnLedger({
              workspaceId: assistant.workspaceId ?? null,
              assistantId: assistant.id,
              sessionId: session.id,
              payloads: getLedgerPayloadStore(),
            }).ledger,
          },
          onUsage: async event => {
            if (!usageStore) return
            const keySource = event.providerKeySource ?? backgroundUsageAttribution.providerKeySource
            await usageStore.recordUsage({
              userId: billingUserId, actorUserId: userId, assistantId: assistant.id, sessionId: session.id,
              model: event.model, modelTier: event.modelTier ?? backgroundUsageAttribution.modelTier,
              inputTokens: event.usage.inputTokens, outputTokens: event.usage.outputTokens,
              cacheReadTokens: event.usage.cacheReadTokens, cacheWriteTokens: event.usage.cacheWriteTokens,
              actualCostUsd: keySource === 'user' ? 0 : calculateCost(event.model, event.usage),
              source: 'included', triggerKey: 'worker_run', providerKeySource: keySource,
            }).catch(error => console.error(`[${channelType}] worker usage tracking failed:`, error))
          },
          onStatus: () => emitStatus('Researching...'),
          onEvent: (event, workerId) => {
            if (event.type !== 'tool_result') return
            recordChannelToolResults({
              results: event.results,
              metaByToolUseId: event.metaByToolUseId,
              analytics, usageStore, userId, billingUserId,
              assistantId: assistant.id, sessionId: session.id,
              workspaceId: assistant.workspaceId,
              userMessageId: userMessageRow.id, userPlan: workspacePlan,
              channelType, workerId, pendingUsage,
            })
          },
        }))
        if (preflight.type === 'researched') {
          preflightContext = preflight.context
        }
      } catch (err) {
        // A refused split-lane proof is an authority change, never a degraded turn.
        if (isInputAuthorityError(err)) throw err
        console.error(`[${channelType}] pre-flight failed, continuing without:`, err)
      }
    }
    let runtimeSystemContext = systemAddenda
    if (preflightContext) {
      privateRuntimeContextParts.push(
        buildPreflightPrompt('', preflightContext).replace(/^\n+/, ''),
      )
    }

    // ── Dispute pre-pass (grounding-gate claim ledger) ──
    // A dispute-shaped follow-up carrying a figure ("唔係要 look 11萬咩")
    // loads the previous reply's claim provenance so the model re-verifies
    // instead of re-asserting. One indexed read, only on the dispute shape.
    // See docs/architecture/engine/grounding-gate.md → "Dispute pre-pass".
    if (messageText && matchesDisputedFigure(messageText)) {
      try {
        const { getClaimsForLatestAssistantMessage } = await import('../db/claim-provenance-store.js')
        const priorClaims = await getClaimsForLatestAssistantMessage(session.id, true)
        if (priorClaims.length > 0) {
          privateRuntimeContextParts.push(
            `# Figure provenance (dispute check)\n\n${buildDisputeContextNote(priorClaims)}`,
          )
        }
      } catch (err) {
        console.warn(`[${channelType}] dispute pre-pass failed, continuing without:`, err)
      }
    }

    const privateRuntimeBlock = formatPrivateRuntimeContext(
      privateRuntimeContextParts.filter((s) => s.trim().length > 0).join('\n\n'),
    )
    if (privateRuntimeBlock) {
      runtimeSystemContext = `${runtimeSystemContext}\n\n${privateRuntimeBlock}`
    }

    replyEvidence.note(renderSystemContext({ systemPrompt: splitPrompt.stablePrompt, runtimeSystemContext }))
    replyEvidence.note(userVisibleContext)
    return {
      systemPrompt: splitPrompt.stablePrompt, messages, candidateTools: allTools,
      trustedContributions: [{ name: 'runtime' as const, content: runtimeSystemContext }],
      userVisibleContributions: [{ name: 'turn' as const, content: userVisibleContext }],
      context: { preferredChannel, workflowProposalReceipt, requestTools: allTools, activeCapabilities },
      ...(adaptiveResearchActive ? {
        mainModel: { kind: 'channel' as const, requestedAlias: 'research', plan: workspacePlan, budgetStatus,
          hasImage: turnHasInlineImage(userContentBlocks) },
        ...chatTierBudget({ model: logicalModel, researchMode: true }),
      } : {}),
    }
  })

  // ── Query loop ──
  if (abortController.signal.aborted) return
  let yieldedProviderError: Error | undefined
  const turnInterrupted = () => abortController.signal.aborted || Boolean(turnOwner.abortKind)
  const isAudienceRefusal = (error: unknown) => isAuthorityChangedError(error) || isDeliveryAudienceUnverifiedError(error)
  const publishRecoveredReply = async (text: string) => {
    // A managed recorder writes only a real provider delivery receipt.
    if (params.recording || params.conversationContext) return
    await assertDeliveryAudience()
    const content: ContentBlock[] = [{ type: 'text', text }]
    const [saved] = await turnOwner.publish({ disposition: 'closing', write: publicationWrite(),
      native: nativeTranscriptAuthority, channelRecord: channelWrite, execute: operation => authority.execute(operation),
      rows: [{ role: 'assistant', content, senderUserId: senderUserId ?? null }] })
    if (!saved) throw new Error('The recovered reply was not published.')
    await assertDeliveryAudience()
    await assertInitialReadEvidenceCurrent(executionContext)
    abortController.signal.throwIfAborted()
    lastFlushedAssistantRowId = saved.id
    await hooks.onAssistantMessageSaved?.({ id: saved.id, sequenceNum: saved.sequenceNum, content })
  }
  const sendFailureNotice = async (error: Error) => {
    if (turnInterrupted() || terminalDeliveryStarted) return
    terminalDeliveryFailed = true
    terminalDeliveryStarted = true
    try {
      await sendTurnError(isAudienceRefusal(error) && turnOwner.toolEffectMayHaveExecuted
        ? new ChannelTurnIncompleteError() : error)
    } catch (sendError) {
      console.error(`[${channelType}] failure notice delivery failed:`, {
        sessionId: session.id, ...summarizeProviderError(sendError),
      })
    }
  }
  const deliverIncompleteTurn = async (reason: 'failed' | 'empty', error?: unknown) => {
    if (turnInterrupted() || terminalDeliveryStarted) return
    const group = telegramKnowledgeGroup(executionContext)
    if (error instanceof TelegramConversationUnavailableError || (group && isTelegramThreadNotFoundError(error))) {
      terminalDeliveryFailed = true
      return
    }
    if (isAudienceRefusal(error) || (group && !discoveryHistoryPrepared && error instanceof PreActionConversationHistoryUnavailableError)) {
      await sendFailureNotice(error)
      return
    }
    try {
      const recovered = await recoverMessage(reason)
      if (turnInterrupted()) return
      const text = recovered?.text
      if (text) {
        await publishRecoveredReply(text)
        await sendResponseAndStampChannelId(text)
        return
      }
      if (reason === 'empty') {
        await sendResponseAndStampChannelId(turnOwner.toolEffectMayHaveExecuted
          ? CHANNEL_INCOMPLETE_TURN_NOTICE : EMPTY_DELIVERY_NOTICE, undefined, false)
        return
      }
    } catch (recoveryError) {
      if (turnInterrupted()) return
      terminalDeliveryFailed = true
      if (recoveryError instanceof TelegramConversationUnavailableError || (group && isTelegramThreadNotFoundError(recoveryError))) return
      if (isAudienceRefusal(recoveryError)) {
        await sendFailureNotice(recoveryError)
        return
      }
      console.warn(`[${channelType}] incomplete turn delivery failed:`, {
        sessionId: session.id, ...summarizeProviderError(recoveryError),
      })
      error ??= recoveryError
    }
    const original = error instanceof PreActionConversationHistoryUnavailableError ? error.cause : error
    await sendFailureNotice(turnOwner.toolEffectMayHaveExecuted
      ? new ChannelTurnIncompleteError()
      : original instanceof Error ? original : new Error('Could not complete the reply.'))
  }
  const dispatchToolProgress: DispatchChannelToolProgress = async (write) => {
    await assertReplySourcesCurrent()
    const telegram = telegramDispatch()
    return telegram ? write(telegram) : write()
  }
  const observeToolProgress = async (event: ChannelToolProgress) => {
    if (hooks.onToolProgress) return hooks.onToolProgress(event, dispatchToolProgress)
    if (!hooks.bindDeliveryAuthority && (
      event.type === 'tool_start' && hooks.onToolStart
      || event.type === 'tool_input' && hooks.onToolInput
      || event.type === 'tool_result' && hooks.onToolResult
    )) await assertReplySourcesCurrent()
    switch (event.type) {
      case 'tool_start': return hooks.onToolStart?.(event.id, event.name)
      case 'tool_input': return hooks.onToolInput?.(event.id, event.name, event.input)
      case 'tool_result': return hooks.onToolResult?.(event.results)
    }
  }
  try {
    const initialPrompt = buildSplitSystemPrompt({ ...channelPrompt, memoryContext: '' })
    const initialContext = [initialPrompt.privateRuntimeContext, ...channelPolicy]
    const historyRecipientCurrent = params.telegramHistoryRecipientCurrent
    const catalogSpeakerLink = channelType === 'telegram' ? params.groupSpeakerLinkCurrent ?? historyRecipientCurrent : undefined
    const assertCatalogSpeakerCurrent = catalogSpeakerLink && (async () => {
      if (!await catalogSpeakerLink()) throw new AuthorityChangedError()
    })
    const canDiscoverTools = senderIsWorkspaceMember && isIdentified && !isolatedAudience
      && (!isGroupChat || (audienceEnvelope?.allowed && audienceEnvelope.source === 'binding'))
      && (channelType !== 'telegram' || !params.senderLinkedIdentity || assertCatalogSpeakerCurrent)
    // Finish local preparation before the model can choose or discover an operation.
    // A failed optional roster remains unavailable to that turn. Plain replies can proceed.
    const prepareConnectorRoster = canDiscoverTools || Boolean(createConnectorCapabilityRequest && isIdentified && !isolatedAudience)
    const preparedRoster = prepareConnectorRoster ? await executableChannelTools() : null
    const channelToolRoster = async () => {
      const roster = preparedRoster
      if (!roster) return null
      await assertDeliveryAudience()
      roster.discloseArchives()
      if (personalAccess && [...roster.allTools.values()].some(tool => tool.requiresPersonalAudience)) {
        retainInitialReadEvidence(executionContext, 'channel:personal-audience', personalAccess)
      }
      if (assertCatalogSpeakerCurrent) {
        await assertCatalogSpeakerCurrent()
        retainInitialReadEvidence(executionContext, 'telegram:catalog-speaker-link', assertCatalogSpeakerCurrent)
      }
      return roster
    }
    let historySource: TelegramHistorySource
    if (privateRecording) {
      historySource = { kind: 'unavailable' }
    } else if (nativeTranscriptAuthority && !textOnlyHistory) {
      historySource = { kind: 'native', authority: nativeTranscriptAuthority, speakerLabels,
        groupCredential: telegramKnowledgeGroup(executionContext) }
    } else {
      historySource = { ...storedTelegramHistory, speakerLabels }
    }
    let telegramHistory: TurnRunPreparationInput['telegramHistory']
    if (channelType === 'telegram') {
      const topicMarker = (replyRaw as { reply_to_message?: { forum_topic_created?: unknown } } | null | undefined)
        ?.reply_to_message?.forum_topic_created
      const isSameRecipientDirect = !isGroupChat && !room && session.userId === userId
        && turnPolicy.deliveryCeiling.recipientType === 'individual'
      telegramHistory = {
        source: { ...historySource, linkedSpeaker: historyRecipientCurrent ? {
          isCurrent: historyRecipientCurrent, isRecipient: isSameRecipientDirect && isIdentified,
        } : undefined },
        window: {
          beforeSequence: userMessageRow.sequenceNum,
          quoteId: replyToMessageId != null && !topicMarker ? String(replyToMessageId) : undefined,
          includeUnaddressedDialogue: isSameRecipientDirect,
        },
        retainedAttachmentBytes: params.recording || params.conversationContext ? 'unavailable' : undefined,
        bindSelection: selection => { recentTextSelection = selection },
        onReadTiming: ms => timing.add('context_recent_text', ms),
      }
    }
    const requiresFullContext = questionAnswer !== undefined || realtimeThreadTarget || params.providerVisibleContext
      || (!telegramHistory && replyToMessageId != null)
    const conversationReference = requiresFullContext ? 'context'
      : telegramHistory?.window.quoteId !== undefined ? 'message' : undefined
    const currentMessage = bindScopeSources<Message>({ role: 'user', content: userContentBlocks },
      storedUserSource && enrollAuthoredSource ? [storedUserSource] : [])
    const runtimeSystemContext = formatPrivateRuntimeContext(initialContext.filter(Boolean).join('\n\n'))
    if (params.readProviderReplyContext && !params.recording && !unapprovedGroup && !projectRoomHistory
      && (!isGroupChat || audienceEnvelope?.allowed && audienceEnvelope.source === 'binding')
      && (!room || (roomHistoryCeiling && await mayReadGroupContext(pinAccessCeiling(dataTurnScope.access), roomHistoryCeiling)))) {
      await assertDeliveryAudience()
      providerReplyContext = await params.readProviderReplyContext(session.id)
      if (providerReplyContext) replyEvidence.note(providerReplyContext)
    }
    const userVisibleContext = [initialPrompt.userVisibleContext, providerReplyContext].filter(Boolean).join('\n\n')
    await turnOwner.prepareRun({
      systemPrompt: initialPrompt.stablePrompt,
      messages: [currentMessage],
      recentConversation: channelType === 'telegram' || privateRecording || userMessageRow.sequenceNum === 1 ? undefined : async () => {
        if (nativeTranscriptAuthority && !recordEnvelope) {
          const rows = await readRecentTurnHistory(session.id, userMessageRow.sequenceNum, { native: nativeTranscriptAuthority, addressedOnly: isGroupChat })
          const visible = rows.filter(row => !isGroupChat || row.channelMessageId !== null)
          if (!speakerLabels) return visible
          const labels = await speakerLabels(visible.flatMap(row => row.role === 'user' && row.senderUserId ? [row.senderUserId] : []))
          return visible.map(row => row.role === 'assistant' ? row : bindScopeSources<Message>({
            role: row.role, content: `[${row.senderUserId && labels.get(row.senderUserId) || 'Participant'}] ${row.content[0]!.text}`,
          }, boundScopeSources(row)))
        }
        const witnesses: RecentChannelTextWitness[] = []
        const dialogue = await readAutomaticChannelDialogue(userMessageRow.sequenceNum, async beforeSequence => {
          const window = { beforeSequence, includeUnaddressedDialogue: !isGroupChat }
          const selection = await readRecentChannelText(historySource, window, abortController.signal, false)
          if (!selection.available) return { selection }
          witnesses.push(selection.witness)
          return { selection, nextCursor: selection.nextBeforeSequence }
        })
        if (dialogue.length) retainInitialReadEvidence(executionContext, 'channel:recent-dialogue', async () => {
          if (!await recentChannelTextSelectionsCurrent(historySource, witnesses, false)) throw new AuthorityChangedError(false)
        })
        return dialogue
      },
      candidateTools: senderIsWorkspaceMember && !isolatedAudience ? tools : new Map(),
      conversationReference,
      trustedContributions: [{ name: 'runtime', content: runtimeSystemContext }],
      userVisibleContributions: [{ name: 'turn', content: userVisibleContext }],
      initialWorkspaceChatArchiveReads: preparedRoster && workspaceArchiveAudience
        ? async () => {
            preparedRoster.discloseArchives()
            return [...preparedRoster.boundArchives.values()]
          } : undefined,
      initialChatArchiveReads: channelType === 'telegram' && !isGroupChat && isIdentified
        && params.senderLinkedIdentity === true && incoming?.userId === channelId && session.userId === userId
        && turnPolicy.deliveryCeiling.recipientType === 'individual' && archiveRecipientCurrent
        ? { assertRecipientCurrent: assertArchiveRecipientCurrent, onRead: assertReplyBinding } : undefined,
      initialMailboxCapabilities: createConnectorCapabilityRequest && isIdentified && !isolatedAudience
        ? async () => preparedRoster?.initialReads ?? null
        : undefined,
      initialKnowledgeCapabilities: createConnectorCapabilityRequest && knowledgeStore && senderIsWorkspaceMember
        && isIdentified && !isolatedAudience && !conversationReference
        && executionContext.ownership.kind === 'workspace' && executionContext.identity.kind === 'attended'
        && executionContext.identity.principal.kind === 'workspace_member'
        && executionContext.identity.principal.authenticationKind === 'verified_channel'
        && (!isGroupChat || telegramKnowledgeGroup(executionContext))
        ? async () => preparedRoster?.initialReads ?? null
        : undefined,
      capabilityDiscovery: canDiscoverTools ? async () => {
        const roster = await channelToolRoster()
        if (!roster) return { tools: new Map<string, Tool>(), activeCapabilities: new Set<string>(), unavailable: [CONNECTOR_PREPARATION_UNAVAILABLE], catalogIncomplete: true }
        return { tools: roster.allTools, activeCapabilities: roster.activeCapabilities, unavailable: roster.unavailableCapabilities,
          search: roster.search, catalogIncomplete: roster.catalogIncomplete, archiveAudience: roster.archiveAudience, verifyRemote: true }
      } : undefined,
      loadAvailableTools: Boolean(canDiscoverTools && !telegramHistory && !conversationReference),
      loadToolRoster: canDiscoverTools && createConnectorCapabilityRequest && conversationReference !== 'context' ? async () => {
        const roster = await channelToolRoster()
        if (!roster) return { tools: new Map<string, Tool>(), activeCapabilities: new Set<string>(), catalogIncomplete: true }
        return { tools: roster.connectorTools, search: roster.search, catalogIncomplete: roster.catalogIncomplete, activeCapabilities: roster.activeCapabilities,
          guidance: [roster.archiveAudience, roster.knowledgeCapturePrompt,
            buildUnavailableCapabilitiesPrompt(roster.unavailableCapabilities, roster.connectorTools, roster.searchableSources)].filter(Boolean).join('\n') }
      } : undefined,
      contextDiscovery: discoverContext,
      telegramHistory,
    })
    replyEvidence.note(initialPrompt.stablePrompt)
    replyEvidence.note(messageText)
    const turnLoopResult = await turnOwner.run({

      loop: {
      ledger: createTurnLedger({
        workspaceId: assistant.workspaceId ?? null,
        assistantId: assistant.id,
        sessionId: session.id,
        payloads: getLedgerPayloadStore(),
      }).ledger,
      context: {
        ...executionToolContext(executionContext, { appId: 'Use Brian' }),
        channelSessionId: sessionChannelId,
        taskAuthority,
        ordinaryWebSearchBudget,
        workerRuntime: customLlmRuntime
          ? {
              provider: customLlmRuntime.provider,
              model: customLlmRuntime.selector,
              modelTier: customLlmRuntime.modelTier,
              providerKeySource: customLlmRuntime.providerKeySource,
              inputTokenLimit: customLlmRuntime.inputTokenLimit,
              maxTokens: customLlmRuntime.maxTokens,
            }
          : undefined,
        userTimezone,
        sessionStateStore,
        workerManager,
        outboundAttachments: attachmentCollector,
        channelDocumentsSupported: params.channelDocumentsSupported,
        sensitivity: sensitivityAccumulator,
        compartmentAccumulator,
        scopeAccumulator,
        evidence: replyEvidence,
        // `clearance` is the read ceiling = min(member, assistant);
        // `assistantClearance` is the write ceiling (the assistant's tier).
        activeGroupId: dataTurnScope.activeGroupId,
        activeProjectId: dataTurnScope.activeProjectId,
      },
      confirmationResolver,
      confirmationTimeoutMs: 300_000,
      // Fresh-facts grounding gate — a figure-bearing answer about current
      // facts with zero tool calls gets one forced-verification nudge.
      // Messaging replies are final-only, so the draft is retracted (the
      // `grounding_nudge` case below resets `responseText`) and never
      // delivered. See docs/architecture/engine/grounding-gate.md.
      ...(messageText
        ? { groundingGate: { userMessage: messageText, draftDelivered: false } }
        : {}),
      ...(tierBudget
        ? { maxTurns: tierBudget.maxTurns, maxToolCalls: tierBudget.maxToolCalls }
        : {}),
      },
      sink: { kind: 'adapter', originalReply: true, admitOutput: async (_context, eventKind) => {
        // The managed recorder suppresses the live mirror and keeps these
        // events inside the turn. A guarded timeline independently admits its
        // physical writes; other progress hooks use this admission. The final
        // send checks the audience after attachments and before provider I/O.
        if (params.recording && !params.conversationContext && !researchObserver
          && (eventKind === 'assistant_turn' || eventKind === 'question' || eventKind === 'thinking_delta'
            || eventKind === 'turn_complete' || (eventKind === 'text_delta' && !hooks.onTextDelta)
            || (eventKind === 'status' && !hooks.onStatus)
            || (eventKind === 'tool_start' && (!hooks.onToolStart || hooks.onToolProgress))
            || (eventKind === 'tool_input' && (!hooks.onToolInput || hooks.onToolProgress))
            || (eventKind === 'tool_result' && hooks.onToolProgress))) {
          assertReplyBinding()
          abortController.signal.throwIfAborted()
          return
        }
        await assertDeliveryAudience()
      }, afterLoop: async () => {
        await flushBufferedTurns('[Tool did not return a result. Treat as failed and do not retry.]')
        if (yieldedProviderError || !sessionStateStore || !isIdentified || isolatedAudience) return
        try {
          const { backgroundProvider, backgroundLaneModel, backgroundUsageAttribution } = await getBackground()
          const result = await runTurnSessionStateDiff({
            authority: { execution: executionContext, accumulator: scopeAccumulator },
            provider: backgroundProvider, model: backgroundLaneModel, store: sessionStateStore,
            userMessage: bindScopeSources<Message>({ role: 'user', content: messageText }, storedUserSource ? [storedUserSource] : []),
            assistantTurns: pendingAssistantTurns,
          })
          analytics?.logEvent({
            userId, assistantId: assistant.id, sessionId: session.id,
            eventName: result.errorMessage ? 'session_state_diff_failed' : 'session_state_diff_pass',
            channelType,
            metadata: {
              upserts: result.upserts,
              resolves: result.resolves,
              failed: Boolean(result.errorMessage),
            },
          })
          // Same billing split as every other overhead row on this path: the
          // workspace pays, the channel user is recorded as the actor. This
          // pair used to pass the bare `userId`, which billed a (possibly
          // shadow) channel user for an auxiliary call they never asked for
          // and split one turn's overhead across two payers.
          await recordOverheadUsage({
            usageStore,
            userId: billingUserId,
            actorUserId: userId,
            assistantId: assistant.id,
            sessionId: session.id,
            userMessageId: userMessageRow.id,
            model: result.model,
            usage: result.usage,
            source: 'overhead:session-state-diff',
            triggerKey: 'session_state_diff',
            ...backgroundUsageAttribution,
          })
        } catch (err) {
          if (isAuthorityChangedError(err) || isDeliveryAudienceUnverifiedError(err)) throw err
          console.debug(`[${channelType}] session-state diff unavailable`)
        }
      }, onEvent: async (event) => {
      researchObserver?.observe(event)
      switch (event.type) {
        case 'question':
          break
        case 'text_delta':
          // Streaming channels (web SSE) render text as it arrives; the
          // client is a render layer that can drop control markers, so
          // partial chunks are fine here. The final-only channels' outbound
          // message is NOT built from these chunks — see
          // the shared final-output selector.
          if (hooks.onTextDelta) {
            await assertReplySourcesCurrent()
            await hooks.onTextDelta(event.text)
          }
          // Live watch mirror: the snapshot is the full reply-so-far, never
          // these deltas, so the deliverable-assembly rule stays intact.
          turnStream.onTextDelta(event.text)
          break
        case 'thinking_delta':
          // No channel delivers reasoning; the watch pane folds the live
          // tail through the same reducer room viewers use (T13).
          turnStream.onReasoningDelta(event.text)
          break
        case 'grounding_nudge':
          // The shared output collector cuts the buffered draft at this event.
          analytics?.logEvent({
            userId, assistantId: assistant.id, sessionId: session.id,
            eventName: 'grounding_nudge_fired', channelType,
            metadata: {
              matched_cue: sanitizeAnalytics(event.matchedCue),
              unbacked_count: event.unbackedCount,
              model: sanitizeAnalytics(analyticsModel),
            },
          })
          break
        case 'claim_ledger':
          // Stash — persisted in the turn_complete branch after
          // flushBufferedTurns creates the assistant row, before send.
          pendingClaimLedger = event.claims
          break
        case 'citation':
          // Grounding citations from web search / knowledge tools.
          // Streaming channels render as separate UI chips. Final-only
          // channels can ignore (Slack inlines into the response text;
          // Telegram/WhatsApp skip).
          if (hooks.onCitation) {
            await assertReplySourcesCurrent()
            await hooks.onCitation(event.sources)
          }
          break
        case 'status':
          await emitStatus(event.message, true)
          publishChannelActivity('status', { message: event.message })
          break
        case 'tool_start': {
          await observeToolProgress(event)
          const progressText = turnStream.onToolStart(event.name)
          publishChannelActivity('tool_start', { id: event.id, name: event.name, ...(progressText ? { progressText } : {}) })
          break
        }
        case 'tool_input':
          await observeToolProgress(event)
          publishChannelActivity('tool_input', { id: event.id, name: event.name, input: event.input })
          break
        case 'tool_result':
          recordChannelToolResults({
            results: event.results,
            metaByToolUseId: event.metaByToolUseId,
            analytics,
            usageStore,
            userId,
            billingUserId,
            assistantId: assistant.id,
            sessionId: session.id,
            workspaceId: assistant.workspaceId,
            userMessageId: userMessageRow.id,
            userPlan: workspacePlan,
            channelType, pendingUsage,
          })
          await observeToolProgress(event)
          for (const block of event.results) {
            if (block.type === 'tool_result') {
              publishChannelActivity('tool_result', {
                id: block.toolUseId,
                name: block.name,
                isError: block.isError ?? false,
              })
            }
          }
          for (const goalId of acceptedGoalIdsFromToolResults(
            event.results,
            event.metaByToolUseId,
          )) {
            if (acknowledgedGoalIds.has(goalId)) continue
            acknowledgedGoalIds.add(goalId)
            // The goal is already running. A transient channel-send failure
            // must not unwind the durable kickoff or abort the final reply.
            try {
              // The acknowledgement is an outbound send like any other: the
              // destination must still be authorized for this turn.
              const check = telegramDispatch(assertReplySourcesCurrent)
              if (!check?.assertCurrent) await assertDeliveryAudience()
              if (check) await hooks.onGoalAccepted?.(GOAL_ACCEPTED_CHANNEL_MESSAGE, goalId, check)
              else await hooks.onGoalAccepted?.(GOAL_ACCEPTED_CHANNEL_MESSAGE, goalId)
            } catch {
              // Best-effort acknowledgement only; the final response still
              // has its own authoritative delivery/error handling below.
            }
          }
          break
        case 'tool_confirmation_required':
          // A confirmation is a capability handed to the recipient: create it
          // only while the turn's authority and destination are current.
          await assertActionAudience()
          if (params.interactionScope) {
            channelConfirmations.register(params.interactionScope, event.request, confirmationResolver, abortController.signal)
          }
          {
            const check: TelegramDispatchScope | undefined = channelType === 'telegram' ? { assertCurrent: assertActionAudience } : undefined
            if (check) await hooks.onConfirmationRequired(event.request, confirmationResolver, check)
            else await hooks.onConfirmationRequired(event.request, confirmationResolver)
          }
          break
        case 'assistant_turn':
          pendingAssistantTurns.push({
            content: event.response.content,
            toolResults: event.toolResults,
          })
          break
        case 'turn_complete': {
          await turnOwner.settleUsage()
          // ── Outbound documents (sendFile) ──
          // Drain BEFORE flushing so the persisted attachment list
          // reflects only what actually resolves to bytes. A failed
          // fetch (file deleted mid-turn, orphaned blob) drops the
          // document and surfaces a plain notice line — never a silent
          // drop. See adapter-pattern.md → "Outbound documents".
          const pendingAttachments = attachmentCollector?.drain() ?? []
          const documents: OutgoingDocument[] = []
          const resolvedAttachments: OutboundAttachment[] = []
          const failedAttachmentNames: string[] = []
          if (pendingAttachments.length > 0 && filesApi) {
            for (const att of pendingAttachments) {
              try {
                const attachmentAccess = executionContext.security.access
                if (att.workspaceId !== attachmentAccess.workspaceId) throw new AuthorityChangedError()
                const res = await authority.execute(() => filesApi.readBytes(attachmentAccess, att.fileId))
                if (!res.ok) throw new Error(res.error.kind)
                documents.push({
                  filename: att.name,
                  mime: att.mime,
                  data: res.value.bytes,
                  caption: att.caption,
                })
                resolvedAttachments.push(att)
              } catch (err) {
                console.warn(
                  `[${channelType}] outbound attachment byte fetch failed for ${att.fileId}:`,
                  err instanceof Error ? err.message : String(err),
                )
                failedAttachmentNames.push(att.name)
              }
            }
          }

          await flushBufferedTurns('turn_complete', resolvedAttachments)
          // Persist the claim ledger BEFORE the send — the claim→evidence
          // linkage exists before the user sees the reply. Best-effort: a
          // ledger failure never blocks delivery. See
          // docs/architecture/engine/grounding-gate.md → "Claim ledger".
          if (pendingClaimLedger && lastFlushedAssistantRowId) {
            try {
              const { insertClaimProvenance } = await import('../db/claim-provenance-store.js')
              await insertClaimProvenance(lastFlushedAssistantRowId, pendingClaimLedger)
            } catch (err) {
              console.warn(`[${channelType}] claim ledger persist failed:`, err)
            }
            analytics?.logEvent({
              userId, assistantId: assistant.id, sessionId: session.id,
              eventName: 'claim_ledger_recorded', channelType,
              metadata: {
                backed_count: pendingClaimLedger.filter((c) => c.status === 'backed').length,
                unverified_count: pendingClaimLedger.filter((c) => c.status === 'unverified').length,
                model: sanitizeAnalytics(analyticsModel),
              },
            })
            pendingClaimLedger = null
          }
          // Strip the trailing <followup>[…]</followup> tag — messaging
          // channels (Telegram, Slack, WhatsApp, Feishu/Lark) have no chip affordance,
          // so the raw tag would leak into the message body. Web parses
          // it client-side and renders chips. See
          // docs/architecture/features/follow-up-questions.md.
          const selectedOutput = turnOwner.selectedOutput('channel')
          terminalQuestion = selectedOutput.kind === 'question'
            ? {
                question: selectedOutput.question.question,
                options: selectedOutput.question.options,
              }
            : undefined
          // Final-only delivery: no render layer will strip planning
          // scaffolding the model echoed, so sanitize before it ships.
          const { display: visibleText } = parseFollowUps(
            selectedOutput.kind === 'text' ? sanitizeDeliveryText(selectedOutput.text) : '',
          )
          const attachmentNotes = failedAttachmentNames.length > 0
            ? `${visibleText ? '\n\n' : ''}${failedAttachmentNames.map((n) => `Could not attach: ${n}`).join('\n')}`
            : ''
          const outboundText = visibleText + attachmentNotes
          // Nothing deliverable: every turn was a tool call, retracted by the
          // grounding gate, or stripped by the leak sanitiser. Delta-summing
          // used to paper over this by shipping whatever streamed (narration,
          // suppressed text) — the very leak this assembly closes. An empty
          // bubble is still not the answer, but neither is SILENCE: to the
          // person on the other end it is indistinguishable from being
          // ignored, so they cannot tell a broken backend from a bot that
          // chose not to reply, and they re-ask into the same hole. That is
          // the 2026-08-24 Telegram case — a workspace custom endpoint
          // returned a clean 200 with no content and no usage on every
          // attempt, `EMPTY_RETRY_PLAN` spent both retries against it, and the
          // user got nothing back twice while a "Hi" in the same session
          // answered fine. This branch is the interactive-lane analogue of
          // the callee lane's typed `empty_response` throw: a human cannot be
          // handed an error object, so they are handed a sentence. Every
          // caller of this pipeline across BOTH trees is an attended surface
          // with a person waiting on a reply — the open channel routes, and
          // the closed `api-platform` telegram / whatsapp / agentmail routes,
          // which are thin layers over this same function rather than forks
          // of it. No cron, workflow, or A2A lane reaches here, so there is no
          // unattended surface for the notice to spam.
          // A terminal question is deliverable even though its tool-bearing
          // assistant turn is intentionally excluded by text assembly.
          const workflowPreview = !terminalQuestion && !documents.length ? workflowTurn?.preview() : undefined
          if (!workflowPreview && !outboundText && !terminalQuestion && documents.length === 0) {
            const emptyReason = selectedOutput.kind === 'empty'
              ? selectedOutput.reason
              : 'text_withheld'
            console.warn(
              `[${channelType}] no deliverable text at turn_complete (session ${session.id}, reason ${emptyReason})`,
            )
            analytics?.logEvent({
              userId, assistantId: assistant.id, sessionId: session.id,
              eventName: 'channel_delivery_empty', channelType,
              metadata: {
                turns: pendingAssistantTurns.length,
                reason: sanitizeAnalytics(emptyReason),
                model: sanitizeAnalytics(analyticsModel),
              },
            })
            await deliverIncompleteTurn('empty')
          } else {
            await sendResponseAndStampChannelId(
              workflowPreview ?? outboundText,
              documents.length > 0 ? documents : undefined, true, Boolean(workflowPreview),
            )
          }
          terminalQuestion = undefined

          // ── Cost tracking + analytics ──
          // Stage 5: cost attributes to the resolved billing party (team
          // owner for team assistants, personal owner for personal). The
          // analytics event below stays keyed on the channel user so
          // per-user activity remains visible in the monitor. See
          // docs/architecture/integrations/mcp.md and
          // docs/architecture/channels/channel-user-identity.md → "Billing split".
          const usage = event.totalUsage
          if (usage) {
            // `providerKeySource` is DERIVED on the resolved runtime and
            // already reads 'platform' for a turn the endpoint failed to
            // serve, because that turn ran on platform capacity. Read it
            // here, at usage time, rather than caching it earlier.
            const turnKeySource: 'user' | 'platform' = customLlmRuntime?.providerKeySource ?? 'platform'
            const cost = turnKeySource === 'user'
              ? 0
              : calculateCost(event.response.model, usage)


            if (customLlmRuntime?.fallback.quotaProfileId) {
              analytics?.logEvent({
                userId, assistantId: assistant.id, sessionId: session.id,
                eventName: 'custom_llm_quota_fallback', channelType,
                metadata: { endpoint_profile: sanitizeAnalytics(customLlmRuntime.selector),
                  fallback_profile: sanitizeAnalytics(customLlmRuntime.fallback.quotaProfileId) },
              })
            }
            if (customLlmRuntime?.fallback.used) {
              analytics?.logEvent({
                userId, assistantId: assistant.id, sessionId: session.id,
                eventName: 'custom_llm_endpoint_fallback', channelType,
                metadata: {
                  reason: sanitizeAnalytics(customLlmRuntime.fallback.reason ?? 'unknown'),
                  status: customLlmRuntime.fallback.status ?? 0,
                  endpoint_profile: sanitizeAnalytics(customLlmRuntime.selector),
                  served_model: sanitizeAnalytics(event.response.model),
                  model_tier: sanitizeAnalytics(logicalTier),
                },
              })
            }

            analytics?.logEvent({
              userId, assistantId: assistant.id, sessionId: session.id,
              eventName: 'turn_completed', channelType,
              metadata: {
                ...timing.snapshot(),
                model: sanitizeAnalytics(event.response.model),
                input_tokens: usage.inputTokens,
                output_tokens: usage.outputTokens,
                cost_usd_micro: Math.round(cost * 1_000_000),
                cache_hits: usage.cacheReadTokens ?? 0,
                // HOW the turn ended, not just what it cost. Without this a
                // turn that halted part-way looks identical in analytics to
                // one that finished, and the only way to tell them apart is
                // to eyeball the stored text for a sentence that stops dead
                // (the 2026-08-25 Telegram truncation took fifteen queries to
                // pin for exactly this reason). Layer 5 has already spent its
                // one continuation by the time this fires, so a truncated
                // value here means the reply really did leave cut off.
                stop_reason: sanitizeAnalytics(event.response.stopReason ?? 'unknown'),
              },
            })
          }
          break
        }
        case 'error': {
          yieldedProviderError = event.error
          const failure = summarizeProviderError(event.error)
          const rpcTimeout = failure.codexRpcTimeout
          console.error(`[${channelType}] query loop error:`, { sessionId: session.id, ...failure })
          analytics?.logEvent({
            userId, assistantId: assistant.id, sessionId: session.id,
            eventName: 'chat_route_error', channelType,
            metadata: {
              error_type: sanitizeAnalytics(rpcTimeout ? 'CodexRpcTimeoutError' : 'ProviderError'),
              stage: sanitizeAnalytics('query_loop'),
              error_source: sanitizeAnalytics('yielded'),
              provider_error_category: sanitizeAnalytics(failure.category),
              ...(failure.httpStatus === null ? {} : { provider_http_status: failure.httpStatus }),
              ...(rpcTimeout ? {
                codex_rpc_method: sanitizeAnalytics(rpcTimeout.method),
                codex_rpc_phase: sanitizeAnalytics(rpcTimeout.phase),
                codex_rpc_write_queue_ms: rpcTimeout.elapsedMs.write_queue,
                codex_rpc_input_authority_ms: rpcTimeout.elapsedMs.input_authority,
                codex_rpc_stdin_write_ms: rpcTimeout.elapsedMs.stdin_write,
                codex_rpc_awaiting_response_ms: rpcTimeout.elapsedMs.awaiting_response,
              } : {}),
              ...timing.snapshot(),
            },
          })
          break
        }
      }
    } },
    })

    await flushBufferedTurns('[Tool did not return a result. Treat as failed and do not retry.]')
    if (yieldedProviderError) {
      await settleResearch('', true)
      await deliverIncompleteTurn('failed', yieldedProviderError)
      return
    }
    await settleResearch(turnLoopResult.finalText ?? '', abortController.signal.aborted)


    // ── Memory nudge (identified users only) ──
    // Finish its usage and state work before retiring this original owner.
    if (isIdentified && !abortController.signal.aborted) {
      await authority.assertCurrent()
      if (abortController.signal.aborted) return
      // Standard tier per docs/architecture/platform/cost-and-pricing.md
      // → Model routing (extraction / classification / structured-output bucket).
      const { backgroundProvider, backgroundLaneModel, backgroundUsageAttribution } = await getBackground()
      await runMemoryNudge({
        turns: pendingAssistantTurns,
        callModel: async (prompt, llm) => {
          const nudgeProvider = llm?.provider ?? backgroundProvider
          const nudgeModel = llm?.modelId ?? backgroundLaneModel
          const resp = await collectStream(nudgeProvider.stream({
            model: nudgeModel,
            messages: [{ role: 'user', content: prompt }],
            systemPrompt: 'You are a memory utility judge. Follow instructions exactly.',
            maxTokens: 256,
          }))
          return {
            text: resp.content
              .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
              .map((b) => b.text)
              .join(''),
            usage: resp.usage,
            model: nudgeModel,
          }
        },
        store: memoryStore,
        decisionRuntime: params.decisionRuntime,
        llm: { provider: backgroundProvider, modelId: backgroundLaneModel },
        workspaceId: assistant.workspaceId ?? undefined,
        runId: `memory-usefulness-${userMessageRow.id}`,
      })
        .then((result) => recordOverheadUsage({
          usageStore,
          userId: billingUserId,
          actorUserId: userId,
          assistantId: assistant.id,
          sessionId: session.id,
          userMessageId: userMessageRow.id,
          model: result.model,
          usage: result.usage,
          source: 'overhead:nudge',
          triggerKey: 'memory_nudge',
          ...backgroundUsageAttribution,
        }))
        .catch((err) => console.debug(`[${channelType}] memory nudge failed:`, err))
    }
    turnFailed = abortController.signal.aborted || terminalDeliveryFailed
  } catch (err) {
    turnFailed = true
    if (turnInterrupted()) {
      await settleResearch('', true)
      return
    }
    if (yieldedProviderError) {
      // The yielded failure already owns the telemetry. Keep its notice
      // pending unless cleanup refused the destination.
      console.error(`[${channelType}] failed turn cleanup error:`, {
        sessionId: session.id, ...summarizeProviderError(err),
      })
      await settleResearch('', true)
      await deliverIncompleteTurn('failed', isAudienceRefusal(err) ? err : yieldedProviderError)
      return
    }
    if (isAuthorityChangedError(err) || isDeliveryAudienceUnverifiedError(err)) {
      const failureDiagnostics = deliveryFailureAnalytics(err)
      console.warn(`[${channelType}] channel turn stopped by live authority:`, (err as Error).name, failureDiagnostics)
      analytics?.logEvent({
        userId, assistantId: assistant.id, sessionId: session.id,
        eventName: 'chat_route_error', channelType,
        metadata: {
          error_type: sanitizeAnalytics((err as Error).name),
          stage: sanitizeAnalytics('live_authority'),
          ...timing.snapshot(),
          ...failureDiagnostics,
          ...(isDeliveryAudienceUnverifiedError(err) && err.diagnostic
            ? { denial_diagnostic: sanitizeAnalytics(err.diagnostic) }
            : {}),
        },
      })
      await settleResearch('', true)
      await deliverIncompleteTurn('failed', err)
      return
    }
    console.error(`[${channelType}] unexpected query loop error:`, err)
    analytics?.logEvent({
      userId, assistantId: assistant.id, sessionId: session.id,
      eventName: 'chat_route_error', channelType,
      metadata: {
        error_type: sanitizeAnalytics((err as Error)?.name ?? 'unknown'),
        error_message: sanitizeAnalytics(((err as Error)?.message ?? '').slice(0, 200)),
        stage: sanitizeAnalytics('query_loop'),
        ...deliveryFailureAnalytics(err),
        ...timing.snapshot(),
      },
    })
    let closingError = err
    try {
      await flushBufferedTurns('[Stream terminated unexpectedly before the tool result was recorded.]')
    } catch (flushError) {
      if (isAudienceRefusal(flushError)) closingError = flushError
      console.error(`[${channelType}] failed turn cleanup error:`, {
        sessionId: session.id, ...summarizeProviderError(flushError),
      })
    }
    await settleResearch('', true)
    await deliverIncompleteTurn('failed', closingError)
  } finally {
    channelConfirmations.clear(confirmationResolver)
  }
  } finally {
    try {
      await settlePreparationUsage()
      const completedWork = await Promise.allSettled([captureFollowup?.(), ...pendingUsage])
      for (const outcome of completedWork) if (outcome.status === 'rejected') console.error(`[${channelType}] turn follow-up failed:`, outcome.reason)
    } finally {
      try { await hooks.onCleanup?.() }
      finally {
        await turnOwner.finish(channelStopRequested() ? 'stopped_by_user' : turnFailed ? 'failed' : 'completed')
        if (turnOwner.released) publishTurnCompleted({ sessionId: session.id, senderUserId: userId,
          publishSessionEvent, turnId: turnOwner.turnId,
          ...(turnOwner.completionReason && turnOwner.completionReason !== 'completed' ? { reason: turnOwner.completionReason } : {}),
        })
      }
    }
  }
}

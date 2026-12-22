import { findTelegramConversationContext, assertTelegramConversationCurrent } from '../telegram-conversation-context.js'
import { admitRoomInputScope, postToChannelRoom, roomInputScope } from '../channel-room/room.js'
import { telegramRecordingEnabled, admitTelegramRecording } from '../channel-recording.js'
import { hasTelegramWorkspaceConversationBinding, telegramConfiguredConversation } from '../telegram-conversation-admission.js'
import { runChannelMediaReceipt, type ChannelMediaReceiptStore } from '../ingest/channel-media-receipt.js'
import { createDeliveryAudienceEnvelopeResolver } from '../context-scope/delivery-authority.js'
import { resolveLiveAccessCeilingSystem } from '../context-scope/resolve-turn-scope.js'
import { mayReadGroupContext, telegramInputClassificationCurrent, telegramRoomInput } from '../channel-room/turn.js'
import type { ChannelMediaScope } from '../ingest/channel-media-intake.js'
import { dispatchIncomingMessageEvent } from '../message-events.js'
import { channelConfirmations, confirmationMessage, roomInteractionScope, type ChannelInteractionScope } from './channel-interactions.js'
import { isWorkspaceAdmin, postPassiveChannelMessage, resolveRoomBinding } from '../channel-room/room.js'
import { channelQuestions, resolveChannelQuestion } from './channel-questions.js'
import { createTelegramDiscussionStore, observeTelegramDiscussion, telegramDiscussionContext, type TelegramDiscussionStore, type DiscussionMessage } from '../telegram-discussion-context.js'
import type { ChannelQuestionStore } from '../workflow/channel-questions.js'
/**
 * Telegram BYO webhook route — per-channel BYO credentials.
 *
 * See docs/architecture/channels/adapter-pattern.md.
 * Component tag: [COMP:api/telegram-byo-route].
 *
 * The route is mounted at `/webhook/telegram/:channelId` — the workspace
 * `channels` id, registered with Telegram via setWebhook. The *answering*
 * assistant is resolved from the channel: `channel_assistants` routes per
 * Telegram chat, falling back to the channel default (see
 * docs/architecture/channels/adapter-pattern.md). Each request:
 *
 *   1. Fetches the Telegram integration from channel_integrations by the URL's
 *      channel id (no RLS — the request has no authenticated user yet). If
 *      that misses, falls back to resolving via assistant id — legacy bots
 *      registered before the channels split still have an assistant id baked
 *      into their stored Telegram webhook URL, and rather than 404 them into
 *      silence we resolve the integration, process the message normally, and
 *      fire-and-forget re-issue `setWebhook` with the new URL so the bot
 *      self-heals on its next inbound delivery. No user reconnect needed.
 *   2. Verifies the X-Telegram-Bot-Api-Secret-Token header against the
 *      integration's stored webhook_secret.
 *   3. Builds a per-request TelegramAdapter from the decrypted bot token.
 *   4. Resolves the answering assistant via `channels` / `channel_assistants`,
 *      resolves the sender, runs the query loop.
 */

import { Router, type Request, type Response } from 'express'
import { createTelegramAdapter, createTelegramApi, verifyTelegramWebhook, validateTelegramCredentials, describeTelegramDownloadFailure, isTelegramThreadNotFoundError, TelegramApiError, TELEGRAM_BOT_DOWNLOAD_LIMIT_BYTES } from '@use-brian/channels'
import type { IncomingMessage, TelegramAdapterConfig, RequireMentionConfig, ChatSeenEvent, TelegramDispatchScope } from '@use-brian/channels'
import { findAssistantById, findUserById } from '../db/users.js'
import { getWorkspaceMembershipWithClearanceSystem, getWorkspaceRoleSystem } from '../db/workspace-store.js'
import { query } from '../db/client.js'
import {
  channelLinkBindsHere,
  ensureTrustedChannelWorkspaceMembership,
  resolveChannelUser,
  fetchTelegramProfile,
  type ChannelUserStore,
} from '../db/channel-user-store.js'
import {
  resolveAnyRoutingForChannel,
  resolveTelegramRoutingForSurface,
  getChannelForWebhook,
} from '../db/channels-store.js'
import { type LinkedAccount, type LinkedAccountStore } from '../db/linked-accounts.js'
import { completeLinkClaim } from './link-claim.js'
import type { LinkCodeStore } from '../db/link-codes.js'
import { withChatLock } from '../db/chat-lock.js'
import { DEFAULT_CHANNEL_WEB_APP_URL, buildAlbumFiledReply, buildDocumentFiledReply, buildOversizeDocReply, classifyMedia, summarizeAlbumIntake } from '../ingest/channel-media-intake.js'
import type { ContentBlock } from '@use-brian/agent-runtime/providers/types.js'
import { calculateCost } from '@use-brian/agent-runtime/billing/cost-tracker.js'
import { sanitizeDeliveryText } from '@use-brian/shared'
import { resolveChatModelSelection } from '../model-resolution.js'
import { getWorkspacePlan } from '../db/workspace-store.js'
import { checkUsageBudget } from './route-helpers.js'
import type { AnalyticsLogger } from '@use-brian/core/analytics/logger.js'
import type { KnowledgeStoreInterface } from '@use-brian/core/knowledge/types.js'
import type { MemoryStore } from '@use-brian/core/memory/types.js'
import type { GDriveFilesStore } from '@use-brian/core/tools/base/gdrive-files.js'
import type { UsageStore } from '@use-brian/agent-runtime/billing/cost-tracker.js'
import type { McpSettingsStore } from '@use-brian/agent-runtime/mcp/types.js'
import type { LLMProvider, TokenUsage } from '@use-brian/agent-runtime/providers/types.js'
import type { Tool } from '@use-brian/agent-runtime/tools/types.js'
import { sanitize as sanitizeAnalytics } from '@use-brian/core/analytics/logger.js'
import type { MediaBackend } from '@use-brian/core/media/backend.js'
import { transcribeFirstAudio, describeTranscriptionFailure, composeVoiceTurnText, TRANSCRIPTION_DISABLED_REASON } from '@use-brian/core/media/preflight.js'
import type { ChannelIntegrationStore, ChannelIntegrationConfig, DeliveryAudienceBinding, TelegramCredentials, SeenChat } from '../db/channel-integrations.js'
import type { ConnectorStore } from '../db/connector-store.js'
import type { AssistantConnectorStore } from '../db/assistant-connector-store.js'
import { humanizeToolName, describeToolInput } from '@use-brian/shared'
import { ChannelReplyWithheldError, processChannelMessage } from './channel-pipeline.js'
import { PreActionConversationHistoryUnavailableError } from '../turn/kernel.js'
import { admitChannelMessage } from './channel-message-admission.js'
import { CHANNEL_INCOMPLETE_TURN_NOTICE, channelUserErrorText } from './_channel-error-text.js'
import { isDeliveryAudienceUnverifiedError } from '../context-scope/delivery-authority.js'
import { AuthorityChangedError, isAuthorityChangedError } from '../context-scope/authority-lease.js'
import { deliveryAudienceFailureKind, deliveryFailureAnalytics } from '../context-scope/delivery-failure.js'
import { cacheInboundImage } from './channel-file-cache.js'
import { mediaByteLimit, type ChatArchiveLiveMedia } from '../chat-archive/live-media.js'
import { archiveUnroutedInbound, resolveChatArchiveInstanceId } from '../chat-archive/live-writer.js'
import { archiveProviderMessageId } from '../chat-archive/normalize.js'
import { billingPartyForAssistant } from '../billing-party.js'
import { buildFileContentBlocks } from './route-helpers.js'
import { handleConnectCommand } from './_connect-command.js'
import type { DeferredConfirmationStore } from '../db/deferred-confirmation-store.js'
import { randomUUID } from 'node:crypto'
import { createEpisode } from '../db/episodes-store.js'
/**
 * Recording-to-brain ingest PORT. The transcription pipeline + credit
 * surcharge math are a closed (hosted) implementation injected via
 * `buildChannelHosts`; the open route only quotes the surcharge and hands the
 * downloaded bytes over. Absent (OSS) → audio files fall through to the
 * normal file-attachment path.
 */
export type ChannelRecordingIngest = {
  /** Credit surcharge quote for a recording of `durationSec`. 0 → transcribe without confirming. */
  surchargeCredits: (durationSec: number) => number
  /**
   * Store the bytes → index the recording → transcribe → segment → ingest →
   * charge-on-success.
   *
   * INDEXING IS PART OF THE CONTRACT, not an afterthought of the caller. This
   * route creates only the anchor Episode (below); the implementation owns the
   * `recordings` row keyed by that same id, the storage pointer on the
   * Episode's `sourceRef`, and the terminal status. `listRecordings` reads the
   * ROW and nothing else, so an implementation that transcribes without
   * writing it produces a recording the assistant can neither list nor
   * reprocess while still reporting success — which is exactly what shipped
   * until 2026-08-29. See docs/architecture/media/transcription.md →
   * "The inline channel lane".
   */
  run: (input: {
    recordingId: string
    workspaceId: string
    assistantId: string
    userId: string
    audio: { buffer: Buffer; mime: string; durationMs: number }
    /** Uploaded file name, so the indexed recording has something to be called. */
    fileName?: string | null
    sensitivity: 'internal'
  }) => Promise<{ surchargeCredits: number; truncated: boolean }>
}
// getConnectorUserId now used inside channel-pipeline.ts

const DECISION_LABELS: Record<string, string> = {
  allow: 'Allowed', deny: 'Denied', always_allow: 'Always allowed', always_deny: 'Always denied',
}

type TelegramMediaDownload = Awaited<ReturnType<ReturnType<typeof createTelegramAdapter>['downloadMedia']>>
type TelegramMediaDownloads = Map<string, Promise<TelegramMediaDownload>>

type TelegramByoRouteOptions = {
  discussionStore?: TelegramDiscussionStore
  /** Original media is staged before provider-message archive capture, independently of reply routing. */
  archiveMedia?: ChatArchiveLiveMedia
  questionStore?: ChannelQuestionStore
  /** Servable background-lane model, resolved at boot; forwarded to the
   * channel pipeline so its background calls work without a Google key. */
  backgroundModel?: string
  decisionRuntime?: import('@use-brian/core/decisions/hydra.js').DecisionExecutionPort
  provider: LLMProvider
  configuredProviders?: import('@use-brian/shared/model-registry').ProviderAvailability
  resolveWorkspaceCustomLlm?: import('../custom-llm-runtime.js').WorkspaceCustomLlmResolver
  createTurnConnectorAudit?: import('../connector-action-port.js').CreateTurnConnectorAudit
  /** Live watch feed (live-work.md §5.2) — threaded by hand at every mount; see ChannelPipelineParams. */
  publishSessionEvent?: import('../session-event-port.js').PublishSessionEvent
  systemPrompt: string
  tools: Map<string, Tool>
  memoryStore: MemoryStore
  usageStore?: UsageStore
  checkCreditBudget?: import('./route-helpers.js').CreditBudgetGate
  /** Absolute base URL for the web app; used by the /connect Mini App button. */
  appUrl?: string
  /** Authenticated web app for uploads when the Mini App uses a separate origin. */
  uploadUrl?: string
  /**
   * Absolute base URL for this API service. Used to re-register Telegram
   * webhooks when a legacy assistant-id URL is detected (channel-integrations
   * split self-heal — see the route JSDoc above).
   */
  apiUrl: string
  integrationStore: ChannelIntegrationStore
  linkedAccountStore?: LinkedAccountStore
  /** One-time account pairing for OSS and hosted BYO Telegram bots. */
  ownerPairing?: {
    enabled: boolean
    /** Replace hosted SSO redirect copy with standalone Studio pairing copy. */
    standaloneOnboarding?: boolean
    linkCodeStore: LinkCodeStore
  }
  channelUserStore?: ChannelUserStore
  workerManager?: import('@use-brian/core/workers/worker.js').WorkerManager
  connectorStore?: ConnectorStore
  mcpSettingsStore?: McpSettingsStore
  assistantConnectorStore?: AssistantConnectorStore
  /** Stage 4 of the team-connector promotion: enables team-exposure grant consumption. */
  connectorGrantStore?: import('../db/connector-grant-store.js').ConnectorGrantStore
  /** Stage 5: enables team-native connector_instance consumption. */
  connectorInstanceStore?: import('../db/connector-instance-store.js').ConnectorInstanceStore
  /** Shared workspace tool policy (migration 312) — team-owned connector allow/ask/block. */
  workspaceToolPolicyStore?: import('../db/workspace-tool-policy-store.js').WorkspaceToolPolicyStore
  knowledgeStore?: KnowledgeStoreInterface
  knowledgeCaptureRuleStore?: import('../knowledge/capture-rules.js').KnowledgeCaptureRuleStore
  gdriveFilesStore?: GDriveFilesStore
  /** Workspace files store (Q3 §10). Optional. */
  workspaceFilesStore?: import('@use-brian/core/workspace-files/types.js').WorkspaceFilesStore
  /** Files orchestration API. Enables outbound documents (`sendFile`). */
  filesApi?: import('@use-brian/core/workspace-files/api.js').FilesApi
  /** Transient upload cache (`file_cache`). When present, inbound photos are
   *  cached before block-building so the `<attached_file id>` tag gives the
   *  model a promotable reference (`saveFileToBrain` on request). See
   *  docs/architecture/engine/file-handling.md → "Save-on-request". */
  fileStore?: import('@use-brian/core/files/types.js').FileStore
  /** Promotes an over-threshold text paste to a durable artifact
   *  (large-content-artifacts §Phase 3.2). Absent ⇒ pastes pass through. */
  artifactPromoter?: import('../files/artifact-promote.js').ArtifactPromoter | null
  analytics?: AnalyticsLogger
  skillStore?: import('../db/skill-store.js').SkillStore
  workflowStore?: import('@use-brian/core/workflow/types.js').WorkflowStore
  workspaceSkillStore?: import('../db/skill-store.js').WorkspaceSkillStore
  workspaceSkillEnablementStore?: import('../db/workspace-skill-enablement-store.js').WorkspaceSkillEnablementStore
  workspaceSkillFilesStore?: import('../db/workspace-skill-files-store.js').WorkspaceSkillFilesStore
  deferredConfirmationStore?: DeferredConfirmationStore
  episodicStore?: import('@use-brian/core/memory/episodic-types.js').EpisodicStore
  sessionStateStore?: import('@use-brian/core/memory/session-state-types.js').SessionStateStore
  crmEmailDraftStore?: import('@use-brian/core/crm/email-drafts.js').CrmEmailDraftStore
  capabilityStore: import('@use-brian/core/authorization/types.js').CapabilityStore
  /**
   * Voice-message transcription config. Mirrors the official Telegram route —
   * see docs/architecture/media/transcription.md.
   */
  voiceTranscription?: {
    enabled: boolean
    apiKey: string
    backend?: MediaBackend
    model?: string
  }
  /**
   * Recording-to-brain deps. When wired, an inbound audio FILE (`msg.audio` — a
   * deliberate recording, not a quick voice note) under the 20MB bot download
   * cap is routed through the transcription pipeline: confirm the duration
   * surcharge via inline buttons, then transcribe → segment → ingest → charge.
   * Omitted → audio files fall through to the normal file-attachment path. See
   * docs/architecture/media/transcription.md.
   */
  recordingIngest?: ChannelRecordingIngest
  /**
   * Route inbound document / video through universal intake. Audio uses this
   * path when the hosted inline recording hook is absent (the OSS default).
   */
  mediaReceiptStore?: ChannelMediaReceiptStore
  ingestChannelMediaRef?: (input: {
    scope?: ChannelMediaScope
    source: { url: string }
    mime?: string
    fileName: string | null
    sizeBytes: number | null
    sender: { id: string; name: string | null }
    conversationId: string
    workspaceId: string
    assistantId: string | null
    actingUserId: string
  }) => Promise<import('../ingest/channel-media-intake.js').ChannelMediaIntakeResult | null>
}

/** Hosted keeps its billing-aware inline audio path; OSS queues audio through
 * universal channel intake when that hook is absent. */
export function shouldUseUniversalTelegramIntake(
  mediaType: IncomingMessage['mediaType'],
  hasRecordingIngest: boolean,
): boolean {
  return mediaType === 'document' || mediaType === 'video' || (!hasRecordingIngest && mediaType === 'audio')
}

/**
 * Decide whether a verified Telegram identity link should be honored as the
 * sender's real identity on THIS BYO bot. The rule is channel-agnostic and
 * lives in `db/channel-user-store.ts` → `channelLinkBindsHere` (Slack uses
 * the same one); this alias keeps the Telegram name that the tests and
 * `channel-user-identity.md` → "BYO Telegram bots" refer to.
 *
 * `linked_identities (provider, provider_id)` is globally unique, so a TG user
 * linked to assistant A must not be served under their real identity on
 * assistant B's bot (cross-tenant memory/persona leak). A link binds here when
 * ANY of:
 *   - it routes to this exact assistant (`assistantId` match), or
 *   - the linked user is the assistant's billing-party owner, or
 *   - the linked user is a member of this assistant's workspace.
 *
 * The third branch is the fix for the "no tasks" incident (2026-06-02): a
 * workspace-owned assistant has `assistants.owner_user_id IS NULL`, so its
 * admins/members are NOT the billing-party owner and the `=== ownerId` check
 * never matched them. They were dropped to an anonymous channel shadow that
 * sits in `assistant_members` but not `workspace_members`, so every
 * workspace-scoped brain read (tasks/memories/CRM) came back empty under the
 * `tasks_workspace_member` RLS policy — the assistant was bound to the
 * workspace, but its reader identity was not. Membership is the same gate RLS
 * applies downstream, so honoring the link here cannot widen what the user can
 * read: a stranger linked to another tenant who is not a member of this
 * workspace still stays a shadow.
 */
export const telegramLinkBindsHere = channelLinkBindsHere

/** Telegram only supplies numeric IDs for text_mention entities. Ordinary
 * mentions carry handles; retain their lowercase @handle and add the known
 * bot ID when possible rather than pretending every handle is a user ID. */
function telegramEventMentions(raw: unknown, botUsername?: string | null, botUserId?: string | null): string[] {
  type Entity = { type?: string; offset: number; length: number; user?: { id?: number } }
  const message = raw as { text?: string; caption?: string; entities?: Entity[]; caption_entities?: Entity[] }
  const content = message.text ?? message.caption ?? ''
  const entities = message.text !== undefined ? message.entities : message.caption_entities
  const mentions = new Set<string>()
  for (const entity of entities ?? []) {
    if (entity.type === 'text_mention' && entity.user?.id != null) {
      mentions.add(String(entity.user.id))
    } else if (entity.type === 'mention' && Number.isInteger(entity.offset) && Number.isInteger(entity.length)) {
      const handle = content.slice(entity.offset, entity.offset + entity.length).toLowerCase()
      if (!/^@[a-z0-9_]+$/.test(handle)) continue
      mentions.add(handle)
      if (botUserId && botUsername && handle === `@${botUsername.toLowerCase()}`) mentions.add(botUserId)
    }
  }
  return [...mentions]
}

export function telegramByoRoutes(options: TelegramByoRouteOptions): Router {
  const router = Router()
  const uploadUrl = options.uploadUrl ?? options.appUrl ?? DEFAULT_CHANNEL_WEB_APP_URL

  // Pending recording-surcharge confirmations — keyed by a short token embedded
  // in the inline-button callback data (`rec_confirm:<token>:<yes|no>`). The
  // bytes are re-downloaded on confirm (the Telegram file_id is stable), so the
  // entry only holds the routing + billing metadata. In-memory like
  // the common confirmation registry; a missed click after a restart just expires.
  type PendingRecording = {
    fileId: string
    mime: string
    durationSec: number
    fileName: string | null
    channelId: string
    assistantId: string
    workspaceId: string
    ownerId: string
  }
  const pendingRecordings = new Map<string, PendingRecording>()

  // Cross-webhook media-group buffer.
  //
  // Telegram delivers a media group (multiple photos sent as one
  // user-intent moment) as N independent webhook updates that share a
  // `media_group_id`. The adapter has its own per-instance buffer for this,
  // but BYO builds a fresh adapter per request (per-tenant credentials),
  // so the adapter's buffer can't merge across webhooks. Without a
  // route-level buffer each photo would fire its own pipeline turn — the
  // model would reply once per card instead of once for the whole group.
  //
  // This Map is keyed by `${channelId}:${media_group_id}`. Each entry
  // accumulates raw `TelegramMessage`s and stores the latest webhook's
  // `flush` closure (which captures that request's adapter, integration,
  // assistant, etc.). After 500ms of buffer idle, the closure synthesizes
  // ONE merged `IncomingMessage` carrying `files[]` and routes it through
  // `handleIncoming`. Downloads then happen in parallel via Promise.all.
  // See docs/architecture/channels/adapter-pattern.md → "Telegram media
  // groups".
  // Minimal shape of the raw inbound `update.message` we need to merge a
  // media group. Matches the relevant subset of Telegram's `Message` type;
  // we keep it local rather than reaching into the channels package's
  // internal `TelegramMessage` definition.
  type RawTelegramGroupMessage = {
    message_id: number
    chat?: { id: number; type: string; is_forum?: boolean }
    from?: { id: number }
    reply_to_message?: RawTelegramGroupMessage
    sender_chat?: { id: number; title?: string }
    is_automatic_forward?: boolean
    message_thread_id?: number
    caption?: string
    text?: string
    entities?: Array<{ type: string; offset: number; length: number }>
    caption_entities?: Array<{ type: string; offset: number; length: number }>
    media_group_id?: string
    photo?: Array<{ file_id: string }>
    document?: { file_id: string; mime_type?: string; file_name?: string; file_size?: number }
    video?: { file_id: string; mime_type?: string; file_size?: number }
  }
  type MediaGroupEntry = {
    rawMessages: RawTelegramGroupMessage[]
    mediaDownloads: TelegramMediaDownloads
    archivedMessageIds: Set<string>
    pendingArchiveCaptures: number
    timer?: ReturnType<typeof setTimeout>
  }
  const mediaGroupBuffers = new Map<string, MediaGroupEntry>()
  const MEDIA_GROUP_BUFFER_MS = 500

  router.post<{ channelId: string }>('/:channelId', async (req, res) => {
    const releaseAlbumCaptures: Array<() => void> = []
    try {
      await processWebhook(req, res, releaseAlbumCaptures)
    } finally {
      for (const release of releaseAlbumCaptures) release()
    }
  })

  async function processWebhook(
    req: Request<{ channelId: string }>,
    res: Response,
    releaseAlbumCaptures: Array<() => void>,
  ): Promise<void> {
    // URL slug semantics:
    //   - Post channel-integrations-split: workspace `channels` id.
    //   - Legacy (pre-split): assistant id baked into the Telegram-side
    //     webhook URL by the old setWebhook caller. We fall back to that
    //     lookup and self-heal — see the route JSDoc above.
    const urlParam = req.params.channelId

    // 1. Fetch integration (skips RLS — webhooks arrive pre-auth). First try
    //    the canonical channels-id lookup; on miss, treat the slug as an
    //    assistant id (legacy URL).
    const byChannel = await options.integrationStore.getByChannelForWebhook(
      urlParam,
      'telegram',
    )
    const byAssistant = byChannel
      ? null
      : await options.integrationStore.getCredentialsForAssistantSystem(
          urlParam,
          'telegram',
        )
    const integration = byChannel ?? byAssistant
    if (!integration) {
      res.status(404).end()
      return
    }
    const isLegacyUrl = byChannel === null && byAssistant !== null

    const credentials = integration.credentials as TelegramCredentials

    // 2. Verify the webhook secret
    const secretHeader = req.header('x-telegram-bot-api-secret-token')
    if (!verifyTelegramWebhook(credentials.webhook_secret, secretHeader)) {
      res.status(401).end()
      return
    }

    // ACK immediately — Telegram retries if no response
    res.status(200).end()

    // Self-heal stale Telegram-side webhook URLs. Fire-and-forget; if
    // setWebhook fails the next inbound delivery will retry. Idempotent on
    // Telegram's side (just re-POSTs the same URL).
    if (isLegacyUrl) {
      console.warn(
        `[telegram-byo] legacy assistant-id URL ${urlParam} → channel ${integration.channelId}; re-registering with Telegram`,
      )
      const newUrl = `${options.apiUrl}/webhook/telegram/${integration.channelId}`
      createTelegramApi({ token: credentials.bot_token })
        .setWebhook(newUrl, credentials.webhook_secret)
        .catch((err) => {
          console.error('[telegram-byo] legacy URL setWebhook failed:', err)
        })
    }

    // Fire-and-forget: touch last_event_at so the UI can show freshness.
    options.integrationStore.touchLastEventAt(integration.id).catch((err) => {
      console.error('[telegram-byo] touchLastEventAt failed:', err)
    })

    // 3. Resolve the channel's default assistant via the workspace channel.
    //    Use the resolved `integration.channelId` — the URL slug may be a
    //    legacy assistant id, not the canonical channels.id.
    //    `channel_assistants` routes per external surface (the Telegram chat
    //    id), else the channel default. Capability gate: a revoked channel, or
    //    one with `chat` disabled, rejects inbound. The per-chat override is
    //    re-resolved inside `handleIncoming` once the chat id is known.
    //    See docs/architecture/channels/adapter-pattern.md.
    const channel = await getChannelForWebhook(integration.channelId)
    if (!channel || channel.status !== 'active') return

    let botUsername = integration.botUsername
    if (!botUsername) {
      try {
        const info = await validateTelegramCredentials(credentials.bot_token)
        botUsername = info.botUsername
        options.integrationStore.setBotUsername(integration.id, botUsername).catch((err) => {
          console.error('[telegram-byo] bot_username backfill persist failed:', err)
        })
      } catch (err) {
        console.error('[telegram-byo] bot_username backfill via getMe failed:', err)
      }
    }

    const storedConfig = (integration.config ?? {}) as ChannelIntegrationConfig

    // Translate the stored JSONB config into the adapter's structured
    // `RequireMentionConfig` so per-chat/topic overrides are respected inside
    // `parseMessage`. Non-mention fields (ackReaction, etc.) pass through.
    const baseRequireMention = storedConfig.requireMention ?? true
    const requireMentionResolved: RequireMentionConfig = storedConfig.requireMentionOverrides?.length
      ? {
          default: baseRequireMention,
          overrides: storedConfig.requireMentionOverrides.map((o) => ({
            chatId: o.chatId,
            topicId: o.topicId ?? null,
          })),
        }
      : baseRequireMention

    // ChatFullInfo, not Update.chat, carries linked_chat_id. Resolve it for
    // nested discussion replies (including callbacks) on every request: no
    // warm-process history or stale link cache is required. On lookup failure
    // drop rather than merge an unknown thread into the room session.
    const threadUpdate = req.body as { message?: RawTelegramGroupMessage; channel_post?: RawTelegramGroupMessage; callback_query?: { message?: RawTelegramGroupMessage } }
    const threadMessage = threadUpdate.message ?? threadUpdate.channel_post ?? threadUpdate.callback_query?.message
    const discussionChatIds: string[] = []
    if (threadMessage?.chat?.type === 'supergroup' && !threadMessage.chat.is_forum && threadMessage.message_thread_id != null) {
      try {
        const chat = await createTelegramApi({ token: credentials.bot_token }).getChat(String(threadMessage.chat.id))
        if (chat.linked_chat_id != null) discussionChatIds.push(String(chat.id))
      } catch (err) {
        console.error('[telegram-byo] discussion metadata lookup failed; dropping threaded update:', err)
        return
      }
    }

    // One ingress decision protects every content sink, including events-only
    // installations. Explicit invocation admits this message, never ambient
    // traffic or a quoted root from an unowned conversation.
    const providerMessage = threadUpdate.message ?? threadUpdate.channel_post
    const explicitAdapter = createTelegramAdapter({ token: credentials.bot_token,
      ...(integration.identityGeneration != null ? { deliveryOrigin: { integrationId: integration.id, generation: integration.identityGeneration } } : {}),
      botUsername: botUsername ?? undefined, config: { requireMention: true, normalizePassive: true, discussionChatIds } })
    const explicitlyAddressed = (message: RawTelegramGroupMessage) => {
      // Bare commands are delivered to co-resident bots too. Outside an
      // owned conversation only a self-qualified command, mention or reply
      // authorizes this installation; the ordinary parser remains unchanged.
      const content = message.text ?? message.caption ?? ''
      const qualified = (entity: { type: string; offset: number; length: number }) =>
        entity.type !== 'bot_command' || content.slice(entity.offset, entity.offset + entity.length).includes('@')
      const parsed = explicitAdapter.parseIncoming({ message: { ...message, media_group_id: undefined,
        entities: message.entities?.filter(qualified), caption_entities: message.caption_entities?.filter(qualified) } })
      return parsed !== null && !parsed.captureOnly
    }
    let conversationOwned = true
    let updateAdmitted = true
    if (threadMessage?.chat && threadMessage.chat.type !== 'private') {
      const chatId = String(threadMessage.chat.id)
      const topicId = threadMessage.chat.is_forum ? threadMessage.message_thread_id : undefined
      const scope = telegramConfiguredConversation(storedConfig, chatId, topicId)
      const discussionRoot = threadMessage.is_automatic_forward ? threadMessage.message_id
        : threadMessage.reply_to_message?.is_automatic_forward ? threadMessage.reply_to_message.message_id
        : discussionChatIds.includes(chatId) ? threadMessage.message_thread_id : undefined
      const conversationId = topicId != null ? `${chatId}:topic:${topicId}`
        : discussionRoot != null ? `${chatId}:discussion:${discussionRoot}` : chatId
      conversationOwned = scope === 'owned'
      if (scope === 'unbound') {
        try {
          conversationOwned = await hasTelegramWorkspaceConversationBinding(channel.workspaceId, chatId, conversationId, topicId)
        } catch (err) {
          console.error('[telegram-byo] conversation ownership lookup failed; dropping update:', err)
          return
        }
      }
      // Recording ownership does not decide whether this conversation may
      // invoke Brian. The ordinary adapter applies its mention/topic policy;
      // processMessage keeps replies stateless when recording is unavailable.
      updateAdmitted = conversationOwned || !!threadUpdate.callback_query || explicitlyAddressed(threadMessage)
      // Albums can carry their sole mention on a later member. Until then
      // retain only the ephemeral bot/conversation/sender-scoped buffer.
      if (!updateAdmitted && !providerMessage?.media_group_id) return
    }

    // Workflow events observe provider messages, not conversational callbacks
    // or the later album/reassembly callbacks. This pass never sends replies.
    const eventConfig = (integration.config ?? {}) as ChannelIntegrationConfig
    const eventAdapter = createTelegramAdapter({
      token: credentials.bot_token,
      ...(integration.identityGeneration != null ? { deliveryOrigin: { integrationId: integration.id, generation: integration.identityGeneration } } : {}),
      botUsername: botUsername ?? undefined,
      config: { requireMention: requireMentionResolved, normalizePassive: true, discussionChatIds },
    })
    const parsedEventIncoming = eventAdapter.parseIncoming(req.body)
    const eventIncoming = parsedEventIncoming && !conversationOwned
      ? { ...parsedEventIncoming, replyToMessageId: undefined,
          raw: { ...(parsedEventIncoming.raw as object), reply_to_message: undefined } }
      : parsedEventIncoming
    const mediaDownloads: TelegramMediaDownloads = new Map()
    let archiveInboundAlreadyPersisted = false
    // Register an in-flight album member before downloading it. An earlier
    // member's 500ms timer must wait until this handler enrolls the member in
    // the conversational buffer or exits, including post-staging routing waits.
    const archiveAlbumKey = options.archiveMedia && eventIncoming && threadMessage?.media_group_id
      ? `${integration.channelId}:${threadMessage.chat?.id}:${threadMessage.message_thread_id ?? 0}:${threadMessage.sender_chat?.id ?? threadMessage.from?.id}:${threadMessage.media_group_id}`
      : null
    let preparingAlbum: MediaGroupEntry | undefined
    if (archiveAlbumKey) {
      preparingAlbum = mediaGroupBuffers.get(archiveAlbumKey)
      if (!preparingAlbum) {
        preparingAlbum = { rawMessages: [], mediaDownloads: new Map(), archivedMessageIds: new Set(), pendingArchiveCaptures: 0 }
        mediaGroupBuffers.set(archiveAlbumKey, preparingAlbum)
      }
      preparingAlbum.pendingArchiveCaptures++
      const pendingAlbum = preparingAlbum
      releaseAlbumCaptures.push(() => {
        pendingAlbum.pendingArchiveCaptures--
        if (!pendingAlbum.pendingArchiveCaptures && !pendingAlbum.rawMessages.length && !pendingAlbum.timer
          && mediaGroupBuffers.get(archiveAlbumKey) === pendingAlbum) {
          mediaGroupBuffers.delete(archiveAlbumKey)
        }
      })
    }
    const archiveWorkspaceId = channel.workspaceId
    const archiveConnectorInstanceId = integration.connectorInstanceId
    // Reused for initially admitted updates and members admitted only when an
    // explicit album invocation arrives. No caller may stage ambient traffic.
    async function archiveAdmittedMessage(incoming: IncomingMessage, downloads: TelegramMediaDownloads): Promise<boolean> {
      if (incoming.isGroupChat) return false
      const archiveMedia = options.archiveMedia
      if (!archiveMedia) return false
      const workspaceId = archiveWorkspaceId
      const owner = await query<{ ownerUserId: string }>(
        'SELECT owner_user_id AS "ownerUserId" FROM workspaces WHERE id = $1',
        [workspaceId],
      )
      const ownerUserId = owner.rows[0]?.ownerUserId
      if (ownerUserId) {
        if (incoming.mediaType) {
          incoming.archiveMediaAvailability = 'missing'
          if (incoming.mediaUrl && incoming.messageId) {
            const kind = incoming.mediaType === 'photo' ? 'image'
              : incoming.mediaType === 'voice' || incoming.mediaType === 'audio' ? 'voice'
                : incoming.mediaType === 'video' ? 'video' : 'file'
            const mime = incoming.mediaMime
              ?? (incoming.mediaType === 'voice' ? 'audio/ogg; codecs=opus' : 'application/octet-stream')
            incoming.mediaName ??= `${incoming.mediaType}_${incoming.messageId}`
              + (kind === 'image' ? '.jpg' : '')
            try {
              const limit = Math.min(TELEGRAM_BOT_DOWNLOAD_LIMIT_BYTES, mediaByteLimit(kind))
              if ((incoming.mediaSizeBytes ?? 0) > limit) throw new Error('telegram_archive_media_over_limit')
              const instanceId = await resolveChatArchiveInstanceId({
                source: 'telegram', ownerUserId, workspaceId,
                connectorInstanceId: archiveConnectorInstanceId,
                assistantId: '', assistantName: '', conversationId: incoming.channelId,
              })
              if (!instanceId) throw new Error('telegram_archive_binding_unavailable')
              const download = eventAdapter.downloadMedia(incoming.mediaUrl, { mimeHint: mime })
              downloads.set(incoming.mediaUrl, download)
              const media = await download
              if (media.buffer.length > limit) throw new Error('telegram_archive_media_over_limit')
              incoming.archiveMediaRef = await archiveMedia.storeBuffer({
                workspaceId, instanceId, ownerUserId, source: 'telegram',
                providerMessageId: archiveProviderMessageId(
                  'telegram', incoming.channelId, incoming.messageId,
                ), kind,
                filename: incoming.mediaName, mime: media.mime, bytes: media.buffer,
              })
              incoming.mediaSizeBytes = media.buffer.length
              incoming.archiveMediaAvailability = undefined
            } catch {
              // Provider failures can contain token-bearing download URLs.
              // Keep an explicit unavailable asset without logging those URLs.
              incoming.archiveMediaAvailability = 'failed'
              console.warn('[telegram-byo] archive media staging failed; recording unavailable attachment')
            }
          }
        }
        await archiveUnroutedInbound({
          source: 'telegram', workspaceId, connectorInstanceId: archiveConnectorInstanceId,
          conversationId: incoming.channelId, message: incoming,
        })
        return true
      }
      return false
    }
    if (updateAdmitted && eventIncoming) {
      archiveInboundAlreadyPersisted = await archiveAdmittedMessage(eventIncoming, mediaDownloads)
    }
    if (updateAdmitted && eventIncoming && !eventIncoming.isGroupChat && eventIncoming.userId !== String(integration.botUserId ?? '')) {
      const raw = eventIncoming.raw as { from?: { username?: string }; sender_chat?: unknown; chat?: { type?: string } }
      const chatSender = !!raw.sender_chat || raw.chat?.type === 'channel'
      const matches = (entry: string) => {
        entry = entry.trim()
        return entry.startsWith('@')
          ? !chatSender && raw.from?.username?.toLowerCase() === entry.slice(1).toLowerCase()
          : eventIncoming.userId === entry
      }
      let allowed = eventConfig.userAccessMode !== 'blocklist'
        || !(eventConfig.blockedUserIds ?? []).some(matches)
      if (eventConfig.userAccessMode === 'allowlist') {
        allowed = !chatSender && (eventConfig.allowedUserIds ?? []).some(matches)
        // Telegram's linked owner is implicitly allowed even with an empty
        // allowlist. Resolve only for this exception, not for ordinary events.
        if (!allowed && !chatSender && options.linkedAccountStore) {
          const routing = await resolveTelegramRoutingForSurface(integration.channelId, null)
            ?? await resolveAnyRoutingForChannel(integration.channelId)
          const ownerAssistant = routing ? await findAssistantById(routing.assistantId) : null
          if (ownerAssistant) {
            const owner = await billingPartyForAssistant({
              id: ownerAssistant.id, ownerUserId: ownerAssistant.ownerUserId ?? null,
              workspaceId: ownerAssistant.workspaceId ?? null,
            })
            const linked = await options.linkedAccountStore.findByProvider('telegram', eventIncoming.userId)
            allowed = linked?.userId === owner
          }
        }
      }
      if (allowed) await dispatchIncomingMessageEvent({
        workspaceId: channel.workspaceId, integrationId: integration.id,
        // Adapters use milliseconds; the workflow envelope expects seconds.
        incoming: {
          ...eventIncoming, timestamp: eventIncoming.timestamp / 1000, channelType: 'telegram',
          mentions: telegramEventMentions(eventIncoming.raw, integration.botUsername, integration.botUserId),
        },
      })
    }
    if (!channel.enabledCapabilities.includes('chat')) {
      console.warn(`[telegram-byo] channel ${integration.channelId} not accepting chat — ignoring inbound`)
      return
    }
    const defaultRouting = await resolveTelegramRoutingForSurface(integration.channelId, null)
    const bootstrapRouting = defaultRouting
      ?? await resolveAnyRoutingForChannel(integration.channelId)
    if (!bootstrapRouting) {
      console.error(`[telegram-byo] channel ${integration.channelId} has no assistant routing — ignoring inbound`)
      return
    }
    const defaultAssistantId = bootstrapRouting.assistantId

    const assistant = await findAssistantById(defaultAssistantId)
    if (!assistant) {
      console.error(`[telegram-byo] assistant ${defaultAssistantId} not found (integration orphaned?)`)
      return
    }
    // Per-routing model alias overrides the per-assistant default
    // (migration 197). Re-resolved per-message below if a surface-specific
    // routing row matches.
    assistant.defaultModelAlias = bootstrapRouting.modelAlias
    // Post-089 ownership XOR: team assistants have NULL owner_user_id and
    // team access flows through teams.owner_user_id. `billingPartyForAssistant`
    // is the single source of truth for "the authoritative user behind this
    // assistant" and handles both XOR branches.
    // See docs/architecture/integrations/mcp.md.
    const ownerId = await billingPartyForAssistant({
      id: assistant.id,
      ownerUserId: assistant.ownerUserId ?? null,
      workspaceId: assistant.workspaceId ?? null,
    })

    // 4. Build the per-request chat adapter after workspace admission.
    const discussionStore = options.discussionStore ?? createTelegramDiscussionStore()
    // Only owned conversations may import surrounding discussion snapshots.
    // A storage failure drops the update, never silently fabricates source context.
    try {
      if (conversationOwned && updateAdmitted && threadMessage?.chat?.type === 'private') await observeTelegramDiscussion(discussionStore, integration.id, req.body)
    } catch (err) {
      console.error('[telegram-byo] discussion context persistence failed:', err)
      return
    }
    // A group bound to this workspace converges into one room (§4.4): its
    // un-mentioned messages arrive as passive posts instead of being dropped.
    const roomBinding = await resolveRoomBinding({
      assistant, channelType: 'telegram', channelIntegrationId: integration.id, isGroupChat: true,
    })
    const tgConfig: TelegramAdapterConfig = {
      discussionChatIds,
      ackReaction: storedConfig.ackReaction,
      requireMention: requireMentionResolved,
      // Conversation ownership was checked above. Recording is independent
      // of whether the legacy shared-room binder can construct a room.
      normalizePassive: true,
    }
    const routeAssistantId = assistant.id
    function reportIncomingFailure(kind: 'message' | 'media group', channelId: string, err: unknown): void {
      console.error(`[telegram-byo] error processing ${kind} for chat ${channelId}:`, err)
      options.analytics?.logEvent({
        userId: ownerId,
        assistantId: routeAssistantId,
        eventName: 'chat_route_error',
        channelType: 'telegram',
        metadata: {
          error_type: sanitizeAnalytics((err as Error)?.name ?? 'unknown'),
          error_message: sanitizeAnalytics(((err as Error)?.message ?? '').slice(0, 200)),
          stage: sanitizeAnalytics('telegram_byo_route_catch'),
          ...Object.fromEntries(Object.entries(deliveryFailureAnalytics(err)).map(([key, value]) => [key, sanitizeAnalytics(value)])),
          ...(typeof (err as { diagnostic?: unknown } | null)?.diagnostic === 'string'
            ? { denial_diagnostic: sanitizeAnalytics((err as { diagnostic: string }).diagnostic) }
            : {}),
        },
      })
      if (isTelegramThreadNotFoundError(err)) return
      adapter.sendMessage(channelId, {
        text: telegramIncomingFailureText(channelId, err),
        ...(/:(?:topic|discussion):/.test(channelId) ? {telegramDispatch: {}} : {}),
      }).catch((sendErr) => {
        if (!isTelegramThreadNotFoundError(sendErr)) console.error('[telegram-byo] failure notice send failed:', sendErr)
      })
    }

    const adapter = createTelegramAdapter({
      token: credentials.bot_token,
      ...(integration.identityGeneration != null ? { deliveryOrigin: { integrationId: integration.id, generation: integration.identityGeneration } } : {}),
      botUsername: botUsername ?? undefined,
      config: tgConfig,
      // `onMessage` can fire synchronously inside `handleWebhook` (single
      // message) OR asynchronously from a setTimeout (media-group buffer,
      // text-fragment reassembly). Routing through `handleIncoming` keeps
      // the post-extraction pipeline alive after the request handler has
      // already returned — the previous `extractedMessage = msg` capture
      // pattern silently dropped any message that arrived via a buffer
      // timer (e.g. the GM Bro 5:33 PM business-card media group, where
      // both photos vanished entirely from `session_messages`).
      onMessage: (msg) => {
        handleIncoming(msg, undefined, undefined, mediaDownloads, archiveInboundAlreadyPersisted).catch((err) => {
          reportIncomingFailure('message', msg.channelId, err)
        })
      },
      onChatSeen: (evt) => {
        // Fire-and-forget: persist observations so the settings UI can render
        // human-readable chat/topic names. Throttled inside `persistSeenChat`
        // so repeated messages from an already-known chat don't hammer the DB.
        persistSeenChat(options.integrationStore, integration.id, evt).catch((err) => {
          console.error('[telegram-byo] persistSeenChat failed:', err)
        })
      },
      onMyChatMember: async (evt) => {
        // Group add-protection: silently leave groups when the adder is not
        // the assistant owner (or a team owner/admin for team assistants).
        // See docs/architecture/channels/channel-user-identity.md → "BYO
        // Telegram group add-protection".
        if (!evt.isFreshJoin) return
        if (evt.chatType !== 'group' && evt.chatType !== 'supergroup' && evt.chatType !== 'channel') return

        // Resolve the adder via user_linked_accounts (same scoping rule as
        // DMs — a cross-tenant linked user is treated as unknown).
        let adderUserId: string | null = null
        if (options.linkedAccountStore) {
          try {
            const linked = await options.linkedAccountStore.findByProvider('telegram', evt.adderUserId)
            const linkBindsHere = await telegramLinkBindsHere(
              linked,
              assistant.id,
              ownerId,
              assistant.workspaceId ?? null,
            )
            if (linked?.userId && linkBindsHere) {
              adderUserId = linked.userId
            }
          } catch (err) {
            console.error('[telegram-byo] my_chat_member linked-account lookup failed:', err)
          }
        }

        let authorized = adderUserId === ownerId
        if (!authorized && adderUserId && assistant.workspaceId) {
          const role = await getWorkspaceRoleSystem(adderUserId, assistant.workspaceId)
          authorized = role === 'owner' || role === 'admin'
        }

        if (!authorized) {
          console.warn(
            `[telegram-byo] unauthorized add of assistant ${assistant.id} to chat ${evt.chatId} by tg:${evt.adderUserId} — leaving`,
          )
          adapter.leaveChat(evt.chatId).catch(() => {})
          return
        }

        // The add IS the approval: a workspace owner or admin, through their
        // own linked Telegram account, chose this group's audience. Record it
        // as a group reply-access binding at their clearance so workspace
        // context answers there. See scoped-context.md -> "Owners and admins
        // in approved groups".
        if (!assistant.workspaceId || !adderUserId) return
        if (evt.chatType !== 'group' && evt.chatType !== 'supergroup') return
        try {
          const membership = await getWorkspaceMembershipWithClearanceSystem(adderUserId, assistant.workspaceId)
          if (membership?.role !== 'owner' && membership?.role !== 'admin') return
          await options.integrationStore.mergeConfigSystem(integration.id, (current) =>
            withBotAddApproval(current, {
              chatId: evt.chatId,
              approvedByUserId: adderUserId!,
              clearance: membership.clearance,
              approvedAt: new Date().toISOString(),
            }))
        } catch (err) {
          console.error('[telegram-byo] bot-add group approval failed:', err)
        }
      },
      onCallbackQuery: async (query) => {
        const parts = query.data.split(':')
        if (parts[0] === 'mcp_decision') {
          if (Object.hasOwn(DECISION_LABELS, parts[1])) {
            await adapter.answerCallbackQuery(query.id, { text: DECISION_LABELS[parts[1]] })
          }
          return
        }
        if (parts[0] === 'wq') {
          await adapter.answerCallbackQuery(query.id).catch(() => {})
          const callback = (req.body as { callback_query?: { from?: { id: number; username?: string } } }).callback_query
          try {
            await handleIncoming({
              channelId: query.chatId, userId: query.userId, text: '',
              isGroupChat: query.chatId.startsWith('-'), messageId: `wq:${query.id}`,
              timestamp: Date.now(), raw: { from: callback?.from },
            }, undefined, { data: query.data, messageId: String(query.messageId) })
          } catch (err) { reportIncomingFailure('message', query.chatId, err) }
          return
        }
        if (parts[0] === 'ask') {
          await adapter.answerCallbackQuery(query.id).catch(() => {})
          const callback = (req.body as { callback_query?: { from?: { id: number; username?: string } } }).callback_query
          try {
            await handleIncoming({
              channelId: query.chatId, userId: query.userId, text: '',
              isGroupChat: query.chatId.startsWith('-'), messageId: `ask:${query.id}`,
              timestamp: Date.now(), raw: { from: callback?.from },
            }, query.data)
          } catch (err) { reportIncomingFailure('message', query.chatId, err) }
          return
        }

        // Recording-surcharge confirm (inline buttons): rec_confirm:<token>:<yes|no>
        if (parts[0] === 'rec_confirm' && parts.length >= 3) {
          const token = parts[1]
          const yes = parts[2] === 'yes'
          const rec = pendingRecordings.get(token)
          pendingRecordings.delete(token)
          await adapter.answerCallbackQuery(query.id, { text: yes ? 'Transcribing...' : 'Cancelled' })
          if (query.messageId) {
            await adapter.editMessage(query.chatId, String(query.messageId), {
              text: yes ? 'Transcribing your recording...' : 'Cancelled.',
            }).catch(() => {})
          }
          if (rec && yes) {
            await runTelegramRecording(rec).catch((err) =>
              console.error('[telegram-byo] recording run failed:', err),
            )
          }
          return
        }

        if (parts[0] !== 'mcp_confirm') return
        // ACK before resolving: resuming a parked turn must not delay Telegram.
        await adapter.answerCallbackQuery(query.id).catch(() => {})
        const callback = (req.body as { callback_query?: { from?: { id: number; username?: string } } }).callback_query
        try {
          await handleIncoming({
            channelId: query.chatId, userId: query.userId, text: '',
            isGroupChat: query.chatId.startsWith('-'), messageId: `confirm:${query.id}`,
            timestamp: Date.now(), raw: { from: callback?.from },
          }, undefined, { data: query.data, messageId: String(query.messageId) })
        } catch (err) { reportIncomingFailure('message', query.chatId, err) }
      },
    })

    // Stable, non-null aliases for the closure below — TypeScript loses the
    // null-narrowing on `integration`/`assistant` across an `async function`
    // boundary because the callback could in principle fire later. They're
    // both `const` and proven non-null above, so widening the alias is safe.
    const boundIntegration = integration
    const boundAssistant = assistant

    // ── Recording-to-brain (Telegram upload path) ──────────────────
    // An audio FILE (msg.audio) is a deliberate recording; route it through the
    // transcription pipeline. Re-downloads the bytes (file_id is stable), creates
    // a provenance Episode, runs transcribe → segment → ingest → charge-on-success,
    // then replies. See docs/architecture/media/transcription.md.
    async function runTelegramRecording(rec: PendingRecording): Promise<void> {
      if (!options.recordingIngest) return
      try {
        const dl = await adapter.downloadMedia(rec.fileId, { mimeHint: rec.mime })
        // The anchor Episode only. `createRecording` (the `recordings` index
        // row `listRecordings` reads), the storage pointer, and the terminal
        // status all belong to `recordingIngest.run` — see the port's contract
        // above before adding a write here.
        const episode = await createEpisode(rec.ownerId, {
          sourceKind: 'recording',
          sourceRef: { channel: 'telegram', durationSec: rec.durationSec },
          occurredAt: new Date(),
          workspaceId: rec.workspaceId,
          userId: null, // workspace-shared via the assistant
          assistantId: rec.assistantId,
          createdByUserId: rec.ownerId,
          sensitivity: 'internal',
        })
        const result = await options.recordingIngest.run({
          recordingId: episode.id,
          workspaceId: rec.workspaceId,
          assistantId: rec.assistantId,
          userId: rec.ownerId,
          audio: { buffer: dl.buffer, mime: rec.mime, durationMs: rec.durationSec * 1000 },
          fileName: rec.fileName,
          sensitivity: 'internal',
        })
        const lines = [
          `Transcribed your recording${result.surchargeCredits > 0 ? ` (${result.surchargeCredits} credits)` : ''} and filed it to the brain.`,
        ]
        if (result.truncated) lines.push('(It was long, so I filed what I could.)')
        await adapter.sendMessage(rec.channelId, { text: lines.join(' ') }).catch(() => {})
      } catch (err) {
        console.error('[telegram-byo] recording transcription failed:', err)
        await adapter.sendMessage(rec.channelId, {
          text: 'Something went wrong transcribing that recording. Please try again.',
        }).catch(() => {})
      }
    }

    // Decide what to do with an inbound audio file: refuse over the 20MB bot cap,
    // confirm the duration surcharge via inline buttons when >3 min, else
    // transcribe directly (free, sub-3-min).
    async function handleTelegramRecordingIntake(
      incoming: IncomingMessage,
      assistantId: string,
      assistantWorkspaceId: string | null,
      recOwnerId: string,
    ): Promise<void> {
      if (incoming.mediaSizeBytes && incoming.mediaSizeBytes > TELEGRAM_BOT_DOWNLOAD_LIMIT_BYTES) {
        const mb = Math.round(incoming.mediaSizeBytes / (1024 * 1024))
        const limitMb = Math.floor(TELEGRAM_BOT_DOWNLOAD_LIMIT_BYTES / (1024 * 1024))
        await adapter.sendMessage(incoming.channelId, {
          text: `This recording is about ${mb} MB, over the ${limitMb} MB limit I can pull through Telegram. Upload it in the web app at ${uploadUrl} and I'll transcribe the whole thing.`,
        }).catch(() => {})
        return
      }
      if (!assistantWorkspaceId) {
        await adapter.sendMessage(incoming.channelId, {
          text: 'I can only file recordings for a workspace assistant.',
        }).catch(() => {})
        return
      }
      const fileId = incoming.mediaUrl
      if (!fileId) return
      const durationSec = incoming.mediaDurationSec ?? 0
      const rec: PendingRecording = {
        fileId,
        mime: incoming.mediaMime ?? 'audio/mpeg',
        durationSec,
        fileName: incoming.mediaName ?? null,
        channelId: incoming.channelId,
        assistantId,
        workspaceId: assistantWorkspaceId,
        ownerId: recOwnerId,
      }
      const surcharge = options.recordingIngest?.surchargeCredits(durationSec) ?? 0
      if (surcharge > 0) {
        const token = randomUUID().slice(0, 12)
        pendingRecordings.set(token, rec)
        setTimeout(() => pendingRecordings.delete(token), 10 * 60 * 1000)
        const minutes = Math.max(1, Math.round(durationSec / 60))
        await adapter.sendMessage(incoming.channelId, {
          text: `Transcribe this ${minutes}-minute recording into the brain? It will cost about ${surcharge} credits.`,
          actions: [
            { id: 'yes', label: `Transcribe (${surcharge} credits)`, data: `rec_confirm:${token}:yes` },
            { id: 'no', label: 'Cancel', data: `rec_confirm:${token}:no` },
          ],
        }).catch(() => {})
      } else {
        await adapter.sendMessage(incoming.channelId, { text: 'Transcribing your recording...' }).catch(() => {})
        await runTelegramRecording(rec)
      }
    }

    // Per-message handler. Hoisted via `async function` so the `onMessage`
    // wiring above can reference it before its declaration. Closes over
    // the bound aliases, `ownerId`, `channelId`, `credentials`,
    // `tgConfig`, and `adapter` from the enclosing request scope.
    async function handleIncoming(
      incoming: IncomingMessage,
      actionData?: string,
      workflowCallback?: { data: string; messageId: string },
      preparedDownloads: TelegramMediaDownloads = mediaDownloads,
      inboundArchived = false,
      recordingMembers?: IncomingMessage[],
    ): Promise<void> {
      if (!conversationOwned) incoming = { ...incoming, replyToMessageId: undefined,
        raw: { ...(incoming.raw as object), reply_to_message: undefined } }
      // 4b. Sender access. A blocklist match is a hard denial. An allowlist
      //     match is carried through identity resolution because it is also an
      //     explicit conversation-only guest grant in private DMs and groups.
      //     The linked owner remains implicit and is recognized below;
      //     deciding the whole allowlist here would lock the owner out unless
      //     they redundantly listed themself.
      const integrationConfig = boundIntegration.config ?? {}
      const accessMode = integrationConfig.userAccessMode ?? 'allow_all'
      const rawSender = incoming.raw as { from?: { id: number; username?: string }; sender_chat?: { id: number; title?: string }; chat?: { type?: string } }
      const isChatSender = Boolean(rawSender.sender_chat) || rawSender.chat?.type === 'channel'
      // A synthetic `from` on anonymous/channel messages must never redeem a
      // human link, match a trusted username, or acquire connector privileges.
      const fromId = isChatSender ? incoming.userId : String(rawSender.from?.id ?? incoming.userId)
      const fromUsername = isChatSender ? undefined : rawSender.from?.username?.toLowerCase()
      const matchesEntry = (rawEntry: string) => {
        const entry = rawEntry.trim()
        if (isChatSender) return accessMode === 'blocklist' && entry === fromId
        if (entry.startsWith('@')) {
          return fromUsername === entry.slice(1).toLowerCase()
        }
        return fromId === entry
      }

      const matchingAllowlistEntry = accessMode === 'allowlist'
        ? (integrationConfig.allowedUserIds ?? []).find(matchesEntry)?.trim()
        : undefined
      const explicitAllowlistGrant = matchingAllowlistEntry !== undefined
      if (
        accessMode === 'blocklist'
        && (integrationConfig.blockedUserIds ?? []).some(matchesEntry)
      ) {
        return
      }

      // BYO account pairing. The code is generated while connecting this bot
      // and is bound to its default assistant. Claim is atomic, so only one
      // Telegram account can win even if the same code is sent concurrently.
      if (
        !actionData && !workflowCallback && options.ownerPairing?.enabled &&
        options.linkedAccountStore &&
        !incoming.isGroupChat &&
        incoming.text
      ) {
        const pairingMatch = incoming.text.trim().toUpperCase().match(/^(?:\/START\s+)?([A-Z0-9]{6})$/)
        if (pairingMatch) {
          const candidate = await options.ownerPairing.linkCodeStore.findValidCode(pairingMatch[1])
          if (candidate?.assistantId === boundAssistant.id) {
            const code = await options.ownerPairing.linkCodeStore.claim(pairingMatch[1], incoming.userId)
            if (!code) {
              await adapter.sendMessage(incoming.channelId, {
                text: 'This pairing code has expired or was already used. Reconnect the bot in Studio to generate a new one.',
              }).catch(() => {})
              return
            }
            const raw = incoming.raw as {
              from?: { username?: string; first_name?: string; last_name?: string }
            }
            try {
              await options.linkedAccountStore.upsert({
                userId: code.userId,
                assistantId: code.assistantId,
                provider: 'telegram',
                providerId: incoming.userId,
                providerMetadata: {
                  username: raw.from?.username ?? null,
                  firstName: raw.from?.first_name ?? null,
                  lastName: raw.from?.last_name ?? null,
                },
              })
              const claim = await completeLinkClaim({
                provider: 'telegram',
                realUserId: code.userId,
                providerId: incoming.userId,
                evidence: { codeId: code.id, channelId: boundIntegration.channelId },
                receivingAssistant: { id: boundAssistant.id, name: boundAssistant.name ?? null },
                analytics: options.analytics,
              })
              await adapter.sendMessage(incoming.channelId, {
                text: claim.text,
              }).catch((err) => {
                console.error('[telegram-byo] owner pairing confirmation failed:', err)
              })
              return
            } catch (err) {
              console.error('[telegram-byo] owner pairing failed after code claim:', err)
              await adapter.sendMessage(incoming.channelId, {
                text: 'Pairing failed. Generate a new code from Studio and try again.',
              }).catch(() => {})
              return
            }
          }
        }
      }

      // 4b.2. /connect intercept — hand the user off to web Settings via
      //       a Mini App button. BYO bots are pinned to a specific assistant,
      //       so only the owner can manage connectors here; non-owners get a
      //       polite refusal pointing them at the official shared bot.
      //       See docs/architecture/channels/telegram-mini-app.md → "/connect".
      if (!isChatSender && !actionData && !workflowCallback && !incoming.replyToMessageId && /^\/connect(\b|$)/i.test((incoming.text ?? '').trim())) {
        const telegramUserIdStr = incoming.userId
        const linked = options.linkedAccountStore
          ? await options.linkedAccountStore.findByProvider('telegram', telegramUserIdStr)
          : null
        const isOwner = !!linked && linked.userId === ownerId
        if (options.ownerPairing?.standaloneOnboarding && !linked) {
          await adapter.sendMessage(incoming.channelId, {
            text: 'This bot is not paired yet. Reconnect it in Studio, then send the one-time owner code shown there.',
          }).catch((err) => {
            console.error('[telegram-byo] unpaired /connect reply failed:', err)
          })
          return
        }
        const { message, handled } = handleConnectCommand({
          text: incoming.text ?? '',
          isLinked: !!linked,
          appUrl: options.appUrl,
          byoNonOwner: !!linked && !isOwner,
          // The BYO bot launched the Mini App, so its token is the one
          // that signs initData. Forward the handle so the verifier picks
          // the right HMAC key.
          botUsername: botUsername ?? undefined,
          // Open the connectors page in this bot's own workspace — the bare
          // legacy path dead-ends on the picker for multi-workspace users.
          // (Guarded non-null at the `findAssistantById` check above; the
          // optional chain is only for the hoisted-closure narrowing reset.)
          workspaceId: assistant?.workspaceId ?? undefined,
        })
        if (handled && message) {
          await adapter.sendMessage(incoming.channelId, message).catch((err) => {
            console.error('[telegram-byo] /connect reply failed:', err)
          })
          return
        }
      }

      // 4c. Ack reaction — instant visual feedback before processing starts
      if (tgConfig.ackReaction && incoming.messageId && !incoming.captureOnly) {
        adapter.reactToMessage?.(incoming.channelId, incoming.messageId, tgConfig.ackReaction)
          .catch(() => {}) // non-critical
      }

      // 4d. Resolve the per-chat answering assistant via the workspace channel.
      //     `channel_assistants` routes per external surface (the Telegram
      //     chat id), else the channel default resolved above. The URL
      //     `:channelId` is the channel-level identity used for credentials,
      //     /connect, and group add-protection.
      //     See docs/architecture/channels/adapter-pattern.md.
      let routedAssistant = boundAssistant
      // C4 capability gate: a revoked channel, or one with `chat` disabled,
      // rejects inbound messages.
      const chatChannel = await getChannelForWebhook(boundIntegration.channelId)
      if (chatChannel && (chatChannel.status !== 'active' || !chatChannel.enabledCapabilities.includes('chat'))) {
        console.warn(`[telegram-byo] channel ${chatChannel.id} not accepting chat (status=${chatChannel.status}) — ignoring inbound`)
        return
      }
      const routedRouting = await resolveTelegramRoutingForSurface(
        boundIntegration.channelId,
        incoming.channelId,
      )
      // `bootstrapRouting` only lets a surface-only channel construct its
      // adapter. Without a default, every message still needs an exact topic
      // or base-chat winner; never leak an unmatched surface to the arbitrary
      // bootstrap assistant.
      if (!routedRouting && !defaultRouting) return
      if (routedRouting && routedRouting.assistantId !== boundAssistant.id) {
        const found = await findAssistantById(routedRouting.assistantId)
        if (found) routedAssistant = found
      }
      // Always override the runtime model alias from the matched routing
      // row — even when the routed assistant is the same as the bound one,
      // a per-surface row may override the channel-default tier.
      if (routedRouting) {
        routedAssistant.defaultModelAlias = routedRouting.modelAlias
      }
      const routedAssistantId = routedAssistant.id
      const routedOwnerId = routedAssistant.id === boundAssistant.id
        ? ownerId
        : await billingPartyForAssistant({
            id: routedAssistant.id,
            ownerUserId: routedAssistant.ownerUserId ?? null,
            workspaceId: routedAssistant.workspaceId ?? null,
          })

      // 5. Resolve sender: linked account → shadow (group only) → redirect (private).
      //    See docs/architecture/channels/channel-user-identity.md.
      //
      //    BYO bots are per-assistant, so unlinked strangers in a private DM
      //    used to silently fall back to the owner's identity and pollute the
      //    owner's memory. We now redirect them to the official shared bot
      //    (@use_brian_bot) instead. The owner onboards by linking via a
      //    6-char code from the web UI.
      let channelUserId = ownerId
      let isIdentified = false
      let externalGuest = false
      let privateChatRedirect = false
      // Tracks whether Step 1 found a linked-account row. Cannot be inferred
      // from `channelUserId === ownerId` because an owner who linked their
      // own Telegram would have found.id === ownerId, which would otherwise
      // cause Step 2 to re-run and (in a private chat) incorrectly redirect
      // the owner to the shared @use_brian_bot.
      let foundLinked = false
      let linkedIdentity: Pick<LinkedAccount, 'id' | 'assistantId' | 'linkedAtGeneration' | 'linkedAt'> | undefined
      let foundLinkedOwner = false
      const telegramUserId = incoming.userId

      if (isChatSender) {
        if (accessMode === 'allowlist' || !options.channelUserStore) return
        try {
          const resolved = await resolveChannelUser(
            options.channelUserStore, 'telegram', incoming.userId, routedAssistantId,
            async () => ({ email: null, displayName: incoming.senderDisplay ?? incoming.userId }),
          )
          channelUserId = resolved.user.id
          isIdentified = false
          externalGuest = true
        } catch (err) {
          console.error('[telegram-byo] chat sender identity resolution failed:', err)
          return // Never fall back to the owner for a channel/anonymous sender.
        }
      } else if (options.linkedAccountStore && options.channelUserStore) {
        try {
          // Step 1: Check linked accounts, scoped to THIS assistant.
          // `linked_identities (provider, provider_id)` is globally unique, so
          // a TG user linked to assistant A would otherwise get served on
          // assistant B's BYO bot under their own identity (memory + persona
          // leak across tenants). `telegramLinkBindsHere` accepts the link only
          // when it routes to this assistant, the sender is the billing-party
          // owner, or the sender is a member of this assistant's workspace —
          // see channel-user-identity.md → "BYO Telegram bots".
          const linked = await options.linkedAccountStore.findByProvider('telegram', telegramUserId)
          const linkBindsHere = await telegramLinkBindsHere(
            linked,
            boundAssistant.id,
            ownerId,
            boundAssistant.workspaceId ?? null,
          )
          if (linked?.userId && linkBindsHere) {
            const found = await findUserById(linked.userId)
            if (found) {
              channelUserId = found.id
              isIdentified = true
              foundLinked = true
              linkedIdentity = { id: linked.id, assistantId: linked.assistantId, linkedAt: linked.linkedAt, linkedAtGeneration: linked.linkedAtGeneration }
              foundLinkedOwner = found.id === ownerId
            }
          }

          // `allowlist` is owner + explicit entries. Evaluate this only after
          // the verified-link lookup so the owner never has to add their own
          // handle/id. Everyone else must match exactly; an empty list is
          // therefore owner-only rather than the old fail-open shape.
          if (accessMode === 'allowlist' && !explicitAllowlistGrant && !foundLinkedOwner) {
            return
          }

          // Step 2: Not linked → resolve via channel user store (creates shadow)
          if (!foundLinked && telegramUserId !== String(boundIntegration.botUserId ?? '')) {
            const resolved = await resolveChannelUser(
              options.channelUserStore,
              'telegram',
              telegramUserId,
              routedAssistantId,
              () => fetchTelegramProfile(telegramUserId, credentials.bot_token),
            )
            if (resolved.isIdentified) {
              // Tier 1: email matched → use resolved user with full memory
              channelUserId = resolved.user.id
              isIdentified = true
            } else if (incoming.isGroupChat || explicitAllowlistGrant) {
              // Tier 2 in a group, or an explicitly allowlisted private DM:
              // keep the sender's shadow identity on the conversation-only
              // external-guest lane. Connector access is granted separately
              // below only for an exact allowlist match, so allow_all and
              // blocklist group senders never inherit a stale opt-in.
              channelUserId = resolved.user.id
              isIdentified = false
              externalGuest = true
            } else {
              // Tier 2 in private chat: redirect to the official shared bot.
              // Telegram never exposes email, so unlinked private-chat users
              // cannot be identified. Rather than silently impersonate the
              // owner, we tell them to use @use_brian_bot (which has its own
              // Mini App sign-in onramp) or link via code from the web UI.
              privateChatRedirect = true
            }
          }
        } catch (err) {
          console.error('[telegram-byo] channel user resolution failed:', err)
          // An outage is not an anonymous identity and must never resume a
          // parked owner action or enter workflow interpretation as the owner.
          await adapter.sendMessage(incoming.channelId, {
            text: 'Your identity could not be verified. Please try again shortly.',
          }).catch(() => {})
          return
        }
      }

      if (privateChatRedirect) {
        await adapter.sendMessage(incoming.channelId, {
          text: options.ownerPairing?.standaloneOnboarding
            ? 'This private bot is not paired with your Telegram account. Reconnect it in Studio and send the new one-time owner code here.'
            : 'This is a private bot. To try Use Brian, DM @use_brian_bot to sign in and link your account.',
        }).catch((err) => {
          console.error('[telegram-byo] redirect message send failed:', err)
        })
        return
      }

      // Fail closed if an allowlist was configured but identity services were
      // unavailable: only an explicit raw sender match may proceed. The owner
      // exception above requires a verified linked-identity lookup.
      if (
        accessMode === 'allowlist'
        && !explicitAllowlistGrant
        && !foundLinkedOwner
      ) {
        return
      }

      // Numeric ids are durable immediately. A listed @username is convenient
      // input, so resolve it on first use by replacing it with Telegram's
      // authenticated sender id before provisioning membership. Both inputs
      // therefore converge to the same durable config and identity lane.
      if (
        externalGuest
        && integrationConfig.allowTrustedGuestFullAccess === true
        && matchingAllowlistEntry !== undefined
        && routedAssistant.workspaceId
      ) {
        try {
          if (matchingAllowlistEntry.startsWith('@')) {
            const pinUsername = options.integrationStore.pinTrustedTelegramUsernameSystem
            if (!pinUsername) {
              throw new Error('trusted username pinning is unavailable')
            }
            const pinned = await pinUsername(
              boundIntegration.id,
              matchingAllowlistEntry,
              fromId,
            )
            if (!pinned) {
              throw new Error('trusted username grant changed before it could be pinned')
            }
          }
          await ensureTrustedChannelWorkspaceMembership({
            integrationId: boundIntegration.id,
            workspaceId: routedAssistant.workspaceId,
            userId: channelUserId,
            provider: 'telegram',
            providerUserId: fromId,
          })
          isIdentified = true
          externalGuest = false
        } catch (err) {
          console.error('[telegram-byo] trusted guest membership provisioning failed:', err)
          await adapter.sendMessage(incoming.channelId, {
            text: 'Trusted access could not be activated right now. Please try again shortly.',
          }).catch(() => {})
          return
        }
      }

      // Legacy installations without identity services can still chat, but
      // ownerId is only a storage fallback, never evidence of sender identity.
      if (!isIdentified) externalGuest = true

      const senderScope: ChannelInteractionScope = {
        channelType: 'telegram', integrationId: boundIntegration.channelId!,
        conversationId: incoming.channelId, senderId: incoming.userId,
      }
      // A room's turn belongs to the room: any reader stops it, the addresser
      // or an admin answers its confirmations.
      const inRoom = roomBinding !== null && incoming.isGroupChat
      const interactionScope = inRoom ? roomInteractionScope(senderScope) : senderScope
      const roomActor = {
        senderId: incoming.userId,
        isAdmin: () => roomBinding ? isWorkspaceAdmin(channelUserId, roomBinding.workspaceId) : Promise.resolve(false),
      }
      const handleInteraction = (event: Parameters<typeof channelConfirmations.handle>[1]) => inRoom
        ? channelConfirmations.handleRoom(interactionScope, event, roomActor)
        : Promise.resolve(channelConfirmations.handle(interactionScope, event))
      if (workflowCallback?.data.startsWith('mcp_confirm:')) {
        const result = await handleInteraction({ kind: 'action', data: workflowCallback.data })
        if (result.status === 'resolved') {
          await adapter.setMessageActions(incoming.channelId, workflowCallback.messageId, [{
            id: 'decision', label: DECISION_LABELS[result.decision ?? ''] ?? 'Handled',
            data: `mcp_decision:${result.decision}`,
          }]).catch((err) => console.error('[telegram-byo] confirmation button update failed:', err))
          return
        }
        // Preserve callback provenance for the central durable approval handler.
        // Unavailable/stale callbacks must never become ordinary conversational text.
      } else if (!workflowCallback && !actionData && !incoming.captureOnly
        && (await handleInteraction({ kind: 'text', text: incoming.text })).handled) return

      // 6. Sequentialize per chat via Postgres advisory lock
      await withChatLock(`tg-byo:${incoming.channelId}`, async () => {
        if (actionData) {
          const answer = resolveChannelQuestion({ integrationId: interactionScope.integrationId,
            assistantId: routedAssistantId, userId: channelUserId, incoming }, actionData, channelQuestions)
          if (answer.kind !== 'answer') return
          incoming = answer.incoming
        }
        return processMessage({
          groupRoom: roomBinding !== null,
          backgroundModel: options.backgroundModel,
          decisionRuntime: options.decisionRuntime,
          adapter,
          incoming,
          assistant: routedAssistant,
          channelUserId,
          ownerId: routedOwnerId,
          isIdentified,
          senderLinkedIdentity: foundLinked,
          linkedIdentity,
          externalGuest,
          externalGuestConnectorTools:
            externalGuest
            && !!options.linkedAccountStore && !!options.channelUserStore
            && explicitAllowlistGrant
            && integrationConfig.allowGuestConnectorTools === true,
          archiveConnectorInstanceId: boundIntegration.connectorInstanceId,
          ...options,
          uploadUrl,
          mediaDownloads: preparedDownloads,
          archiveInboundAlreadyPersisted: inboundArchived,
          recordingMembers,
          interactionScope,
          workflowCallback,
          conversationalAnswer: actionData !== undefined,
          recordingIntake: options.recordingIngest && incoming.mediaType === 'audio' && !externalGuest
            ? () => handleTelegramRecordingIntake(incoming, routedAssistant.id, routedAssistant.workspaceId ?? null, routedOwnerId)
            : undefined,
          questionStore: options.questionStore,
          integrationId: boundIntegration.id,
          ...(boundIntegration.identityGeneration != null && boundIntegration.botUserId != null
            ? { providerIdentity: { integrationId: boundIntegration.id, botId: boundIntegration.botUserId, generation: boundIntegration.identityGeneration }, providerWorkspaceId: chatChannel?.workspaceId } : {}),
          discussionStore: !incoming.isGroupChat && conversationOwned ? discussionStore : { ...discussionStore, read: async () => null, saveRoot: async () => {}, savePost: async () => {} },
        })
      })
    }

    // Cross-webhook media-group routing. Telegram sends each photo of a
    // media group as its own webhook; the adapter's per-instance buffer
    // can't merge them in BYO (fresh adapter per request). Bypass the
    // adapter for media-group photos and accumulate them in a route-level
    // buffer so we can download in parallel and emit ONE turn.
    const rawUpdate = req.body as { message?: RawTelegramGroupMessage; channel_post?: RawTelegramGroupMessage }
    const incomingMsg = rawUpdate.message ?? rawUpdate.channel_post
    if (incomingMsg?.is_automatic_forward) return
    const groupId = incomingMsg?.media_group_id
    if (groupId && incomingMsg) {
      const key = `${integration.channelId}:${incomingMsg.chat?.id}:${incomingMsg.message_thread_id ?? 0}:${incomingMsg.sender_chat?.id ?? incomingMsg.from?.id}:${groupId}`
      const existing = mediaGroupBuffers.get(key)
      const rawMessages = existing?.rawMessages ?? []
      const groupDownloads = existing?.mediaDownloads ?? new Map()
      for (const [fileId, download] of mediaDownloads) groupDownloads.set(fileId, download)
      const archivedMessageIds = existing?.archivedMessageIds ?? new Set<string>()
      if (archiveInboundAlreadyPersisted && eventIncoming?.messageId) archivedMessageIds.add(eventIncoming.messageId)
      rawMessages.push(incomingMsg)
      if (existing?.timer) clearTimeout(existing.timer)

      const admittedAlbumArchiveAdapter = createTelegramAdapter({
        token: credentials.bot_token, botUsername: botUsername ?? undefined,
        config: { normalizePassive: true, discussionChatIds },
      })
      const flush = async () => {
        try {
          const entry = mediaGroupBuffers.get(key)
          if (entry?.pendingArchiveCaptures) {
            entry.timer = setTimeout(flush, MEDIA_GROUP_BUFFER_MS)
            return
          }
          mediaGroupBuffers.delete(key)
          rawMessages.sort((a, b) => a.message_id - b.message_id)
          // Synthesize a merged IncomingMessage from the accumulated raw
          // messages. The first message carries the caption (Telegram
          // convention); every message contributes one media file.
          // Addressing can ride ANY member's caption, not just the first —
          // Telegram attaches it to whichever item the user typed it under.
          // Prefer an addressed member so one captioned file isn't demoted to
          // capture-only by its uncaptioned neighbours.
          if (!conversationOwned && !rawMessages.some(explicitlyAddressed)) return
          const parsedMembers = rawMessages
            .map((m) => adapter.parseIncoming({ message: { ...m, media_group_id: undefined } }))
            .filter((p): p is IncomingMessage => p !== null)
          const base = parsedMembers.find((p) => !p.captureOnly) ?? parsedMembers[0]
          // Reachable only for an album with no parsable member at all, now that
          // unaddressed media returns a capture-only message instead of null.
          // This line silently swallowed every uncaptioned album posted in a
          // group until 2026-08-07 — four .md files in, nothing out, nothing
          // logged. Never return from here without saying so.
          if (!base) {
            console.warn(
              `[telegram-byo] media group ${groupId} produced no parsable message from ${rawMessages.length} member(s); dropping`,
            )
            return
          }
          // A later explicit caption admits this finite cohort, not future room
          // traffic. Archive every original input only after that decision.
          const admittedMembers: IncomingMessage[] = []
          for (const rawMessage of rawMessages) {
            // The cohort has already passed ownership/explicit invocation.
            // A sibling-topic mention gate must not discard its other files.
            const parsed = admittedAlbumArchiveAdapter.parseIncoming({ message: { ...rawMessage, media_group_id: undefined } })
            if (!parsed) continue
            const member = conversationOwned ? parsed : { ...parsed, replyToMessageId: undefined,
              raw: { ...(parsed.raw as object), reply_to_message: undefined } }
            admittedMembers.push(member)
            if (archivedMessageIds.has(String(rawMessage.message_id))) continue
            if (await archiveAdmittedMessage(member, groupDownloads)) archivedMessageIds.add(String(rawMessage.message_id))
          }
          const files = rawMessages
            .map((m): { url: string; mimeType: string; name: string; sizeBytes?: number } | null => {
              if (m.photo?.length) {
                return {
                  url: m.photo[m.photo.length - 1].file_id,
                  mimeType: 'image/jpeg',
                  name: `photo_${m.message_id}.jpg`,
                }
              }
              if (m.document) {
                return {
                  url: m.document.file_id,
                  mimeType: m.document.mime_type ?? 'application/octet-stream',
                  name: m.document.file_name ?? `document_${m.message_id}`,
                  ...(m.document.file_size ? { sizeBytes: m.document.file_size } : {}),
                }
              }
              if (m.video) {
                return {
                  url: m.video.file_id,
                  mimeType: m.video.mime_type ?? 'video/mp4',
                  name: `video_${m.message_id}.mp4`,
                  ...(m.video.file_size ? { sizeBytes: m.video.file_size } : {}),
                }
              }
              return null
            })
            .filter((f): f is { url: string; mimeType: string; name: string; sizeBytes?: number } => f !== null)
          const merged: IncomingMessage = {
            ...base,
            raw: { ...(base.raw as object), media_group_id: groupId },
            // Multi-file shape supersedes the single mediaUrl/mediaType — the
            // processMessage media branch checks `files` first. Clearing
            // mediaSizeBytes too keeps the over-limit guard from judging the
            // whole album by whichever member happened to be parsed as base;
            // per-file sizes ride on `files[].sizeBytes`.
            mediaUrl: undefined,
            mediaType: undefined,
            mediaMime: undefined,
            mediaName: undefined,
            mediaSizeBytes: undefined,
            files,
          }
          handleIncoming(merged, undefined, undefined, groupDownloads,
            rawMessages.every((message) => archivedMessageIds.has(String(message.message_id))),
            admittedMembers,
          ).catch((err) => {
            reportIncomingFailure('media group', merged.channelId, err)
          })
        } catch (err) {
          reportIncomingFailure('media group', String(incomingMsg.chat?.id ?? ''), err)
        }
      }
      const timer = setTimeout(flush, MEDIA_GROUP_BUFFER_MS)
      if (existing) existing.timer = timer
      else mediaGroupBuffers.set(key, { rawMessages, mediaDownloads: groupDownloads, archivedMessageIds, pendingArchiveCaptures: 0, timer })
      return
    }

    // Drive the adapter. `onMessage` may fire synchronously here OR later
    // via the media-group / text-fragment buffer timers — both paths now
    // route through `handleIncoming` (see comment on the `onMessage` field
    // above for the prior bug this replaces).
    adapter.handleWebhook(req.body)
  }

  return router
}

// ── Per-message handler ─────────────────────────────────────────

type ProcessMessageParams = {
  recordingMembers?: IncomingMessage[]
  groupRoom?: boolean
  recordingIntake?: () => Promise<void>
  discussionStore: TelegramDiscussionStore
  interactionScope: ChannelInteractionScope
  workflowCallback?: { data: string; messageId: string }
  conversationalAnswer?: boolean
  questionStore?: ChannelQuestionStore
  integrationId: string
  providerIdentity?: { integrationId: string; botId: string; generation: number }
  providerWorkspaceId?: string
  integrationStore: ChannelIntegrationStore
  /** Servable background-lane model, threaded from the route options. */
  backgroundModel?: string
  decisionRuntime?: import('@use-brian/core/decisions/hydra.js').DecisionExecutionPort
  adapter: ReturnType<typeof createTelegramAdapter>
  incoming: IncomingMessage
  assistant: { id: string; name: string; ownerUserId: string; defaultModelAlias: string; workspaceId: string | null; systemPrompt: string | null; compartments?: string[] | null; defaultCompartments?: string[]; defaultWorkspaceGroupId?: string | null; defaultProjectId?: string | null; teamScopeMode?: 'legacy' | 'all' | 'assigned'; projectScopeMode?: 'all' | 'assigned'; clearance: 'public' | 'internal' | 'confidential'; kind: 'primary' | 'standard' | 'app' }
  channelUserId: string
  ownerId: string
  isIdentified: boolean
  /** Sender came in through their own linked Telegram account (`foundLinked`). */
  senderLinkedIdentity: boolean
  linkedIdentity?: Pick<LinkedAccount, 'id' | 'assistantId' | 'linkedAtGeneration' | 'linkedAt'>
  /** Explicitly allowlisted, unlinked private sender: conversation-only lane. */
  externalGuest: boolean
  /** Explicit per-integration opt-in for connector tools on that guest lane. */
  externalGuestConnectorTools: boolean
  archiveConnectorInstanceId?: string | null
  archiveInboundAlreadyPersisted?: boolean
  mediaDownloads?: TelegramMediaDownloads
  provider: LLMProvider
  configuredProviders?: import('@use-brian/shared/model-registry').ProviderAvailability
  resolveWorkspaceCustomLlm?: import('../custom-llm-runtime.js').WorkspaceCustomLlmResolver
  createTurnConnectorAudit?: import('../connector-action-port.js').CreateTurnConnectorAudit
  /** Live watch feed (live-work.md §5.2) — threaded by hand at every mount; see ChannelPipelineParams. */
  publishSessionEvent?: import('../session-event-port.js').PublishSessionEvent
  systemPrompt: string
  tools: Map<string, Tool>
  memoryStore: MemoryStore
  usageStore?: UsageStore
  checkCreditBudget?: import('./route-helpers.js').CreditBudgetGate
  linkedAccountStore?: LinkedAccountStore
  channelUserStore?: ChannelUserStore
  workerManager?: import('@use-brian/core/workers/worker.js').WorkerManager
  connectorStore?: ConnectorStore
  mcpSettingsStore?: McpSettingsStore
  assistantConnectorStore?: AssistantConnectorStore
  /** Stage 4 of the team-connector promotion: enables team-exposure grant consumption. */
  connectorGrantStore?: import('../db/connector-grant-store.js').ConnectorGrantStore
  /** Stage 5: enables team-native connector_instance consumption. */
  connectorInstanceStore?: import('../db/connector-instance-store.js').ConnectorInstanceStore
  /** Shared workspace tool policy (migration 312) — team-owned connector allow/ask/block. */
  workspaceToolPolicyStore?: import('../db/workspace-tool-policy-store.js').WorkspaceToolPolicyStore
  knowledgeStore?: KnowledgeStoreInterface
  knowledgeCaptureRuleStore?: import('../knowledge/capture-rules.js').KnowledgeCaptureRuleStore
  gdriveFilesStore?: GDriveFilesStore
  /** Workspace files store (Q3 §10). Optional. */
  workspaceFilesStore?: import('@use-brian/core/workspace-files/types.js').WorkspaceFilesStore
  /** Files orchestration API. Enables outbound documents (`sendFile`). */
  filesApi?: import('@use-brian/core/workspace-files/api.js').FilesApi
  /** Transient upload cache (`file_cache`) — inbound photos cached for
   *  save-on-request promotion. See file-handling.md → "Save-on-request". */
  fileStore?: import('@use-brian/core/files/types.js').FileStore
  /** Promotes an over-threshold text paste to a durable artifact
   *  (large-content-artifacts §Phase 3.2). Absent ⇒ pastes pass through. */
  artifactPromoter?: import('../files/artifact-promote.js').ArtifactPromoter | null
  analytics?: AnalyticsLogger
  skillStore?: import('../db/skill-store.js').SkillStore
  workflowStore?: import('@use-brian/core/workflow/types.js').WorkflowStore
  workspaceSkillStore?: import('../db/skill-store.js').WorkspaceSkillStore
  workspaceSkillEnablementStore?: import('../db/workspace-skill-enablement-store.js').WorkspaceSkillEnablementStore
  workspaceSkillFilesStore?: import('../db/workspace-skill-files-store.js').WorkspaceSkillFilesStore
  episodicStore?: import('@use-brian/core/memory/episodic-types.js').EpisodicStore
  sessionStateStore?: import('@use-brian/core/memory/session-state-types.js').SessionStateStore
  crmEmailDraftStore?: import('@use-brian/core/crm/email-drafts.js').CrmEmailDraftStore
  capabilityStore: import('@use-brian/core/authorization/types.js').CapabilityStore
  voiceTranscription?: {
    enabled: boolean
    apiKey: string
    backend?: MediaBackend
    model?: string
  }
  /** Universal channel-media intake for document/video (large-content-artifacts §Phase 0.3). */
  mediaReceiptStore?: ChannelMediaReceiptStore
  ingestChannelMediaRef?: TelegramByoRouteOptions['ingestChannelMediaRef']
  recordingIngest?: ChannelRecordingIngest
  /** Web app origin for the oversize-document handoff copy. */
  uploadUrl: string
}

function resolveTelegramGroupAudience(params: ProcessMessageParams, workspaceId: string) {
  return createDeliveryAudienceEnvelopeResolver({ integrationStore: params.integrationStore })({
    workspaceId, assistantId: params.assistant.id, userId: params.channelUserId,
    channelType: 'telegram', channelId: params.incoming.channelId, channelIntegrationId: params.integrationId,
    recipientType: 'group', groupSpeaker: false,
  })
}

const unreadableGroupContext = 'This assistant cannot read this group context.'

/** Current-only turns have no native session lease to pin their provider
 * route. Renew the original bot epoch and exact topic assignment before use. */
async function telegramInputConnectionCurrent(params: ProcessMessageParams): Promise<boolean> {
  const { providerIdentity, assistant, integrationId, interactionScope } = params
  if (providerIdentity && providerIdentity.integrationId !== integrationId) return false
  const active = await query(`SELECT 1 FROM channel_integrations ci JOIN channels c ON c.id=ci.channel_id
    WHERE ci.id=$1 AND c.workspace_id=$2 AND c.id=$3 AND ci.channel_type='telegram' AND c.channel_type='telegram'
      AND ci.status='active' AND c.status='active' AND 'chat'=ANY(c.enabled_capabilities)
      AND ($4::text IS NULL OR ci.bot_user_id=$4 AND ci.identity_generation=$5)`,
  [integrationId, params.providerWorkspaceId ?? assistant.workspaceId, interactionScope.integrationId, providerIdentity?.botId ?? null, providerIdentity?.generation ?? null])
  return !!active.rows.length
}

async function telegramInputRouteCurrent(params: ProcessMessageParams): Promise<boolean> {
  return await telegramInputConnectionCurrent(params)
    && (await resolveTelegramRoutingForSurface(params.interactionScope.integrationId, params.incoming.channelId))?.assistantId === params.assistant.id
}

/** A paused recorder does not mute an addressed group. Only this verified
 * provider request enters this stateless, tool-free turn; no transcript,
 * archive, event, file, memory or session-state write occurs. */
async function replyWithoutRecording(params: ProcessMessageParams): Promise<void> {
  const { assistant,incoming,adapter } = params
  if (!assistant.workspaceId) return
  const workspaceId = assistant.workspaceId
  const audience = await resolveTelegramGroupAudience(params, workspaceId)
  const authoredInput = params.conversationalAnswer || params.workflowCallback ? undefined : incoming
  const input = audience.allowed ? telegramRoomInput(audience, authoredInput) : null
  const readable = async (current: typeof audience) => {
    if (!audience.allowed || !current.allowed || !input || current.source !== audience.source) return false
    if (input.classification && (!params.providerIdentity || !telegramInputClassificationCurrent(input.classification, current))) return false
    if (current.source === 'public') return true
    const live = await findAssistantById(assistant.id)
    if (!live || live.workspaceId !== assistant.workspaceId) return false
    const access = await resolveLiveAccessCeilingSystem({ userId: params.channelUserId, assistant: live,
      workspaceId: live.workspaceId, memberMode: 'assistant', ignoreSessionBinding: true })
    return await mayReadGroupContext(access, telegramRoomInput(current, authoredInput).ceiling)
      && await mayReadGroupContext(access, input.ceiling) && await mayReadGroupContext(current.ceiling, input.ceiling)
  }
  if (!await readable(audience)) {
    await adapter.sendMessage(incoming.channelId, { text: unreadableGroupContext, telegramDispatch: {} })
    return
  }
  if (!await telegramInputRouteCurrent(params)) throw new AuthorityChangedError()
  const originalChannelId = incoming.channelId
  const checkConnection = async () => {
    if (incoming.channelId !== originalChannelId || !await telegramInputConnectionCurrent(params)) throw new AuthorityChangedError()
  }
  const plan = await getWorkspacePlan(assistant.workspaceId)
  const budget = await checkUsageBudget(assistant.workspaceId,plan,params.checkCreditBudget)
  if (budget.status === 'blocked') {
    await adapter.sendMessage(originalChannelId,{ text: 'This workspace has no available message budget.', telegramDispatch: { assertCurrent: checkConnection } }); return
  }
  const selected = resolveChatModelSelection(assistant.defaultModelAlias,plan,budget.status,params.configuredProviders)
  const custom = await params.resolveWorkspaceCustomLlm?.({ workspaceId: assistant.workspaceId,requestedTier: selected.logicalTier,allowDefault: true })
  const provider = custom?.provider ?? params.provider
  let model = custom?.selector ?? selected.servingModel
  let reply = '', toolUse = false
  let usage: TokenUsage | undefined
  const checkRetainedInput = async () => {
    if (input?.classification && !await readable(await resolveTelegramGroupAudience(params, workspaceId))) {
      throw new AuthorityChangedError()
    }
  }
  await checkRetainedInput()
  await checkConnection()
  for await (const chunk of provider.stream({ model, systemPrompt: 'You are a helpful assistant replying to a group message. Use only the current message and general knowledge. You have no tools, stored history, private memories or connected account access. Group recording is paused.',
    messages: [{ role: 'user',content: incoming.text || 'The message contains an attachment whose contents are unavailable.' }],
    maxTokens: 2048,signal: AbortSignal.timeout(60_000) })) {
    if (chunk.type === 'text_delta') reply += chunk.text
    if (chunk.type === 'tool_use_start' || chunk.type === 'message_end' && chunk.stopReason === 'tool_use') toolUse = true
    if (chunk.type === 'message_start') model = chunk.model
    if (chunk.type === 'message_end') usage = chunk.usage
  }
  if (usage && params.usageStore) {
    const payer = await billingPartyForAssistant({ id: assistant.id,workspaceId: assistant.workspaceId,ownerUserId: null })
    await params.usageStore.recordUsage({ userId: payer,actorUserId: params.channelUserId,assistantId: assistant.id,
      sessionId: null,model,modelTier: selected.logicalTier,...usage,source: 'telegram',
      providerKeySource: custom?.providerKeySource ?? 'platform',actualCostUsd: custom?.providerKeySource === 'user' ? 0 : calculateCost(model,usage) })
  }
  await checkRetainedInput()
  await adapter.sendMessage(originalChannelId,{ text: !toolUse && reply.trim() ? sanitizeDeliveryText(reply) : 'I could not produce a reply. Please try again.', format: 'markdown',
    telegramDispatch: { assertCurrent: checkConnection, async assertRetryCurrent() {
      await checkConnection()
      await checkRetainedInput()
    } } })
}

async function processMessage(params: ProcessMessageParams): Promise<void> {
  const {
    adapter,
    incoming,
    assistant,
    channelUserId,
    ownerId,
    isIdentified,
    senderLinkedIdentity,
    externalGuest,
    externalGuestConnectorTools,
  } = params

  const conversationContext = incoming.isGroupChat && assistant.workspaceId
    ? await findTelegramConversationContext({ integrationId: params.integrationId, workspaceId: assistant.workspaceId,
      assistantId: assistant.id, conversationId: incoming.channelId, userId: channelUserId, expectedIdentity: params.providerIdentity }) : null
  const recordingEnabled = incoming.isGroupChat
    ? await telegramRecordingEnabled(params.integrationId,incoming.channelId) : false
  if (incoming.isGroupChat && !recordingEnabled && !conversationContext) {
    if (!incoming.captureOnly) await replyWithoutRecording(params)
    return
  }
  let recording: Awaited<ReturnType<typeof admitTelegramRecording>> | undefined
  if (incoming.isGroupChat && recordingEnabled) {
    for (const member of params.recordingMembers ?? [incoming]) {
      if (!member.messageId) continue
      const admitted = await admitTelegramRecording({ integrationId: params.integrationId,conversationId: member.channelId,
        assistantId: assistant.id,providerMessageId: String(member.messageId),senderUserId: channelUserId,
        text: member.text?.trim() || (member.mediaType ? `[${member.mediaType}]` : '') })
      if (admitted && member.messageId === incoming.messageId) recording = admitted
    }
  }
  if (incoming.isGroupChat && !recording && !conversationContext) return
  const groupAudience = (params.groupRoom || conversationContext || recording) && incoming.isGroupChat && assistant.workspaceId
    ? await resolveTelegramGroupAudience(params, assistant.workspaceId) : null
  if (groupAudience && !groupAudience.allowed) throw new Error('context_not_available')
  const groupInput = groupAudience?.allowed
    ? telegramRoomInput(groupAudience, (conversationContext || recording?.policy.destination === 'personal')
      && !params.workflowCallback && !params.conversationalAnswer ? incoming : undefined)
    : undefined
  if (groupInput && groupAudience?.allowed && !await mayReadGroupContext(groupAudience.ceiling, groupInput.ceiling)) {
    if (!incoming.captureOnly) await adapter.sendMessage(incoming.channelId, { text: unreadableGroupContext, telegramDispatch: {} })
    return
  }
  if (conversationContext && incoming.captureOnly) {
    await assertTelegramConversationCurrent(conversationContext)
    if (groupInput?.classification && groupAudience?.allowed) {
      await admitRoomInputScope(conversationContext, roomInputScope(conversationContext, assistant.workspaceId!, groupAudience.ceiling))
    }
    await postToChannelRoom({ room: conversationContext, workspaceId: assistant.workspaceId!, senderUserId: channelUserId,
      senderName: incoming.senderDisplay ?? null, text: incoming.text ?? (incoming.mediaType ? `[${incoming.mediaType}]` : ''),
      channelMessageId: incoming.messageId ?? null, inputScope: roomInputScope(conversationContext,assistant.workspaceId!, groupInput?.ceiling),
      inputClassification: groupInput?.classification })
    return
  }
  if (recording) {
    if (incoming.captureOnly) return
    // Addressed attachments can be read for this turn. Their bytes must not
    // enter the legacy workspace-wide intake or file cache below.
  }

  let groupScope: ChannelMediaScope | undefined
  if (groupInput && assistant.workspaceId) {
    const access = await resolveLiveAccessCeilingSystem({ userId: channelUserId, assistant: { ...assistant, compartments: assistant.compartments ?? null },
      workspaceId: assistant.workspaceId, memberMode: 'assistant', ignoreSessionBinding: true })
    if (!(await mayReadGroupContext(access, groupInput.ceiling))) {
      if (!incoming.captureOnly) await adapter.sendMessage(incoming.channelId, { text: unreadableGroupContext, telegramDispatch: {} })
      return
    }
    groupScope = { sensitivity: groupInput.ceiling.clearance,
      compartments: groupInput.ceiling.compartments ?? [], projectIds: groupInput.ceiling.projectIds ?? [] }
  }

  // Admission must precede brain-intake media side effects, including the hosted audio
  // lane. Use the common interpreter so native conversational choices retain
  // precedence over labels that happen to look like workflow commands.
  const abortController = new AbortController()
  // Voice notes are not recording/brain intake. Their answer text does not
  // exist until transcription below; let the pipeline admit those once then.
  const admission = incoming.mediaType === 'voice' ? undefined : await admitChannelMessage({
    ...params,
    assistant: { ...assistant, ownerUserId: ownerId },
    userId: channelUserId,
    channelType: 'telegram',
    channelId: incoming.channelId,
    incomingMessage: incoming,
    questionIntegrationId: params.integrationId,
    messageText: incoming.text ?? '',
    userContentBlocks: [],
    isGroupChat: incoming.isGroupChat,
    modelAlias: assistant.defaultModelAlias,
    abortController,
    hooks: {
      sendResponse: async (text) => { await adapter.sendMessage(incoming.channelId, { text }) },
      sendError: async () => {},
      onConfirmationRequired: async () => {},
    },
  })
  if (admission?.kind === 'handled' || abortController.signal.aborted) return
  if (params.recordingIntake && !recording && !conversationContext) {
    await params.recordingIntake()
    return
  }

  // Over-limit inbound media: a file above Telegram's 20MB bot download cap
  // (TELEGRAM_BOT_DOWNLOAD_LIMIT_BYTES) cannot be pulled via getFile, so a long
  // recording sent here would otherwise fail silently. Tell the user to use the
  // web app instead of dropping the message. Duration-aware transcription of
  // large recordings lives on the web upload path (recording-to-brain Phase 2).
  // See docs/architecture/media/transcription.md Phase 1.
  if (incoming.mediaSizeBytes && incoming.mediaSizeBytes > TELEGRAM_BOT_DOWNLOAD_LIMIT_BYTES) {
    const mb = Math.round(incoming.mediaSizeBytes / (1024 * 1024))
    const limitMb = Math.floor(TELEGRAM_BOT_DOWNLOAD_LIMIT_BYTES / (1024 * 1024))
    await adapter.sendMessage(incoming.channelId, {
      text: `This file is about ${mb} MB, over the ${limitMb} MB limit I can pull through Telegram, so I can't read the copy you sent here. To bring in a file this large, upload it in the web app at ${params.uploadUrl} and I'll process the whole thing.`,
    }).catch((err) => {
      console.error('[telegram-byo] over-limit media notice failed:', err)
    })
    return
  }

  // The album equivalent. A merged album clears `mediaSizeBytes` (its members
  // have individual sizes), so the guard above cannot see an oversized member.
  // Drop only the over-limit members, keep the rest of the album, and SAY which
  // ones were skipped — an album that quietly loses its biggest file is the
  // same unreportable shape as a file that never arrived.
  if (incoming.files?.length) {
    const overLimit = incoming.files.filter(
      (f) => f.sizeBytes !== undefined && f.sizeBytes > TELEGRAM_BOT_DOWNLOAD_LIMIT_BYTES,
    )
    if (overLimit.length > 0) {
      incoming.files = incoming.files.filter((f) => !overLimit.includes(f))
      const limitMb = Math.floor(TELEGRAM_BOT_DOWNLOAD_LIMIT_BYTES / (1024 * 1024))
      const names = overLimit.map((f) => f.name).join(', ')
      const plural = overLimit.length > 1
      await adapter.sendMessage(incoming.channelId, {
        text: `${names} ${plural ? 'are' : 'is'} over the ${limitMb} MB limit I can pull through Telegram, so I skipped ${plural ? 'them' : 'it'}. Upload ${plural ? 'them' : 'it'} in the web app at ${params.uploadUrl} and I'll process the whole thing.`,
      }).catch((err) => {
        console.error('[telegram-byo] album over-limit notice failed:', err)
      })
    }
  }

  const intakeAttachments = async () => {
    if (recording || conversationContext) return
    // ── Channel-media intake (large-content-artifacts §Phase 0.3) ──
    // Route documents/video through universal intake. In OSS, where the hosted
    // billing-aware inline hook is absent, audio falls through here as well and
    // is queued for the open recording worker.
    // Finish intake and its receipt before continuing the conversational turn.
    const handleUniversalResult = async (
      result: Awaited<ReturnType<NonNullable<TelegramByoRouteOptions['ingestChannelMediaRef']>>>,
    ) => {
      if (result?.status === 'pending_confirmation') {
        await adapter.sendMessage(incoming.channelId, { text: result.message })
        return
      }
      if (result?.status === 'ingested' && result.kind === 'document') {
        await adapter.sendMessage(incoming.channelId, { text: buildDocumentFiledReply(result.fileName) })
        return
      }
      if (result?.status === 'rejected' && result.reason === 'doc_too_large') {
        await adapter.sendMessage(incoming.channelId, {
          text: buildOversizeDocReply(params.uploadUrl, result.limitMb ?? 25, result.sizeMb ?? 0),
        })
      }
    }

    /**
     * One reply for a whole album. Pre-flight confirmations and oversize
     * handoffs still go out per member (each names its own numbers, and a
     * confirmation is a question that cannot be merged), but the filed/failed
     * tally collapses into a single message.
     */
    const replyForAlbum = async (
      results: Array<Awaited<ReturnType<NonNullable<TelegramByoRouteOptions['ingestChannelMediaRef']>>>>,
    ) => {
      const summary = summarizeAlbumIntake(results)
      for (const message of summary.confirmations) {
        await adapter.sendMessage(incoming.channelId, { text: message })
      }
      for (const item of summary.oversize) {
        await adapter.sendMessage(incoming.channelId, {
          text: buildOversizeDocReply(params.uploadUrl, item.limitMb, item.sizeMb),
        })
      }
      if (summary.filed > 0 || summary.failed > 0) {
        await adapter.sendMessage(incoming.channelId, {
          text: buildAlbumFiledReply(summary.filed, summary.filedNames, summary.failed),
        })
      }
    }

    if (
      !externalGuest &&
      incoming.mediaUrl &&
      shouldUseUniversalTelegramIntake(incoming.mediaType, Boolean(params.recordingIngest)) &&
      params.ingestChannelMediaRef &&
      assistant.workspaceId
    ) {
      const ingest = params.ingestChannelMediaRef
      const workspaceId = assistant.workspaceId
      const singleIngest = adapter
        .resolveFileUrl(incoming.mediaUrl)
        .then((url) =>
          ingest({
            source: { url },
            ...(incoming.mediaMime ? { mime: incoming.mediaMime } : {}),
            fileName: incoming.mediaName ?? null,
            sizeBytes: incoming.mediaSizeBytes ?? null,
            sender: { id: channelUserId, name: null },
            conversationId: incoming.channelId,
            workspaceId,
            assistantId: assistant.id,
            actingUserId: ownerId,
            ...(groupScope ? { scope: groupScope } : {}),
          }),
        )
        .then(handleUniversalResult)

      // Keep the durable claim around both the file write and receipt send.
      await singleIngest
    }

    // Albums use `incoming.files` rather than the single-media fields. Persist
    // every document/video there as well as supplying it to the immediate turn.
    // Results are folded into ONE reply (`summarizeAlbumIntake`) rather than one
    // per file, and a member that throws is counted as `failed` rather than
    // vanishing — a partially-filed album must never read as a whole one.
    if (
      !externalGuest
      && incoming.files?.length
      && params.ingestChannelMediaRef
      && assistant.workspaceId
    ) {
      const ingest = params.ingestChannelMediaRef
      const workspaceId = assistant.workspaceId
      const ingestable = incoming.files.filter(
        (f) => classifyMedia(f.mimeType, f.name) !== 'unsupported',
      )
      const albumIngest = Promise.all(
        ingestable.map((file) =>
          adapter.resolveFileUrl(file.url)
            .then((url) => ingest({
              source: { url },
              mime: file.mimeType,
              fileName: file.name,
              sizeBytes: file.sizeBytes ?? null,
              sender: { id: channelUserId, name: null },
              conversationId: incoming.channelId,
              workspaceId,
              assistantId: assistant.id,
              actingUserId: ownerId,
              ...(groupScope ? { scope: groupScope } : {}),
            }))
            .catch((err) => {
              console.error('[telegram-byo] album media→brain ingest failed:', err)
              return null
            }),
        ),
      ).then((results) => replyForAlbum(results))

      // Complete the aggregate receipt before completing the durable claim.
      await albumIngest
    }

  }
  const attachmentUpdate = incoming.raw as { media_group_id?: string } | undefined
  const operationKey = attachmentUpdate?.media_group_id
    ? `album:${attachmentUpdate.media_group_id}` : incoming.messageId ? `message:${incoming.messageId}` : null
  if (!recording && !conversationContext && params.groupRoom && incoming.isGroupChat && assistant.workspaceId && operationKey && params.ingestChannelMediaRef
      && (incoming.mediaType === 'document' || incoming.files?.some(f => classifyMedia(f.mimeType, f.name) === 'document'))) {
    await runChannelMediaReceipt({ workspaceId: assistant.workspaceId, channelType: 'telegram',
      conversationId: incoming.channelId, operationKey }, intakeAttachments, params.mediaReceiptStore)
  } else {
    await intakeAttachments()
  }

  // ── Capture-only: media arrived in a group without addressing the bot ──
  // The files are filed above; no turn runs and no conversational answer is
  // produced. Returning here is what keeps an unaddressed drop from waking the
  // model for every file shared between humans in a group.
  // See docs/architecture/channels/adapter-pattern.md → "Unaddressed group media".
  if (incoming.captureOnly) {
    // D4: in a converged room an un-addressed message is a room post.
    if (incoming.isGroupChat && incoming.text) {
      await postPassiveChannelMessage({
        assistant: { id: assistant.id, name: assistant.name, workspaceId: assistant.workspaceId },
        channelType: 'telegram',
        channelIntegrationId: params.integrationId,
        isGroupChat: true,
        sessionChannelId: incoming.channelId,
        senderUserId: channelUserId,
        senderName: incoming.senderDisplay ?? null,
        text: incoming.text,
        channelMessageId: incoming.messageId ?? null,
      }).catch((err: unknown) => console.error('[telegram-byo] room post failed:', err))
    }
    // If the intake seam is unwired there was nothing to file, and returning
    // silently would recreate the exact drop this flag exists to end. Say so
    // rather than letting an unconfigured deployment look like a working one.
    if (incoming.mediaType && (!params.ingestChannelMediaRef || !assistant.workspaceId)) {
      console.warn(
        `[telegram-byo] capture-only media in chat ${incoming.channelId} was not filed: ${
          !params.ingestChannelMediaRef ? 'ingestChannelMediaRef is unwired' : 'assistant has no workspaceId'
        }`,
      )
    }
    return
  }

  // Voice preflight — mirror the official telegram route. Transcribe the
  // voice note via Gemini and rewrite `incoming.text` so the rest of the
  // pipeline (pattern extractor, classifier, persistence, query loop)
  // treats it as plain text. Mutates the input by design — same pattern
  // as packages/api/src/routes/telegram.ts. See
  // docs/architecture/media/transcription.md.
  let voiceTranscriptionUsage:
    | { usage: TokenUsage | null; model: string; audioSeconds?: number }
    | null = null
  // Why the transcript is missing, when we know. A voice note that produces
  // nothing must still reach the model AS a voice note: this route attaches no
  // audio content block for `voice` (the transcript is authoritative) and
  // `shouldUseUniversalTelegramIntake` never routes it to brain ingest, so a
  // silent failure hands the model an empty turn and it answers "I don't see a
  // recording attachment". See docs/architecture/media/transcription.md.
  let transcribeFailure: string | undefined
  let transcript: string | undefined
  if (
    incoming.mediaType === 'voice' &&
    incoming.mediaUrl
  ) {
    // Kill switch short-circuits the download — pulling bytes we will throw
    // away is the one thing the rollback is meant to stop. The turn still says
    // what happened.
    if (!params.voiceTranscription?.enabled) {
      transcribeFailure = TRANSCRIPTION_DISABLED_REASON
    } else {
      // The download is its OWN try, separate from the transcribe below, so a
      // Telegram-side failure can never be described in the transcriber's
      // vocabulary. One shared catch is what shipped `504 Gateway Timeout` to a
      // user as "transcription timed out" on 2026-08-17. See
      // docs/architecture/media/transcription.md → "The download leg".
      let voice: { buffer: Buffer; mime: string } | undefined
      try {
        voice = await (params.mediaDownloads?.get(incoming.mediaUrl) ?? adapter.downloadVoice(incoming.mediaUrl))
      } catch (err) {
        console.error('[telegram-byo] voice download failed:', {
          kind: 'media_download_failed', telegramErrorCode: err instanceof TelegramApiError && typeof err.errorCode === 'number' ? err.errorCode : undefined,
        })
        transcribeFailure = describeTelegramDownloadFailure(err)
      }
      if (voice) try {
        const { buffer, mime } = voice
        const result = await transcribeFirstAudio(
          [
            {
              buffer,
              mime,
              index: 0,
              // Telegram puts `voice.duration` on the webhook payload, so this
              // is the one transcription path that can price itself per audio
              // hour. Absent (older payloads) stays absent, not 0.
              ...(incoming.mediaDurationSec !== undefined
                ? { durationSeconds: incoming.mediaDurationSec }
                : {}),
            },
          ],
          {
            enabled: true,
            apiKey: params.voiceTranscription.apiKey,
            ...(params.voiceTranscription.backend
              ? { backend: params.voiceTranscription.backend }
              : {}),
            model: params.voiceTranscription.model,
            onFailure: (reason) => { transcribeFailure = reason },
          },
        )
        if (result) {
          // The call happened, so attribute its usage even when the transcript
          // came back empty.
          voiceTranscriptionUsage = {
            usage: result.usage,
            model: result.model,
            ...(result.audioSeconds !== undefined ? { audioSeconds: result.audioSeconds } : {}),
          }
        }
        if (result?.text.trim()) {
          transcript = result.text
        } else if (result) {
          // The transcriber is instructed to emit an empty string for silent or
          // unintelligible audio, so this is an answer, not an error.
          transcribeFailure = 'the audio was silent or unintelligible'
        }
      } catch (err) {
        // `transcribeFirstAudio` reports through `onFailure` and does not
        // throw, so reaching this is a defect in the transcription path itself
        // — described in ITS vocabulary, never Telegram's.
        console.error('[telegram-byo] voice transcription threw:', err)
        transcribeFailure = describeTranscriptionFailure(err)
      }
    }
    incoming.text = composeVoiceTurnText(transcript, transcribeFailure, incoming.text)
  }

  // Non-voice media preflight. Two shapes supported:
  //   1. `incoming.files[]` — N media files (Telegram media groups merged
  //      across webhooks at the route layer; see `mediaGroupBuffers` in
  //      `telegramByoRoutes`). Downloads run in parallel via Promise.all.
  //   2. `incoming.mediaUrl` — a single photo/document/video.
  // Voice is handled above and intentionally skipped — the transcript is
  // authoritative, the raw audio is not attached.
  // See docs/architecture/engine/file-handling.md.
  let mediaContentBlocks: ContentBlock[] = []
  let attachmentContext = ''
  // Save-on-request seam: cache an inbound image into file_cache FIRST so
  // buildFileContentBlocks stamps the `<attached_file id>` tag — that id is
  // what `saveFileToBrain` promotes when the user asks to keep the photo.
  // Session key mirrors this route's processChannelMessage call (userId =
  // channelUserId). Null (non-image / no store / failure) keeps the
  // block-only turn. See docs/architecture/engine/file-handling.md.
  const cacheImage = (file: { buffer: Buffer; mime: string; fileName: string }) =>
    params.fileStore && !externalGuest && !recording && !conversationContext
      ? cacheInboundImage({
          fileStore: params.fileStore,
          channelType: 'telegram',
          channelId: incoming.channelId,
          isGroupChat: incoming.isGroupChat,
          userId: channelUserId,
          assistant,
          file,
        })
      : Promise.resolve(null)
  if (incoming.files && incoming.files.length > 0) {
    try {
      const downloads = await Promise.all(
        incoming.files.map((f) =>
          params.mediaDownloads?.get(f.url) ?? adapter.downloadMedia(f.url, { mimeHint: f.mimeType }),
        ),
      )
      const cacheIds = await Promise.all(
        downloads.map((dl, i) =>
          cacheImage({
            buffer: dl.buffer,
            mime: dl.mime,
            fileName: incoming.files![i].name || dl.name,
          }),
        ),
      )
      const built = await buildFileContentBlocks(
        downloads.map((dl, i) => ({
          buffer: dl.buffer,
          mimeType: dl.mime,
          fileName: incoming.files![i].name || dl.name,
          ...(cacheIds[i] ? { id: cacheIds[i]! } : {}),
        })),
      )
      mediaContentBlocks = built.contentBlocks
      attachmentContext = built.attachmentContext
    } catch (err) {
      console.error('[telegram-byo] media-group download/parse failed:', {
        kind: 'media_download_or_parse_failed', telegramErrorCode: err instanceof TelegramApiError && typeof err.errorCode === 'number' ? err.errorCode : undefined,
      })
    }
  } else if (
    incoming.mediaUrl &&
    incoming.mediaType &&
    incoming.mediaType !== 'voice'
  ) {
    try {
      const dl = await (params.mediaDownloads?.get(incoming.mediaUrl) ?? adapter.downloadMedia(incoming.mediaUrl, {
        mimeHint: incoming.mediaMime,
      }))
      const fileName = incoming.mediaName ?? dl.name
      const cacheId = await cacheImage({ buffer: dl.buffer, mime: dl.mime, fileName })
      const built = await buildFileContentBlocks([
        { buffer: dl.buffer, mimeType: dl.mime, fileName, ...(cacheId ? { id: cacheId } : {}) },
      ])
      mediaContentBlocks = built.contentBlocks
      attachmentContext = built.attachmentContext
    } catch (err) {
      console.error('[telegram-byo] media download/parse failed:', {
        kind: 'media_download_or_parse_failed', telegramErrorCode: err instanceof TelegramApiError && typeof err.errorCode === 'number' ? err.errorCode : undefined,
      })
    }
  }

  // Telegram-specific: tool status timeline (edit-in-place status message)
  type ToolEntry = { id: string; name: string; description?: string; done: boolean }
  const toolTimeline: ToolEntry[] = []
  let statusMessageId: string | null = null
  let statusClosed = false
  let statusUpdates = Promise.resolve()
  let lastStatusUpdate = 0
  const STATUS_THROTTLE_MS = 1500
  const MAX_TIMELINE_LINES = 5

  function formatToolTimeline(headline: ToolEntry | undefined): string | undefined {
    const history = toolTimeline.filter(tool => tool.done && tool !== headline)
    if (history.length === 0) return undefined
    const lines = history.slice(-MAX_TIMELINE_LINES).map(tool => `✓ ${tool.description ?? humanizeToolName(tool.name)}`)
    const hidden = history.length - lines.length
    if (hidden > 0) lines.unshift(`(+${hidden} earlier step${hidden === 1 ? '' : 's'})`)
    return ['Watch more', ...lines].join('\n')
  }

  function queueStatus(update: () => Promise<void>): Promise<void> {
    if (statusClosed) return Promise.resolve()
    const pending = statusUpdates.then(async () => {
      if (!statusClosed) await update()
    })
    // A failed status update must not strand cleanup or later updates.
    statusUpdates = pending.catch(() => {})
    return pending
  }

  function discardStatus(): void {
    const messageId = statusMessageId
    statusMessageId = null
    if (!messageId) return
    // Telegram requests can stall. Progress deletion must never hold the
    // terminal reply, Stop acknowledgement or lease release behind them.
    void (async () => {
      try { await adapter.deleteMessage?.(incoming.channelId, messageId) }
      catch { /* Progress deletion is best effort. */ }
    })()
  }

  async function cleanupStatus(): Promise<void> {
    if (statusClosed) return
    statusClosed = true
    discardStatus()
    // Keep ownership of an in-flight send without making terminal delivery
    // wait for it. Queued and later updates cannot create another card.
    void statusUpdates.then(discardStatus)
  }

  async function updateToolStatus(dispatch: (write: (telegramDispatch?: TelegramDispatchScope) => Promise<void>) => Promise<void>): Promise<void> {
    await queueStatus(async () => {
      if (Date.now() - lastStatusUpdate < STATUS_THROTTLE_MS) return
      const headline = toolTimeline.filter(tool => !tool.done).at(-1) ?? toolTimeline.at(-1)
      const response = {
        ephemeral: true,
        text: headline ? `${headline.done ? '✓' : '⏳'} ${humanizeToolName(headline.name)}` : 'Thinking...',
        collapsibleDetails: formatToolTimeline(headline),
      }
      await dispatch(async (telegramDispatch) => {
        if (statusClosed) return
        lastStatusUpdate = Date.now()
        const guarded = { ...response, telegramDispatch: replyDispatch(telegramDispatch) }
        try {
          if (statusMessageId) {
            await adapter.editMessage(incoming.channelId, statusMessageId, guarded)
          } else {
            statusMessageId = await adapter.sendMessage(incoming.channelId, guarded)
          }
        } catch {
          // Edit/send failed — non-critical
        }
      })
    })
  }

  const combinedText = attachmentContext + incoming.text
  const userContentBlocks: ContentBlock[] = [...mediaContentBlocks]
  if (combinedText.trim().length > 0) {
    userContentBlocks.push({ type: 'text', text: combinedText })
  } else if (userContentBlocks.length === 0) {
    userContentBlocks.push({ type: 'text', text: '' })
  }

  // Telegram @handle from the inbound update → X-UseBrian-Actor-Id (absent for
  // users with no @username). Same raw access as the allowlist check above.
  const sender = incoming.raw as { from?: { username?: string }; sender_chat?: unknown; chat?: { type?: string } }
  const byoUsername = sender.sender_chat || sender.chat?.type === 'channel' ? undefined : sender.from?.username
  const providerVisibleContext = recording || conversationContext ? null : await telegramDiscussionContext(params.discussionStore, params.integrationId, incoming.channelId)
  const rawReply = incoming.raw as DiscussionMessage
  // The generic quote resolver treats bot-authored quotes as assistant replies.
  // An automatic forward is neither a human comment nor our assistant answer;
  // supply it only through the source-labelled provider context, once per turn.
  const replyRaw = (providerVisibleContext || recording) && rawReply.reply_to_message?.is_automatic_forward
    ? { ...rawReply, reply_to_message: undefined } : incoming.raw
  const linkedAccountStore = params.linkedAccountStore
  const linkedIdentity = params.linkedIdentity
  const speakerAddress = incoming.userId
  // Retain the exact account link that identified the speaker at intake.
  const readOriginalLink = linkedAccountStore && linkedIdentity && isIdentified ? async () => {
    const current = await linkedAccountStore.findByProvider('telegram', speakerAddress)
    return current?.id === linkedIdentity.id && current.userId === channelUserId
      && current.assistantId === linkedIdentity.assistantId && current.linkedAtGeneration === linkedIdentity.linkedAtGeneration
      && current.linkedAt?.getTime() === linkedIdentity.linkedAt?.getTime() ? current : null
  } : undefined
  const speakerLinkCurrent = readOriginalLink
    ? async () => {
      const current = await readOriginalLink()
      return telegramLinkBindsHere(current, assistant.id, ownerId, assistant.workspaceId, async (userId, workspaceId) => {
        const role = await getWorkspaceRoleSystem(userId, workspaceId)
        // The fallback workspace membership check awaited after the link read.
        return role && await readOriginalLink() ? role : null
      })
    } : undefined
  const directRecipientCurrent = !incoming.isGroupChat && speakerAddress === incoming.channelId ? speakerLinkCurrent : undefined
  // The captured bot and linked account can be revoked independently of
  // the admitted chat. Never select a replacement route on a physical write.
  const replyDispatch = (scope?: TelegramDispatchScope, terminal = false): TelegramDispatchScope => {
    let admittedAttempt = false
    const verify = async (retry: boolean) => {
      try {
        const check = retry ? scope?.assertRetryCurrent ?? scope?.assertCurrent : scope?.assertCurrent
        await check?.()
        if (params.providerIdentity && !await telegramInputConnectionCurrent(params)
          || readOriginalLink && !await readOriginalLink()) throw new AuthorityChangedError(false)
        admittedAttempt = true
      } catch (error) {
        if (terminal && !admittedAttempt) throw new ChannelReplyWithheldError(error)
        throw error
      }
    }
    return { assertCurrent: () => verify(false), assertRetryCurrent: () => verify(true) }
  }
  await processChannelMessage({
    admittedAnswerContext: admission,
    interactionScope: params.interactionScope,
    incomingMessage: incoming,
    questionIntegrationId: params.integrationId,
    workflowCallback: params.workflowCallback,
    conversationalAnswer: params.conversationalAnswer,
    questionStore: params.questionStore,
    backgroundModel: params.backgroundModel,
    decisionRuntime: params.decisionRuntime,
    userId: channelUserId,
    ownerId,
    assistant: { ...assistant, ownerUserId: ownerId },
    isIdentified,
    senderLinkedIdentity,
    externalGuest,
    externalGuestConnectorTools,
    channelType: 'telegram',
    channelId: incoming.channelId,
    channelIntegrationId: params.integrationId,
    channelIntegrationStore: params.integrationStore,
    telegramProviderIdentity: params.providerIdentity,
    credentialCurrent: !conversationContext && recording?.policy.destination === 'personal' && groupInput?.classification
      ? async () => {
        if (!params.providerIdentity || !await telegramInputRouteCurrent(params)) return false
        const live = await findAssistantById(assistant.id)
        if (!live || live.workspaceId !== assistant.workspaceId) return false
        const access = await resolveLiveAccessCeilingSystem({ userId: channelUserId, assistant: live,
          workspaceId: live.workspaceId, memberMode: 'assistant', ignoreSessionBinding: true })
        return mayReadGroupContext(access, groupInput.ceiling)
      } : undefined,
    initialChatArchiveRecipientCurrent: directRecipientCurrent,
    telegramHistoryRecipientCurrent: directRecipientCurrent,
    groupSpeakerLinkCurrent: incoming.isGroupChat ? speakerLinkCurrent : undefined,
    actorChannelId: byoUsername ? `@${byoUsername}` : null,
    messageText: combinedText,
    userContentBlocks,
    // Rebuilt once per invocation, not stored as a human message or consumed by
    // an injection marker. Retries and compacted sessions retain the context.
    providerVisibleContext,
    // Raw paste (pre-attachment-context) for the large-paste intercept.
    rawUserText: incoming.text ?? '',
    isGroupChat: incoming.isGroupChat,
    replyToMessageId: incoming.replyToMessageId ?? null,
    replyRaw,
    incomingChannelMessageId: incoming.messageId ?? null,
    recording: conversationContext ? undefined : recording ?? undefined,
    conversationContext: conversationContext ?? undefined,
    archiveIncoming: recording || conversationContext ? undefined : incoming,
    archiveInboundAlreadyPersisted: params.archiveInboundAlreadyPersisted,
    archiveConnectorInstanceId: params.archiveConnectorInstanceId,
    modelAlias: assistant.defaultModelAlias,
    adaptiveResearchEnabled: true,
    abortController,
    provider: params.provider,
    configuredProviders: params.configuredProviders,
    resolveWorkspaceCustomLlm: params.resolveWorkspaceCustomLlm,
    createTurnConnectorAudit: params.createTurnConnectorAudit,
    publishSessionEvent: params.publishSessionEvent,
    systemPrompt: params.systemPrompt,
    tools: params.tools,
    memoryStore: params.memoryStore,
    usageStore: params.usageStore,
    checkCreditBudget: params.checkCreditBudget,
    analytics: params.analytics,
    connectorStore: params.connectorStore,
    mcpSettingsStore: params.mcpSettingsStore,
    assistantConnectorStore: params.assistantConnectorStore,
    connectorGrantStore: params.connectorGrantStore,
    connectorInstanceStore: params.connectorInstanceStore,
    workspaceToolPolicyStore: params.workspaceToolPolicyStore,
    knowledgeStore: params.knowledgeStore,
    knowledgeCaptureRuleStore: params.knowledgeCaptureRuleStore,
    gdriveFilesStore: params.gdriveFilesStore,
    workspaceFilesStore: params.workspaceFilesStore,
    filesApi: params.filesApi,
    readCachedFile: params.fileStore ? (id, ctx) => params.fileStore!.get(id, ctx) : undefined,
    artifactPromoter: params.artifactPromoter ?? null,
    skillStore: params.skillStore,
    workflowStore: params.workflowStore,
    workspaceSkillStore: params.workspaceSkillStore,
    workspaceSkillEnablementStore: params.workspaceSkillEnablementStore,
    workspaceSkillFilesStore: params.workspaceSkillFilesStore,
    workerManager: params.workerManager,
    episodicStore: params.episodicStore,
    sessionStateStore: params.sessionStateStore,
    crmEmailDraftStore: params.crmEmailDraftStore,
    capabilityStore: params.capabilityStore,
    voiceTranscriptionUsage,
    hooks: {
      async onProcessingStart() {
        await adapter.sendTypingIndicator(incoming.channelId)
      },
      async onStatus(message, telegramDispatch) {
        await queueStatus(async () => {
          if (!statusMessageId) statusMessageId = telegramDispatch
            ? await adapter.sendMessage(incoming.channelId, { text: message, ephemeral: true, telegramDispatch: replyDispatch(telegramDispatch) })
            : await adapter.sendStatus(incoming.channelId, message, { telegramDispatch: replyDispatch() })
        })
      },
      onCleanup: cleanupStatus,
      async onToolProgress(event, dispatch) {
        if (event.type === 'tool_start') {
          toolTimeline.push({ id: event.id, name: event.name, done: false })
        } else if (event.type === 'tool_input') {
          const desc = describeToolInput(event.name, event.input)
          if (!desc) return
          const entry = toolTimeline.find((t) => t.id === event.id)
          if (entry) entry.description = desc
        } else {
          for (const block of event.results) {
            if (block.type === 'tool_result') {
              const entry = toolTimeline.find((t) => t.id === block.toolUseId)
              if (entry) entry.done = true
            }
          }
        }
        await updateToolStatus(dispatch)
      },
      async onGoalAccepted(message, _goalId, telegramDispatch) {
        await adapter.sendMessage(incoming.channelId, { text: message, telegramDispatch: replyDispatch(telegramDispatch) })
      },
      async onConfirmationRequired(req, _resolver, telegramDispatch) {
        const response = confirmationMessage(req, { compactDetails: true })
        await adapter.sendMessage(incoming.channelId, { ...response, telegramDispatch: replyDispatch(telegramDispatch) })
      },
      async sendResponse(text, documents, _question, actions, telegramDispatch) {
        await cleanupStatus()
        // Strip zero-width spaces (U+200B, U+FEFF) that some models emit as "empty" responses
        const cleaned = text.replace(/[\u200B\uFEFF]/g, '').trim()
        if (cleaned || documents?.length || actions?.length) {
          // Documents must ride this send \u2014 the adapter uploads them after
          // the text, and handles a documents-only message. A hook that
          // ignores the parameter turns sendFile's success into a lie: the
          // pipeline resolved the bytes, nothing errors, the file vanishes.
          const channelMessageId = await adapter.sendMessage(incoming.channelId, {
            text: cleaned ? text : '',
            format: 'markdown',
            documents,
            actions,
            telegramDispatch: replyDispatch(telegramDispatch, true),
          })
          return { channelMessageId }
        } else {
          // Loud-fail after query-loop's empty-response retries exhausted.
          // See telegram.ts comment + docs/architecture/engine/query-loop.md.
          await adapter.sendMessage(incoming.channelId, {
            text: "I couldn't generate a reply — please rephrase or try again.",
            telegramDispatch: replyDispatch(telegramDispatch, true),
          })
        }
      },
      async onDowngraded(resetsAt) {
        const resetNote = resetsAt
          ? ` Resets ${new Date(resetsAt).toLocaleString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true, weekday: 'short' })}.`
          : ''
        const noticeId = await adapter.sendMessage(incoming.channelId, {
          text: `Running on the standard model: usage limit reached.${resetNote} Buy extra usage or upgrade in workspace settings for full speed.`,
        })
        if (noticeId) {
          await adapter.pinMessage?.(incoming.channelId, noticeId, { silent: true })
        }
        return noticeId || null
      },
      async onBudgetOk(pinMessageId) {
        if (pinMessageId) {
          await adapter.unpinMessage?.(incoming.channelId, pinMessageId)
        }
      },
      async sendError(err, telegramDispatch) {
        await cleanupStatus()
        if (telegramDispatch) {
          if (isTelegramThreadNotFoundError(err)) return
          const text = isAuthorityChangedError(err) || isDeliveryAudienceUnverifiedError(err)
            ? telegramIncomingFailureText(incoming.channelId, err)
            : err instanceof PreActionConversationHistoryUnavailableError
              ? TELEGRAM_HISTORY_UNAVAILABLE_NOTICE : CHANNEL_INCOMPLETE_TURN_NOTICE
          await adapter.sendMessage(incoming.channelId, {text, telegramDispatch}).catch(error => {
            if (!isTelegramThreadNotFoundError(error)) throw error
          })
          return
        }
        // Preserve Telegram's audience guidance and share the remaining
        // channel error copy with the other messaging adapters.
        await adapter.sendMessage(incoming.channelId, {
          text: isDeliveryAudienceUnverifiedError(err)
            ? telegramIncomingFailureText(incoming.channelId, err)
            : channelUserErrorText(err),
          telegramDispatch: {},
        })
      },
    },
  })
}

const TELEGRAM_HISTORY_UNAVAILABLE_NOTICE =
  'I couldn’t load this conversation’s history. I stopped before taking any action on your request.'

const TELEGRAM_RETRY_NOTICE =
  'Sorry, something went wrong while handling that message. Please send it again.'
const TELEGRAM_GROUP_NOT_APPROVED_NOTICE =
  'Telegram is connected, but this group is not approved for workspace replies. Ask a workspace owner or admin to approve it in Studio > Channels > Group reply access.'

const TELEGRAM_GROUP_NEEDS_MORE_ACCESS_NOTICE =
  'This reply needs context that this group is not approved to receive. Message the bot directly, or ask a workspace owner or admin to review this group in Studio > Channels > Group reply access.'

/**
 * Keep authority refusals actionable without exposing workspace content.
 * Each text names only the fix, never the Team, Project or clearance involved.
 */
export function telegramIncomingFailureText(channelId: string, err: unknown): string {
  const chatId = channelId.split(':topic:', 1)[0] ?? channelId
  if (chatId.startsWith('-') && isDeliveryAudienceUnverifiedError(err)) {
    const failure = deliveryAudienceFailureKind(err)
    if (failure === 'restriction') return TELEGRAM_GROUP_NEEDS_MORE_ACCESS_NOTICE
    if (failure === 'unbound') return TELEGRAM_GROUP_NOT_APPROVED_NOTICE
    return channelUserErrorText(err)
  }
  if (isAuthorityChangedError(err) || isDeliveryAudienceUnverifiedError(err)) return channelUserErrorText(err)
  return TELEGRAM_RETRY_NOTICE
}

// ── Seen-chat observation ──────────────────────────────────────

/**
 * Persist an observed chat/topic into `channel_integrations.config.seenChats`.
 * Writes are throttled to reduce DB churn on busy chats — we only write when
 * new information is actually added (new chat, new topic, or a name we didn't
 * have before) or when the `lastSeenAt` stamp is older than an hour.
 *
 * Exported for unit tests.
 */
const SEEN_CHAT_STALE_MS = 60 * 60 * 1000 // 1h

/**
 * Approve a Telegram group for workspace replies because an owner or admin
 * added the bot to it. A chat that already has an approval is left exactly as
 * an admin configured it (Studio may have narrowed it); the new entry covers
 * every topic of the chat, General Team only, at the adder's clearance.
 */
export function withBotAddApproval(
  config: ChannelIntegrationConfig,
  params: {
    chatId: string
    approvedByUserId: string
    clearance: DeliveryAudienceBinding['clearance']
    approvedAt: string
  },
): ChannelIntegrationConfig {
  const bindings = config.deliveryAudienceBindings ?? []
  if (bindings.some((binding) => binding.channelId === params.chatId)) return config
  return {
    ...config,
    deliveryAudienceBindings: [...bindings, {
      version: 1,
      channelId: params.chatId,
      audienceType: 'group',
      clearance: params.clearance,
      compartments: [],
      projectIds: [],
      recipientUserId: null,
      expiresAt: null,
      approvedByUserId: params.approvedByUserId,
      approvedAt: params.approvedAt,
    }],
  }
}

export async function persistSeenChat(
  store: ChannelIntegrationStore,
  integrationId: string,
  evt: ChatSeenEvent,
): Promise<void> {
  await store.mergeConfigSystem(integrationId, (current) => {
    const seen = current.seenChats ?? []
    const now = new Date().toISOString()

    const existingChat = seen.find((c) => c.chatId === evt.chatId)
    if (!existingChat) {
      const newChat: SeenChat = {
        chatId: evt.chatId,
        chatTitle: evt.chatTitle,
        isForum: evt.isForum,
        topics: evt.topicId != null
          ? [{ topicId: evt.topicId, name: evt.topicName, lastSeenAt: now }]
          : [],
        lastSeenAt: now,
      }
      return { ...current, seenChats: [...seen, newChat] }
    }

    // Decide whether this observation carries anything new.
    const chatStale = Date.now() - Date.parse(existingChat.lastSeenAt) > SEEN_CHAT_STALE_MS
    let dirty = chatStale
    let nextChat: SeenChat = { ...existingChat }

    if (evt.chatTitle && evt.chatTitle !== existingChat.chatTitle) {
      nextChat.chatTitle = evt.chatTitle
      dirty = true
    }
    if (evt.isForum && !existingChat.isForum) {
      nextChat.isForum = true
      dirty = true
    }

    if (evt.topicId != null) {
      const topics = existingChat.topics ?? []
      const existingTopic = topics.find((t) => t.topicId === evt.topicId)
      if (!existingTopic) {
        nextChat.topics = [
          ...topics,
          { topicId: evt.topicId, name: evt.topicName, lastSeenAt: now },
        ]
        dirty = true
      } else {
        const topicStale = Date.now() - Date.parse(existingTopic.lastSeenAt) > SEEN_CHAT_STALE_MS
        const nameImproved = evt.topicName != null && evt.topicName !== existingTopic.name
        if (topicStale || nameImproved) {
          nextChat.topics = topics.map((t) =>
            t.topicId === evt.topicId
              ? {
                  ...t,
                  name: nameImproved ? evt.topicName : t.name,
                  lastSeenAt: now,
                }
              : t,
          )
          dirty = true
        }
      }
    }

    if (!dirty) return current
    nextChat.lastSeenAt = now
    return {
      ...current,
      seenChats: seen.map((c) => (c.chatId === evt.chatId ? nextChat : c)),
    }
  })
}

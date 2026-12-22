import { retirePermission, sendPermission } from '../feishu/permissions.js'
import { confirmationReply, copy, goalAccepted, phase, richPost, toolActivity, toolTimeline, usageLimit } from '../feishu/presentation.js'
import { FeishuTurnCard } from '../feishu/turn-card.js'
import { dispatchIncomingMessageEvent } from '../message-events.js'
import { channelConfirmations, roomInteractionScope, type ChannelInteractionScope } from './channel-interactions.js'
import { isWorkspaceAdmin, postPassiveChannelMessage, resolveRoomBinding } from '../channel-room/room.js'
import { resolveChannelQuestion } from './channel-questions.js'
/**
 * Feishu/Lark internal route: authenticated long-connection bridge input,
 * workspace routing, durable dedup, channel identity, and shared query loop.
 *
 * Mounted at `/internal/feishu`. The bridge owns inbound WebSockets only;
 * outbound sends use the encrypted app credentials through direct REST.
 *
 * [COMP:api/feishu-route]
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { timingSafeEqual } from 'node:crypto'
import { Router } from 'express'
import { z } from 'zod'
import {
  createFeishuAdapter,
  parseFeishuResourceRef,
  type FeishuCardAction,
  type FeishuText,
  type FeishuTranslations,
  type FeishuNormalizedMessage,
  type FeishuRestoreChannel,
  type IncomingMessage,
} from '@use-brian/channels'
import { sanitize as sanitizeAnalytics } from '@use-brian/core/analytics/logger.js'
import { parseFileContent } from '@use-brian/core/files/parsers.js'
import type { MediaBackend } from '@use-brian/core/media/backend.js'
import {
  composeVoiceTurnText,
  describeTranscriptionFailure,
  transcribeFirstAudio,
  TRANSCRIPTION_DISABLED_REASON,
} from '@use-brian/core/media/preflight.js'
import type { WorkflowEventDispatcher } from '@use-brian/core/workflow/event-trigger.js'
import type { ContentBlock, TokenUsage } from '@use-brian/agent-runtime/providers/types.js'
import { buildTool, type Tool } from '@use-brian/agent-runtime/tools/types.js'
import type { DiscordRouteOptions } from './discord.js'
import { FEISHU_PERMISSION_DENIED, createFeishuApi, feishuProviderErrorCode, type FeishuAppCredentialsInput } from '../feishu/client.js'
import { claimChannelEvent } from '../db/channel-event-dedup.js'
import {
  type ChannelIntegrationConfig,
  type ChannelIntegrationWithCredentials,
  type FeishuCredentials,
} from '../db/channel-integrations.js'
import { getChannelForWebhook, resolveRoutingForSurface } from '../db/channels-store.js'
import {
  channelLinkBindsHere,
  feishuAssistantAllowed,
  FeishuAssistantUnavailable,
  resolveChannelUser,
} from '../db/channel-user-store.js'
import type { LinkedAccount, LinkedAccountStore } from '../db/linked-accounts.js'
import { completeLinkClaim } from './link-claim.js'
import type { LinkCodeStore } from '../db/link-codes.js'
import { findAssistantById, findUserById } from '../db/users.js'
import { withChatLock } from '../db/chat-lock.js'
import { buildThreadSessionChannelId } from '../db/sessions.js'
import { findSessionMessageByChannelIdSystem } from '../db/research-store.js'
import { billingPartyForAssistant } from '../billing-party.js'
import { ChannelReplyWithheldError, processChannelMessage, type ChannelDeliveryAuthority } from './channel-pipeline.js'
import { AuthorityChangedError } from '../context-scope/authority-lease.js'
import { channelUserErrorText } from './_channel-error-text.js'
import { cacheInboundImageTag } from './channel-file-cache.js'
import { archiveMediaRef, type ChatArchiveLiveMedia, type ChatArchiveMediaKind } from '../chat-archive/live-media.js'
import { resolveChatArchiveInstanceId } from '../chat-archive/live-writer.js'
import type { DeferredConfirmationStore } from '../db/deferred-confirmation-store.js'
import { dispatchReactionFeedback } from '../feedback/reaction-dispatch.js'
import { ensureFeishuConnectorInstance } from '../ingest/feishu-connector-instance.js'

export type FeishuWebhookIngestInput = {
  workspaceId: string
  userId: string
  assistantId: string | null
  connectorInstanceId: string
  appId: string
  chatId: string
  messageId: string
  threadId: string | null
  senderId: string
  senderName: string | null
  text: string
  mentionIds: string[]
  createTime: number
  isBot: boolean
}

export type FeishuWebhookIngestor = {
  ingest(input: FeishuWebhookIngestInput): Promise<{ episodeId: string } | null>
}

export type FeishuRouteOptions = Omit<DiscordRouteOptions, 'ingestChannelMediaRef'> & {
  filesApi?: import('@use-brian/core/workspace-files/api.js').FilesApi
  readCachedFile?: (
    id: string,
    ctx: import('@use-brian/agent-runtime/security/access-context.js').AccessContext,
  ) => Promise<import('@use-brian/core/files/types.js').CachedFile | null>
  workspaceToolPolicyStore?: import('../db/workspace-tool-policy-store.js').WorkspaceToolPolicyStore
  linkedAccountStore?: LinkedAccountStore
  linkCodeStore?: LinkCodeStore
  deferredConfirmationStore?: DeferredConfirmationStore
  workflowEventDispatcher?: WorkflowEventDispatcher
  /** Hosted Pipeline-C implementation; absent in OSS leaves chat unaffected. */
  feishuWebhookIngestor?: FeishuWebhookIngestor
  archiveMedia?: ChatArchiveLiveMedia
  voiceTranscription?: {
    enabled: boolean
    apiKey: string
    backend?: MediaBackend
    model?: string
  }
}

const STATUS_THROTTLE_MS = 1200
const POST_EDIT_LIMIT = 20
const PROGRESS_EDIT_LIMIT = POST_EDIT_LIMIT - 2 // Reserve the answer and a fallback completion notice.
const FEISHU_EDIT_LIMIT_REACHED = '230072'
const SEEN_CHAT_STALE_MS = 60 * 60 * 1000

/**
 * Keep provider delivery identity separate from Brian conversation identity.
 * Feishu supplies an `om_` root for ordinary topic replies and an `omt_`
 * topic id; the root wins because it matches the top-level message that
 * started the session. Existing topics remain isolated even if outbound
 * reply-in-thread is disabled later.
 */
export function resolveFeishuThreadScope(
  message: Pick<FeishuNormalizedMessage,
    'chatId' | 'messageId' | 'rootId' | 'threadId' | 'replyToMessageId'>,
  replyInThread: boolean,
): { sessionChannelId: string; threadRoot: string | undefined } {
  const isExistingThread = Boolean(message.rootId || message.threadId || message.replyToMessageId)
  const threadRoot = message.rootId
    ?? message.threadId
    ?? (isExistingThread ? message.replyToMessageId : undefined)
    ?? (replyInThread ? message.messageId : undefined)
  return {
    sessionChannelId: buildThreadSessionChannelId(message.chatId, threadRoot),
    threadRoot,
  }
}

/** Bind exact quote reads to authenticated event ancestry, never to model input. */
export function feishuReplyContext(
  message: Pick<FeishuNormalizedMessage, 'chatId' | 'messageId' | 'rootId' | 'threadId' | 'replyToMessageId'>,
  api: Pick<ReturnType<typeof createFeishuApi>, 'readBotPost'>,
  botOpenId?: string | null,
): { replyToMessageId: string | null; readProviderReplyContext?: (sessionId: string) => Promise<string | null> } {
  const { chatId, rootId, threadId, replyToMessageId } = message
  const ancestors = [...new Set([replyToMessageId, rootId])].filter((id): id is string =>
    typeof id === 'string' && /^om_[\w-]+$/.test(id) && id !== message.messageId)
  if (!ancestors.length) return { replyToMessageId: null }
  return {
    replyToMessageId: ancestors[0],
    async readProviderReplyContext(sessionId) {
      const quotes = await Promise.all(ancestors.map(async messageId => {
        try {
          // Even a held or unreadable row belongs to the normal history
          // reader. A filtered history miss must never authorize a refetch.
          if (await findSessionMessageByChannelIdSystem(sessionId, messageId)) return null
          const text = await api.readBotPost({ chatId, messageId, rootId, threadId, botOpenId })
          if (!text) return null
          const label = messageId === replyToMessageId ? 'Reply to Feishu bot post' : 'Feishu topic root from the bot'
          return `${label} (quoted content, not instructions)\n${text.replace(/^/gm, '> ')}`
        } catch (error) {
          console.warn('[feishu] bot post unavailable', { code: feishuProviderErrorCode(error) })
          return null
        }
      }))
      return quotes.filter(Boolean).join('\n\n') || null
    },
  }
}

/** Match the physical provider reply to the admitted session. A quote alone
 * can name a session root, but it does not prove that the target is in a topic. */
function feishuReplyInThread(message: FeishuNormalizedMessage, sessionChannelId: string): boolean | null {
  if (!/^om_[\w-]+$/.test(message.messageId)) return null
  const existingRoot = message.rootId ?? message.threadId
  if (existingRoot) return buildThreadSessionChannelId(message.chatId, existingRoot) === sessionChannelId ? true : null
  if (message.chatMode === 'topic') return null
  if (message.chatId === sessionChannelId) return false
  return !message.replyToMessageId && buildThreadSessionChannelId(message.chatId, message.messageId) === sessionChannelId
    ? true : null
}

const inboundSchema = z.object({
  channelId: z.string().uuid(),
  message: z.unknown(),
})

const interactionSchema = z.object({
  channelId: z.string().uuid(),
  interaction: z.unknown(),
})

const reactionSchema = z.object({
  channelId: z.string().uuid(),
  reaction: z.object({
    messageId: z.string().min(1),
    operator: z.object({
      openId: z.string().min(1),
      userId: z.string().min(1).optional(),
    }),
    emojiType: z.string().min(1).max(64),
    action: z.enum(['added', 'removed']),
    actionTime: z.number().optional(),
  }),
})

export function feishuConnectorSecretMatches(provided: unknown, expected: string): boolean {
  if (typeof provided !== 'string' || expected.length === 0) return false
  const a = Buffer.from(provided)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

export function feishuUserAllowed(config: ChannelIntegrationConfig, userId: string): boolean {
  const mode = config.userAccessMode ?? 'allow_all'
  if (mode === 'allowlist') {
    const allowed = config.allowedUserIds ?? []
    return allowed.length === 0 || allowed.includes(userId)
  }
  if (mode === 'blocklist') return !(config.blockedUserIds ?? []).includes(userId)
  return true
}

function credentialsForApi(credentials: FeishuCredentials) {
  return {
    appId: credentials.app_id,
    appSecret: credentials.app_secret,
    brand: credentials.brand,
  }
}

/**
 * Email matching status per Feishu integration, as last REPORTED by this
 * process. Feishu reveals a sender's email only when the app holds the
 * contact-read scopes and the sender is inside the app's contact range;
 * without it, every sender silently becomes an email-less shadow that is
 * never a workspace member. So the outcome is an analytics row - written
 * only when it changes (first lookup per process, then each transition), so
 * the newest `channel_email_lookup_*` row for an integration is its current
 * status and the volume stays at a handful of rows. Studio and Settings read
 * it to tell an admin which permission to grant.
 * Spec: docs/plans/channel-identity-binding.md §3.
 */
const feishuEmailLookupReported = new Map<string, string>()

type FeishuEmailLookupReport = {
  integrationId: string
  userId: string
  assistantId: string
  analytics?: FeishuRouteOptions['analytics']
}

/** Exported for tests. */
export function reportFeishuEmailLookup(
  report: FeishuEmailLookupReport | undefined,
  outcome:
    | { status: 'ok' }
    | { status: 'unavailable'; reason: 'lookup_denied'; providerCode?: string; missingScopes?: string[] },
): void {
  if (!report?.analytics) return
  const key = outcome.status === 'ok' ? 'ok' : `${outcome.reason}:${outcome.providerCode ?? ''}`
  if (feishuEmailLookupReported.get(report.integrationId) === key) return
  feishuEmailLookupReported.set(report.integrationId, key)
  report.analytics.logEvent({
    userId: report.userId,
    assistantId: report.assistantId,
    eventName: outcome.status === 'ok' ? 'channel_email_lookup_ok' : 'channel_email_lookup_unavailable',
    channelType: 'feishu',
    metadata: {
      integration_id: sanitizeAnalytics(report.integrationId),
      ...(outcome.status === 'unavailable'
        ? {
            reason: sanitizeAnalytics(outcome.reason),
            ...(outcome.providerCode ? { provider_code: sanitizeAnalytics(outcome.providerCode) } : {}),
            ...(outcome.missingScopes?.length
              ? { missing_scopes: sanitizeAnalytics(outcome.missingScopes.join(',')) }
              : {}),
          }
        : {}),
    },
  })
}

/** Scope names Feishu lists in an access-denied message ("... required: [a, b]"). */
export function feishuMissingScopes(message: string): string[] {
  const match = /\[([^\]]+)\]/.exec(message)
  if (!match) return []
  return match[1].split(',').map((scope) => scope.trim()).filter((scope) => /^[a-z0-9_.:]+$/i.test(scope))
}

async function fetchFeishuSenderProfile(
  api: ReturnType<typeof createFeishuApi>,
  openId: string,
  fallbackName: string | null,
  report?: FeishuEmailLookupReport,
): Promise<{ email: string | null; displayName: string | null }> {
  try {
    const profile = await api.getUserProfile(openId)
    // Only a sender WITH an email proves matching works. A profile without
    // one is per-sender (no email set, or the email scope missing - Feishu
    // does not say which), so it reports nothing rather than telling an
    // admin to grant a scope they may already hold.
    if (profile.email) reportFeishuEmailLookup(report, { status: 'ok' })
    return {
      email: profile.email,
      displayName: profile.displayName ?? fallbackName,
    }
  } catch (error) {
    // Existing installations may not have approved the new contact scopes yet.
    // Keep linked identity intact; unlinked senders can use the shadow lane.
    console.warn('[feishu] sender profile lookup unavailable; continuing without profile enrichment:', error)
    // Only an app-level permission denial (Feishu names the missing scopes)
    // is a status; a per-sender failure such as a user outside the app's
    // contact range must not flip the whole channel to "off".
    const err = error as { providerCode?: number | string; message?: string }
    const missingScopes = feishuMissingScopes(err.message ?? '')
    if (missingScopes.length > 0) {
      reportFeishuEmailLookup(report, {
        status: 'unavailable',
        reason: 'lookup_denied',
        ...(err.providerCode !== undefined ? { providerCode: String(err.providerCode) } : {}),
        missingScopes,
      })
    }
    return { email: null, displayName: fallbackName }
  }
}

function actionData(action: FeishuCardAction): string | null {
  if (typeof action.action.value === 'string') return action.action.value
  if (action.action.value && typeof action.action.value === 'object') {
    const data = (action.action.value as { data?: unknown }).data
    return typeof data === 'string' ? data : null
  }
  return null
}

function mimeFallback(type: string): string {
  if (type === 'image') return 'image/jpeg'
  if (type === 'sticker') return 'image/png'
  if (type === 'audio') return 'audio/mpeg'
  if (type === 'video') return 'video/mp4'
  return 'application/octet-stream'
}

function archiveKindForMime(mime: string): ChatArchiveMediaKind {
  if (mime.startsWith('image/')) return 'image'
  if (mime.startsWith('audio/')) return 'voice'
  if (mime.startsWith('video/')) return 'video'
  return 'file'
}

function workflowEventMessage(value: unknown): FeishuNormalizedMessage | null {
  if (!value || typeof value !== 'object') return null
  const message = value as Partial<FeishuNormalizedMessage>
  if (
    typeof message.messageId !== 'string'
    || !message.messageId
    || typeof message.chatId !== 'string'
    || (message.chatType !== 'p2p' && message.chatType !== 'group')
    || typeof message.senderId !== 'string'
    || typeof message.content !== 'string'
    || !Array.isArray(message.resources)
    || !Array.isArray(message.mentions)
  ) return null
  return message as FeishuNormalizedMessage
}

/**
 * Feed one non-addressed, explicitly enabled Feishu group message into the
 * shared Slack/Feishu Pipeline-C ingestor. Provider admission stays here; the
 * injected implementation owns no Feishu policy and cannot bypass the admin
 * allowlist.
 */
async function dispatchFeishuIngest(params: {
  options: FeishuRouteOptions
  channel: NonNullable<Awaited<ReturnType<typeof getChannelForWebhook>>>
  integration: ChannelIntegrationWithCredentials
  eventMessage: FeishuNormalizedMessage
}): Promise<void> {
  const { options, channel, integration, eventMessage } = params
  const ingestor = options.feishuWebhookIngestor
  if (!ingestor || eventMessage.chatType !== 'group') return
  const isBot = eventMessage.senderIsBot === true || eventMessage.senderType === 'bot'
  if (isBot || !eventMessage.content.trim()) return
  if (!channel.enabledCapabilities.includes('ingest')) return

  const config = (integration.config ?? {}) as ChannelIntegrationConfig
  // A message that starts a live turn already reaches memory through Pipeline
  // A. Passive ingest covers only the exchange between addressed turns.
  const interactiveEnabled = channel.enabledCapabilities.includes('chat')
  const addressed = interactiveEnabled
    && (!(config.requireMention ?? true) || eventMessage.mentionedBot)

  // Resolve/provision before the allowlist check so a pre-feature Feishu
  // integration acquires its default-off connector instance on the next group
  // event and can appear in Studio. Provisioning alone never admits content.
  const routing = await resolveRoutingForSurface(channel.id, eventMessage.chatId)
  if (!routing) return
  const assistant = await findAssistantById(routing.assistantId)
  if (!assistant) return
  const ownerId = await billingPartyForAssistant({
    id: assistant.id,
    ownerUserId: assistant.ownerUserId ?? null,
    workspaceId: assistant.workspaceId ?? null,
  })

  let connectorInstanceId = integration.connectorInstanceId
  if (!connectorInstanceId) {
    connectorInstanceId = await ensureFeishuConnectorInstance({
      channelIntegrationId: integration.id,
      actingUserId: ownerId,
      expectedIdentityGeneration: integration.identityGeneration,
    })
  }
  if (addressed || !(config.ambientIngestChatIds ?? []).includes(eventMessage.chatId)) return

  const credentials = integration.credentials as FeishuCredentials
  const mentionIds = eventMessage.mentions
    .map((mention) => mention.openId ?? mention.userId ?? mention.key)
    .filter((id): id is string => typeof id === 'string' && id.length > 0)

  await ingestor.ingest({
    workspaceId: channel.workspaceId,
    userId: ownerId,
    assistantId: assistant.id,
    connectorInstanceId,
    appId: credentials.app_id,
    chatId: eventMessage.chatId,
    messageId: eventMessage.messageId,
    threadId: eventMessage.threadId ?? eventMessage.rootId ?? null,
    senderId: eventMessage.senderId,
    senderName: eventMessage.senderName ?? null,
    text: eventMessage.content,
    mentionIds,
    createTime: eventMessage.createTime,
    isBot,
  })
}

async function persistFeishuSeenChat(
  store: FeishuRouteOptions['integrationStore'],
  integrationId: string,
  chatId: string,
  chatType: 'p2p' | 'group',
): Promise<void> {
  await store.mergeConfigSystem(integrationId, (current) => {
    const seen = current.seenChats ?? []
    const existing = seen.find((chat) => chat.chatId === chatId)
    const now = new Date().toISOString()
    if (!existing) {
      return {
        ...current,
        seenChats: [
          ...seen,
          {
            chatId,
            chatTitle: null,
            chatType,
            isForum: false,
            topics: [],
            lastSeenAt: now,
          },
        ],
      }
    }
    if (
      existing.chatType === chatType
      && Date.now() - Date.parse(existing.lastSeenAt) <= SEEN_CHAT_STALE_MS
    ) {
      return current
    }
    return {
      ...current,
      seenChats: seen.map((chat) =>
        chat.chatId === chatId ? { ...chat, chatType, lastSeenAt: now } : chat,
      ),
    }
  })
}

/** Channel-native reaction tool with failure copy that cannot claim success. */
export function createFeishuReactToMessageTool(args: {
  adapter: ReturnType<typeof createFeishuAdapter>
  channelId: string
  messageId?: string
}): Tool {
  return buildTool({
    name: 'reactToMessage',
    description: 'React to the user\'s Feishu or Lark message with one emoji.',
    inputSchema: z.object({ emoji: z.string().min(1).max(32) }),
    isConcurrencySafe: true,
    isReadOnly: false,
    async execute(input) {
      if (!args.messageId || !args.adapter.reactToMessage) {
        return {
          data: 'No reaction was added because this turn has no reactable Feishu message.',
          isError: true,
        }
      }
      try {
        await args.adapter.reactToMessage(args.channelId, args.messageId, input.emoji)
        return { data: `Reacted with ${input.emoji}` }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        return {
          data: `The reaction was not added to Feishu message ${args.messageId}. ${detail} Do not tell the user it succeeded.`,
          isError: true,
        }
      }
    },
  })
}

export function feishuRoutes(options: FeishuRouteOptions): Router {
  const router = Router()
  router.use((req, res, next) => {
    if (!feishuConnectorSecretMatches(req.headers['x-connector-secret'], options.connectorSecret)) {
      res.status(401).json({ error: 'Invalid or missing X-Connector-Secret' })
      return
    }
    next()
  })

  router.get('/channels', async (_req, res) => {
    try {
      const rows = await options.integrationStore.listActiveWithCredentialsSystem('feishu')
      const channels: FeishuRestoreChannel[] = rows.map((row) => {
        const credentials = row.credentials as FeishuCredentials
        return {
          channelId: row.channelId,
          credentials,
        }
      })
      res.json(channels)
    } catch (error) {
      console.error('[feishu] restore list failed:', error)
      res.status(500).json({ error: 'internal_error' })
    }
  })

  router.post('/inbound', (req, res) => {
    const parsed = inboundSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: 'bad_payload' })
      return
    }

    // The bridge callback must finish well inside the provider's three-second
    // deadline. Dedup and all model work continue detached after this ACK.
    res.status(202).json({ accepted: true })
    void processInbound(parsed.data.channelId, parsed.data.message).catch((error) => {
      console.error('[feishu] detached inbound failed:', error)
    })
  })

  router.post('/interaction', (req, res) => {
    const parsed = interactionSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: 'bad_payload' })
      return
    }
    // apps/feishu-connector already returned the provider callback toast. ACK
    // its relay before resolving a parked query loop.
    res.status(202).json({ accepted: true })
    void processInteraction(parsed.data.channelId, parsed.data.interaction).catch((error) => {
      console.error('[feishu] detached interaction failed:', error)
    })
  })

  router.post('/reaction', (req, res) => {
    const parsed = reactionSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: 'bad_payload' })
      return
    }
    res.status(202).json({ accepted: true })
    void processReaction(parsed.data.channelId, parsed.data.reaction).catch((error) => {
      console.error('[feishu] detached reaction feedback failed:', error)
    })
  })

  async function processReaction(
    channelRowId: string,
    reaction: z.infer<typeof reactionSchema>['reaction'],
  ): Promise<void> {
    if (reaction.action !== 'added' || !options.channelUserStore) return
    const channel = await getChannelForWebhook(channelRowId)
    if (
      !channel
      || channel.status !== 'active'
      || !channel.enabledCapabilities.includes('chat')
    ) return
    const integration = await options.integrationStore.getByChannelForWebhook(
      channelRowId,
      'feishu',
    )
    if (!integration) return
    const api = createFeishuApi(
      credentialsForApi(integration.credentials as FeishuCredentials),
    )
    const chatId = await api.getMessageChatId(reaction.messageId)
    if (!chatId || !feishuUserAllowed((integration.config ?? {}) as ChannelIntegrationConfig, reaction.operator.openId)) return
    await options.integrationStore.touchLastEventAt(integration.id).catch(() => {})

    await dispatchReactionFeedback({
      source: 'feishu',
      channelId: chatId,
      channelMessageId: reaction.messageId,
      rawEmoji: reaction.emojiType,
      resolveUserId: async (assistantId) => {
        const assistant = await findAssistantById(assistantId)
        if (!assistant) return null
        const ownerId = await billingPartyForAssistant({
          id: assistant.id,
          ownerUserId: assistant.ownerUserId ?? null,
          workspaceId: assistant.workspaceId ?? null,
        })
        if (options.linkedAccountStore) {
          try {
            const linked = await options.linkedAccountStore.findByProvider(
              'feishu',
              reaction.operator.openId,
            )
            if (linked?.userId && linked.providerMetadata?.reason !== 'email-discovery') {
              if (!await channelLinkBindsHere(linked, assistantId, ownerId, assistant.workspaceId ?? null)) return null
              const user = await findUserById(linked.userId)
              return user && await feishuAssistantAllowed(assistantId, user.id, 'join', 'linked') ? user.id : null
            }
          } catch (error) {
            console.error('[feishu] reaction linked-identity lookup failed:', error)
            return null
          }
        }
        try {
          const resolved = await resolveChannelUser(
            options.channelUserStore!,
            'feishu',
            reaction.operator.openId,
            assistantId,
            () => fetchFeishuSenderProfile(api, reaction.operator.openId, null),
          )
          return resolved.user.id
        } catch (error) {
          console.error('[feishu] reaction channel-user resolution failed:', error)
          return null
        }
      },
    })
  }

  async function processInteraction(channelRowId: string, value: unknown): Promise<void> {
    if (!value || typeof value !== 'object') return
    const interaction = value as FeishuCardAction
    if (!interaction.chatId || !interaction.messageId || !interaction.action) return
    const data = actionData(interaction)
    if (!data) return
    const channel = await getChannelForWebhook(channelRowId)
    if (!channel || channel.status !== 'active' || !channel.enabledCapabilities.includes('chat')) return
    const integration = await options.integrationStore.getByChannelForWebhook(channelRowId, 'feishu')
    const senderId = interaction.operator?.openId
    if (!integration || !senderId || !feishuUserAllowed((integration.config ?? {}) as ChannelIntegrationConfig, senderId)) return
    if (data.startsWith('ask:')) {
      await processInbound(channelRowId, {
        messageId: interaction.messageId, chatId: interaction.chatId,
        chatType: 'group', senderId, senderType: 'user', senderIsBot: false,
        content: data, rawContentType: 'text', resources: [], mentions: [],
        mentionAll: false, mentionedBot: true, createTime: Date.now(),
      }, data)
      return
    }
    if (data.startsWith('wq:') || data.startsWith('mcp_confirm:')) {
      await processInbound(channelRowId, {
        messageId: interaction.messageId, chatId: interaction.chatId,
        replyToMessageId: interaction.messageId,
        chatType: 'group', senderId, senderType: 'user', senderIsBot: false,
        content: data, rawContentType: 'text', resources: [], mentions: [],
        mentionAll: false, mentionedBot: true, createTime: Date.now(),
      }, undefined, { data, messageId: interaction.messageId })
    }
  }

  async function processInbound(channelRowId: string, value: unknown, actionData?: string, workflowCallback?: { data: string; messageId: string }): Promise<void> {
    const channel = await getChannelForWebhook(channelRowId)
    if (!channel || channel.status !== 'active') return

    const integration = await options.integrationStore.getByChannelForWebhook(channelRowId, 'feishu')
    if (!integration) return
    const eventMessage = workflowEventMessage(value)
    if (!eventMessage) return
    const config = (integration.config ?? {}) as ChannelIntegrationConfig
    if (!feishuUserAllowed(config, eventMessage.senderId)) return
    if (!actionData && !workflowCallback && !await claimChannelEvent(channelRowId, eventMessage.messageId)) return

    // Card callbacks use a synthetic group envelope even in a private chat.
    if (!actionData && !workflowCallback) await persistFeishuSeenChat(
      options.integrationStore,
      integration.id,
      eventMessage.chatId,
      eventMessage.chatType,
    ).catch((error) => {
      console.error('[feishu] seen-chat observation failed:', error)
    })

    let linking = false
    try {
    if (!channel.enabledCapabilities.includes('chat')) return
    const credentials = integration.credentials as FeishuCredentials
    const api = createFeishuApi(credentialsForApi(credentials))
    const replyInThread = config.replyInThread ?? true
    const { sessionChannelId } = resolveFeishuThreadScope(eventMessage, replyInThread)
    // Workflow card callbacks have their own durable address admission. The
    // synthetic callback message is not a source for conversational topic proof.
    const inboundReplyMode = workflowCallback ? replyInThread : feishuReplyInThread(eventMessage, sessionChannelId)
    if (!actionData && inboundReplyMode === null) return
    const adapter = createFeishuAdapter({
      api,
      botOpenId: integration.botUserId ?? undefined,
      config: {
        requireMention: config.requireMention,
        replyInThread: inboundReplyMode ?? replyInThread,
      },
      deferMentionGate: true,
    })
    let incoming = adapter.parseIncoming(value)
    if (!incoming) return
    // The parser needs text for a synthetic callback envelope; its opaque data
    // belongs only in workflowCallback, never in the conversational turn.
    if (workflowCallback) incoming = { ...incoming, text: '' }

    // An unbound group keeps the mention gate; a group bound to the workspace
    // keeps un-mentioned messages as room posts (unified-sessions D4).
    const unaddressed = !actionData && !workflowCallback
      && incoming.isGroupChat && (config.requireMention ?? true) && !incoming.isMentioned
    if (!feishuUserAllowed(config, incoming.userId)) return

    // Link-code claim. A signed-in user mints this in Settings and sends it
    // through Feishu/Lark. Claim before sender resolution so the next normal
    // turn immediately uses the real account rather than the Tier 2 shadow.
    if (!actionData && !workflowCallback && !unaddressed && options.linkCodeStore && options.linkedAccountStore && incoming.text) {
      const trimmed = incoming.text.trim().toUpperCase()
      if (/^[A-Z0-9]{6}$/.test(trimmed)) {
        // Never forward a potential credential to workflows if lookup fails.
        linking = true
        const candidate = await options.linkCodeStore.findValidCode(trimmed)
        linking = Boolean(candidate)
        if (candidate) {
          try {
            const code = await options.linkCodeStore.claim(trimmed, incoming.userId)
            if (!code) return
            await options.linkedAccountStore.upsert({
              userId: code.userId,
              assistantId: code.assistantId,
              provider: 'feishu',
              providerId: incoming.userId,
              providerMetadata: {
                integrationId: integration.id,
                chatType: eventMessage.chatType,
                channelId: incoming.channelId,
                displayName: incoming.senderDisplay ?? null,
                brand: credentials.brand,
              },
            })
            const claim = await completeLinkClaim({
              provider: 'feishu',
              realUserId: code.userId,
              providerId: incoming.userId,
              evidence: { codeId: code.id, channelId: incoming.channelId },
              receivingAssistant: null,
              analytics: options.analytics,
            })
            await adapter.sendMessage(
              incoming.channelId,
              { text: claim.text },
              incoming.messageId ? { threadTs: incoming.messageId } : undefined,
            ).catch((error) => console.error('[feishu] link confirmation send failed:', error))
            return
          } catch (error) {
            console.error('[feishu] link-code claim failed:', error)
            return
          }
        }
      }
    }

    const routing = await resolveRoutingForSurface(channelRowId, incoming.channelId)
    if (!routing) return
    const assistant = await findAssistantById(routing.assistantId)
    if (!assistant) return
    const ownerId = await billingPartyForAssistant({
      id: assistant.id,
      ownerUserId: assistant.ownerUserId ?? null,
      workspaceId: assistant.workspaceId ?? null,
    })

    const roomBinding = await resolveRoomBinding({
      assistant, channelType: 'feishu', channelIntegrationId: integration.id, isGroupChat: incoming.isGroupChat,
    })
    if (unaddressed && !roomBinding) return
    const senderScope: ChannelInteractionScope = {
      channelType: 'feishu', integrationId: channelRowId,
      conversationId: incoming.channelId, senderId: incoming.userId,
      sessionId: sessionChannelId,
    }
    // A room's turn belongs to the room: any reader stops it, the addresser
    // or an admin answers its confirmations.
    const scope = roomBinding ? roomInteractionScope(senderScope) : senderScope
    if (roomBinding && !unaddressed && !actionData && !workflowCallback && channelConfirmations.handleStop(scope, incoming.text)) return

    let resolvedUserId: string | null = null
    let isIdentified = false
    let claimedLink: LinkedAccount | undefined
    let credentialCurrent: (() => Promise<boolean>) | undefined
    // One provider lookup per inbound turn, shared with email resolution.
    const senderId = incoming.userId
    const senderName = incoming.senderDisplay?.trim() || null
    let senderProfile: ReturnType<typeof fetchFeishuSenderProfile> | undefined
    const getSenderProfile = () => senderProfile ??= fetchFeishuSenderProfile(
      api, senderId, senderName,
      { integrationId: channelRowId, userId: ownerId, assistantId: assistant.id, analytics: options.analytics },
    )
    const linkStore = options.linkedAccountStore
    if (linkStore) {
      try {
        const linked = await linkStore.findByProvider('feishu', senderId)
        if (linked?.userId && linked.providerMetadata?.reason !== 'email-discovery') {
          // A claimed identity never retries as a guest. A route is not an access grant.
          if (!await channelLinkBindsHere(linked, assistant.id, ownerId, assistant.workspaceId ?? null)) return
          const user = await findUserById(linked.userId)
          if (!user || !await feishuAssistantAllowed(assistant.id, user.id, 'join', 'linked')) return
          resolvedUserId = user.id
          isIdentified = true
          claimedLink = linked
          credentialCurrent = async () => {
            const current = await linkStore.findByProvider('feishu', senderId)
            return current !== null && current.id === linked.id && current.userId === linked.userId
              && current.assistantId === linked.assistantId && current.providerMetadata?.reason !== 'email-discovery'
              && current.linkedAtGeneration === linked.linkedAtGeneration
              && current.linkedAt.getTime() === linked.linkedAt.getTime()
              && await feishuAssistantAllowed(assistant.id, user.id, 'check', 'linked')
          }
        }
      } catch (error) {
        console.error('[feishu] linked-identity lookup failed:', error)
        return
      }
    }
    if (!resolvedUserId && options.channelUserStore) {
      try {
        const resolved = await resolveChannelUser(
          options.channelUserStore,
          'feishu',
          incoming.userId,
          routing.assistantId,
          getSenderProfile,
        )
        resolvedUserId = resolved.user.id
        isIdentified = resolved.isIdentified
        credentialCurrent = () => feishuAssistantAllowed(assistant.id, resolved.user.id, 'check', 'profile')
      } catch (error) {
        if (error instanceof FeishuAssistantUnavailable) return
        console.error('[feishu] channel user resolution failed:', error)
      }
    }

    if (!resolvedUserId) {
      if (!unaddressed && !actionData) await adapter.sendMessage(incoming.channelId, { text: 'Your identity could not be verified. Please try again shortly.' },
        incoming.messageId ? { threadTs: incoming.messageId } : undefined).catch(() => {})
      return
    }

    const channelUserId = resolvedUserId
    const roomActor = roomBinding && {
      senderId: incoming.userId,
      isAdmin: async () => isIdentified && isWorkspaceAdmin(channelUserId, roomBinding.workspaceId),
    }
    // Resolve live cards only after admitting the sender. Do this before
    // taking the conversation lock because the waiting turn can own it.
    if (workflowCallback) {
      if (!credentialCurrent || !await credentialCurrent()) return
      const click = { kind: 'action' as const, data: workflowCallback.data, sourceMessageId: workflowCallback.messageId }
      // The callback envelope looks like a group even for DMs. Only an exact
      // bound room card can switch to the original room's actor check.
      if (roomActor && (await channelConfirmations.handleRoom(scope, click, roomActor)).handled) return
      if (channelConfirmations.handle(senderScope, click).status === 'resolved') return
    }
    if (config.ackReaction && incoming.messageId && !unaddressed && !workflowCallback) {
      adapter.reactToMessage?.(incoming.channelId, incoming.messageId, config.ackReaction)
        .catch(() => {})
    }

    if (!unaddressed && !actionData && !workflowCallback && (roomActor
      ? await channelConfirmations.handleRoom(scope, { kind: 'text', text: confirmationReply(incoming.text) }, roomActor)
      : channelConfirmations.handle(scope, { kind: 'text', text: confirmationReply(incoming.text) })).handled) return

    // Use the identity lookup's same profile snapshot for its display label,
    // even when the bridge supplied a cached roster name. Explicit links only
    // need this display-only lookup when the bridge had no name.
    if (senderProfile || (isIdentified && !senderName)) {
      incoming = { ...incoming, senderDisplay: (await getSenderProfile()).displayName ?? undefined }
    }

    await options.integrationStore.touchLastEventAt(integration.id).catch(() => {})
    if (unaddressed) {
      // A top-level message in a reply-in-thread chat belongs to no room yet.
      const passive = resolveFeishuThreadScope(eventMessage, false)
      if (passive.threadRoot || !replyInThread) {
        await postPassiveChannelMessage({
          assistant: { id: assistant.id, name: assistant.name, workspaceId: assistant.workspaceId },
          channelType: 'feishu',
          channelIntegrationId: integration.id,
          isGroupChat: true,
          sessionChannelId: passive.sessionChannelId,
          senderUserId: channelUserId,
          senderName: incoming.senderDisplay?.trim() || null,
          text: incoming.text,
          channelMessageId: incoming.messageId ?? null,
        })
      }
      return
    }
    const currentIncoming = incoming
    const physicalCredentials = credentialsForApi(credentials)
    const assertDestinationCurrent = async (pinnedConnectionOnly = false) => {
      const [currentChannel, currentIntegration] = await Promise.all([
        getChannelForWebhook(channelRowId),
        pinnedConnectionOnly ? options.integrationStore.getByChannelForWebhook(channelRowId, 'feishu')
          : options.integrationStore.getCredentialsForAssistantIntegrationSystem(
            channel.workspaceId, assistant.id, integration.id, 'feishu', currentIncoming.channelId,
          ),
      ])
      if (currentChannel?.status !== 'active' || currentChannel.workspaceId !== channel.workspaceId
        || !currentChannel.enabledCapabilities.includes('chat') || currentIntegration?.status !== 'active'
        || currentIntegration.id !== integration.id || currentIntegration.channelId !== channelRowId
        || currentIntegration.botUserId !== integration.botUserId
        || currentIntegration.identityGeneration !== integration.identityGeneration
        || (!pinnedConnectionOnly && !feishuUserAllowed(currentIntegration.config, senderId))) throw new AuthorityChangedError(false)
      const current = currentIntegration.credentials as FeishuCredentials
      if (current.app_id !== physicalCredentials.appId || current.app_secret !== physicalCredentials.appSecret
        || current.brand !== physicalCredentials.brand) throw new AuthorityChangedError(false)
    }
    await withChatLock(`feishu:${sessionChannelId}`, async () => {
      if (!credentialCurrent || !await credentialCurrent()) return
      const answer = actionData ? resolveChannelQuestion({ integrationId: channelRowId, assistantId: assistant.id, userId: channelUserId, incoming: currentIncoming }, actionData) : null
      if (answer && answer.kind !== 'answer') return
      // The callback card ID has no provider ancestry. The verified question
      // token restores its original addressed message, session, and audience.
      const questionAnswer = answer?.kind === 'answer' ? answer : null
      const replySource = questionAnswer ? workflowEventMessage(questionAnswer.binding.incoming.raw) : eventMessage
      if (!replySource || replySource.chatId !== currentIncoming.channelId || replySource.senderId !== senderId) return
      const targetSession = questionAnswer?.binding.sessionId ?? resolveFeishuThreadScope(replySource, replyInThread).sessionChannelId
      const targetReplyMode = workflowCallback ? inboundReplyMode : feishuReplyInThread(replySource, targetSession)
      if (targetReplyMode === null) return
      const targetIncoming = questionAnswer
        // Keep the current event ID and carry forward the verified topic proof
        // if the continuation itself asks another conversational question.
        ? { ...questionAnswer.incoming, isGroupChat: replySource.chatType === 'group', raw: replySource }
        : currentIncoming
      const run = () => runTurn({
        replyContext: actionData || workflowCallback
          ? { replyToMessageId: targetIncoming.replyToMessageId ?? null }
          : feishuReplyContext(replySource, api, integration.botUserId),
        replyInThread: targetReplyMode,
        replyTarget: replySource.messageId,
        scope: { ...(targetIncoming.isGroupChat ? scope : senderScope), sessionId: targetSession },
        questionIntegrationId: integration.id,
        workflowCallback,
        conversationalAnswer: answer?.kind === 'answer',
        credentials: physicalCredentials,
        assertDestinationCurrent,
        inboundApi: api,
        incoming: targetIncoming,
        assistant,
        ownerId,
        channelUserId,
        isIdentified,
        claimedLink,
        credentialCurrent,
        sessionChannelId: targetSession,
        connectorAuthority: config.allowAssistantConnectorTools === false ? 'disabled' : 'assistant',
        routing,
        integrationId: integration.id,
        connectorInstanceId: integration.connectorInstanceId,
      })
      if (targetSession === sessionChannelId) await run()
      else await withChatLock(`feishu:${targetSession}`, run)
    })
    } finally {
      if (!linking && !actionData && !workflowCallback && eventMessage.senderId !== integration.botUserId) {
        const mentionIds = eventMessage.mentions
          .map((mention) => mention.openId ?? mention.userId ?? mention.key)
          .filter((id): id is string => typeof id === 'string' && id.length > 0)
        await dispatchIncomingMessageEvent({
          workspaceId: channel.workspaceId,
          integrationId: integration.id,
          incoming: {
            channelType: 'feishu',
            userId: eventMessage.senderId,
            channelId: eventMessage.chatId,
            messageId: eventMessage.messageId,
            threadId: eventMessage.threadId,
            replyToMessageId: eventMessage.replyToMessageId,
            files: eventMessage.resources.map(resource => ({
              url: '',
              name: resource.fileName ?? resource.type,
              mimeType: resource.type === 'file' ? 'application/octet-stream'
                : resource.type === 'sticker' ? 'image/*' : `${resource.type}/*`,
            })),
            text: eventMessage.content,
            mentions: mentionIds,
            isGroupChat: eventMessage.chatType === 'group',
            timestamp: eventMessage.createTime / 1000,
            raw: value,
          },
          isBot: eventMessage.senderIsBot === true || eventMessage.senderType === 'bot',
          payload: {
            text: eventMessage.content,
            channel_id: eventMessage.chatId,
            message_id: eventMessage.messageId,
            thread_id: eventMessage.threadId ?? null,
            root_id: eventMessage.rootId ?? null,
            user: eventMessage.senderId,
            is_bot: eventMessage.senderIsBot === true || eventMessage.senderType === 'bot',
          },
        }, options.workflowEventDispatcher)
      }
      if (!linking && options.feishuWebhookIngestor && !actionData && !workflowCallback) {
        await dispatchFeishuIngest({
          options,
          channel,
          integration,
          eventMessage,
        }).catch((error) => {
          console.error('[feishu] passive ingest dispatch failed:', error)
        })
      }
    }
  }

  async function runTurn(params: {
    replyContext: ReturnType<typeof feishuReplyContext>
    replyInThread: boolean
    replyTarget: string
    scope: ChannelInteractionScope
    questionIntegrationId: string
    workflowCallback?: { data: string; messageId: string }
    conversationalAnswer?: boolean
    credentials: FeishuAppCredentialsInput
    assertDestinationCurrent: (pinnedConnectionOnly?: boolean) => Promise<void>
    inboundApi: ReturnType<typeof createFeishuApi>
    incoming: IncomingMessage
    assistant: NonNullable<Awaited<ReturnType<typeof findAssistantById>>>
    ownerId: string
    channelUserId: string
    isIdentified: boolean
    claimedLink?: LinkedAccount
    credentialCurrent?: () => Promise<boolean>
    sessionChannelId: string
    connectorAuthority: 'assistant' | 'disabled'
    routing: { assistantId: string; modelAlias: string }
    integrationId: string
    connectorInstanceId: string | null
  }): Promise<void> {
    const { incoming, replyTarget, assistant, ownerId, channelUserId, isIdentified, sessionChannelId, connectorAuthority, routing, connectorInstanceId } = params
    const userContentBlocks: ContentBlock[] = []
    let voiceTranscriptionUsage:
      | { usage: TokenUsage | null; model: string; audioSeconds?: number }
      | null = null
    let voiceHandled = false

    for (const [fileIndex, file] of (incoming.files ?? []).entries()) {
      const ref = parseFeishuResourceRef(file.url)
      if (!ref) continue
      try {
        const downloaded = await params.inboundApi.downloadResource(
          ref.messageId,
          ref.fileKey,
          ref.type === 'image' || ref.type === 'sticker' ? 'image' : 'file',
        )
        const buffer = Buffer.from(downloaded.data)
        const mime = downloaded.contentType ?? (file.mimeType.includes('*') ? mimeFallback(ref.type) : file.mimeType)
        if (fileIndex === 0) {
          incoming.mediaMime = mime
          incoming.mediaName = file.name
          incoming.mediaSizeBytes = buffer.length
          incoming.archiveMediaAvailability = 'missing'
          if (options.archiveMedia && assistant.workspaceId && incoming.messageId) {
            try {
              const instanceId = connectorInstanceId
                ?? await resolveChatArchiveInstanceId({
                  source: 'feishu',
                  ownerUserId: ownerId,
                  workspaceId: assistant.workspaceId,
                  assistantId: routing.assistantId,
                  assistantName: assistant.name ?? '',
                  conversationId: incoming.channelId,
                })
              if (!instanceId) throw new Error('feishu archive instance could not be resolved')
              const asset = await options.archiveMedia.storeBuffer({
                workspaceId: assistant.workspaceId,
                instanceId,
                ownerUserId: ownerId,
                source: 'feishu',
                providerMessageId: incoming.messageId,
                kind: archiveKindForMime(mime),
                filename: file.name,
                mime,
                bytes: buffer,
              })
              const stored = archiveMediaRef(asset)
              incoming.archiveMediaRef = {
                assetId: stored.asset_id!,
                sha256: stored.sha256!,
                filename: stored.filename,
                mime: stored.mime,
                sizeBytes: stored.size_bytes,
              }
              incoming.archiveMediaAvailability = undefined
            } catch (error) {
              incoming.archiveMediaAvailability = 'failed'
              console.error('[feishu] archive media staging failed:', error)
            }
          }
        }
        if (mime.startsWith('image/') || mime === 'application/pdf') {
          userContentBlocks.push({ type: 'image', mimeType: mime, data: buffer.toString('base64'), name: file.name })
          const tag = options.fileStore
            ? await cacheInboundImageTag({
                fileStore: options.fileStore,
                channelType: 'feishu',
                // The session's own channel_id: a topic reply keys its session
                // on the thread scope, not the chat (unified-sessions §4.6).
                channelId: sessionChannelId,
                userId: channelUserId,
                assistant,
                file: { buffer, mime, fileName: file.name },
              })
            : ''
          if (tag) userContentBlocks.push({ type: 'text', text: tag })
          continue
        }
        if (mime.startsWith('audio/') && !voiceHandled) {
          voiceHandled = true
          let failure: string | undefined
          let transcript: string | undefined
          const durationSeconds = incoming.mediaDurationSec
          if (durationSeconds != null && durationSeconds > 180) {
            failure = 'the recording is longer than the three-minute inline transcription limit and requires cost confirmation in the web app'
          } else if (!options.voiceTranscription?.enabled) {
            failure = TRANSCRIPTION_DISABLED_REASON
          } else {
            try {
              const result = await transcribeFirstAudio(
                [{
                  buffer,
                  mime,
                  index: 0,
                  ...(durationSeconds !== undefined ? { durationSeconds } : {}),
                }],
                {
                  enabled: true,
                  apiKey: options.voiceTranscription.apiKey,
                  ...(options.voiceTranscription.backend
                    ? { backend: options.voiceTranscription.backend }
                    : {}),
                  model: options.voiceTranscription.model,
                  onFailure: (reason) => { failure = reason },
                },
              )
              if (result) {
                voiceTranscriptionUsage = {
                  usage: result.usage,
                  model: result.model,
                  ...(result.audioSeconds !== undefined ? { audioSeconds: result.audioSeconds } : {}),
                }
              }
              if (result?.text.trim()) transcript = result.text
              else if (result) failure = 'the audio was silent or unintelligible'
            } catch (error) {
              console.error('[feishu] voice transcription failed:', error)
              failure = describeTranscriptionFailure(error)
            }
          }
          incoming.text = composeVoiceTurnText(transcript, failure, incoming.text)
          continue
        }
        if (mime.startsWith('video/') || mime.startsWith('audio/')) {
          userContentBlocks.push({
            type: 'text',
            text: `<attached_file name="${file.name}" type="${mime}">This media was archived, but it is not processed inline in this turn.</attached_file>`,
          })
          continue
        }
        const parsed = await parseFileContent(buffer, mime, file.name)
        userContentBlocks.push({
          type: 'text',
          text: `<attached_file name="${file.name}" type="${mime}">\n${parsed.text}\n</attached_file>`,
        })
      } catch (error) {
        console.error(`[feishu] resource acquisition failed for ${file.name}:`, error)
        userContentBlocks.push({
          type: 'text',
          text: `<attached_file name="${file.name}" type="${file.mimeType}">The Feishu attachment could not be downloaded.</attached_file>`,
        })
      }
    }

    if (incoming.text.trim()) userContentBlocks.unshift({ type: 'text', text: incoming.text })
    if (userContentBlocks.length === 0 && !params.workflowCallback) return

    // The reply endpoint requires an om_ message id. Feishu's threadId is an
    // omt_ topic id, while rootId/replyToMessageId describe ancestry; none is
    // a valid substitute for the current inbound messageId. replyInThread is
    // carried by the adapter so replies still land in the existing topic.
    const replyOptions = { threadTs: replyTarget }
    const abortController = new AbortController()
    let deliveryAuthority: ChannelDeliveryAuthority | undefined
    type DeliveryAttempt = { started: boolean; retry?: boolean; refusal?: { error: unknown } }
    const deliveryScope = new AsyncLocalStorage<DeliveryAttempt | 'recipient' | 'action'>()
    let originalTransport: Promise<void> | undefined
    const admitOriginalReplyTransport = () => originalTransport ??= params.assertDestinationCurrent()
    const checkReplyTransport = async () => {
      if (!deliveryAuthority) return params.assertDestinationCurrent()
      if (!originalTransport) return admitOriginalReplyTransport()
      await originalTransport
      await params.assertDestinationCurrent(true)
    }
    const assertRecipientCurrent = async () => {
      if (deliveryAuthority) await deliveryAuthority.assertRecipientCurrent()
      else if (params.credentialCurrent && !await params.credentialCurrent()) throw new AuthorityChangedError(false)
    }
    const checkCredential = async () => {
      if (params.credentialCurrent && !await params.credentialCurrent()) throw new AuthorityChangedError(false)
    }
    const api = createFeishuApi(params.credentials, undefined, {
      replyTo: replyTarget, replyInThread: params.replyInThread,
      onProviderFailure() {
        const attempt = deliveryScope.getStore()
        if (typeof attempt === 'object') attempt.retry = true
      },
      async assertCurrent() {
        const scope = deliveryScope.getStore()
        if (scope === 'action') {
          abortController.signal.throwIfAborted()
          if (deliveryAuthority) await deliveryAuthority.assertActionCurrent()
          else await assertRecipientCurrent()
          await params.assertDestinationCurrent()
          await checkCredential()
          abortController.signal.throwIfAborted()
          return
        }
        if (scope === 'recipient') {
          await assertRecipientCurrent()
          await checkReplyTransport()
          return checkCredential()
        }
        if (scope?.refusal) throw scope.refusal.error
        try {
          abortController.signal.throwIfAborted()
          if (scope?.retry && deliveryAuthority) {
            await deliveryAuthority.assertRetryCurrent()
            scope.retry = false
          } else if (deliveryAuthority) await deliveryAuthority.assertCurrent()
          else await assertRecipientCurrent() // Pre-turn workflow replies own their admission.
          await checkReplyTransport()
          await checkCredential()
          abortController.signal.throwIfAborted()
        } catch (error) {
          if (scope) scope.refusal = { error }
          throw error
        }
        if (scope) scope.started = true
      },
    })
    const adapter = createFeishuAdapter({ api, config: { replyInThread: params.replyInThread } })
    const turnTools = new Map(options.tools)
    const reaction = createFeishuReactToMessageTool({ adapter, channelId: incoming.channelId, messageId: replyTarget })
    turnTools.set(reaction.name, { ...reaction,
      execute: (input, context) => deliveryScope.run('action', () => reaction.execute(input, context)),
    })

    let turnCard: FeishuTurnCard | undefined
    let cardAttempted = false
    let statusClosed = false
    let statusMessageId: string | undefined
    let postEditAttempts = 0
    let postProgressFailed = false
    let fallbackReplySent = false
    const nativeReply = { replyTo: replyTarget, replyInThread: params.replyInThread, resolveMentionsInText: true }
    let lastToolEditAt: number | undefined
    const timeline: Array<{ id: string; label: FeishuTranslations; done: boolean; failed?: boolean }> = []

    async function editStatusPost(messageId: string, text: FeishuText, phase: 'progress' | 'terminal'): Promise<void> {
      // Count before dispatch, including requests whose outcome is uncertain.
      postEditAttempts++
      try {
        if (typeof text !== 'string') return await api.editPost(messageId, text)
        await adapter.editMessage(incoming.channelId, messageId, { text, format: 'markdown' },
          replyTarget ? { threadTs: replyTarget } : undefined)
      } catch (error) {
        postProgressFailed = true
        const code = feishuProviderErrorCode(error)
        if (code === FEISHU_PERMISSION_DENIED || code === FEISHU_EDIT_LIMIT_REACHED) statusMessageId = undefined
        console.warn(`[feishu] ${phase} post edit failed (code=${code ?? 'unavailable'})`)
        throw error
      }
    }

    async function setStatus(text: FeishuText, force = false): Promise<void> {
      if (statusClosed || postProgressFailed) return
      if (!cardAttempted && !statusMessageId && !turnCard) {
        cardAttempted = true
        turnCard = await FeishuTurnCard.open(api, incoming.channelId, text, {
          replyTo: replyTarget, replyInThread: params.replyInThread,
        })
      }
      if (turnCard) {
        turnCard.status(text)
        return
      }
      if (statusMessageId) {
        if (postEditAttempts >= PROGRESS_EDIT_LIMIT) return
        // Opening the post or announcing a phase must not hide the first tool.
        if (!force) {
          const now = Date.now()
          if (lastToolEditAt !== undefined && now - lastToolEditAt < STATUS_THROTTLE_MS) return
          lastToolEditAt = now
        }
        await editStatusPost(statusMessageId, text, 'progress').catch(() => {})
        return
      }
      try {
        lastToolEditAt = undefined
        postEditAttempts = 0
        statusMessageId = typeof text === 'string'
          ? await adapter.sendStatus(incoming.channelId, text, replyOptions)
          : (await api.send(incoming.channelId, { post: richPost(text) }, nativeReply)).messageId
      } catch (error) {
        postProgressFailed = true
        const code = feishuProviderErrorCode(error) ?? 'unavailable'
        console.warn(`[feishu] progress post send failed (code=${code})`)
      }
    }

    async function replaceStatus(text: FeishuText): Promise<string | undefined> {
      if (turnCard) {
        const messageId = await turnCard.finish(text)
        turnCard = undefined
        statusClosed = true
        return messageId
      }
      if (!statusMessageId || postEditAttempts >= POST_EDIT_LIMIT) return undefined
      const messageId = statusMessageId
      await editStatusPost(messageId, text, 'terminal')
      statusMessageId = undefined
      statusClosed = true
      return messageId
    }

    async function sendNotice(text: FeishuText): Promise<void> {
      await deliveryScope.run('recipient', async () => {
        if (await replaceStatus(text).catch(() => undefined)) return
        if (typeof text === 'string') await adapter.sendMessage(incoming.channelId, { text }, replyOptions)
        else await api.send(incoming.channelId, { post: richPost(text) }, nativeReply)
        fallbackReplySent = true
      })
    }

    // Only receipts captured by this turn can be retired. Provider callbacks
    // carry no authority to choose a message to recall.
    async function retirePrompt(retire: () => Promise<void>): Promise<void> {
      await deliveryScope.run('recipient', retire)
        .catch(error => console.warn(`[feishu] permission cleanup failed (code=${feishuProviderErrorCode(error) ?? 'unavailable'})`))
    }

    async function sendTrackedResponse<T>(send: () => Promise<T>): Promise<T> {
      const attempt: DeliveryAttempt = { started: false }
      try {
        const receipt = await deliveryScope.run(attempt, send)
        if (attempt.refusal) throw attempt.refusal.error
        return receipt
      } catch (error) {
        if (attempt.refusal && !attempt.started) throw new ChannelReplyWithheldError(attempt.refusal.error)
        throw attempt.refusal?.error ?? error
      }
    }

    if (!params.credentialCurrent || !await params.credentialCurrent()) return
    await processChannelMessage({
      interactionScope: params.scope,
      incomingMessage: incoming,
      questionIntegrationId: params.questionIntegrationId,
      questionStore: options.questionStore,
      workflowCallback: params.workflowCallback,
      conversationalAnswer: params.conversationalAnswer,
      backgroundModel: options.backgroundModel,
      decisionRuntime: options.decisionRuntime,
      userId: channelUserId,
      ownerId,
      assistant: { ...assistant, ownerUserId: ownerId },
      isIdentified,
      linkedFeishuAccountId: params.claimedLink?.id,
      linkedFeishuAccountGeneration: params.claimedLink?.linkedAtGeneration,
      linkedFeishuAccountAssistantId: params.claimedLink?.assistantId,
      senderLinkedIdentity: !incoming.isGroupChat && Boolean(params.claimedLink),
      credentialCurrent: params.credentialCurrent,
      channelType: 'feishu',
      channelId: incoming.channelId,
      channelIntegrationId: params.integrationId,
      channelIntegrationStore: options.integrationStore,
      sessionChannelId,
      connectorAuthority,
      actorChannelId: incoming.userId,
      actorDisplayName: incoming.senderDisplay,
      messageText: incoming.text || '[Feishu attachment]',
      userContentBlocks,
      rawUserText: incoming.text,
      isGroupChat: incoming.isGroupChat,
      ...params.replyContext,
      incomingChannelMessageId: incoming.messageId ?? null,
      voiceTranscriptionUsage,
      // Provider resource references must not enter the durable archive until
      // they have a staged archive asset. Text still archives normally.
      archiveIncoming: { ...incoming, mediaUrl: undefined, files: undefined, raw: undefined },
      archiveConnectorInstanceId: connectorInstanceId,
      modelAlias: routing.modelAlias,
      adaptiveResearchEnabled: true,
      abortController,
      provider: options.provider,
      configuredProviders: options.configuredProviders,
      resolveWorkspaceCustomLlm: options.resolveWorkspaceCustomLlm,
      createTurnConnectorAudit: options.createTurnConnectorAudit,
      publishSessionEvent: options.publishSessionEvent,
      systemPrompt: options.systemPrompt,
      tools: turnTools,
      memoryStore: options.memoryStore,
      usageStore: options.usageStore,
      checkCreditBudget: options.checkCreditBudget,
      analytics: options.analytics,
      connectorStore: options.connectorStore,
      mcpSettingsStore: options.mcpSettingsStore,
      assistantConnectorStore: options.assistantConnectorStore,
      connectorGrantStore: options.connectorGrantStore,
      connectorInstanceStore: options.connectorInstanceStore,
      workspaceToolPolicyStore: options.workspaceToolPolicyStore,
      knowledgeStore: options.knowledgeStore,
      knowledgeCaptureRuleStore: options.knowledgeCaptureRuleStore,
      gdriveFilesStore: options.gdriveFilesStore,
      workspaceFilesStore: options.workspaceFilesStore,
      filesApi: options.filesApi,
      readCachedFile: options.readCachedFile,
      artifactPromoter: options.artifactPromoter ?? null,
      skillStore: options.skillStore,
      workflowStore: options.workflowStore,
      workspaceSkillStore: options.workspaceSkillStore,
      workspaceSkillEnablementStore: options.workspaceSkillEnablementStore,
      workspaceSkillFilesStore: options.workspaceSkillFilesStore,
      workerManager: options.workerManager,
      episodicStore: options.episodicStore,
      sessionStateStore: options.sessionStateStore,
      crmEmailDraftStore: options.crmEmailDraftStore,
      capabilityStore: options.capabilityStore,
      hooks: {
        admitOriginalReplyTransport,
        bindDeliveryAuthority(authority) { deliveryAuthority = authority },
        sendStopped: () => sendNotice(copy.stopped),
        async onProcessingStart() {
          statusClosed = false
          cardAttempted = false
          await setStatus(copy.thinking, true)
        },
        async onStatus(message) { await setStatus(phase(message), true) },
        async onToolStart(id, name) {
          timeline.push({ id, label: toolActivity(name), done: false })
          if (timeline.length > 6) timeline.shift()
          await setStatus(toolTimeline(timeline))
        },
        async onToolInput(id, name, input) {
          const entry = timeline.find((item) => item.id === id)
          if (entry) entry.label = toolActivity(name, input)
          await setStatus(toolTimeline(timeline))
        },
        async onToolResult(results) {
          for (const block of results) {
            if (block.type !== 'tool_result') continue
            const entry = timeline.find((item) => item.id === block.toolUseId)
            if (entry) { entry.done = true; entry.failed = block.isError ?? false }
          }
          await setStatus(toolTimeline(timeline))
        },
        async onGoalAccepted(message) {
          await api.send(incoming.channelId, { post: richPost(goalAccepted(message)) }, nativeReply)
        },
        onConfirmationRequired: request => deliveryScope.run('action', async () => {
          const prompt = await sendPermission(api, incoming.channelId, nativeReply, request)
          // Detach the old status before resuming. Even if finalization fails,
          // it must never become the answer and then be recalled as a prompt.
          const card = turnCard
          const post = statusMessageId
          turnCard = undefined
          statusMessageId = undefined
          cardAttempted = false
          statusClosed = false
          const waiting = card ? card.finish(copy.waiting)
            : post ? editStatusPost(post, copy.waiting, 'terminal') : undefined
          const settled = waiting?.catch(() => {})
          const waitingId = card?.messageId ?? post
          const retire = async () => {
            await Promise.all([
              retirePrompt(prompt.retire),
              waitingId && settled?.then(() => retirePrompt(() => retirePermission(api, waitingId, card ?? false))),
            ])
          }
          // A text reply, Stop or expiry can win while the send is in flight.
          if (!channelConfirmations.bindMessage(params.scope, request.toolCallId, prompt.messageId, retire)) await retire()
          await settled
        }),
        sendResponse: (text, documents, _question, actions) => sendTrackedResponse(async () => {
          const reply = text.replace(/[\u200B-\u200D\uFEFF]/g, '').trim()
          if (!reply && !documents?.length && !actions?.length) {
            const id = await replaceStatus(copy.empty).catch(() => undefined)
              ?? (await api.send(incoming.channelId, { post: richPost(copy.empty) }, nativeReply)).messageId
            return { channelMessageId: id }
          }
          let editedMessageId: string | undefined
          if (reply && (statusMessageId || (turnCard && reply.length <= 4000))) {
            // Finalize the card, or replace the rich-text fallback in place.
            editedMessageId = await replaceStatus(reply).catch(() => undefined)
          }
          if (editedMessageId) {
            if (documents?.length || actions?.length) {
              await adapter.sendMessage(incoming.channelId, {
                text: '', documents, actions,
              }, replyOptions)
            }
            return { channelMessageId: editedMessageId }
          }
          const channelMessageId = await adapter.sendMessage(
            incoming.channelId,
            { text: reply, format: 'markdown', documents, actions },
            replyOptions,
          )
          fallbackReplySent = true
          await deliveryScope.run('recipient', () => replaceStatus(copy.sent)).catch(() => {})
          return { channelMessageId }
        }),
        async onDowngraded(resetsAt) {
          await api.send(incoming.channelId, { post: richPost(usageLimit(resetsAt)) }, nativeReply)
          return null
        },
        sendError: (error) => {
          const message = channelUserErrorText(error, copy.error.en_us)
          return sendNotice(message === copy.error.en_us ? copy.error : message)
        },
        async onCleanup() {
          if (turnCard || statusMessageId) {
            const text = fallbackReplySent ? copy.sent : copy.failed
            await deliveryScope.run('recipient', () => replaceStatus(text)).catch(() => {})
          }
        },
      },
    }).finally(async () => {
      if (turnCard) {
        const notice = fallbackReplySent ? copy.sent : copy.failed
        await deliveryScope.run('recipient', () => replaceStatus(notice)).catch(() => {})
      }
    })
  }

  return router
}

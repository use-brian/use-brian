import { listChannelRecordings, changeChannelRecording, confirmChannelRecordingOwner } from '../channel-recording.js'
import { recoverTelegramRecordingOwner } from '../channel-recording-owner.js'
import { previewTelegramRecordingRecovery, applyTelegramRecordingRecovery } from '../channel-recording-recovery.js'
import { WorkspaceAccessError } from '../workspace-access/policy.js'
/**
 * Workspace channels management routes — the Phase D operator surface.
 *
 * Lists the channels a workspace owns, edits clearance / capabilities /
 * status / name, and wires per-surface assistant routing. Channels are
 * *created* by the connect flow (`integrations.ts` → `ensureChannelForIntegration`);
 * there is no "create blank channel" endpoint here.
 *
 * Mount point: `/api` (URLs are `/api/workspaces/:workspaceId/channels...`).
 * Workspace membership is checked via `WorkspaceStore.getRole`; the channel
 * reads/writes go through `channels-store.ts`, whose `queryWithRLS` calls are
 * gated by migration 153's workspace-member + clearance RLS policy — so a
 * member below a channel's clearance simply cannot see or mutate it.
 *
 * See docs/architecture/channels/adapter-pattern.md.
 * Component tag: [COMP:api/channels-route].
 */

import { sessionKindSql } from '../session-kind.js'
import { randomBytes, randomUUID } from 'node:crypto'
import { Router } from 'express'
import type { Response } from 'express'
import { z } from 'zod'
import { canRead, maxSensitivity } from '@use-brian/agent-runtime/security/sensitivity.js'
import {
  validateSlackCredentials,
  validateTelegramCredentials,
  validateDiscordCredentials,
  validateMsTeamsCredentials,
  validateWhatsAppCloudCredentials,
  subscribeWhatsAppCloudApp,
  DEFAULT_WHATSAPP_GRAPH_API_VERSION,
  createTelegramApi,
  TELEGRAM_BOT_COMMANDS,
  createDiscordApi,
  DISCORD_APPLICATION_COMMANDS,
  createSlackApi,
} from '@use-brian/channels'
import type { WorkspaceStore } from '../db/workspace-store.js'
import type { LinkCodeStore } from '../db/link-codes.js'
import type { SkillStore } from '../db/skill-store.js'
import type { WorkflowStore } from '@use-brian/core/workflow/types.js'
import type { DiscordConnectorClient } from '../discord/connector-client.js'
import type { WhatsappConnectorClient } from '../whatsapp/connector-client.js'
import type { WechatConnectorClient } from '../wechat/connector-client.js'
import type { ChannelIdentityBindingStore, WechatPairingMode } from '../db/channel-identity-bindings.js'
import { findAssistantById } from '../db/users.js'
import { resolveLiveAccessCeilingSystem } from '../context-scope/resolve-turn-scope.js'
import { sanitize as sanitizeAnalytics, type AnalyticsLogger } from '@use-brian/core/analytics/logger.js'
import type { FeishuConnectorClient } from '../feishu/connector-client.js'
import { validateFeishuCredentials } from '../feishu/client.js'
import type { CustomChannelStore } from '../db/custom-channel-store.js'
import { mintBridgeToken, hashBridgeToken } from '../db/custom-channel-token.js'
import type {
  ChannelIntegration,
  ChannelIntegrationConfig,
  ChannelIntegrationStore,
  SeenChat,
  WhatsAppCloudCredentials,
} from '../db/channel-integrations.js'
import { deliveryAudienceAuthorityChanged } from '../db/channel-integrations.js'
import {
  whatsappCloudManagedGroupStore,
  type WhatsAppCloudManagedGroup,
  type WhatsAppCloudManagedGroupStore,
} from '../db/whatsapp-cloud-managed-groups.js'
import {
  createWhatsAppCloudManagedGroupsApi,
  isWhatsAppCloudNotFoundError,
} from '../whatsapp/cloud-managed-groups-client.js'
import {
  listChannelsForWorkspace,
  listFeishuPrivateChatsForRouting,
  getChannelForUser,
  updateChannel,
  deleteChannel,
  listChannelAssistants,
  attachAssistant,
  detachAssistant,
  updateChannelAssistant,
  findOrCreateChannelForWorkspaceConnect,
  resolveRoutingForSurface,
  type Channel,
  type ChannelAssistant,
} from '../db/channels-store.js'
import { ensureSlackConnectorInstance } from '../ingest/slack-connector-instance.js'
import { ensureMsTeamsConnectorInstance } from '../ingest/msteams-connector-instance.js'
import { ensureFeishuConnectorInstance } from '../ingest/feishu-connector-instance.js'
import { query, queryWithRLS } from '../db/client.js'
import { providerChannelIdFromSession } from '../db/sessions.js'
import {
  buildWorkspaceNativeSlashCommands,
  syncChannelNativeSlashCommands,
} from './native-slash-commands.js'

// Per-integration behavior config accepted by `PATCH .../channels/:id/config`.
// Mirrors the `ChannelIntegrationConfig` type (db/channel-integrations.ts).
// Lives here (open) since the workspace-channels surface moved into the open
// core; the closed per-assistant `integrations.ts` route imports it from here
// so the two surfaces stay on one schema.

const requireMentionOverrideSchema = z.object({
  chatId: z.string().min(1).max(64),
  topicId: z.union([z.number().int().min(1), z.null()]).optional(),
}).strict()

export const deliveryAudienceBindingInputSchema = z.object({
  channelId: z.string().min(1).max(256),
  audienceType: z.enum(['individual', 'group']),
  clearance: z.enum(['public', 'internal', 'confidential']),
  inputClearance: z.enum(['public', 'internal', 'confidential']).nullable().optional(),
  compartments: z.array(z.string().min(1).max(128)).max(100),
  projectIds: z.array(z.string().uuid()).max(100),
  recipientUserId: z.string().uuid().nullable().optional(),
  expiresAt: z.string().datetime().nullable().optional(),
  companyWide: z.boolean().optional(),
}).strict().refine(
  // Company-wide replaces the Team/Project lists; carrying both would make
  // the stored cap ambiguous. A private destination is already its
  // recipient's own access, so company-wide applies to groups only.
  (binding) => binding.companyWide !== true
    || (binding.compartments.length === 0 && binding.projectIds.length === 0
      && binding.audienceType === 'group' && !binding.recipientUserId),
  { message: 'companyWide requires a group binding with no Teams or Projects', path: ['companyWide'] },
).refine(
  (binding) => binding.inputClearance == null || (
    binding.audienceType === 'group' && !binding.recipientUserId
    && canRead(binding.clearance, binding.inputClearance)
  ),
  { message: 'The group input tier must fit the approved audience clearance', path: ['inputClearance'] },
)

export const channelConfigSchema = z.object({
  replyInThread: z.boolean().optional(),
  ackReaction: z.string().max(50).optional(),
  requireMention: z.boolean().optional(),
  allowAssistantConnectorTools: z.boolean().optional(),
  // Telegram BYO only — per-chat / per-topic overrides that flip the
  // `requireMention` default. A null topicId means "whole chat".
  requireMentionOverrides: z.array(requireMentionOverrideSchema).max(500).optional(),
  userAccessMode: z.enum(['allow_all', 'allowlist', 'blocklist', 'group_members']).optional(),
  allowedUserIds: z.array(z.string().max(50)).max(100).optional(),
  allowGuestConnectorTools: z.boolean().optional(),
  allowTrustedGuestFullAccess: z.boolean().optional(),
  deliveryAudienceBindings: z.array(deliveryAudienceBindingInputSchema).max(500).optional(),
  blockedUserIds: z.array(z.string().max(50)).max(100).optional(),
  whatsappCloudAllowAllGroupMembers: z.boolean().optional(),
}).strict()

const WHATSAPP_E164_DIGITS = /^[1-9]\d{7,14}$/

export function normalizeWhatsAppPhoneNumber(value: string): string | null {
  const trimmed = value.trim()
  if (!/^\+?[\d\s().-]+$/.test(trimmed)) return null
  const rawDigits = trimmed.replace(/\D/g, '')
  const digits = trimmed.startsWith('00') ? rawDigits.slice(2) : rawDigits
  return WHATSAPP_E164_DIGITS.test(digits) ? digits : null
}

function normalizeWhatsAppPhoneNumbers(values: string[]): string[] | null {
  const normalized: string[] = []
  for (const value of values) {
    const phoneNumber = normalizeWhatsAppPhoneNumber(value)
    if (!phoneNumber) return null
    if (!normalized.includes(phoneNumber)) normalized.push(phoneNumber)
  }
  return normalized
}

export type ChannelsRouteOptions = {
  workspaceStore: WorkspaceStore
  skillStore?: SkillStore
  workflowStore?: WorkflowStore
  /**
   * Channel-integration store — supplies each channel's per-integration
   * behavior `config` AND backs the workspace-scoped channel connect
   * endpoints (POST `.../channels/slack` + `/telegram`) plus the `PATCH
   * .../config` endpoint. Optional: when the server has no
   * `CHANNEL_CREDENTIAL_KEY` the store can't be built — channels are then
   * listed without `config` and the connect / config endpoints return 503.
   */
  integrationStore?: ChannelIntegrationStore
  /**
   * Public API base URL — required for the Telegram connect endpoint to
   * register the channel's webhook with Telegram
   * (`${apiUrl}/webhook/telegram/${channelId}`). Telegram connect returns 503
   * if missing; Slack connect works without it (the user registers the URL
   * manually in their Slack app).
   */
  apiUrl?: string
  /**
   * Discord Gateway connector client. Required for the Discord connect endpoint
   * (POST `.../channels/discord`): after the integration is saved, the API tells
   * the connector to open the bot's Gateway socket. Discord connect returns 503
   * if missing.
   */
  discordConnector?: DiscordConnectorClient
  /** WhatsApp BYON connector bridge, used to tear down sockets on delete. */
  whatsappConnector?: WhatsappConnectorClient
  /**
   * WeChat iLink connector bridge. Required for the WeChat QR pairing
   * endpoints (POST `.../channels/wechat/pairing` + status/verify-code) and
   * used to start/stop the per-channel long-poll loop. WeChat connect
   * returns 503 if missing. See docs/architecture/channels/wechat.md.
   */
  wechatConnector?: WechatConnectorClient
  /**
   * Canonical channel identity store (migration 743). Required for WeChat
   * pairing finalize, transport invalidation and binding revocation.
   */
  identityStore?: ChannelIdentityBindingStore
  /** Metadata-only audit events (e.g. `wechat_binding_revoked`). */
  analytics?: AnalyticsLogger
  /** Feishu/Lark long-connection bridge used to start/stop inbound delivery. */
  feishuConnector?: FeishuConnectorClient
  /**
   * Custom (bridge-driven) channel state + outbox store. Required for the
   * custom channel endpoints (POST `.../channels/custom`, rotate-token,
   * state, input, disconnect); they return 503 if missing. See
   * docs/architecture/channels/custom-channel.md.
   */
  customChannelStore?: CustomChannelStore
  /**
   * Hosted default Telegram bot token (`env.TELEGRAM_BOT_TOKEN`). Fallback bot
   * for resolving display names of sessions-derived telegram delivery
   * destinations when the workspace has no BYO bot (or its bot isn't in the
   * chat). Optional — a deployment without a default bot skips resolution and
   * the picker shows raw chat ids.
   */
  telegramBotToken?: string
  /** One-time BYO Telegram account pairing. */
  ownerPairing?: {
    enabled: boolean
    /** OSS setup cannot finish without an owner route; hosted keeps routing optional. */
    requiredOnConnect?: boolean
    linkCodeStore: LinkCodeStore
  }
  /** Injectable seam for the managed-group ledger. */
  whatsappCloudManagedGroupStore?: WhatsAppCloudManagedGroupStore
}

const updateSchema = z.object({
  clearance: z.enum(['public', 'internal', 'confidential']).optional(),
  enabledCapabilities: z.array(z.enum(['chat', 'broadcast', 'ingest'])).optional(),
  status: z.enum(['active', 'revoked', 'invalid']).optional(),
  displayName: z.string().min(1).max(200).optional(),
}).strict()

const attachSchema = z.object({
  feishuMemberId: z.string().uuid().optional(),
  assistantId: z.string().uuid(),
  externalSurfaceId: z.string().min(1).max(200).nullish(),
  modelAlias: z.enum(['standard', 'pro', 'max']).optional(),
}).strict()

const updateRoutingSchema = z.object({
  modelAlias: z.enum(['standard', 'pro', 'max']).optional(),
}).strict()

const connectSlackSchema = z.object({
  botToken: z.string().startsWith('xoxb-'),
  signingSecret: z.string().min(16),
  defaultAssistantId: z.string().uuid().nullish(),
  displayName: z.string().min(1).max(200).optional(),
}).strict()

const connectTelegramSchema = z.object({
  botToken: z.string().min(1),
  defaultAssistantId: z.string().uuid().nullish(),
  displayName: z.string().min(1).max(200).optional(),
}).strict()

const connectDiscordSchema = z.object({
  botToken: z.string().min(1),
  // Ed25519 application public key — only needed if the workspace also wires
  // the HTTP Interactions transport. Ignored by the Gateway path.
  publicKey: z.string().min(1).optional(),
  defaultAssistantId: z.string().uuid().nullish(),
  displayName: z.string().min(1).max(200).optional(),
}).strict()

const connectMsTeamsSchema = z.object({
  // Azure Bot (single-tenant): Microsoft App id + client secret + tenant id.
  appId: z.string().min(1),
  appPassword: z.string().min(1),
  tenantId: z.string().min(1),
  defaultAssistantId: z.string().uuid().nullish(),
  displayName: z.string().min(1).max(200).optional(),
}).strict()

const connectFeishuSchema = z.object({
  appId: z.string().min(1).max(200),
  appSecret: z.string().min(1).max(500),
  brand: z.enum(['feishu', 'lark']),
  defaultAssistantId: z.string().uuid().nullish(),
  displayName: z.string().min(1).max(200).optional(),
}).strict()

const connectWhatsAppCloudSchema = z.object({
  accessToken: z.string().min(1),
  appSecret: z.string().min(8),
  verifyToken: z.string().min(8).max(256).optional(),
  phoneNumberId: z.string().regex(/^\d+$/),
  wabaId: z.string().regex(/^\d+$/),
  graphApiVersion: z.string().regex(/^v\d+\.\d+$/).default(DEFAULT_WHATSAPP_GRAPH_API_VERSION),
  defaultAssistantId: z.string().uuid().nullish(),
  displayName: z.string().min(1).max(200).optional(),
}).strict()

const createWhatsAppCloudGroupSchema = z.object({
  subject: z.string().trim().min(1).max(128),
}).strict()

const wechatPairStartSchema = z.object({
  /** `self` = Connect my WeChat; `admin_prepare` = Prepare for a staff member. */
  mode: z.enum(['self', 'admin_prepare']).optional(),
  defaultAssistantId: z.string().uuid().nullish(),
}).strict()

const connectCustomSchema = z.object({
  displayName: z.string().min(1).max(200),
  // Free label (`wechat-desktop`, `sms-gateway`) for display + per-kind guide.
  // An empty form field arrives as null or "" - both mean "no kind".
  kind: z.preprocess(
    (v) => (v === null || (typeof v === 'string' && v.trim() === '') ? undefined : v),
    z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9._-]*$/i).optional(),
  ),
  defaultAssistantId: z.string().uuid().nullish(),
}).strict()

const customInputSchema = z.object({
  requestId: z.string().min(1).max(200),
  value: z.string().max(4000),
}).strict()

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const wechatVerifyCodeSchema = z.object({
  // The digits the user's phone WeChat shows during pairing.
  code: z.string().min(1).max(16),
}).strict()

/**
 * Per-type plausibility of a sessions-derived destination id. Rows whose
 * `channel_id` cannot be a valid id for their `channel_type` are dropped from
 * the deliver picker's option list: the pre-fix cross-wire delivery bug minted
 * `channel_type='slack'` session rows keyed by a Telegram chat id and by an
 * internal `channels.id` UUID, and those rows persist in `sessions`. Filtering
 * server-side keeps them out of every consumer, including stale clients.
 * WhatsApp JID shapes vary too much to police — they pass through unfiltered.
 */
const TELEGRAM_DESTINATION_ID_PATTERN = /^(-?\d+)(?::(?:topic|discussion):([1-9]\d*))?$/

const DESTINATION_ID_SHAPE: Record<string, RegExp> = {
  telegram: TELEGRAM_DESTINATION_ID_PATTERN,
  slack: /^[CDG][A-Z0-9]+$/,
  feishu: /^oc_[A-Za-z0-9]+$/,
  // Only linked-number JIDs support proactive delivery today. Official Cloud
  // API phone numbers are omitted until approved template sends exist.
  whatsapp: /@/,
}

function parseTelegramDestinationId(channelId: string): {
  chatId: string
  topicId: number | null
} | null {
  const match = TELEGRAM_DESTINATION_ID_PATTERN.exec(channelId)
  if (!match) return null
  return { chatId: match[1], topicId: match[2] ? Number(match[2]) : null }
}

/** Per-`getChat` budget — naming is a nicety, never worth a slow editor load. */
const TELEGRAM_GETCHAT_TIMEOUT_MS = 1500

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms)
    p.then(
      (v) => { clearTimeout(timer); resolve(v) },
      (e) => { clearTimeout(timer); reject(e) },
    )
  })
}

function serializeChannel(
  c: Channel,
  integration?: ChannelIntegration | null,
): Record<string, unknown> {
  return {
    id: c.id,
    workspaceId: c.workspaceId,
    channelType: c.channelType,
    clearance: c.clearance,
    enabledCapabilities: c.enabledCapabilities,
    status: c.status,
    displayName: c.displayName,
    createdAt: c.createdAt.toISOString(),
    updatedAt: c.updatedAt.toISOString(),
    // Per-integration behavior config. `null` when the channel has no
    // `channel_integrations` row — the UI then renders no config section.
    integrationId: integration?.id ?? null,
    integrationStatus: integration?.status ?? null,
    integrationLabel: integration?.botUsername
      ? `@${integration.botUsername}`
      : integration?.teamName ?? null,
    // Non-secret transport discriminator. Existing WhatsApp linked-number
    // rows have no provider marker; official Meta rows are `cloud_api`.
    integrationProvider: integration?.channelType === 'whatsapp'
      && integration.botUserId
      && integration.teamId
      ? 'cloud_api'
      : null,
    config: integration?.config ?? null,
  }
}

function serializeChannelAssistant(a: ChannelAssistant): Record<string, unknown> {
  return {
    id: a.id,
    channelId: a.channelId,
    assistantId: a.assistantId,
    externalSurfaceId: a.externalSurfaceId,
    modelAlias: a.modelAlias,
    createdAt: a.createdAt.toISOString(),
  }
}

function serializeWhatsAppCloudManagedGroup(group: WhatsAppCloudManagedGroup): Record<string, unknown> {
  return {
    id: group.id,
    channelId: group.channelId,
    requestId: group.requestId,
    providerGroupId: group.providerGroupId,
    subject: group.subject,
    inviteLink: group.inviteLink,
    status: group.status,
    error: group.error,
    createdAt: group.createdAt.toISOString(),
    updatedAt: group.updatedAt.toISOString(),
  }
}

export function channelsRoutes(opts: ChannelsRouteOptions): Router {
  const router = Router()
  const managedGroups = opts.whatsappCloudManagedGroupStore ?? whatsappCloudManagedGroupStore

  /**
   * Resolve a channel by id, scoped to the URL workspace + the acting user's
   * RLS visibility. Sends 404 and returns null on miss — an unknown id, a
   * channel in another workspace, or one above the user's clearance are all
   * indistinguishable, by design.
   */
  async function loadChannel(
    userId: string,
    workspaceId: string,
    channelId: string,
    res: Response,
  ): Promise<Channel | null> {
    const channel = await getChannelForUser(userId, channelId)
    if (!channel || channel.workspaceId !== workspaceId) {
      res.status(404).json({ error: 'Channel not found' })
      return null
    }
    return channel
  }

  // Project names on the response only. loadIntegrations also feeds config
  // writes, and the ordinary channel config is visible to other members.
  async function presentChannels(
    userId: string, workspaceId: string, role: string,
    channels: Channel[], integrations: Map<string, ChannelIntegration>,
  ) {
    const ids = channels.filter(c => c.channelType === 'feishu' && c.status === 'active'
      && integrations.get(c.id)?.config.seenChats?.some(chat => chat.chatType === 'p2p')).map(c => c.id)
    const chats = ids.length && (role === 'owner' || role === 'admin')
      ? await listFeishuPrivateChatsForRouting(userId, workspaceId, ids)
      : []
    return channels.map(c => {
      const serialized = serializeChannel(c, integrations.get(c.id))
      const names = chats.filter(chat => chat.channelId === c.id)
      if (names.length) serialized.feishuPrivateChats = names.map(({ chatId, memberId, name }) => ({ chatId, memberId, name }))
      return serialized
    })
  }

  /**
   * Load the workspace's channel integrations keyed by `channelId`. A channel
   * has 0 or 1 integration. Empty when no integration store is configured.
   * RLS-gated via `listForWorkspace`.
   */
  async function loadIntegrations(
    userId: string,
    workspaceId: string,
  ): Promise<Map<string, ChannelIntegration>> {
    if (!opts.integrationStore) return new Map()
    const rows = await opts.integrationStore.listForWorkspace(userId, workspaceId)
    const hydrated = await Promise.all(rows.map(async (row) => {
      if (
        row.channelType !== 'whatsapp'
        || row.config.whatsappDisplayPhoneNumber
        || !row.botUserId
        || !row.teamId
      ) return row

      try {
        const withCredentials = await opts.integrationStore!.getForUserWithCredentials(userId, row.id)
        const credentials = withCredentials?.credentials as {
          provider?: unknown
          display_phone_number?: unknown
        } | undefined
        if (credentials?.provider !== 'cloud_api' || typeof credentials.display_phone_number !== 'string') {
          return row
        }
        return {
          ...row,
          config: {
            ...row.config,
            whatsappDisplayPhoneNumber: credentials.display_phone_number,
          },
        }
      } catch {
        return row
      }
    }))
    return new Map(hydrated.map((r) => [r.channelId, r]))
  }

  async function resolveWhatsAppCloudCredentials(
    userId: string,
    workspaceId: string,
    channelId: string,
  ): Promise<WhatsAppCloudCredentials | null> {
    if (!opts.integrationStore) return null
    const integrations = await opts.integrationStore.listForWorkspace(userId, workspaceId)
    const integration = integrations.find((row) => row.channelId === channelId && row.channelType === 'whatsapp')
    if (!integration) return null
    const withCredentials = await opts.integrationStore.getForUserWithCredentials(userId, integration.id)
    const credentials = withCredentials?.credentials as Partial<WhatsAppCloudCredentials> | undefined
    if (credentials?.provider === 'cloud_api'
      && typeof credentials.access_token === 'string'
      && typeof credentials.phone_number_id === 'string'
      && typeof credentials.graph_api_version === 'string') {
      return credentials as WhatsAppCloudCredentials
    }
    // Official rows are identifiable without decrypting secrets. Never fall
    // through to linked-number teardown if their encrypted payload is corrupt.
    if (integration.botUserId && integration.teamId) {
      throw new Error('Official WhatsApp Cloud credentials are invalid')
    }
    return null
  }

  /**
   * Resolve display names for Telegram destinations. Forum-topic channel ids
   * are split before `getChat` (Telegram only accepts the base chat id), then
   * enriched with topic names from the webhook-populated `seenChats` inventory.
   * A chat is only visible to a bot that is in it, so the workspace's BYO bot
   * is tried first, the hosted default bot second. Best-effort throughout;
   * tokens are used server-side only and never returned.
   */
  async function resolveTelegramTitles(
    userId: string,
    workspaceId: string,
    destinationIds: string[],
  ): Promise<Map<string, string>> {
    const names = new Map<string, string>()
    const parsed = destinationIds.flatMap((channelId) => {
      const destination = parseTelegramDestinationId(channelId)
      return destination ? [{ channelId, ...destination }] : []
    })
    if (parsed.length === 0) return names

    let integrations: ChannelIntegration[] = []
    const tokens: string[] = []
    if (opts.integrationStore) {
      try {
        integrations = await opts.integrationStore.listForWorkspace(userId, workspaceId)
      } catch (err) {
        console.warn('[channels/channel-destinations] BYO telegram lookup failed:', err instanceof Error ? err.message : err)
      }
    }

    const seenByChatId = new Map<string, SeenChat>()
    for (const integration of integrations.filter((r) => r.channelType === 'telegram')) {
      for (const chat of integration.config.seenChats ?? []) {
        const current = seenByChatId.get(chat.chatId)
        if (!current) {
          seenByChatId.set(chat.chatId, chat)
          continue
        }
        const topics = new Map(current.topics.map((topic) => [topic.topicId, topic]))
        for (const topic of chat.topics) {
          const existing = topics.get(topic.topicId)
          if (!existing) {
            topics.set(topic.topicId, topic)
            continue
          }
          const incomingIsNewer = topic.lastSeenAt >= existing.lastSeenAt
          topics.set(topic.topicId, incomingIsNewer
            ? { ...topic, name: topic.name ?? existing.name }
            : { ...existing, name: existing.name ?? topic.name })
        }
        const incomingIsNewer = chat.lastSeenAt >= current.lastSeenAt
        seenByChatId.set(chat.chatId, {
          ...current,
          chatTitle: incomingIsNewer
            ? chat.chatTitle ?? current.chatTitle
            : current.chatTitle ?? chat.chatTitle,
          isForum: current.isForum || chat.isForum,
          topics: [...topics.values()],
          lastSeenAt: incomingIsNewer ? chat.lastSeenAt : current.lastSeenAt,
        })
      }
    }
    const unresolvedChatIds = [...new Set(
      parsed
        .filter(({ chatId }) => !seenByChatId.get(chatId)?.chatTitle)
        .map(({ chatId }) => chatId),
    )]

    if (unresolvedChatIds.length > 0 && opts.integrationStore) {
      const telegramIntegrations = integrations.filter(
        (r) => r.channelType === 'telegram' && r.status === 'active',
      )
      const byoTokens = await Promise.all(telegramIntegrations.map(async (telegram) => {
        try {
          const withCreds = await opts.integrationStore!.getForUserWithCredentials(userId, telegram.id)
          return withCreds && (withCreds.credentials as { bot_token?: string }).bot_token
        } catch (err) {
          console.warn('[channels/channel-destinations] BYO telegram credential lookup failed:', err instanceof Error ? err.message : err)
          return undefined
        }
      }))
      for (const byoToken of byoTokens) {
        if (byoToken && !tokens.includes(byoToken)) tokens.push(byoToken)
      }
    }
    if (opts.telegramBotToken && !tokens.includes(opts.telegramBotToken)) tokens.push(opts.telegramBotToken)

    const chatNames = new Map<string, string>()
    const apis = tokens.map((token) => createTelegramApi({ token }))
    await Promise.all(unresolvedChatIds.map(async (chatId) => {
      try {
        const name = await Promise.any(apis.map(async (api) => {
          const chat = await withTimeout(api.getChat(chatId), TELEGRAM_GETCHAT_TIMEOUT_MS)
          const personal = [chat.first_name, chat.last_name].filter(Boolean).join(' ')
          const name = chat.title ?? (personal || (chat.username ? `@${chat.username}` : ''))
          if (!name) throw new Error('Telegram chat has no display name')
          return name
        }))
        chatNames.set(chatId, name)
      } catch {
        // No configured bot could resolve this chat within the shared timeout.
      }
    }))

    for (const { channelId, chatId, topicId } of parsed) {
      const seen = seenByChatId.get(chatId)
      const chatTitle = seen?.chatTitle ?? chatNames.get(chatId) ?? null
      if (topicId == null) {
        if (chatTitle) names.set(channelId, chatTitle)
        continue
      }
      const topicName = seen?.topics.find((topic) => topic.topicId === topicId)?.name
      names.set(channelId, `${chatTitle ?? chatId} › ${channelId.includes(':discussion:') ? `discussion #${topicId}` : topicName ?? `#${topicId}`}`)
    }
    return names
  }

  // GET /workspaces/:workspaceId/channel-destinations — recent distinct
  // (channel_type, channel_id) tuples from `sessions` joined to the
  // workspace's assistants. Powers the workflow editor's "deliver to"
  // picker so authors can pick a known chat the assistant has spoken in.
  // Excludes the `notifications` placeholder channel id. Rows failing the
  // per-type id-shape check are dropped (see DESTINATION_ID_SHAPE), and
  // Telegram chat/topic ids are resolved via `getChat` + `seenChats` — both
  // documented in docs/architecture/features/workflow.md → "Deliver
  // destination picker (web builder)".
  // [COMP:api/channel-destinations-route]
  router.get('/workspaces/:workspaceId/channel-destinations', async (req, res) => {
    const userId = (req as { userId?: string }).userId
    if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return }
    const { workspaceId } = req.params
    const role = await opts.workspaceStore.getRole(userId, workspaceId)
    if (!role) { res.status(403).json({ error: 'Not a member of this workspace' }); return }

    const result = await queryWithRLS<{
      channelType: string
      channelId: string
      title: string | null
      lastActiveAt: Date
    }>(
      userId,
      `SELECT DISTINCT ON (s.channel_type, s.channel_id)
         s.channel_type    AS "channelType",
         s.channel_id      AS "channelId",
         s.title           AS "title",
         s.last_active_at  AS "lastActiveAt"
       FROM sessions s
       JOIN assistants a ON a.id = s.assistant_id
       WHERE a.workspace_id = $1
         AND ${sessionKindSql.proactiveDeliveryTransport('s')}
         AND ${sessionKindSql.notInbox('s')}
       ORDER BY s.channel_type, s.channel_id, s.last_active_at DESC
       LIMIT 200`,
      [workspaceId],
    )
    // Slack and Feishu sessions are thread-qualified in storage, but workflow delivery
    // targets a provider channel (threading is a separate deliver option).
    // Normalize before validation and collapse several thread sessions from
    // the same channel to the newest destination row.
    const destinations = new Map<string, (typeof result.rows)[number]>()
    for (const row of result.rows) {
      const normalized = {
        ...row,
        channelId: providerChannelIdFromSession(row.channelType, row.channelId),
      }
      const key = `${normalized.channelType}:${normalized.channelId}`
      const existing = destinations.get(key)
      if (!existing || normalized.lastActiveAt.getTime() > existing.lastActiveAt.getTime()) {
        destinations.set(key, normalized)
      }
    }
    const rows = [...destinations.values()].filter((r) => {
      const shape = DESTINATION_ID_SHAPE[r.channelType]
      return !shape || shape.test(r.channelId)
    })
    const telegramIdsToResolve = [...new Set(
      rows
        .filter((r) => r.channelType === 'telegram'
          && (!r.title || parseTelegramDestinationId(r.channelId)?.topicId != null))
        .map((r) => r.channelId),
    )]
    const telegramNames = await resolveTelegramTitles(userId, workspaceId, telegramIdsToResolve)
    let messagingIntegrations: ChannelIntegration[] = []
    if (opts.integrationStore) {
      try {
        messagingIntegrations = (await opts.integrationStore.listForWorkspace(userId, workspaceId))
          .filter((integration) => integration.status === 'active')
      } catch {
        // Destination discovery stays best-effort; unresolved rows remain usable
        // through the shared/default bot path.
      }
    }
    res.json({
      destinations: rows.flatMap((r) => {
        const title = parseTelegramDestinationId(r.channelId)?.topicId != null
          ? telegramNames.get(r.channelId) ?? r.title
          : r.title ?? telegramNames.get(r.channelId) ?? null
        const base = {
          channelType: r.channelType,
          channelId: r.channelId,
          title,
          lastActiveAt: r.lastActiveAt.toISOString(),
        }
        if (r.channelType === 'telegram') {
          const parsed = parseTelegramDestinationId(r.channelId)
          const owners = parsed
            ? messagingIntegrations.filter((integration) =>
              integration.channelType === 'telegram' &&
              integration.config.seenChats?.some((chat) => chat.chatId === parsed.chatId),
            )
            : []
          if (owners.length === 0) return [{ ...base, channelIntegrationId: null, integrationLabel: null }]
          return owners.map((integration) => ({
            ...base,
            channelIntegrationId: integration.id,
            integrationLabel: integration.botUsername ? `@${integration.botUsername}` : integration.teamName,
          }))
        }
        if (r.channelType === 'feishu') {
          const owners = messagingIntegrations.filter((integration) =>
            integration.channelType === 'feishu' &&
            integration.config.seenChats?.some((chat) => chat.chatId === r.channelId),
          )
          if (owners.length === 0) return [{ ...base, channelIntegrationId: null, integrationLabel: null }]
          return owners.map((integration) => ({
            ...base,
            channelIntegrationId: integration.id,
            integrationLabel: integration.teamName,
          }))
        }
        return [base]
      }),
    })
  })

  // GET /workspaces/:workspaceId/slack-channels — the workspace's Slack
  // channels by NAME, resolved live via Slack `conversations.list`, so the
  // workflow deliver picker can show real channel names (`#dev-work`) instead
  // of raw ids and can never surface a non-Slack id (a Telegram chat id or an
  // internal `channels.id` from the old cross-wire bug simply isn't a Slack
  // channel, so it never appears). Member channels first. Best-effort: an
  // empty list when Slack isn't connected or the enumeration fails — the
  // picker then falls back to its custom-id input.
  // The resolved bot token is used server-side only and never returned.
  // [COMP:api/slack-channels-route]
  router.get('/workspaces/:workspaceId/slack-channels', async (req, res) => {
    const userId = (req as { userId?: string }).userId
    if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return }
    const { workspaceId } = req.params
    const role = await opts.workspaceStore.getRole(userId, workspaceId)
    if (!role) { res.status(403).json({ error: 'Not a member of this workspace' }); return }
    if (!opts.integrationStore) { res.json({ channels: [] }); return }

    try {
      const rows = await opts.integrationStore.listForWorkspace(userId, workspaceId)
      const slack = rows.find((r) => r.channelType === 'slack')
      if (!slack) { res.json({ channels: [] }); return }
      const withCreds = await opts.integrationStore.getForUserWithCredentials(userId, slack.id)
      const botToken = withCreds && (withCreds.credentials as { bot_token?: string }).bot_token
      if (!botToken) { res.json({ channels: [] }); return }

      const { channels } = await createSlackApi({ botToken }).conversationsList()
      const usable = channels
        .filter((c) => !c.isArchived)
        // Member channels first (postable without a join), then by name.
        .sort((a, b) => (a.isMember === b.isMember ? a.name.localeCompare(b.name) : a.isMember ? -1 : 1))
        .map((c) => ({ id: c.id, name: c.name, isMember: c.isMember }))
      res.json({ channels: usable })
    } catch (err) {
      console.warn('[channels/slack-channels] failed:', err instanceof Error ? err.message : err)
      res.json({ channels: [] })
    }
  })

  // GET /workspaces/:workspaceId/channels — list the workspace's channels,
  // each enriched with its integration's behavior `config` + `integrationId`.
  router.get('/workspaces/:workspaceId/channels', async (req, res) => {
    const userId = (req as { userId?: string }).userId
    if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return }
    const { workspaceId } = req.params

    const role = await opts.workspaceStore.getRole(userId, workspaceId)
    if (!role) { res.status(403).json({ error: 'Not a member of this workspace' }); return }

    const channels = await listChannelsForWorkspace(userId, workspaceId)
    const integrations = await loadIntegrations(userId, workspaceId)
    res.json({
      channels: await presentChannels(userId, workspaceId, role, channels, integrations),
    })
  })

  router.get('/workspaces/:workspaceId/slash-commands', async (req, res) => {
    const userId = (req as { userId?: string }).userId
    if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return }
    const { workspaceId } = req.params

    const role = await opts.workspaceStore.getRole(userId, workspaceId)
    if (!role) { res.status(403).json({ error: 'Not a member of this workspace' }); return }

    const catalog = await buildWorkspaceNativeSlashCommands({
      userId,
      workspaceId,
      skillStore: opts.skillStore,
      workflowStore: opts.workflowStore,
    })
    res.json(catalog)
  })

  router.post('/workspaces/:workspaceId/channels/:channelId/slash-commands/sync', async (req, res) => {
    const userId = (req as { userId?: string }).userId
    if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return }
    const { workspaceId, channelId } = req.params

    const role = await opts.workspaceStore.getRole(userId, workspaceId)
    if (!role) { res.status(403).json({ error: 'Not a member of this workspace' }); return }

    const channel = await loadChannel(userId, workspaceId, channelId, res)
    if (!channel) return
    if (channel.channelType !== 'telegram' && channel.channelType !== 'discord') {
      res.status(400).json({ error: 'Slash command sync is only supported for Telegram and Discord channels' })
      return
    }
    if (!opts.integrationStore) {
      res.status(503).json({ error: 'Channel integrations are not configured on this server' })
      return
    }

    const integrations = await opts.integrationStore.listForWorkspace(userId, workspaceId)
    const integration = integrations.find((row) =>
      row.channelId === channelId && row.channelType === channel.channelType)
    if (!integration) {
      res.status(404).json({ error: 'Channel integration not found' })
      return
    }
    const withCredentials = await opts.integrationStore.getForUserWithCredentials(userId, integration.id)
    if (
      !withCredentials
      || withCredentials.id !== integration.id
      || withCredentials.channelId !== channelId
      || withCredentials.channelType !== channel.channelType
    ) {
      res.status(404).json({ error: 'Channel integration credentials not found' })
      return
    }
    const botToken = (withCredentials.credentials as { bot_token?: unknown }).bot_token
    if (
      typeof botToken !== 'string'
      || botToken.length === 0
      || (channel.channelType === 'discord' && !withCredentials.botUserId)
    ) {
      res.status(404).json({ error: 'Channel integration credentials not found' })
      return
    }

    const catalog = await buildWorkspaceNativeSlashCommands({
      userId,
      workspaceId,
      skillStore: opts.skillStore,
      workflowStore: opts.workflowStore,
    })
    try {
      await syncChannelNativeSlashCommands({
        catalog,
        integration: withCredentials,
        credentials: withCredentials.credentials,
      })
    } catch (err) {
      console.error('[channels] slash command sync failed:', err)
      res.status(502).json({ error: 'Failed to sync slash commands' })
      return
    }

    res.json({
      commandCount: catalog.commands.length,
      omittedCount: catalog.omitted.length,
    })
  })

  // GET /workspaces/:workspaceId/channels/:channelId
  router.get('/workspaces/:workspaceId/channels/:channelId', async (req, res) => {
    const userId = (req as { userId?: string }).userId
    if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return }
    const { workspaceId, channelId } = req.params

    const role = await opts.workspaceStore.getRole(userId, workspaceId)
    if (!role) { res.status(403).json({ error: 'Not a member of this workspace' }); return }

    const channel = await loadChannel(userId, workspaceId, channelId, res)
    if (!channel) return
    const integrations = await loadIntegrations(userId, workspaceId)
    res.json({ channel: (await presentChannels(userId, workspaceId, role, [channel], integrations))[0] })
  })

  router.get('/workspaces/:workspaceId/channels/:channelId/whatsapp-cloud/groups', async (req, res) => {
    const userId = (req as { userId?: string }).userId
    if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return }
    const { workspaceId, channelId } = req.params
    const role = await opts.workspaceStore.getRole(userId, workspaceId)
    if (!role) { res.status(403).json({ error: 'Not a member of this workspace' }); return }
    const channel = await loadChannel(userId, workspaceId, channelId, res)
    if (!channel) return
    if (!opts.integrationStore) {
      res.status(503).json({ error: 'Channel integrations are not configured on this server' })
      return
    }

    try {
      const credentials = await resolveWhatsAppCloudCredentials(userId, workspaceId, channelId)
      if (channel.channelType !== 'whatsapp' || !credentials) {
        res.status(404).json({ error: 'Official WhatsApp Cloud channel not found' })
        return
      }
      const groups = await managedGroups.listByChannel(userId, channelId)
      res.json({ groups: groups.map(serializeWhatsAppCloudManagedGroup) })
    } catch (err) {
      console.error('[channels] WhatsApp managed groups list failed:', err)
      res.status(500).json({ error: 'Failed to list managed WhatsApp groups' })
    }
  })

  router.post('/workspaces/:workspaceId/channels/:channelId/whatsapp-cloud/groups', async (req, res) => {
    const userId = (req as { userId?: string }).userId
    if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return }
    const { workspaceId, channelId } = req.params
    const role = await opts.workspaceStore.getRole(userId, workspaceId)
    if (!role) { res.status(403).json({ error: 'Not a member of this workspace' }); return }
    const parsed = createWhatsAppCloudGroupSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid input', detail: parsed.error.message })
      return
    }
    const channel = await loadChannel(userId, workspaceId, channelId, res)
    if (!channel) return
    if (!opts.integrationStore) {
      res.status(503).json({ error: 'Channel integrations are not configured on this server' })
      return
    }

    let credentials: WhatsAppCloudCredentials | null
    try {
      credentials = await resolveWhatsAppCloudCredentials(userId, workspaceId, channelId)
    } catch (err) {
      console.error('[channels] WhatsApp Cloud credential resolution failed:', err)
      res.status(500).json({ error: 'Failed to resolve WhatsApp Cloud credentials' })
      return
    }
    if (channel.channelType !== 'whatsapp' || !credentials) {
      res.status(404).json({ error: 'Official WhatsApp Cloud channel not found' })
      return
    }

    const pendingGroup = await managedGroups.createPending(userId, channelId, parsed.data.subject)
    let requestId: string
    try {
      const api = createWhatsAppCloudManagedGroupsApi({
        accessToken: credentials.access_token,
        phoneNumberId: credentials.phone_number_id,
        graphApiVersion: credentials.graph_api_version,
      })
      requestId = (await api.createGroup(parsed.data.subject)).requestId
    } catch (err) {
      await managedGroups.deletePending(userId, pendingGroup.id).catch((cleanupError) => {
        console.error('[channels] WhatsApp managed group pending cleanup failed:', cleanupError)
      })
      console.error('[channels] WhatsApp managed group create failed:', err)
      res.status(502).json({ error: 'Meta could not create the WhatsApp group' })
      return
    }

    try {
      const group = await managedGroups.attachRequestId(userId, pendingGroup.id, requestId)
      res.status(202).json({ group: serializeWhatsAppCloudManagedGroup(group) })
    } catch (err) {
      console.error('[channels] WhatsApp managed group request persistence failed:', err)
      res.status(500).json({ error: 'Meta accepted the group request but it could not be persisted' })
    }
  })

  // PATCH /workspaces/:workspaceId/channels/:channelId — clearance,
  // enabled capabilities, status, display name. RLS rejects raising the
  // clearance above the acting user's own tier.
  router.patch('/workspaces/:workspaceId/channels/:channelId', async (req, res) => {
    const userId = (req as { userId?: string }).userId
    if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return }
    const { workspaceId, channelId } = req.params

    const role = await opts.workspaceStore.getRole(userId, workspaceId)
    if (!role) { res.status(403).json({ error: 'Not a member of this workspace' }); return }

    const parsed = updateSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid update', detail: parsed.error.message })
      return
    }

    // Renaming is a team-admin right. `display_name` is the one field on this
    // row that every member reads — the Studio rail, the workflow deliver
    // picker and the assistant's own channel list all label the channel by it,
    // so a rename is a workspace-wide edit, not a personal preference. RLS
    // cannot express this (its channels policy is membership + clearance), so
    // the gate lives here; clearance and capabilities stay open to any member
    // exactly as before.
    if (
      parsed.data.displayName !== undefined &&
      role !== 'owner' &&
      role !== 'admin'
    ) {
      res.status(403).json({
        error: 'rename_requires_admin',
        detail: 'Only the workspace owner or an admin can rename a channel.',
      })
      return
    }

    const channel = await loadChannel(userId, workspaceId, channelId, res)
    if (!channel) return

    let updated
    try {
      updated = await updateChannel(userId, channelId, parsed.data)
    } catch (err) {
      // pg code 42501 = RLS WITH CHECK rejected the new row. The channels
      // policy's WITH CHECK forbids raising `clearance` above the acting
      // member's own tier — surface that as 403 instead of bubbling to 500.
      if ((err as { code?: string }).code === '42501') {
        res.status(403).json({
          error: 'clearance_exceeds_member_tier',
          detail:
            "You can't set the channel's clearance higher than your own member clearance.",
        })
        return
      }
      throw err
    }
    if (!updated) {
      res.status(403).json({ error: 'Not authorized to update this channel' })
      return
    }
    const integrations = await loadIntegrations(userId, workspaceId)
    res.json({ channel: (await presentChannels(userId, workspaceId, role, [updated], integrations))[0] })
  })

  // Reviewed historical release is separate from ordinary recorder confirmation.
  router.get('/workspaces/:workspaceId/channels/:channelId/recordings/legacy-recovery', async (req, res) => {
    const actorId = (req as { userId?: string }).userId
    if (!actorId) { res.status(401).json({ error: 'Unauthorized' }); return }
    const { workspaceId, channelId } = req.params
    if (!await loadChannel(actorId, workspaceId, channelId, res)) return
    res.json(await previewTelegramRecordingRecovery({ actorId, workspaceId, channelId }))
  })
  router.post('/workspaces/:workspaceId/channels/:channelId/recordings/legacy-recovery', async (req, res) => {
    const actorId = (req as { userId?: string }).userId
    if (!actorId) { res.status(401).json({ error: 'Unauthorized' }); return }
    const { workspaceId, channelId } = req.params
    if (!await loadChannel(actorId, workspaceId, channelId, res)) return
    const parsed = z.object({ sessionId: z.string().uuid(), snapshotToken: z.string().regex(/^[a-f0-9]{64}$/),
      confirmConnectedByMe: z.literal(true), confirmHistoryReview: z.literal(true) }).strict().safeParse(req.body)
    if (!parsed.success) { res.status(400).json({ error: 'recording_recovery_confirmation_required' }); return }
    try { res.json(await applyTelegramRecordingRecovery({ actorId, workspaceId, channelId, ...parsed.data })) }
    catch (error) {
      if (!(error instanceof WorkspaceAccessError) && (error as { code?: string }).code !== '42501' && (error as { code?: string }).code !== '23505') throw error
      res.status(409).json({ error: 'recording_recovery_unavailable' })
    }
  })
  // Owner commands use the same channel visibility gate as channel settings.
  router.get('/workspaces/:workspaceId/channels/:channelId/recordings', async (req, res) => {
    const actorId = (req as { userId?: string }).userId
    if (!actorId) { res.status(401).json({ error: 'Unauthorized' }); return }
    const { workspaceId, channelId } = req.params
    if (!await loadChannel(actorId, workspaceId, channelId, res)) return
    const row = (await query<{ id: string; ownerId: string | null }>(`SELECT id,recording_owner_user_id AS "ownerId" FROM channel_integrations WHERE channel_id=$1 AND channel_type='telegram'`, [channelId])).rows[0]
    if (!row) { res.status(404).json({ error: 'not_found' }); return }
    if (!row.ownerId) {
      await recoverTelegramRecordingOwner(row.id)
      row.ownerId = (await query<{ ownerId: string | null }>(
        'SELECT recording_owner_user_id AS "ownerId" FROM channel_integrations WHERE id=$1', [row.id],
      )).rows[0]?.ownerId ?? null
    }
    const ownership = row.ownerId === actorId ? 'mine' : row.ownerId ? 'other' : 'needs_confirmation'
    res.json({ ownership, recordings: ownership === 'mine' ? await listChannelRecordings(row.id, actorId) : [] })
  })
  router.post('/workspaces/:workspaceId/channels/:channelId/recording-owner', async (req, res) => {
    const actorId = (req as { userId?: string }).userId
    if (!actorId) { res.status(401).json({ error: 'Unauthorized' }); return }
    const { workspaceId, channelId } = req.params
    if (!await loadChannel(actorId, workspaceId, channelId, res)) return
    if (req.body?.confirmConnectedByMe !== true) { res.status(400).json({ error: 'owner_confirmation_required' }); return }
    const row = (await query<{ id: string }>('SELECT id FROM channel_integrations WHERE channel_id=$1', [channelId])).rows[0]
    if (!row) { res.status(404).json({ error: 'not_found' }); return }
    try { await confirmChannelRecordingOwner(row.id, actorId); res.json({ ok: true }) }
    catch { res.status(409).json({ error: 'recording_destination_unavailable' }) }
  })
  router.patch('/workspaces/:workspaceId/channels/:channelId/recordings/:recordingId', async (req, res) => {
    const actorId = (req as { userId?: string }).userId
    if (!actorId) { res.status(401).json({ error: 'Unauthorized' }); return }
    const { workspaceId, channelId, recordingId } = req.params
    if (!await loadChannel(actorId, workspaceId, channelId, res)) return
    const parsed = z.object({ revision: z.number().int().positive(), enabled: z.boolean(),
      destination: z.enum(['personal','workspace']), projectId: z.string().uuid().nullable() }).strict().safeParse(req.body)
    if (!parsed.success) { res.status(400).json({ error: 'invalid_recording_policy' }); return }
    const row = (await query<{ id: string }>('SELECT id FROM channel_integrations WHERE channel_id=$1', [channelId])).rows[0]
    if (!row) { res.status(404).json({ error: 'not_found' }); return }
    try { res.json(await changeChannelRecording({ ...parsed.data, integrationId: row.id, actorId, id: recordingId })) }
    catch { res.status(409).json({ error: 'recording_destination_unavailable' }) }
  })

  // PATCH /workspaces/:workspaceId/channels/:channelId/config — the
  // per-integration behavior config (require-@mention, allow/blocklist, ack
  // reaction, reply-in-thread, per-chat mention overrides). Writes the
  // channel's `channel_integrations.config` JSONB. See
  // docs/architecture/channels/adapter-pattern.md → "Integration Config".
  router.patch('/workspaces/:workspaceId/channels/:channelId/config', async (req, res) => {
    const userId = (req as { userId?: string }).userId
    if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return }
    const { workspaceId, channelId } = req.params

    const role = await opts.workspaceStore.getRole(userId, workspaceId)
    if (!role) { res.status(403).json({ error: 'Not a member of this workspace' }); return }

    if (!opts.integrationStore) {
      res.status(503).json({ error: 'Channel integrations are not configured on this server' })
      return
    }

    const parsed = channelConfigSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid config', detail: parsed.error.message })
      return
    }

    const channel = await loadChannel(userId, workspaceId, channelId, res)
    if (!channel) return

    const integrations = await loadIntegrations(userId, workspaceId)
    const integration = integrations.get(channelId)
    if (!integration) {
      res.status(404).json({ error: 'Channel has no integration to configure' })
      return
    }

    // Merge into the existing config so webhook-only fields (e.g. `seenChats`,
    // populated opportunistically by the BYO webhook) survive a UI PATCH that
    // doesn't echo them back. Mirrors the legacy per-assistant endpoint.
    const { deliveryAudienceBindings: _bindings, ...ordinaryPatch } = parsed.data
    let patch: ChannelIntegrationConfig = ordinaryPatch
    const isWhatsAppCloud = integration.channelType === 'whatsapp'
      && integration.botUserId
      && integration.teamId
    if (isWhatsAppCloud) {
      const allowedUserIds = parsed.data.allowedUserIds
        ? normalizeWhatsAppPhoneNumbers(parsed.data.allowedUserIds)
        : undefined
      const blockedUserIds = parsed.data.blockedUserIds
        ? normalizeWhatsAppPhoneNumbers(parsed.data.blockedUserIds)
        : undefined
      if (allowedUserIds === null || blockedUserIds === null) {
        res.status(400).json({ error: 'WhatsApp phone numbers must include a country code and contain 8 to 15 digits' })
        return
      }
      patch = {
        ...ordinaryPatch,
        ...(allowedUserIds ? { allowedUserIds } : {}),
        ...(blockedUserIds ? { blockedUserIds } : {}),
      }
    }

    if (parsed.data.deliveryAudienceBindings !== undefined) {
      if (role !== 'owner' && role !== 'admin') {
        res.status(403).json({
          error: 'delivery_audience_binding_requires_admin',
          detail: 'Only the workspace owner or an admin can approve delivery audiences.',
        })
        return
      }
      const approvedAt = new Date().toISOString()
      if (parsed.data.deliveryAudienceBindings.some((binding) => binding.inputClearance != null
        && (integration.channelType !== 'telegram' || !binding.channelId.startsWith('-')))) {
        res.status(400).json({ error: 'Input classification requires a Telegram group destination' })
        return
      }
      const existing = integration.config.deliveryAudienceBindings ?? []
      const unmatched = [...existing]
      patch = {
        ...patch,
        deliveryAudienceBindings: parsed.data.deliveryAudienceBindings.map((binding) => {
          const next = {
            version: 1 as const,
            channelId: binding.channelId,
            audienceType: binding.audienceType,
            clearance: binding.clearance,
            ...(binding.inputClearance != null ? { inputClearance: binding.inputClearance } : {}),
            compartments: [...new Set(binding.compartments)].sort(),
            projectIds: [...new Set(binding.projectIds)].sort(),
            recipientUserId: binding.recipientUserId ?? null,
            expiresAt: binding.expiresAt ?? null,
            ...(binding.companyWide === true ? { companyWide: true } : {}),
            approvedByUserId: userId,
            approvedAt,
          }
          // This PATCH replaces a list, not every entry's consent. Preserve
          // unchanged server-owned approvals, including those now invalid due
          // to an approver's demotion. An unrelated edit/removal must not turn
          // the current admin into the approver of those destinations.
          const previousIndex = unmatched.findIndex((old) =>
            old.version === 1 && old.channelId === next.channelId
            && old.audienceType === next.audienceType && old.clearance === next.clearance
            && (binding.inputClearance === undefined || old.inputClearance === (binding.inputClearance ?? undefined))
            && (old.recipientUserId ?? null) === next.recipientUserId
            && (old.expiresAt ?? null) === next.expiresAt
            && (old.companyWide === true) === (next.companyWide === true)
            && JSON.stringify([...new Set(old.compartments)].sort()) === JSON.stringify(next.compartments)
            && JSON.stringify([...new Set(old.projectIds)].sort()) === JSON.stringify(next.projectIds),
          )
          if (previousIndex >= 0) return unmatched.splice(previousIndex, 1)[0]!
          // Older clients omit an input tier even when editing the destination.
          // Preserve its policy unless the admin explicitly resets it with null.
          if (binding.inputClearance === undefined) {
            const existingInputs = existing.flatMap((old) => old.version === 1
              && old.channelId === binding.channelId && old.audienceType === binding.audienceType
              && old.inputClearance !== undefined ? [old.inputClearance] : [])
            if (existingInputs.length) next.inputClearance = maxSensitivity(...existingInputs)
          }
          return next
        }),
      }
      if (patch.deliveryAudienceBindings?.some((binding) => binding.inputClearance !== undefined
        && !canRead(binding.clearance, binding.inputClearance))) {
        res.status(400).json({ error: 'Update the group input tier when lowering the audience below it' })
        return
      }
    }

    const merged = { ...integration.config, ...patch }
    const changesTrustedGuestAuthority =
      parsed.data.allowTrustedGuestFullAccess !== undefined
      || (
        (integration.config.allowTrustedGuestFullAccess === true
          || merged.allowTrustedGuestFullAccess === true)
        && (
          parsed.data.allowedUserIds !== undefined
          || parsed.data.userAccessMode !== undefined
        )
      )
    const changesDeliveryAudienceAuthority = deliveryAudienceAuthorityChanged(
      integration.config,
      merged,
    )
    if ((changesTrustedGuestAuthority || changesDeliveryAudienceAuthority)
      && role !== 'owner' && role !== 'admin') {
      res.status(403).json({
        error: 'trusted_guest_access_requires_admin',
        detail: 'Only the workspace owner or an admin can change trusted guest full access.',
      })
      return
    }
    try {
      const updated = await opts.integrationStore.updateConfig({
        actingUserId: userId,
        id: integration.id,
        config: merged,
        ...(parsed.data.deliveryAudienceBindings !== undefined ? { replaceDeliveryAudienceBindings: true } : {}),
      })
      res.json({ channel: (await presentChannels(userId, workspaceId, role, [channel], new Map([[channelId, updated]])))[0] })
    } catch (err) {
      console.error('[channels] config update failed:', err)
      res.status(500).json({ error: 'Failed to update channel config' })
    }
  })

  // POST /workspaces/:workspaceId/channels/slack — workspace-driven connect.
  // The studio/channels "Add channel" flow's Slack tab posts here: validates
  // the bot token via Slack `auth.test`, find-or-creates the workspace channel
  // (re-install by `team_id` refreshes the existing channel), upserts the
  // encrypted credentials, optionally seeds a default `channel_assistants`
  // routing row. Returns the channel and the webhook URL the user must
  // register in their Slack app's Event Subscriptions.
  router.post('/workspaces/:workspaceId/channels/slack', async (req, res) => {
    const userId = (req as { userId?: string }).userId
    if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return }
    const { workspaceId } = req.params

    const role = await opts.workspaceStore.getRole(userId, workspaceId)
    if (!role) { res.status(403).json({ error: 'Not a member of this workspace' }); return }

    if (!opts.integrationStore) {
      res.status(503).json({ error: 'Channel integrations are not configured on this server' })
      return
    }

    const parsed = connectSlackSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid input', detail: parsed.error.message })
      return
    }

    let info
    try {
      info = await validateSlackCredentials(parsed.data.botToken)
    } catch (err) {
      res.status(400).json({
        error: 'Slack rejected the bot token',
        detail: (err as Error).message,
      })
      return
    }

    let provisioned
    try {
      provisioned = await findOrCreateChannelForWorkspaceConnect({
        workspaceId,
        channelType: 'slack',
        displayName: parsed.data.displayName ?? info.teamName,
        externalIdentity: { teamId: info.teamId },
        defaultAssistantId: parsed.data.defaultAssistantId ?? null,
      })
    } catch (err) {
      const msg = (err as Error).message
      console.error('[channels] slack channel provisioning failed:', err)
      // `channel_assistants_workspace_match` trigger rejects a cross-workspace
      // default assistant. Surface that as a 400 with the field name.
      if (msg.toLowerCase().includes('workspace')) {
        res.status(400).json({ error: 'defaultAssistantId must belong to this workspace' })
        return
      }
      res.status(500).json({ error: 'Failed to provision channel' })
      return
    }

    try {
      const integration = await opts.integrationStore.upsert({
        channelId: provisioned.channelId,
        channelType: 'slack',
        teamId: info.teamId || null,
        teamName: info.teamName,
        botUserId: info.botUserId,
        botUsername: null,
        credentials: { bot_token: parsed.data.botToken, signing_secret: parsed.data.signingSecret },
        actingUserId: userId,
      })
      // Pair with a connector_instance so the ingest engine + DB-backed
      // rules can route this channel's events (migration 182). Idempotent
      // on re-install.
      try {
        await ensureSlackConnectorInstance({
          channelIntegrationId: integration.id,
          actingUserId: userId,
          expectedIdentityGeneration: integration.identityGeneration,
        })
      } catch (err) {
        console.error('[channels] slack CI provisioning failed:', err)
      }
    } catch (err) {
      console.error('[channels] slack integration upsert failed:', err)
      res.status(500).json({ error: 'Failed to save integration' })
      return
    }

    const channel = await getChannelForUser(userId, provisioned.channelId)
    if (!channel) {
      // Should be unreachable — the user just created it under their RLS.
      res.status(500).json({ error: 'Channel created but no longer visible' })
      return
    }
    const integrations = await loadIntegrations(userId, workspaceId)
    res.status(provisioned.reused ? 200 : 201).json({
      channel: serializeChannel(channel, integrations.get(provisioned.channelId)),
      reused: provisioned.reused,
      // The webhook URL the user must register in their Slack app. We don't
      // know our public hostname without `apiUrl`; return the path and let
      // the client prefix it.
      webhookPath: `/webhook/slack/${provisioned.channelId}`,
      webhookUrl: opts.apiUrl ? `${opts.apiUrl}/webhook/slack/${provisioned.channelId}` : null,
    })
  })

  // POST /workspaces/:workspaceId/channels/telegram — workspace-driven
  // connect. Validates the bot token via Telegram `getMe`, find-or-creates
  // the workspace channel (re-install by `bot_user_id` refreshes), auto-
  // registers the webhook with Telegram against the new channel id, and
  // upserts the encrypted credentials. Optional default-assistant routing.
  router.post('/workspaces/:workspaceId/channels/telegram', async (req, res) => {
    const userId = (req as { userId?: string }).userId
    if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return }
    const { workspaceId } = req.params

    const role = await opts.workspaceStore.getRole(userId, workspaceId)
    if (!role) { res.status(403).json({ error: 'Not a member of this workspace' }); return }

    if (!opts.integrationStore) {
      res.status(503).json({ error: 'Channel integrations are not configured on this server' })
      return
    }
    if (!opts.apiUrl) {
      res.status(503).json({ error: 'Telegram connect requires apiUrl to register the webhook' })
      return
    }

    const parsed = connectTelegramSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid input', detail: parsed.error.message })
      return
    }
    if (opts.ownerPairing?.enabled && opts.ownerPairing.requiredOnConnect && !parsed.data.defaultAssistantId) {
      res.status(400).json({ error: 'Select a default assistant to pair the Telegram owner' })
      return
    }

    let info
    try {
      info = await validateTelegramCredentials(parsed.data.botToken)
    } catch (err) {
      res.status(400).json({
        error: 'Telegram rejected the bot token',
        detail: (err as Error).message,
      })
      return
    }

    let provisioned
    try {
      provisioned = await findOrCreateChannelForWorkspaceConnect({
        workspaceId,
        channelType: 'telegram',
        displayName: parsed.data.displayName ?? info.firstName,
        externalIdentity: { botUserId: String(info.botId) },
        defaultAssistantId: parsed.data.defaultAssistantId ?? null,
      })
    } catch (err) {
      const msg = (err as Error).message
      console.error('[channels] telegram channel provisioning failed:', err)
      if (msg.toLowerCase().includes('workspace')) {
        res.status(400).json({ error: 'defaultAssistantId must belong to this workspace' })
        return
      }
      res.status(500).json({ error: 'Failed to provision channel' })
      return
    }

    // Rotate the webhook secret on every connect and re-register; Telegram
    // overwrites the prior registration in place. (We can't reuse the old
    // secret on re-installs without first fetching the stored integration.)
    const webhookSecret = randomBytes(32).toString('hex')
    const webhookUrl = `${opts.apiUrl}/webhook/telegram/${provisioned.channelId}`
    try {
      const api = createTelegramApi({ token: parsed.data.botToken })
      await api.setWebhook(webhookUrl, webhookSecret)
    } catch (err) {
      res.status(500).json({
        error: 'Failed to register Telegram webhook',
        detail: (err as Error).message,
      })
      return
    }

    try {
      await opts.integrationStore.upsert({
        channelId: provisioned.channelId,
        channelType: 'telegram',
        teamId: null,
        teamName: info.firstName,
        botUserId: String(info.botId),
        botUsername: info.botUsername,
        credentials: { bot_token: parsed.data.botToken, webhook_secret: webhookSecret },
        actingUserId: userId,
      })
    } catch (err) {
      console.error('[channels] telegram integration upsert failed:', err)
      res.status(500).json({ error: 'Failed to save integration' })
      return
    }

    try {
      const catalog = await buildWorkspaceNativeSlashCommands({
        userId,
        workspaceId,
        skillStore: opts.skillStore,
        workflowStore: opts.workflowStore,
      })
      const commands = [
        ...TELEGRAM_BOT_COMMANDS,
        ...catalog.commands.map(({ name, description }) => ({ command: name, description })),
      ]
      await createTelegramApi({ token: parsed.data.botToken }).setMyCommands(commands)
      if (catalog.omitted.length > 0) {
        console.warn(`[channels] Telegram command cap omitted ${catalog.omitted.length} workspace command(s)`)
      }
    } catch (err) {
      console.warn('[channels] Telegram command registration failed:', err)
    }

    const channel = await getChannelForUser(userId, provisioned.channelId)
    if (!channel) {
      res.status(500).json({ error: 'Channel created but no longer visible' })
      return
    }
    const integrations = await loadIntegrations(userId, workspaceId)
    let pairingCode: string | null = null
    let pairingCodeExpiresAt: Date | null = null
    if (opts.ownerPairing?.enabled) {
      const routing = await resolveRoutingForSurface(provisioned.channelId, null)
      if (!routing && opts.ownerPairing.requiredOnConnect) {
        res.status(500).json({ error: 'Telegram channel has no default assistant for owner pairing' })
        return
      }
      if (routing) {
        try {
          const code = await opts.ownerPairing.linkCodeStore.create({
            userId,
            assistantId: routing.assistantId,
          })
          pairingCode = code.code
          pairingCodeExpiresAt = code.expiresAt
        } catch (err) {
          console.error('[channels] telegram owner pairing code creation failed:', err)
          res.status(500).json({ error: 'Failed to create Telegram owner pairing code' })
          return
        }
      }
    }
    res.status(provisioned.reused ? 200 : 201).json({
      channel: serializeChannel(channel, integrations.get(provisioned.channelId)),
      reused: provisioned.reused,
      botUsername: info.botUsername,
      pairingCode,
      pairingCodeExpiresAt,
    })
  })

  // POST /workspaces/:workspaceId/channels/discord — BYO Discord bot.
  // Validates the token, stores it encrypted, then asks the Gateway connector
  // to open this bot's WebSocket. See docs/architecture/channels/discord.md.
  router.post('/workspaces/:workspaceId/channels/discord', async (req, res) => {
    const userId = (req as { userId?: string }).userId
    if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return }
    const { workspaceId } = req.params

    const role = await opts.workspaceStore.getRole(userId, workspaceId)
    if (!role) { res.status(403).json({ error: 'Not a member of this workspace' }); return }

    if (!opts.integrationStore) {
      res.status(503).json({ error: 'Channel integrations are not configured on this server' })
      return
    }
    if (!opts.discordConnector) {
      res.status(503).json({ error: 'Discord connect requires the Gateway connector to be configured' })
      return
    }

    const parsed = connectDiscordSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid input', detail: parsed.error.message })
      return
    }

    let info
    try {
      info = await validateDiscordCredentials(parsed.data.botToken)
    } catch (err) {
      res.status(400).json({ error: 'Discord rejected the bot token', detail: (err as Error).message })
      return
    }

    let provisioned
    try {
      provisioned = await findOrCreateChannelForWorkspaceConnect({
        workspaceId,
        channelType: 'discord',
        displayName: parsed.data.displayName ?? info.botUsername,
        externalIdentity: { botUserId: info.botId },
        defaultAssistantId: parsed.data.defaultAssistantId ?? null,
      })
    } catch (err) {
      const msg = (err as Error).message
      console.error('[channels] discord channel provisioning failed:', err)
      if (msg.toLowerCase().includes('workspace')) {
        res.status(400).json({ error: 'defaultAssistantId must belong to this workspace' })
        return
      }
      res.status(500).json({ error: 'Failed to provision channel' })
      return
    }

    try {
      await opts.integrationStore.upsert({
        channelId: provisioned.channelId,
        channelType: 'discord',
        teamId: null,
        teamName: info.botUsername,
        botUserId: info.botId,
        botUsername: info.botUsername,
        credentials: {
          bot_token: parsed.data.botToken,
          ...(parsed.data.publicKey ? { public_key: parsed.data.publicKey } : {}),
        },
        actingUserId: userId,
      })
    } catch (err) {
      console.error('[channels] discord integration upsert failed:', err)
      res.status(500).json({ error: 'Failed to save integration' })
      return
    }

    try {
      const catalog = await buildWorkspaceNativeSlashCommands({
        userId,
        workspaceId,
        skillStore: opts.skillStore,
        workflowStore: opts.workflowStore,
      })
      await createDiscordApi({ token: parsed.data.botToken }).replaceGlobalApplicationCommands(
        info.botId,
        [
          ...DISCORD_APPLICATION_COMMANDS,
          ...catalog.commands.map(({ name, description }) => ({
            name,
            description,
            type: 1 as const,
            options: [{
              name: 'arguments',
              description: 'Arguments for this command',
              type: 3 as const,
            }],
          })),
        ],
      )
      if (catalog.omitted.length > 0) {
        console.warn(`[channels] Discord command cap omitted ${catalog.omitted.length} workspace command(s)`)
      }
    } catch (err) {
      console.warn('[channels] Discord command registration failed:', err)
    }

    // Open the Gateway socket for this bot. Non-fatal on failure: the
    // integration is persisted, so the connector's restoreAll picks it up on
    // its next boot — but report it so the UI can prompt a retry.
    let connectorError: string | null = null
    try {
      await opts.discordConnector.connect(provisioned.channelId, {
        botToken: parsed.data.botToken,
        botUserId: info.botId,
      })
    } catch (err) {
      connectorError = (err as Error).message
      console.error('[channels] discord connector connect failed:', err)
    }

    const channel = await getChannelForUser(userId, provisioned.channelId)
    if (!channel) {
      res.status(500).json({ error: 'Channel created but no longer visible' })
      return
    }
    const integrations = await loadIntegrations(userId, workspaceId)
    res.status(provisioned.reused ? 200 : 201).json({
      channel: serializeChannel(channel, integrations.get(provisioned.channelId)),
      reused: provisioned.reused,
      botUsername: info.botUsername,
      // Bot user id == Discord Application id; the UI uses it to build the
      // server-invite URL (a bot must be in a server before it can be messaged).
      botId: info.botId,
      connectorError,
    })
  })

  // POST /workspaces/:workspaceId/channels/feishu - BYO Feishu/Lark app.
  // Validates app credentials without opening a socket, stores them encrypted,
  // then asks the dedicated bridge to establish the one long connection.
  router.post('/workspaces/:workspaceId/channels/feishu', async (req, res) => {
    const userId = (req as { userId?: string }).userId
    if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return }
    const { workspaceId } = req.params

    const role = await opts.workspaceStore.getRole(userId, workspaceId)
    if (!role) { res.status(403).json({ error: 'Not a member of this workspace' }); return }
    if (!opts.integrationStore) {
      res.status(503).json({ error: 'Channel integrations are not configured on this server' })
      return
    }
    if (!opts.feishuConnector) {
      res.status(503).json({ error: 'Feishu connect requires the long-connection bridge to be configured' })
      return
    }

    const parsed = connectFeishuSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid input', detail: parsed.error.message })
      return
    }

    let info: Awaited<ReturnType<typeof validateFeishuCredentials>>
    try {
      info = await validateFeishuCredentials({
        appId: parsed.data.appId,
        appSecret: parsed.data.appSecret,
        brand: parsed.data.brand,
      })
    } catch (error) {
      res.status(400).json({
        error: `${parsed.data.brand === 'lark' ? 'Lark' : 'Feishu'} rejected the app credentials`,
        detail: (error as Error).message,
      })
      return
    }

    let provisioned
    try {
      provisioned = await findOrCreateChannelForWorkspaceConnect({
        workspaceId,
        channelType: 'feishu',
        displayName: parsed.data.displayName ?? info.botName,
        externalIdentity: { botUserId: info.botOpenId, teamId: parsed.data.appId },
        defaultAssistantId: parsed.data.defaultAssistantId ?? null,
      })
    } catch (error) {
      const message = (error as Error).message
      console.error('[channels] feishu channel provisioning failed:', error)
      if (message.toLowerCase().includes('workspace')) {
        res.status(400).json({ error: 'defaultAssistantId must belong to this workspace' })
        return
      }
      res.status(500).json({ error: 'Failed to provision channel' })
      return
    }

    try {
      const integration = await opts.integrationStore.upsert({
        channelId: provisioned.channelId,
        channelType: 'feishu',
        teamId: parsed.data.appId,
        teamName: info.botName,
        botUserId: info.botOpenId,
        botUsername: null,
        credentials: {
          app_id: parsed.data.appId,
          app_secret: parsed.data.appSecret,
          brand: parsed.data.brand,
        },
        actingUserId: userId,
      })
      // Connector-instance provisioning is non-fatal for channel setup. The
      // passive-ingest dispatcher retries lazily for pre-migration installs.
      try {
        await ensureFeishuConnectorInstance({
          channelIntegrationId: integration.id,
          actingUserId: userId,
          expectedIdentityGeneration: integration.identityGeneration,
        })
      } catch (error) {
        console.error('[channels] feishu CI provisioning failed:', error)
      }
    } catch (error) {
      console.error('[channels] feishu integration upsert failed:', error)
      res.status(500).json({ error: 'Failed to save integration' })
      return
    }

    let connectorError: string | null = null
    try {
      await opts.feishuConnector.connect(provisioned.channelId, {
        appId: parsed.data.appId,
        appSecret: parsed.data.appSecret,
        brand: parsed.data.brand,
      })
    } catch (error) {
      connectorError = (error as Error).message
      console.error('[channels] feishu connector connect failed:', error)
    }

    const channel = await getChannelForUser(userId, provisioned.channelId)
    if (!channel) {
      res.status(500).json({ error: 'Channel created but no longer visible' })
      return
    }
    const integrations = await loadIntegrations(userId, workspaceId)
    res.status(provisioned.reused ? 200 : 201).json({
      channel: serializeChannel(channel, integrations.get(provisioned.channelId)),
      reused: provisioned.reused,
      botOpenId: info.botOpenId,
      botName: info.botName,
      brand: parsed.data.brand,
      connectorError,
    })
  })

  // POST /workspaces/:workspaceId/channels/msteams — Microsoft Teams BYO
  // connect. Validates the Azure Bot credentials by minting a Bot Connector
  // token, find-or-creates the workspace channel, and upserts the encrypted
  // credentials. Returns the messaging-endpoint URL the operator must paste
  // into their Azure Bot. See docs/architecture/channels/msteams.md.
  router.post('/workspaces/:workspaceId/channels/msteams', async (req, res) => {
    const userId = (req as { userId?: string }).userId
    if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return }
    const { workspaceId } = req.params

    const role = await opts.workspaceStore.getRole(userId, workspaceId)
    if (!role) { res.status(403).json({ error: 'Not a member of this workspace' }); return }

    if (!opts.integrationStore) {
      res.status(503).json({ error: 'Channel integrations are not configured on this server' })
      return
    }

    const parsed = connectMsTeamsSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid input', detail: parsed.error.message })
      return
    }

    let info
    try {
      info = await validateMsTeamsCredentials({
        appId: parsed.data.appId,
        appPassword: parsed.data.appPassword,
        tenantId: parsed.data.tenantId,
      })
    } catch (err) {
      // A successful token mint proves the app registration + secret + tenant.
      // It does NOT prove the Teams app is installed/reachable — that flips to
      // "Connected" on the first inbound Activity (last_event_at).
      res.status(400).json({ error: 'Azure rejected the Teams bot credentials', detail: (err as Error).message })
      return
    }

    let provisioned
    try {
      provisioned = await findOrCreateChannelForWorkspaceConnect({
        workspaceId,
        channelType: 'msteams',
        displayName: parsed.data.displayName ?? 'Microsoft Teams',
        externalIdentity: { botUserId: info.botId },
        defaultAssistantId: parsed.data.defaultAssistantId ?? null,
      })
    } catch (err) {
      const msg = (err as Error).message
      console.error('[channels] msteams channel provisioning failed:', err)
      if (msg.toLowerCase().includes('workspace')) {
        res.status(400).json({ error: 'defaultAssistantId must belong to this workspace' })
        return
      }
      res.status(500).json({ error: 'Failed to provision channel' })
      return
    }

    try {
      const integration = await opts.integrationStore.upsert({
        channelId: provisioned.channelId,
        channelType: 'msteams',
        teamId: parsed.data.tenantId,
        teamName: parsed.data.displayName ?? 'Microsoft Teams',
        botUserId: info.botId,
        botUsername: null,
        credentials: {
          app_id: parsed.data.appId,
          app_password: parsed.data.appPassword,
          tenant_id: parsed.data.tenantId,
        },
        actingUserId: userId,
      })
      // Pair a connector_instance so passive ingest has a CI to route against.
      // Idempotent on re-install; non-fatal (ingest degrades, chat is unaffected).
      try {
        await ensureMsTeamsConnectorInstance({ channelIntegrationId: integration.id, actingUserId: userId,
          expectedIdentityGeneration: integration.identityGeneration })
      } catch (err) {
        console.error('[channels] msteams CI provisioning failed:', err)
      }
    } catch (err) {
      console.error('[channels] msteams integration upsert failed:', err)
      res.status(500).json({ error: 'Failed to save integration' })
      return
    }

    const channel = await getChannelForUser(userId, provisioned.channelId)
    if (!channel) {
      res.status(500).json({ error: 'Channel created but no longer visible' })
      return
    }
    const integrations = await loadIntegrations(userId, workspaceId)
    res.status(provisioned.reused ? 200 : 201).json({
      channel: serializeChannel(channel, integrations.get(provisioned.channelId)),
      reused: provisioned.reused,
      // The messaging-endpoint URL the operator pastes into their Azure Bot.
      webhookPath: `/webhook/msteams/${provisioned.channelId}`,
      webhookUrl: opts.apiUrl ? `${opts.apiUrl}/webhook/msteams/${provisioned.channelId}` : null,
    })
  })

  // POST /workspaces/:workspaceId/channels/whatsapp-cloud — official Meta
  // Cloud API transport. The operator registers the returned callback URL and
  // verify token in Meta's WhatsApp webhook settings.
  router.post('/workspaces/:workspaceId/channels/whatsapp-cloud', async (req, res) => {
    const userId = (req as { userId?: string }).userId
    if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return }
    const { workspaceId } = req.params
    const role = await opts.workspaceStore.getRole(userId, workspaceId)
    if (!role) { res.status(403).json({ error: 'Not a member of this workspace' }); return }
    if (!opts.integrationStore) {
      res.status(503).json({ error: 'Channel integrations are not configured on this server' })
      return
    }

    const parsed = connectWhatsAppCloudSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid input', detail: parsed.error.message })
      return
    }

    const graphOptions = {
      accessToken: parsed.data.accessToken,
      phoneNumberId: parsed.data.phoneNumberId,
      graphApiVersion: parsed.data.graphApiVersion,
    }
    let info
    try {
      info = await validateWhatsAppCloudCredentials(graphOptions)
    } catch (err) {
      res.status(400).json({ error: 'Meta rejected the WhatsApp credentials', detail: (err as Error).message })
      return
    }

    try {
      await subscribeWhatsAppCloudApp(graphOptions, parsed.data.wabaId)
    } catch (err) {
      res.status(400).json({
        error: 'Meta could not subscribe the app to this WhatsApp Business Account',
        detail: (err as Error).message,
      })
      return
    }

    let provisioned
    try {
      provisioned = await findOrCreateChannelForWorkspaceConnect({
        workspaceId,
        channelType: 'whatsapp',
        displayName: parsed.data.displayName ?? `${info.verifiedName} (${info.displayPhoneNumber})`,
        // phone_number_id is globally stable and distinguishes Cloud API rows
        // from linked-number rows, whose botUserId is null.
        externalIdentity: { botUserId: info.id },
        defaultAssistantId: parsed.data.defaultAssistantId ?? null,
        // Free-form Cloud API messages are valid only inside Meta's 24-hour
        // customer-service window. Do not advertise proactive broadcast until
        // template-message delivery is implemented.
        enabledCapabilities: ['chat'],
      })
    } catch (err) {
      const msg = (err as Error).message
      console.error('[channels] WhatsApp Cloud channel provisioning failed:', err)
      if (msg.toLowerCase().includes('workspace')) {
        res.status(400).json({ error: 'defaultAssistantId must belong to this workspace' })
        return
      }
      res.status(500).json({ error: 'Failed to provision channel' })
      return
    }

    const verifyToken = parsed.data.verifyToken ?? randomBytes(32).toString('hex')
    try {
      const integration = await opts.integrationStore.upsert({
        channelId: provisioned.channelId,
        channelType: 'whatsapp',
        teamId: parsed.data.wabaId,
        teamName: info.verifiedName,
        botUserId: info.id,
        botUsername: null,
        credentials: {
          provider: 'cloud_api',
          access_token: parsed.data.accessToken,
          app_secret: parsed.data.appSecret,
          verify_token: verifyToken,
          phone_number_id: info.id,
          waba_id: parsed.data.wabaId,
          display_phone_number: info.displayPhoneNumber,
          graph_api_version: parsed.data.graphApiVersion,
        },
        actingUserId: userId,
      })
      // A public business number is fail-closed. Operators explicitly add
      // phone numbers before those callers can reach Brian. Keep the public
      // number in non-secret config so Studio can render a persistent chat QR.
      await opts.integrationStore.updateConfig({
        actingUserId: userId,
        id: integration.id,
        config: {
          ...integration.config,
          ...(!provisioned.reused ? { userAccessMode: 'allowlist' as const, allowedUserIds: [] } : {}),
          whatsappDisplayPhoneNumber: info.displayPhoneNumber,
        },
      })
    } catch (err) {
      console.error('[channels] WhatsApp Cloud integration upsert failed:', err)
      res.status(500).json({ error: 'Failed to save integration' })
      return
    }

    const channel = await getChannelForUser(userId, provisioned.channelId)
    if (!channel) {
      res.status(500).json({ error: 'Channel created but no longer visible' })
      return
    }
    const integrations = await loadIntegrations(userId, workspaceId)
    const webhookPath = `/webhook/whatsapp/${provisioned.channelId}`
    res.status(provisioned.reused ? 200 : 201).json({
      channel: serializeChannel(channel, integrations.get(provisioned.channelId)),
      reused: provisioned.reused,
      displayPhoneNumber: info.displayPhoneNumber,
      webhookPath,
      webhookUrl: opts.apiUrl ? `${opts.apiUrl}${webhookPath}` : null,
      verifyToken,
    })
  })

  // ── Custom — bridge-driven channel ─────────────────────────────
  //
  // A custom channel's platform is driven by an operator-run bridge process
  // that talks to `/bridge/v1/channels/:channelId` with a bearer token. This
  // surface mints the channel + integration (the token is returned ONCE; only
  // its SHA-256 hash is stored in the encrypted credentials), rotates the
  // token, reads the bridge's published state, answers an `input` action,
  // and disconnects. See docs/architecture/channels/custom-channel.md.

  // POST /workspaces/:workspaceId/channels/custom — create + mint the token.
  router.post('/workspaces/:workspaceId/channels/custom', async (req, res) => {
    const userId = (req as { userId?: string }).userId
    if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return }
    const { workspaceId } = req.params

    const role = await opts.workspaceStore.getRole(userId, workspaceId)
    if (!role) { res.status(403).json({ error: 'Not a member of this workspace' }); return }
    if (!opts.integrationStore || !opts.customChannelStore) {
      res.status(503).json({ error: 'Custom channels are not configured on this server' })
      return
    }

    const parsed = connectCustomSchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid input', detail: parsed.error.message })
      return
    }

    // Each create is a fresh channel: the bot identity is a minted UUID, so
    // the re-install lookup never matches an existing row.
    const botUserId = `custom:${randomUUID()}`
    let provisioned
    try {
      provisioned = await findOrCreateChannelForWorkspaceConnect({
        workspaceId,
        channelType: 'custom',
        displayName: parsed.data.displayName,
        externalIdentity: { botUserId },
        defaultAssistantId: parsed.data.defaultAssistantId ?? null,
      })
    } catch (err) {
      const msg = (err as Error).message
      console.error('[channels] custom channel provisioning failed:', err)
      if (msg.toLowerCase().includes('workspace')) {
        res.status(400).json({ error: 'defaultAssistantId must belong to this workspace' })
        return
      }
      res.status(500).json({ error: 'Failed to provision channel' })
      return
    }

    const bridgeToken = mintBridgeToken()
    try {
      await opts.integrationStore.upsert({
        channelId: provisioned.channelId,
        channelType: 'custom',
        teamId: null,
        teamName: parsed.data.kind ?? null,
        botUserId,
        botUsername: null,
        credentials: {
          bridge_token_hash: hashBridgeToken(bridgeToken),
          ...(parsed.data.kind ? { kind: parsed.data.kind } : {}),
        },
        actingUserId: userId,
      })
    } catch (err) {
      console.error('[channels] custom integration upsert failed:', err)
      res.status(500).json({ error: 'Failed to save integration' })
      return
    }

    // Seed the state row so Studio shows "connecting / bridge offline"
    // instead of nothing until the bridge first calls in.
    await opts.customChannelStore.putState(provisioned.channelId, {
      status: 'connecting',
      message: 'Waiting for the bridge to connect.',
    }).catch((err) => console.error('[channels] custom state seed failed:', err))

    const channel = await getChannelForUser(userId, provisioned.channelId)
    res.status(201).json({
      channel: channel ? serializeChannel(channel) : null,
      bridgeToken,
      kind: parsed.data.kind ?? null,
    })
  })

  // POST /workspaces/:workspaceId/channels/:channelId/custom/rotate-token
  router.post('/workspaces/:workspaceId/channels/:channelId/custom/rotate-token', async (req, res) => {
    const userId = (req as { userId?: string }).userId
    if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return }
    const { workspaceId, channelId } = req.params

    const role = await opts.workspaceStore.getRole(userId, workspaceId)
    if (!role) { res.status(403).json({ error: 'Not a member of this workspace' }); return }
    if (!opts.integrationStore) {
      res.status(503).json({ error: 'Custom channels are not configured on this server' })
      return
    }

    const channel = await loadChannel(userId, workspaceId, channelId, res)
    if (!channel) return
    if (channel.channelType !== 'custom') { res.status(400).json({ error: 'Not a custom channel' }); return }

    const integrations = await loadIntegrations(userId, workspaceId)
    const existing = integrations.get(channelId)
    if (!existing) { res.status(404).json({ error: 'Channel integration not found' }); return }
    const current = await opts.integrationStore.getForUserWithCredentials(userId, existing.id)
    const currentCreds = (current?.credentials ?? {}) as { kind?: string }

    const bridgeToken = mintBridgeToken()
    try {
      await opts.integrationStore.upsert({
        channelId,
        channelType: 'custom',
        teamId: existing.teamId,
        teamName: existing.teamName,
        botUserId: existing.botUserId,
        botUsername: existing.botUsername,
        credentials: {
          bridge_token_hash: hashBridgeToken(bridgeToken),
          ...(currentCreds.kind ? { kind: currentCreds.kind } : {}),
        },
        actingUserId: userId,
      })
    } catch (err) {
      console.error('[channels] custom token rotation failed:', err)
      res.status(500).json({ error: 'Failed to rotate token' })
      return
    }
    res.json({ bridgeToken })
  })

  // GET /workspaces/:workspaceId/channels/:channelId/custom/state
  router.get('/workspaces/:workspaceId/channels/:channelId/custom/state', async (req, res) => {
    const userId = (req as { userId?: string }).userId
    if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return }
    const { workspaceId, channelId } = req.params

    const role = await opts.workspaceStore.getRole(userId, workspaceId)
    if (!role) { res.status(403).json({ error: 'Not a member of this workspace' }); return }
    if (!opts.customChannelStore) {
      res.status(503).json({ error: 'Custom channels are not configured on this server' })
      return
    }

    const channel = await loadChannel(userId, workspaceId, channelId, res)
    if (!channel) return
    if (channel.channelType !== 'custom') { res.status(400).json({ error: 'Not a custom channel' }); return }

    const state = await opts.customChannelStore.getState(channelId)
    res.json({
      state: state ?? {
        channelId,
        status: 'connecting',
        lastSeenAt: null,
        updatedAt: null,
        online: false,
        outboxDepth: 0,
      },
    })
  })

  // POST /workspaces/:workspaceId/channels/:channelId/custom/input
  router.post('/workspaces/:workspaceId/channels/:channelId/custom/input', async (req, res) => {
    const userId = (req as { userId?: string }).userId
    if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return }
    const { workspaceId, channelId } = req.params

    const role = await opts.workspaceStore.getRole(userId, workspaceId)
    if (!role) { res.status(403).json({ error: 'Not a member of this workspace' }); return }
    if (!opts.customChannelStore) {
      res.status(503).json({ error: 'Custom channels are not configured on this server' })
      return
    }

    const parsed = customInputSchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid input', detail: parsed.error.message })
      return
    }

    const channel = await loadChannel(userId, workspaceId, channelId, res)
    if (!channel) return
    if (channel.channelType !== 'custom') { res.status(400).json({ error: 'Not a custom channel' }); return }

    const id = await opts.customChannelStore.enqueue(channelId, {
      type: 'input',
      peerId: null,
      payload: { requestId: parsed.data.requestId, value: parsed.data.value },
    })
    res.json({ ok: true, itemId: id })
  })

  // POST /workspaces/:workspaceId/channels/:channelId/custom/disconnect
  router.post('/workspaces/:workspaceId/channels/:channelId/custom/disconnect', async (req, res) => {
    const userId = (req as { userId?: string }).userId
    if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return }
    const { workspaceId, channelId } = req.params

    const role = await opts.workspaceStore.getRole(userId, workspaceId)
    if (!role) { res.status(403).json({ error: 'Not a member of this workspace' }); return }
    if (!opts.customChannelStore) {
      res.status(503).json({ error: 'Custom channels are not configured on this server' })
      return
    }

    const channel = await loadChannel(userId, workspaceId, channelId, res)
    if (!channel) return
    if (channel.channelType !== 'custom') { res.status(400).json({ error: 'Not a custom channel' }); return }

    await opts.customChannelStore.enqueue(channelId, { type: 'disconnect', peerId: null, payload: {} })
    await opts.customChannelStore.putState(channelId, {
      status: 'disconnected',
      message: 'Disconnect requested from Studio.',
    })
    res.json({ ok: true })
  })

  // ── WeChat — BYON iLink bot, QR pairing ─────────────────────────
  //
  // Unlike the token-paste platforms, WeChat binds a bot identity by QR scan:
  // start opens a pairing session on the wechat-connector bridge, the client
  // polls status (rendering the returned URL as a QR), and on iLink's confirm
  // THIS route persists the returned credentials (channel + encrypted
  // integration row), then tells the bridge to open the long-poll loop. The
  // bot token only ever moves bridge → API — never to the browser. iLink may
  // also demand a pairing code mid-flow (`need_verifycode`); the client
  // submits it via the verify-code endpoint. See
  // docs/architecture/channels/wechat.md → "Connect flow".

  // Pairing sessions this API instance started. Creator, mode and workspace
  // are fixed at start; polling only reads provider status, and the explicit
  // finalize (creator only) is the one write. `finalizing` shares one
  // in-flight finalize; `finalized` memoizes its committed result. Pending QR
  // sessions are ephemeral (a restart needs a fresh QR); everything a
  // finalize commits is durable, and the stored pairing id keeps a retry
  // after a lost in-memory result from rotating the transport twice.
  // Spec: docs/architecture/channels/wechat.md → "Connect flow", "Staff identity".
  type WechatFinalizeResult = {
    status: 'connected'
    mode: WechatPairingMode
    channelId: string
    reused: boolean
    identity: 'linked' | 'unlinked'
    connectorError: string | null
  }
  const wechatPairings = new Map<string, {
    workspaceId: string
    creatorUserId: string
    mode: WechatPairingMode
    defaultAssistantId: string | null
    startedAt: number
    finalizing?: Promise<WechatFinalizeOutcome>
    finalized?: WechatFinalizeResult
  }>()
  type WechatFinalizeOutcome =
    | { ok: true; result: WechatFinalizeResult }
    | { ok: false; status: number; error: string }
  const WECHAT_PAIRING_TTL_MS = 15 * 60_000

  function purgeWechatPairings(): void {
    const now = Date.now()
    for (const [id, p] of wechatPairings) {
      if (now - p.startedAt > WECHAT_PAIRING_TTL_MS) wechatPairings.delete(id)
    }
  }

  /** May this caller still act on this pairing? Exact creator + current role. */
  async function authorizedWechatPairing(
    userId: string,
    workspaceId: string,
    pairingId: string,
  ): Promise<(typeof wechatPairings extends Map<string, infer V> ? V : never) | null> {
    purgeWechatPairings()
    const pairing = wechatPairings.get(pairingId)
    if (!pairing || pairing.workspaceId !== workspaceId || pairing.creatorUserId !== userId) return null
    const role = await opts.workspaceStore.getRole(userId, workspaceId)
    if (!role) return null
    if (pairing.mode === 'admin_prepare' && role !== 'owner' && role !== 'admin') return null
    return pairing
  }

  // POST /workspaces/:workspaceId/channels/wechat/pairing — start QR pairing.
  router.post('/workspaces/:workspaceId/channels/wechat/pairing', async (req, res) => {
    const userId = (req as { userId?: string }).userId
    if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return }
    const { workspaceId } = req.params

    const role = await opts.workspaceStore.getRole(userId, workspaceId)
    if (!role) { res.status(403).json({ error: 'Not a member of this workspace' }); return }

    const parsed = wechatPairStartSchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid input', detail: parsed.error.message })
      return
    }
    // An old client sends no mode: treat it as admin preparation so it can
    // never bind the admin who happened to scan.
    const mode: WechatPairingMode = parsed.data.mode ?? 'admin_prepare'
    if (mode === 'admin_prepare' && role !== 'owner' && role !== 'admin') {
      res.status(403).json({ error: 'Only workspace owners and admins can prepare a connection for a staff member', code: 'admin_required' })
      return
    }
    const defaultAssistantId = parsed.data.defaultAssistantId ?? null
    if (defaultAssistantId) {
      const assistant = await findAssistantById(defaultAssistantId)
      if (!assistant || assistant.workspaceId !== workspaceId) {
        res.status(400).json({ error: 'defaultAssistantId must belong to this workspace' })
        return
      }
      if (mode === 'self') {
        try {
          await resolveLiveAccessCeilingSystem({ userId, assistant, workspaceId, memberMode: 'member' })
        } catch {
          res.status(403).json({ error: 'You cannot use the selected assistant', code: 'assistant_unavailable' })
          return
        }
      }
    }

    if (!opts.integrationStore || !opts.identityStore) {
      res.status(503).json({ error: 'Channel integrations are not configured on this server' })
      return
    }
    if (!opts.wechatConnector) {
      res.status(503).json({ error: 'WeChat connect requires the iLink connector to be configured' })
      return
    }

    purgeWechatPairings()
    let started
    try {
      started = await opts.wechatConnector.startPairing()
    } catch (err) {
      console.error('[channels] wechat pairing start failed:', err)
      res.status(502).json({ error: 'Failed to start WeChat pairing' })
      return
    }
    wechatPairings.set(started.pairingId, {
      workspaceId,
      creatorUserId: userId,
      mode,
      defaultAssistantId,
      startedAt: Date.now(),
    })
    res.status(201).json({ pairingId: started.pairingId, qrcodeUrl: started.qrcodeUrl, status: 'qr', mode })
  })

  // GET /workspaces/:workspaceId/channels/wechat/pairing/:pairingId — poll.
  // Read-only: provider status for the exact creator. Never persists
  // credentials and never binds an account; `finalize` does that.
  router.get('/workspaces/:workspaceId/channels/wechat/pairing/:pairingId', async (req, res) => {
    const userId = (req as { userId?: string }).userId
    if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return }
    const { workspaceId, pairingId } = req.params

    const pairing = await authorizedWechatPairing(userId, workspaceId, pairingId)
    if (!pairing) {
      res.status(404).json({ error: 'Unknown or expired pairing' })
      return
    }
    if (pairing.finalized) {
      res.json(pairing.finalized)
      return
    }
    if (!opts.wechatConnector) {
      res.status(503).json({ error: 'WeChat connect is not configured on this server' })
      return
    }
    let snapshot
    try {
      snapshot = await opts.wechatConnector.pairingStatus(pairingId)
    } catch (err) {
      console.error('[channels] wechat pairing status failed:', err)
      res.status(502).json({ error: 'Failed to reach the WeChat connector' })
      return
    }
    if (!snapshot) {
      wechatPairings.delete(pairingId)
      res.status(404).json({ error: 'Unknown or expired pairing' })
      return
    }
    res.json({
      status: snapshot.status === 'confirmed' && !snapshot.result ? 'error' : snapshot.status,
      mode: pairing.mode,
      qrcodeUrl: snapshot.qrcodeUrl ?? null,
      error: snapshot.error ?? null,
    })
  })

  async function finalizeWechatPairing(
    userId: string,
    workspaceId: string,
    pairingId: string,
    pairing: NonNullable<Awaited<ReturnType<typeof authorizedWechatPairing>>>,
  ): Promise<WechatFinalizeOutcome> {
    if (!opts.wechatConnector || !opts.identityStore) {
      return { ok: false, status: 503, error: 'WeChat connect is not configured on this server' }
    }
    let snapshot
    try {
      snapshot = await opts.wechatConnector.pairingStatus(pairingId)
    } catch (err) {
      console.error('[channels] wechat pairing status failed:', err)
      return { ok: false, status: 502, error: 'Failed to reach the WeChat connector' }
    }
    if (!snapshot) return { ok: false, status: 404, error: 'Unknown or expired pairing' }
    if (snapshot.status !== 'confirmed' || !snapshot.result) {
      return { ok: false, status: 409, error: 'pairing_not_confirmed' }
    }
    const result = snapshot.result
    let provisioned
    try {
      provisioned = await opts.identityStore.provisionWechatTransport({
        workspaceId,
        actorUserId: userId,
        mode: pairing.mode,
        pairingId,
        defaultAssistantId: pairing.defaultAssistantId,
        credentials: result,
      })
    } catch (err) {
      console.error('[channels] wechat transport provisioning failed:', err)
      return { ok: false, status: 500, error: 'Failed to save the WeChat connection' }
    }
    if (!provisioned.ok) {
      const status = provisioned.reason === 'forbidden' ? 403
        : provisioned.reason === 'missing_sender' ? 422
          : provisioned.reason === 'assistant_not_in_workspace' ? 400
            : 409
      return { ok: false, status, error: provisioned.reason }
    }
    // Start (or replace) the poller only after the commit. A failed start
    // leaves a saved connection and a retry that changes nothing durable.
    let connectorError: string | null = null
    try {
      await opts.wechatConnector.connect(provisioned.channelId, {
        botToken: result.botToken,
        baseUrl: result.baseUrl,
        botId: result.ilinkBotId,
        generation: provisioned.generation,
      })
    } catch (err) {
      connectorError = 'connector_unavailable'
      console.error('[channels] wechat connector connect failed:', err)
    }
    return {
      ok: true,
      result: {
        status: 'connected',
        mode: pairing.mode,
        channelId: provisioned.channelId,
        reused: provisioned.reused,
        identity: provisioned.binding ? 'linked' : 'unlinked',
        connectorError,
      },
    }
  }

  // POST /workspaces/:workspaceId/channels/wechat/pairing/:pairingId/finalize
  // — the creator's explicit confirmation. `self` binds the QR-scanning WeChat
  // account to the creator; `admin_prepare` saves an unlinked transport.
  router.post('/workspaces/:workspaceId/channels/wechat/pairing/:pairingId/finalize', async (req, res) => {
    const userId = (req as { userId?: string }).userId
    if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return }
    const { workspaceId, pairingId } = req.params

    const pairing = await authorizedWechatPairing(userId, workspaceId, pairingId)
    if (!pairing) {
      res.status(404).json({ error: 'Unknown or expired pairing' })
      return
    }
    if (pairing.finalized && !pairing.finalized.connectorError) {
      res.json(pairing.finalized)
      return
    }
    pairing.finalizing ??= finalizeWechatPairing(userId, workspaceId, pairingId, pairing)
      .finally(() => { pairing.finalizing = undefined })
    const outcome = await pairing.finalizing
    if (!outcome.ok) {
      res.status(outcome.status).json({ error: outcome.error })
      return
    }
    pairing.finalized = outcome.result
    res.json(outcome.result)
  })

  // POST /workspaces/:workspaceId/channels/wechat/pairing/:pairingId/verify-code
  // — forward the pairing digits iLink asked for (`need_verifycode`). These
  // are the phone's digits, not Brian's account-link code.
  router.post('/workspaces/:workspaceId/channels/wechat/pairing/:pairingId/verify-code', async (req, res) => {
    const userId = (req as { userId?: string }).userId
    if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return }
    const { workspaceId, pairingId } = req.params

    const pairing = await authorizedWechatPairing(userId, workspaceId, pairingId)
    if (!pairing) {
      res.status(404).json({ error: 'Unknown or expired pairing' })
      return
    }
    if (!opts.wechatConnector) {
      res.status(503).json({ error: 'WeChat connect is not configured on this server' })
      return
    }

    const parsed = wechatVerifyCodeSchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid input', detail: parsed.error.message })
      return
    }

    try {
      await opts.wechatConnector.submitVerifyCode(pairingId, parsed.data.code)
    } catch (err) {
      console.error('[channels] wechat verify-code failed:', err)
      res.status(502).json({ error: 'Failed to submit the code' })
      return
    }
    res.json({ ok: true })
  })

  // GET /workspaces/:workspaceId/channels/:channelId/wechat/transport —
  // owner/admin view of the connector loop: polling, paused (stale bot token),
  // stopped / not running, or unreachable. Coarse states only.
  router.get('/workspaces/:workspaceId/channels/:channelId/wechat/transport', async (req, res) => {
    const userId = (req as { userId?: string }).userId
    if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return }
    const { workspaceId, channelId } = req.params
    const role = await opts.workspaceStore.getRole(userId, workspaceId)
    if (role !== 'owner' && role !== 'admin') { res.status(403).json({ error: 'Forbidden' }); return }
    if (!UUID_RE.test(channelId) || !opts.identityStore) { res.status(404).json({ error: 'Not found' }); return }
    const summary = await opts.identityStore.listWorkspaceWechatIdentitySummary(workspaceId)
    if (!summary.some((c) => c.channelId === channelId)) { res.status(404).json({ error: 'Not found' }); return }
    if (!opts.wechatConnector) { res.json({ status: 'unavailable' }); return }
    try {
      const status = await opts.wechatConnector.status(channelId)
      res.json({ status: status?.status ?? 'not_running' })
    } catch {
      res.json({ status: 'unavailable' })
    }
  })

  // DELETE /workspaces/:workspaceId/channels/:channelId/wechat/binding —
  // owner/admin revocation of a connection's staff binding. Revokes access
  // and outstanding link codes; never assigns a replacement account.
  router.delete('/workspaces/:workspaceId/channels/:channelId/wechat/binding', async (req, res) => {
    const userId = (req as { userId?: string }).userId
    if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return }
    const { workspaceId, channelId } = req.params
    const role = await opts.workspaceStore.getRole(userId, workspaceId)
    if (role !== 'owner' && role !== 'admin') {
      res.status(403).json({ error: 'Only workspace owners and admins can revoke a connection binding' })
      return
    }
    if (!opts.identityStore) {
      res.status(503).json({ error: 'Channel integrations are not configured on this server' })
      return
    }
    if (!UUID_RE.test(channelId)) { res.status(404).json({ error: 'Not found' }); return }
    try {
      const revoked = await opts.identityStore.revokeWechatChannelBinding(workspaceId, channelId)
      if (!revoked.found) { res.status(404).json({ error: 'Not found' }); return }
      opts.analytics?.logEvent({
        userId,
        eventName: 'wechat_binding_revoked',
        metadata: {
          workspace_id: sanitizeAnalytics(workspaceId),
          channel_id: sanitizeAnalytics(channelId),
          revoked_count: revoked.revokedAccountIds.length,
          actor: sanitizeAnalytics('admin'),
        },
      })
      res.json({ ok: true, revoked: revoked.revokedAccountIds.length })
    } catch (err) {
      console.error('[channels] wechat binding revoke failed:', err)
      res.status(500).json({ error: 'Failed to revoke the binding' })
    }
  })

  // DELETE /workspaces/:workspaceId/channels/:channelId — cascades to the
  // channel's `channel_integrations` + `channel_assistants` rows.
  router.delete('/workspaces/:workspaceId/channels/:channelId', async (req, res) => {
    const userId = (req as { userId?: string }).userId
    if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return }
    const { workspaceId, channelId } = req.params

    const role = await opts.workspaceStore.getRole(userId, workspaceId)
    if (!role) { res.status(403).json({ error: 'Not a member of this workspace' }); return }

    const channel = await loadChannel(userId, workspaceId, channelId, res)
    if (!channel) return

    let cloudCredentials: WhatsAppCloudCredentials | null = null
    if (channel.channelType === 'whatsapp' && opts.integrationStore) {
      try {
        cloudCredentials = await resolveWhatsAppCloudCredentials(userId, workspaceId, channelId)
      } catch (err) {
        console.error('[channels] WhatsApp Cloud credential resolution failed during delete:', err)
        res.status(502).json({ error: 'Failed to prepare WhatsApp Cloud channel deletion' })
        return
      }
    }
    const isWhatsAppCloud = cloudCredentials !== null
    const cloudGroups = channel.channelType === 'whatsapp'
      ? await managedGroups.listByChannel(userId, channelId)
      : []

    // Never discard the cleanup ledger while managed Meta groups exist but
    // their credentials are unavailable. Keeping the channel lets an operator
    // restore the credential key and retry safely.
    if (cloudGroups.length > 0 && !cloudCredentials) {
      res.status(502).json({ error: 'WhatsApp Cloud credentials are required to delete managed groups' })
      return
    }

    if (cloudCredentials) {
      if (cloudGroups.some((group) => group.status === 'creating')) {
        res.status(409).json({ error: 'A managed WhatsApp group is still being created' })
        return
      }
      const api = createWhatsAppCloudManagedGroupsApi({
        accessToken: cloudCredentials.access_token,
        phoneNumberId: cloudCredentials.phone_number_id,
        graphApiVersion: cloudCredentials.graph_api_version,
      })
      for (const group of cloudGroups) {
        if (group.status !== 'active' || !group.providerGroupId) continue
        try {
          await api.deleteGroup(group.providerGroupId)
        } catch (err) {
          if (isWhatsAppCloudNotFoundError(err)) continue
          console.error('[channels] WhatsApp managed group delete failed:', err)
          res.status(502).json({ error: 'Meta could not delete a managed WhatsApp group' })
          return
        }
      }
    }

    if (channel.channelType === 'whatsapp' && !isWhatsAppCloud && opts.whatsappConnector) {
      await opts.whatsappConnector.disconnect(channelId).catch((err) => {
        console.error('[channels] whatsapp connector disconnect failed:', err)
      })
    }

    if (channel.channelType === 'whatsapp' && !isWhatsAppCloud) {
      await query('DELETE FROM wa_auth_state WHERE channel_id = $1', [channelId])
    }

    // A custom channel's bridge learns about the delete from a `disconnect`
    // outbox item — enqueue it BEFORE the cascade (the outbox row goes with
    // the channel, so the bridge must already be holding it or see a 404 on
    // its next poll; both stop it). Best-effort, never fails the delete.
    if (channel.channelType === 'custom' && opts.customChannelStore) {
      await opts.customChannelStore.enqueue(channelId, { type: 'disconnect', peerId: null, payload: {} })
        .catch((err) => console.error('[channels] custom disconnect enqueue failed:', err))
    }

    // WeChat: revoke every staff proof and rotate the transport generation
    // BEFORE the cascade, so an in-flight turn's receipt is already invalid.
    if (channel.channelType === 'wechat' && opts.identityStore) {
      await opts.identityStore.invalidateWechatTransport(channelId).catch((err) => {
        console.error('[channels] wechat transport invalidation failed:', err)
      })
    }

    await deleteChannel(userId, channelId)

    // For Discord, tear down the live Gateway socket now. Best-effort: the DB
    // rows are already gone, so on the connector's next reboot `restoreAll`
    // wouldn't reconnect this channel anyway — this just drops the socket
    // immediately instead of leaving it idle until then. Never fails the delete.
    if (channel.channelType === 'discord' && opts.discordConnector) {
      opts.discordConnector.disconnect(channelId).catch((err) => {
        console.error('[channels] discord connector disconnect failed:', err)
      })
    }

    if (channel.channelType === 'feishu' && opts.feishuConnector) {
      opts.feishuConnector.disconnect(channelId).catch((err) => {
        console.error('[channels] feishu connector disconnect failed:', err)
      })
    }

    // Same for WeChat: stop the iLink long-poll loop immediately (best-effort;
    // restoreAll would skip the deleted channel anyway). The per-contact
    // context tokens cascade with the channels row (migration 362 FK).
    if (channel.channelType === 'wechat' && opts.wechatConnector) {
      opts.wechatConnector.disconnect(channelId).catch((err) => {
        console.error('[channels] wechat connector disconnect failed:', err)
      })
    }

    res.status(204).end()
  })

  // GET /workspaces/:workspaceId/channels/:channelId/assistants — the
  // per-surface routing rows (NULL `externalSurfaceId` = the channel default).
  router.get('/workspaces/:workspaceId/channels/:channelId/assistants', async (req, res) => {
    const userId = (req as { userId?: string }).userId
    if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return }
    const { workspaceId, channelId } = req.params

    const role = await opts.workspaceStore.getRole(userId, workspaceId)
    if (!role) { res.status(403).json({ error: 'Not a member of this workspace' }); return }

    const channel = await loadChannel(userId, workspaceId, channelId, res)
    if (!channel) return

    const assistants = await listChannelAssistants(userId, channelId)
    res.json({ assistants: assistants.map(serializeChannelAssistant) })
  })

  // POST /workspaces/:workspaceId/channels/:channelId/assistants — attach an
  // assistant for chat routing. Omit `externalSurfaceId` for the channel default.
  router.post('/workspaces/:workspaceId/channels/:channelId/assistants', async (req, res) => {
    const userId = (req as { userId?: string }).userId
    if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return }
    const { workspaceId, channelId } = req.params

    const role = await opts.workspaceStore.getRole(userId, workspaceId)
    if (role !== 'owner' && role !== 'admin') { res.status(403).json({ error: 'Administrator access required' }); return }

    const parsed = attachSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid input', detail: parsed.error.message })
      return
    }

    const channel = await loadChannel(userId, workspaceId, channelId, res)
    if (!channel) return

    try {
      const { feishuMemberId, externalSurfaceId, assistantId } = parsed.data
      if (feishuMemberId) {
        // Revalidate the named selection. Never silently save it as a manual ID.
        const current = channel.channelType === 'feishu' && externalSurfaceId
          && (await listFeishuPrivateChatsForRouting(userId, workspaceId, [channelId], assistantId))
            .some(chat => chat.chatId === externalSurfaceId && chat.memberId === feishuMemberId)
        if (!current) { res.status(409).json({ error: 'Could not attach assistant' }); return }
      }
      const attached = await attachAssistant(userId, {
        channelId,
        assistantId: parsed.data.assistantId,
        externalSurfaceId: parsed.data.externalSurfaceId ?? null,
        modelAlias: parsed.data.modelAlias,
      })
      res.json({ assistant: serializeChannelAssistant(attached) })
    } catch (err) {
      // RLS, workspace and missing targets must not disclose a hidden route.
      console.error('[channels] attach assistant failed:', err)
      res.status(409).json({ error: 'Could not attach assistant' })
    }
  })

  // PATCH /workspaces/:workspaceId/channels/:channelId/assistants/:channelAssistantId
  // — patch the routing row. Today only `modelAlias` is mutable; the
  // assistant + surface assignments are immutable (callers re-attach to
  // change them). RLS gates the write.
  router.patch(
    '/workspaces/:workspaceId/channels/:channelId/assistants/:channelAssistantId',
    async (req, res) => {
      const userId = (req as { userId?: string }).userId
      if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return }
      const { workspaceId, channelId, channelAssistantId } = req.params

      const role = await opts.workspaceStore.getRole(userId, workspaceId)
      if (role !== 'owner' && role !== 'admin') { res.status(403).json({ error: 'Administrator access required' }); return }

      const parsed = updateRoutingSchema.safeParse(req.body)
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid update', detail: parsed.error.message })
        return
      }

      const channel = await loadChannel(userId, workspaceId, channelId, res)
      if (!channel) return

      // Confirm the routing row belongs to this channel.
      const rows = await listChannelAssistants(userId, channelId)
      if (!rows.some((r) => r.id === channelAssistantId)) {
        res.status(404).json({ error: 'Routing row not found' })
        return
      }

      const updated = await updateChannelAssistant(userId, channelAssistantId, parsed.data)
      if (!updated) {
        res.status(403).json({ error: 'Not authorized to update this routing row' })
        return
      }
      res.json({ assistant: serializeChannelAssistant(updated) })
    },
  )

  // DELETE /workspaces/:workspaceId/channels/:channelId/assistants/:channelAssistantId
  router.delete(
    '/workspaces/:workspaceId/channels/:channelId/assistants/:channelAssistantId',
    async (req, res) => {
      const userId = (req as { userId?: string }).userId
      if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return }
      const { workspaceId, channelId, channelAssistantId } = req.params

      const role = await opts.workspaceStore.getRole(userId, workspaceId)
      if (role !== 'owner' && role !== 'admin') { res.status(403).json({ error: 'Administrator access required' }); return }

      const channel = await loadChannel(userId, workspaceId, channelId, res)
      if (!channel) return

      // Confirm the routing row belongs to this channel before deleting.
      const rows = await listChannelAssistants(userId, channelId)
      if (!rows.some((r) => r.id === channelAssistantId)) {
        res.status(404).json({ error: 'Routing row not found' })
        return
      }
      await detachAssistant(userId, channelAssistantId)
      res.status(204).end()
    },
  )

  return router
}

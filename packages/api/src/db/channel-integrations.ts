import { z } from 'zod'
/**
 * Channel integration store — per-channel BYO chat-channel credentials.
 *
 * One row per workspace `channels` install (Slack / Telegram / WhatsApp),
 * keyed by `channel_id` (migration 158, the channel-integrations split — feed
 * credentials moved out to `distribution_profiles`).
 *
 * See docs/architecture/channels/adapter-pattern.md → "Slack Credential Provisioning"
 * for the design rationale. Component tag: [COMP:api/channel-integrations-store].
 *
 * Credentials are encrypted at rest with AES-256-GCM. The key is supplied
 * at store construction time as a 32-byte Buffer, derived from the
 * CHANNEL_CREDENTIAL_KEY env var (base64). The ciphertext layout is:
 *
 *   [iv (12 bytes)] [authTag (16 bytes)] [ciphertext (variable)]
 *
 * Rotating the key is a one-shot operation: load with the old key, re-encrypt
 * with the new key, update the row. Not implemented yet — deferred until the
 * KMS migration.
 */

import {
  encryptCredentials as _encryptCredentials,
  decryptCredentials as _decryptCredentials,
} from './credential-crypto.js'
import { parseTopicChannelId } from '@use-brian/channels'
import type { Sensitivity } from '@use-brian/agent-runtime/security/sensitivity.js'
import { getPool, query, queryWithRLS } from './client.js'
import { providerChannelIdFromSession } from './session-channel-id.js'
import { isChannelConnectorProvider } from './channel-connector-provider.js'

// ── Types ──────────────────────────────────────────────────────

export type SlackCredentials = {
  bot_token: string
  signing_secret: string
}

export type TelegramCredentials = {
  bot_token: string
  webhook_secret: string // server-generated, for X-Telegram-Bot-Api-Secret-Token verification
}

export type WhatsAppCredentials = {
  phone_number: string  // for display only; actual auth state lives in GCS
}

/** Official Meta WhatsApp Cloud API credentials, encrypted per channel. */
export type WhatsAppCloudCredentials = {
  provider: 'cloud_api'
  access_token: string
  app_secret: string
  verify_token: string
  phone_number_id: string
  waba_id: string
  display_phone_number: string
  graph_api_version: string
}

/**
 * Discord BYO credentials. The bot token is the only secret — sending is
 * Discord REST (Authorization: Bot <token>) and receiving is the Gateway
 * connector, which gets the decrypted token via `/connect`. `bot_user_id` is
 * stored on the integration row (not here) for self-mention detection.
 * `public_key` is only needed for the optional HTTP Interactions transport
 * (Ed25519); the Gateway transport ignores it. See docs/architecture/channels/discord.md.
 */
export type DiscordCredentials = {
  bot_token: string
  public_key?: string  // Ed25519 application public key — Interactions transport only
}

/**
 * Microsoft Teams BYO credentials (single-tenant Azure Bot). Unlike Slack /
 * Discord there is no static outbound token: `app_id` + `app_password` are the
 * client-credentials pair used to mint a short-lived Bot Connector token per
 * send, against the workspace's own `tenant_id`. The per-conversation
 * `serviceUrl` is NOT a credential — it is captured from the inbound Activity
 * (interactive) or `config.msteamsServiceUrl` (proactive). `app_id` doubles as
 * the required inbound-JWT audience. See docs/architecture/channels/msteams.md.
 */
export type MsTeamsCredentials = {
  app_id: string
  app_password: string
  tenant_id: string
}

/** Feishu/Lark custom-app credentials for REST + long-connection access. */
export type FeishuCredentials = {
  app_id: string
  app_secret: string
  /** Mainland China Feishu or international Lark API domain. */
  brand: 'feishu' | 'lark'
}

/**
 * Threads (Meta) distribution credentials. Long-lived (60d) token from the
 * OAuth code → short-lived → long-lived exchange. Refreshed by a daily job
 * within 7 days of expiry. `platform_user_id` + `platform_handle` are
 * denormalized here for display + identity resolution without hitting the
 * Graph API on every load.
 * See docs/architecture/feed/threads.md.
 */
export type ThreadsCredentials = {
  access_token: string
  expires_at: string          // ISO-8601
  platform_user_id: string
  platform_handle: string
}

/**
 * X (Twitter) distribution credentials. OAuth 2.0 PKCE exchange returns a
 * short-lived (2h) access token + rotating refresh token. The refresh job
 * (`twitter-token-refresh.ts`) runs on a 5-min cadence and refreshes any
 * token within 10 min of expiry. A successful refresh invalidates the old
 * refresh_token — persist the new pair atomically.
 * See docs/architecture/feed/twitter.md.
 */
export type TwitterCredentials = {
  access_token: string
  refresh_token: string
  expires_at: string          // ISO-8601 — ~2h from issuance
  platform_user_id: string    // X numeric user id
  platform_handle: string     // @handle (no leading @)
  scope: string               // space-separated list of granted scopes
}

/**
 * Assistant-inbox (AgentMail) credentials. `inbox_id` IS the inbox's email
 * address. `api_key` is the inbox-scoped key minted at provisioning when the
 * vendor returns one — absent, the provider falls back to the org/BYO key
 * from env. `webhook_secret` is the per-webhook Svix signing secret returned
 * at registration; it is the ONLY secret the webhook route verifies against
 * (there is no env-level fallback), so provisioning fails closed if the
 * webhook cannot be registered. `webhook_id` is that webhook's vendor id, kept
 * so teardown can delete it explicitly.
 * See docs/architecture/integrations/agentmail.md.
 */
export type EmailCredentials = {
  inbox_id: string
  api_key?: string
  webhook_id?: string
  webhook_secret?: string
}

/**
 * WeChat (iLink bot) credentials — the entire auth state from a QR-login
 * confirm. `bot_token` is the bearer secret; `base_url` is the per-bot API
 * base iLink assigned at login; `ilink_bot_id` is the bot's own identity
 * (e.g. `a5ace6fd482e@im.bot`); `bound_user_id` is the WeChat user who
 * scanned. `get_updates_buf` is the long-poll cursor the wechat-connector
 * persists between polls so a bridge restart resumes without message loss.
 * See docs/architecture/channels/wechat.md.
 */
export type WechatCredentials = {
  bot_token: string
  base_url: string
  ilink_bot_id: string
  bound_user_id?: string
  get_updates_buf?: string
}

/**
 * Custom (bridge-driven) channel credentials. The bridge token is never stored;
 * only its SHA-256 hex hash is, and the bridge route compares constant-time.
 * `kind` is a free display label (`wechat-desktop`, `sms-gateway`) used to
 * pick a per-kind connect guide. See docs/architecture/channels/custom-channel.md.
 */
export type CustomChannelCredentials = {
  bridge_token_hash: string
  kind?: string
}

/** Credential maps for every BYO channel we support. */
export type ChannelCredentials =
  | SlackCredentials
  | TelegramCredentials
  | WhatsAppCredentials
  | WhatsAppCloudCredentials
  | DiscordCredentials
  | MsTeamsCredentials
  | FeishuCredentials
  | ThreadsCredentials
  | TwitterCredentials
  | EmailCredentials
  | WechatCredentials
  | CustomChannelCredentials

/**
 * Access control mode for who can interact with the bot.
 * `group_members` is WhatsApp-only — answer only people who share a group with
 * the connected number (DMs from strangers are dropped); `allowedUserIds` then
 * holds phone numbers. `blocklist` is Slack/Telegram/Discord-only.
 */
export type UserAccessMode = 'allow_all' | 'allowlist' | 'blocklist' | 'group_members'

/**
 * One entry in `requireMentionOverrides`. One or more matching entries invert
 * the integration-level `requireMention` default exactly once for that chat
 * (or chat+topic when `topicId` is set). Parent/child overlaps and duplicates
 * are cumulative/idempotent. If global is `true`, listed locations behave as
 * if `requireMention = false`, and vice versa. See
 * docs/architecture/channels/channel-user-identity.md → "BYO Telegram
 * group mention overrides".
 */
export type RequireMentionOverride = {
  chatId: string
  /** Forum topic id. `null`/omitted = whole chat. */
  topicId?: number | null
}

/**
 * A chat the bot has been observed in. Populated opportunistically by the
 * BYO routes from inbound messages and membership events, so settings and
 * workflow destination pickers can associate provider chats with the exact
 * integration that observed them.
 * Topic names come from `forum_topic_created` / `forum_topic_edited` service
 * messages — topics that existed before the bot joined appear here with
 * only an id until the owner edits the topic once.
 */
export type SeenChat = {
  chatId: string
  chatTitle: string | null
  /** Feishu/Lark observation type. Absent on legacy and Telegram entries. */
  chatType?: 'p2p' | 'group'
  isForum: boolean
  topics: Array<{ topicId: number; name: string | null; lastSeenAt: string }>
  lastSeenAt: string
}

/** Read-only metadata projected by the system query, never accepted from configuration. */
export const recoveredTelegramInputAt = Symbol('recoveredTelegramInputAt')
type GroupInputOrigin = { assistantId: string; channelIntegrationId?: string }

/** Server-approved output audience for one exact provider conversation. */
export type DeliveryAudienceBinding = {
  version: 1
  channelId: string
  audienceType: 'individual' | 'group'
  clearance: Sensitivity
  [recoveredTelegramInputAt]?: number
  /** Optional classification for newly received Telegram group text. */
  inputClearance?: Sensitivity
  compartments: string[]
  projectIds: string[]
  /**
   * Company-wide reach: no Team or Project cap (both arrays stay empty), so
   * the turn runs with universe Team/Project grants and the assistant's
   * company-wide connector catalogs become available. Absent = false, which
   * keeps the empty arrays meaning "General only". Clearance still caps.
   * See scoped-context.md -> "Company-wide group approval".
   */
  companyWide?: boolean
  /** Exact current member for a private destination; null for shared audiences. */
  recipientUserId: string | null
  expiresAt: string | null
  approvedByUserId: string
  approvedAt: string
}

/**
 * Per-integration behavior settings stored in the `config` JSONB column.
 * Shared across Slack and Telegram BYO integrations. Not all fields apply
 * to every channel — `replyInThread` applies to Slack and Feishu/Lark.
 */
export type ChannelIntegrationConfig = {
  replyInThread?: boolean      // Slack default false; Feishu route defaults true for thread context
  ackReaction?: string         // default: '' — no reaction. e.g. 'eyes', 'brain', '👀'
  requireMention?: boolean     // default: true — only respond when @mentioned in groups
  /**
   * Feishu/Lark only. When true (default), connector instances enabled for
   * the routed assistant use assistant connector authority independent of
   * whether the channel sender maps to a workspace member. All non-connector
   * workspace data remains sender-scoped.
   */
  allowAssistantConnectorTools?: boolean
  /**
   * Per-chat / per-topic overrides that flip the `requireMention` default.
   * Telegram BYO only. See RequireMentionOverride type.
   */
  requireMentionOverrides?: RequireMentionOverride[]
  /**
   * Opportunistically populated inventory of chats the bot has seen. Feeds
   * Telegram's override selector and pins Feishu/Lark workflow destinations
   * to the app that observed the chat. Topic fields are Telegram-specific.
   */
  seenChats?: SeenChat[]
  /** Owner/admin-attested external delivery audiences; approver fields are server-owned. */
  deliveryAudienceBindings?: DeliveryAudienceBinding[]
  /**
   * Feishu/Lark only. Admin-owned fail-closed admission gate for passive group
   * ingest. Rules choose routing only after this allowlist admits the chat.
   */
  ambientIngestChatIds?: string[]
  userAccessMode?: UserAccessMode // default: 'allow_all'
  // Slack sender filter; Telegram owner-plus-guest grants. @handle or numeric ID.
  allowedUserIds?: string[]
  /** WhatsApp Cloud public business number, safe to expose for chat links. */
  whatsappDisplayPhoneNumber?: string
  /** WhatsApp Cloud only: let every participant invoke the assistant in API-created groups. */
  whatsappCloudAllowAllGroupMembers?: boolean // default: false; DMs still use userAccessMode
  /**
   * Telegram BYO only. When true, explicitly allowlisted guests in private
   * DMs and groups may use connector tools enabled for the routed assistant.
   * Their shadow identity/session and all non-connector external-guest
   * boundaries remain.
   */
  allowGuestConnectorTools?: boolean // default: false
  /**
   * Telegram BYO only. Exact numeric-id allowlist matches become revocable
   * workspace members and use the normal identified-member capability path.
   * Usernames are intentionally ineligible because Telegram can reassign them.
   */
  allowTrustedGuestFullAccess?: boolean // default: false
  blockedUserIds?: string[]    // used when userAccessMode = 'blocklist' — @handle or numeric ID
  /**
   * WhatsApp BYON bot only — group chat JIDs the bot is allowed to reply in
   * (the per-group reply opt-in, consulted only when the bot's send scope is
   * `dm_and_groups`). The WhatsApp analogue of Telegram's per-chat overrides.
   */
  whatsappGroupOptIn?: string[]
  /**
   * Microsoft Teams only — the last-seen Bot Connector `serviceUrl` for this
   * channel, refreshed opportunistically from inbound Activities. The
   * interactive reply path reads `serviceUrl` off the inbound Activity
   * directly; this stored value is the fallback for proactive / scheduled
   * delivery (`workflow/channel-delivery.ts`), which has no inbound Activity.
   * See docs/architecture/channels/msteams.md → "Outbound / proactive".
   */
  msteamsServiceUrl?: string
}

/** @deprecated Use ChannelIntegrationConfig — kept for backwards compatibility. */
export type SlackIntegrationConfig = ChannelIntegrationConfig

export type ChannelIntegration = {
  /** Immutable identity generation captured before a transport send. */
  identityGeneration?: number
  id: string
  /** Owning workspace channel (FK → channels, migration 158). */
  channelId: string
  channelType: string
  teamId: string | null
  teamName: string | null
  botUserId: string | null
  // Telegram bot @handle (no leading @). Needed for group @mention
  // detection in the BYO webhook path. Null on legacy rows until the
  // webhook self-heals via getMe. Slack/WhatsApp leave this null.
  botUsername: string | null
  config: ChannelIntegrationConfig
  status: 'active' | 'revoked' | 'invalid'
  createdAt: Date
  updatedAt: Date
  lastEventAt: Date | null
  /** Workspace connector instance for the currently paired source, if provisioned. */
  connectorInstanceId: string | null
}

/**
 * An integration with its credentials decrypted. Separate type from
 * ChannelIntegration so a stray `JSON.stringify(integration)` can't
 * accidentally leak the bot token — you have to explicitly ask for the
 * decrypted form via `getWithCredentials()`.
 */
export type ChannelIntegrationWithCredentials = ChannelIntegration & {
  credentials: ChannelCredentials
}

export type AssistantIntegrationRoutingDiagnostic =
  | { status: 'available'; channelLabel: string }
  | { status: 'integration_unavailable'; channelLabel: string | null }
  | { status: 'assistant_unavailable'; channelLabel: string }
  | {
      status: 'destination_unassigned'
      channelLabel: string
      requestedAssistantName: string
    }
  | {
      status: 'assistant_mismatch'
      channelLabel: string
      requestedAssistantName: string
      routedAssistantName: string
    }

// ── Crypto ─────────────────────────────────────────────────────


/**
 * Decode the base64 CHANNEL_CREDENTIAL_KEY env var into a 32-byte Buffer.
 * Throws with a clear message if the key is missing or wrong length.
 */
export function loadChannelCredentialKey(base64Key: string | undefined): Buffer {
  if (!base64Key) {
    throw new Error(
      'CHANNEL_CREDENTIAL_KEY is required to manage channel_integrations. ' +
      'Generate one with: openssl rand -base64 32',
    )
  }
  const key = Buffer.from(base64Key, 'base64')
  if (key.length !== 32) {
    throw new Error(
      `CHANNEL_CREDENTIAL_KEY must decode to exactly 32 bytes (got ${key.length}). ` +
      'Generate with: openssl rand -base64 32',
    )
  }
  return key
}

// Thin ChannelCredentials-typed wrappers over the OPEN generic crypto in
// ./credential-crypto.ts (so this file's API + its closed importers are
// unchanged, while the open connector stores import the generic directly).
export function encryptCredentials(credentials: ChannelCredentials, key: Buffer): Buffer {
  return _encryptCredentials(credentials, key)
}

export function decryptCredentials(blob: Buffer, key: Buffer): ChannelCredentials {
  return _decryptCredentials<ChannelCredentials>(blob, key)
}

// ── Store ──────────────────────────────────────────────────────

export type ChannelIntegrationStore = {
  /**
   * Create or update an integration row. Uses `channel_id` as the conflict
   * target — one integration per channel (migration 158) — so re-installing
   * the same channel refreshes the credentials instead of creating a duplicate.
   */
  upsert(params: {
    channelId: string
    channelType: string
    teamId: string | null
    teamName: string | null
    botUserId: string | null
    botUsername: string | null
    credentials: ChannelCredentials
    actingUserId: string
  }): Promise<ChannelIntegration>

  /**
   * Persist a bot_username on an existing row. Webhook self-heal path:
   * legacy integrations predate the column, so the BYO handler calls
   * getMe once and backfills. No RLS — runs pre-auth on the webhook.
   */
  setBotUsername(id: string, botUsername: string): Promise<void>

  /**
   * Fetch an integration by `channel_id` + channel type. Webhook hot path:
   * skips RLS because webhook requests arrive before the user is known.
   * Returns decrypted credentials.
   *
   * `channel_id` is the only key — migration 158 dropped the legacy
   * `assistant_id` column. Webhook routes registered with a legacy
   * `/webhook/<type>/<assistantId>` URL fall back via
   * `getCredentialsForAssistantSystem` (which joins through
   * `channel_assistants`); see the telegram-byo route handler for the
   * two-step lookup + self-heal pattern.
   */
  getByChannelForWebhook(
    channelId: string,
    channelType: string,
  ): Promise<ChannelIntegrationWithCredentials | null>

  /**
   * Fetch the integration credentials for an assistant's channel of a given
   * type — the outbound-delivery path. Resolves assistant → channel via
   * `channel_assistants`; if the assistant routes on several channels of the
   * type, the default-routing (`external_surface_id IS NULL`) one wins.
   * System-level (no RLS) — outbound delivery runs in workers / background
   * flows with no session user.
   */
  getCredentialsForAssistantSystem(
    assistantId: string,
    channelType: string,
  ): Promise<ChannelIntegrationWithCredentials | null>

  /** Resolve one exact integration, proving its routing covers this assistant + surface. */
  getCredentialsForAssistantIntegrationSystem(
    workspaceId: string,
    assistantId: string,
    integrationId: string,
    channelType: string,
    externalSurfaceId: string,
  ): Promise<ChannelIntegrationWithCredentials | null>

  /** Explain why an exact assistant/integration/surface credential lookup missed. */
  diagnoseAssistantIntegrationRoutingSystem(
    workspaceId: string,
    assistantId: string,
    integrationId: string,
    channelType: string,
    externalSurfaceId: string,
  ): Promise<AssistantIntegrationRoutingDiagnostic>

  /**
   * Lookup by bot username. Used by the Mini App verify route to resolve
   * which BYO bot's token should verify an `initData` HMAC when the
   * request originated from a `/connect` button on a BYO bot. System-level
   * (no RLS) — the request is pre-auth and only the returned token is
   * used to verify a signature, never exposed.
   */
  getByBotUsernameSystem(
    botUsername: string,
    channelType: string,
  ): Promise<ChannelIntegrationWithCredentials | null>

  /**
   * RLS-gated fetch of a single integration row with decrypted credentials.
   * For owner-initiated tooling (e.g. the Telegram refresh endpoint that
   * re-runs getMe and updates bot_username). Returns null if the row doesn't
   * exist OR the acting user isn't authorized — callers cannot distinguish,
   * which is the desired behavior for RLS.
   */
  getForUserWithCredentials(
    actingUserId: string,
    id: string,
  ): Promise<ChannelIntegrationWithCredentials | null>

  /** Current approvals for one shared provider audience, across active bot installations. */
  getGroupAudienceBindingsSystem?(workspaceId: string, channelType: string, channelId: string, origin?: GroupInputOrigin): Promise<DeliveryAudienceBinding[]>

  /** List integrations for a workspace's channels, RLS-gated via `channels`. */
  listForWorkspace(
    actingUserId: string,
    workspaceId: string,
  ): Promise<ChannelIntegration[]>

  /** Delete an integration. RLS-gated. */
  deleteForUser(actingUserId: string, id: string): Promise<boolean>

  /** Update the config JSONB column. RLS-gated. */
  updateConfig(params: {
    actingUserId: string
    id: string
    config: ChannelIntegrationConfig
    /** Set by the workspace audience approval operation. Ordinary saves preserve live bindings. */
    replaceDeliveryAudienceBindings?: true
  }): Promise<ChannelIntegration>

  /**
   * System-level config merge (no RLS). Used by the BYO webhook to persist
   * opportunistic observations (`seenChats`) and bot-add audience approvals
   * without user context. Locks the row, applies `mutate`, and writes it back
   * in one transaction, so concurrent mergers never lose each other's keys.
   *
   * Only keys the mutator touches are committed — other concurrent writers
   * (e.g. owner flipping `requireMention` in the UI) aren't clobbered provided
   * they touch different keys. For concurrent writes to the *same* key,
   * last-write-wins; the UI path runs rarely enough that this is acceptable.
   */
  mergeConfigSystem(
    id: string,
    mutate: (current: ChannelIntegrationConfig) => ChannelIntegrationConfig,
  ): Promise<void>

  /**
   * Replace one trusted Telegram @username allowlist entry with the numeric id
   * from Telegram's authenticated sender envelope. The row is locked while
   * validating that allowlist mode and trusted full access are still active.
   */
  pinTrustedTelegramUsernameSystem?(
    id: string,
    usernameEntry: string,
    providerUserId: string,
  ): Promise<boolean>

  /** Update last_event_at. Webhook path — no RLS. */
  touchLastEventAt(id: string): Promise<void>

  /**
   * System-level status flip by `channel_id` (no RLS). The wa-connector calls
   * `/internal/whatsapp/disconnected` when WhatsApp logs the linked device out
   * (status 401); the route flips the integration to `'revoked'` so the status
   * endpoint reports it disconnected and the UI prompts a reconnect. A later
   * reconnect re-activates it via `upsert` (which sets `status = 'active'`).
   * Returns whether a row matched. Pre-auth: the connector has no session user.
   */
  setStatusByChannelSystem(
    channelId: string,
    channelType: string,
    status: 'active' | 'revoked' | 'invalid',
    expected?: { id: string; identityGeneration: number },
  ): Promise<boolean>

  /**
   * List every active integration of a channel type whose owning channel is
   * also active, with decrypted credentials + bot user id. System-level
   * (no RLS) — the Discord Gateway connector calls this via
   * `GET /internal/discord/channels` on boot to reconnect every live bot.
   */
  listActiveWithCredentialsSystem(
    channelType: string,
  ): Promise<Array<{ channelId: string; botUserId: string | null; credentials: ChannelCredentials }>>

  /**
   * System-level credentials merge by `channel_id` (no RLS): decrypt, apply
   * `mutate`, re-encrypt, write back. The credentials analogue of
   * `mergeConfigSystem`, for connector-maintained state that rides the
   * credentials blob — today the WeChat long-poll cursor (`get_updates_buf`),
   * which the wechat-connector persists via `POST /internal/wechat/cursor`.
   * No-op when no active row matches.
   */
  mergeCredentialsSystem(
    channelId: string,
    channelType: string,
    mutate: (current: ChannelCredentials) => ChannelCredentials,
  ): Promise<void>
}

const identityGenerationSchema=z.preprocess(value=>typeof value==='string' && /^\d+$/.test(value)?Number(value):value,
  z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER))
function normalizeIdentityGeneration(value: unknown): number | undefined {
  return value === undefined ? undefined : identityGenerationSchema.parse(value)
}

function normalizedIntegration<T extends {identityGeneration?:unknown}>(row:T):T & {identityGeneration?:number} {
  return {...row,identityGeneration:normalizeIdentityGeneration(row.identityGeneration)}
}

// Columns that are safe to expose (no credentials blob).
const CI_PUBLIC_COLS = `
  id, channel_id as "channelId",
  channel_type as "channelType",
  team_id as "teamId", team_name as "teamName", bot_user_id as "botUserId",
  bot_username as "botUsername", identity_generation AS "identityGeneration",
  config, status, created_at as "createdAt", updated_at as "updatedAt",
  last_event_at as "lastEventAt",
  connector_instance_id as "connectorInstanceId"
`

type CiRow = {
  identityGeneration?: number
  id: string
  channelId: string
  channelType: string
  teamId: string | null
  teamName: string | null
  botUserId: string | null
  botUsername: string | null
  config: ChannelIntegrationConfig
  status: 'active' | 'revoked' | 'invalid'
  createdAt: Date
  updatedAt: Date
  lastEventAt: Date | null
  connectorInstanceId: string | null
}

/** Authority-changing subset of integration config. Kept pure for the route
 * and store tests; the DB store repeats the operator check so legacy callers
 * cannot bypass the workspace Channels route's friendly 403. */
export function trustedGuestAuthorityChanged(
  current: ChannelIntegrationConfig,
  next: ChannelIntegrationConfig,
): boolean {
  if (current.allowTrustedGuestFullAccess !== next.allowTrustedGuestFullAccess) return true
  if (
    current.allowTrustedGuestFullAccess === true
    || next.allowTrustedGuestFullAccess === true
  ) {
    if (current.userAccessMode !== next.userAccessMode) return true
    return JSON.stringify(current.allowedUserIds ?? []) !== JSON.stringify(next.allowedUserIds ?? [])
  }
  return false
}

export function deliveryAudienceAuthorityChanged(
  current: ChannelIntegrationConfig,
  next: ChannelIntegrationConfig,
): boolean {
  return JSON.stringify(current.deliveryAudienceBindings ?? [])
    !== JSON.stringify(next.deliveryAudienceBindings ?? [])
}

/** Resolve a trusted Telegram username entry to its stable sender id. Returns
 * null when the grant changed or disappeared before the first matching turn. */
export function pinTrustedTelegramUsernameInConfig(
  current: ChannelIntegrationConfig,
  usernameEntry: string,
  providerUserId: string,
): ChannelIntegrationConfig | null {
  const expected = usernameEntry.trim().toLowerCase()
  if (
    !expected.startsWith('@')
    || !/^\d+$/.test(providerUserId)
    || current.userAccessMode !== 'allowlist'
    || current.allowTrustedGuestFullAccess !== true
  ) {
    return null
  }

  let matched = false
  const replaced = (current.allowedUserIds ?? []).map((rawEntry) => {
    const entry = rawEntry.trim()
    if (entry.toLowerCase() === expected) {
      matched = true
      return providerUserId
    }
    return entry
  })
  if (!matched) return null

  const seen = new Set<string>()
  const allowedUserIds = replaced.filter((entry) => {
    const key = entry.startsWith('@') ? entry.toLowerCase() : entry
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  return { ...current, allowedUserIds }
}

/** No credentials are read: a provider group has one audience across its bots. */
export async function getGroupAudienceBindingsSystem(
  workspaceId: string, channelType: string, channelId: string, origin?: GroupInputOrigin,
  execute: typeof query = query,
): Promise<DeliveryAudienceBinding[]> {
  const parent = parseTopicChannelId(providerChannelIdFromSession(channelType,channelId)).chatId
  if (channelType === 'telegram' && origin?.channelIntegrationId) {
    const result = await execute<{ binding: DeliveryAudienceBinding; activatedAt: Date | null }>(
      `WITH audience AS MATERIALIZED (SELECT public.telegram_group_input_approval_set($1,$2,$3) AS approvals)
       SELECT item->3 AS binding, recovered.activated_at AS "activatedAt" FROM audience
       CROSS JOIN LATERAL jsonb_array_elements(audience.approvals) item
       LEFT JOIN public.telegram_group_input_continuity recovered ON recovered.workspace_id=$1
         AND recovered.conversation_id=$2 AND recovered.assistant_id=$4 AND recovered.integration_id=$5
         AND recovered.approvals=audience.approvals AND recovered.route_id=(
           SELECT ca.id FROM channel_assistants ca JOIN channel_integrations ci ON ci.channel_id=ca.channel_id
           JOIN channels c ON c.id=ca.channel_id AND c.channel_type='telegram' AND c.status='active' AND 'chat'=ANY(c.enabled_capabilities)
           WHERE ci.id=recovered.integration_id AND (ca.external_surface_id IN ($2,$3) OR ca.external_surface_id IS NULL)
           ORDER BY CASE WHEN ca.external_surface_id=$2 THEN 1 WHEN ca.external_surface_id=$3 THEN 2 ELSE 3 END LIMIT 1)
         AND EXISTS(SELECT 1 FROM channel_assistants ca WHERE ca.id=recovered.route_id AND ca.assistant_id=$4)`,
      [workspaceId, channelId, parent, origin.assistantId, origin.channelIntegrationId])
    return result.rows.map(({ binding, activatedAt }) => activatedAt
      ? { ...binding, [recoveredTelegramInputAt]: activatedAt.getTime() } : binding)
  }
  const result = await execute<{ binding: DeliveryAudienceBinding }>(
    `SELECT b AS binding FROM channel_integrations ci JOIN channels c ON c.id=ci.channel_id
       CROSS JOIN LATERAL jsonb_array_elements(COALESCE(ci.config->'deliveryAudienceBindings','[]'::jsonb)) b
      WHERE c.workspace_id=$1 AND ci.channel_type=$2 AND ci.status='active' AND c.status='active'
        AND b->>'version'='1' AND b->>'channelId' IN ($3,$4)`, [workspaceId, channelType, channelId, parent])
  return result.rows.map(row => row.binding)
}

export function createDbChannelIntegrationStore(key: Buffer): ChannelIntegrationStore {
  return {
    getGroupAudienceBindingsSystem,
    async upsert(params) {
      const encrypted = encryptCredentials(params.credentials, key)
      const pairedPhone = params.channelType === 'whatsapp' && 'phone_number' in params.credentials
        ? params.credentials.phone_number : null
      const phoneDigits = pairedPhone?.replace(/[+().\s-]/g, '') ?? ''
      // Scoped by the acting user so RLS enforces channel (workspace) access.
      const result = await queryWithRLS<CiRow>(
        params.actingUserId,
        `INSERT INTO channel_integrations AS current
           (channel_id, channel_type, team_id, team_name, bot_user_id, bot_username, credentials, recording_owner_user_id,
            connected_by_user_id, connected_workspace_id, connected_bot_user_id, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8,
           $8, (SELECT workspace_id FROM channels WHERE id=$1), $5, 'active')
         ON CONFLICT (channel_id)
         DO UPDATE SET
           (connector_instance_id, identity_generation) = (
             SELECT CASE WHEN same_account THEN current.connector_instance_id END,
                    current.identity_generation + CASE
                      WHEN ($9 OR EXCLUDED.channel_type='telegram') AND (same_account IS NOT TRUE OR current.status <> 'active') THEN 1 ELSE 0 END
             FROM (SELECT CASE
               WHEN current.channel_type <> EXCLUDED.channel_type THEN false
               WHEN NOT $9 THEN true
               WHEN (current.team_id, current.bot_user_id) IS DISTINCT FROM (EXCLUDED.team_id, EXCLUDED.bot_user_id) THEN false
               WHEN EXCLUDED.channel_type <> 'whatsapp' THEN EXCLUDED.team_id IS NOT NULL
               WHEN EXCLUDED.bot_user_id IS NOT NULL THEN true
               ELSE regexp_replace(current.team_name, '[+().[:space:]-]', '', 'g') = $10
             END AS same_account) AS binding
           ),
           channel_type = EXCLUDED.channel_type,
           team_id      = EXCLUDED.team_id,
           team_name    = EXCLUDED.team_name,
           bot_user_id  = EXCLUDED.bot_user_id,
           bot_username = EXCLUDED.bot_username,
           credentials  = EXCLUDED.credentials,
           status       = 'active',
           updated_at   = now()
         WHERE (current.channel_type <> 'telegram' AND EXCLUDED.channel_type <> 'telegram')
            OR (current.channel_type = 'telegram' AND EXCLUDED.channel_type = 'telegram'
                AND current.bot_user_id = EXCLUDED.bot_user_id)
         RETURNING ${CI_PUBLIC_COLS}`,
        [
          params.channelId,
          params.channelType,
          params.teamId,
          pairedPhone ?? params.teamName,
          params.botUserId,
          params.botUsername,
          encrypted,
          params.actingUserId,
          isChannelConnectorProvider(params.channelType),
          /^\d{5,15}$/.test(phoneDigits) ? phoneDigits : null,
        ],
      )
      if (!result.rows.length) throw new Error('Telegram bot identity does not match this channel')
      // Invalidate channel_user_cache for every assistant routed via this
      // channel. Re-OAuth often changes the granted scope set (e.g. adding
      // users:read.email to Slack); without this, identity resolution keeps
      // serving stale Tier 2 shadow results for up to 24h, defeating the
      // healing path. See docs/architecture/platform/identity-healing.md.
      await query(
        `DELETE FROM channel_user_cache
         WHERE assistant_id IN (
           SELECT assistant_id FROM channel_assistants WHERE channel_id = $1
         )`,
        [params.channelId],
      )
      return normalizedIntegration(result.rows[0])
    },

    async setBotUsername(id, botUsername) {
      await query(
        `UPDATE channel_integrations SET bot_username = $2 WHERE id = $1`,
        [id, botUsername],
      )
    },

    async getByChannelForWebhook(channelId, channelType) {
      // `channel_id`-only lookup — migration 158 dropped the legacy
      // `assistant_id` column. A previous version of this query also matched
      // `OR assistant_id = $1` to self-heal pre-split webhook URLs
      // (`/webhook/<type>/<assistantId>`); after the drop that query failed
      // to even parse and every inbound webhook 500'd. Legacy URLs are now
      // resolved one layer up by the route handler, which falls back to
      // `getCredentialsForAssistantSystem` (joins via `channel_assistants`)
      // and re-issues `setWebhook` with the canonical channel-id URL.
      const result = await query<CiRow & { credentials: Buffer }>(
        `SELECT ${CI_PUBLIC_COLS}, credentials
         FROM channel_integrations
         WHERE channel_id = $1
           AND channel_type = $2
           AND status = 'active'
         LIMIT 1`,
        [channelId, channelType],
      )
      if (result.rows.length === 0) return null
      const row = result.rows[0]
      const credentials = decryptCredentials(row.credentials, key)
      return {
        id: row.id,
        channelId: row.channelId,
        channelType: row.channelType,
        teamId: row.teamId,
        teamName: row.teamName,
        botUserId: row.botUserId,
        identityGeneration: normalizeIdentityGeneration(row.identityGeneration),
        botUsername: row.botUsername,
        config: row.config ?? {},
        status: row.status,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        lastEventAt: row.lastEventAt,
        connectorInstanceId: row.connectorInstanceId,
        credentials,
      }
    },

    async getCredentialsForAssistantSystem(assistantId, channelType) {
      const result = await query<CiRow & { credentials: Buffer }>(
        `SELECT ${CI_PUBLIC_COLS}, credentials
         FROM channel_integrations
         WHERE id = (
           SELECT ci.id FROM channel_integrations ci
           JOIN channel_assistants ca ON ca.channel_id = ci.channel_id
           WHERE ca.assistant_id = $1 AND ci.channel_type = $2 AND ci.status = 'active'
           ORDER BY ca.external_surface_id NULLS FIRST
           LIMIT 1
         )`,
        [assistantId, channelType],
      )
      if (result.rows.length === 0) return null
      const row = result.rows[0]
      const credentials = decryptCredentials(row.credentials, key)
      return {
        id: row.id,
        channelId: row.channelId,
        channelType: row.channelType,
        teamId: row.teamId,
        teamName: row.teamName,
        botUserId: row.botUserId,
        identityGeneration: normalizeIdentityGeneration(row.identityGeneration),
        botUsername: row.botUsername,
        config: row.config ?? {},
        status: row.status,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        lastEventAt: row.lastEventAt,
        connectorInstanceId: row.connectorInstanceId,
        credentials,
      }
    },

    async getCredentialsForAssistantIntegrationSystem(
      workspaceId,
      assistantId,
      integrationId,
      channelType,
      externalSurfaceId,
    ) {
      const parsedSurface = parseTopicChannelId(externalSurfaceId)
      const parentSurfaceId = (parsedSurface.messageThreadId ?? parsedSurface.discussionRootId) == null
        ? externalSurfaceId
        : parsedSurface.chatId
      const result = await query<CiRow & { credentials: Buffer }>(
        `SELECT ${CI_PUBLIC_COLS}, credentials
         FROM channel_integrations
         WHERE id = (
           SELECT ci.id FROM channel_integrations ci
           JOIN channels c ON c.id = ci.channel_id
           JOIN channel_assistants ca ON ca.channel_id = ci.channel_id
           WHERE ca.assistant_id = $1
             AND ci.id = $2
             AND ci.channel_type = $3
             AND ci.status = 'active'
             AND c.status = 'active'
             AND c.workspace_id = $6
             AND ca.id = (
               SELECT winning.id
               FROM channel_assistants winning
               WHERE winning.channel_id = ci.channel_id
                 AND (
                   winning.external_surface_id IS NULL
                   OR winning.external_surface_id = $4
                   OR winning.external_surface_id = $5
                 )
               ORDER BY CASE
                 WHEN winning.external_surface_id = $4 THEN 0
                 WHEN winning.external_surface_id = $5 THEN 1
                 ELSE 2
               END
               LIMIT 1
             )
           LIMIT 1
         )`,
        [assistantId, integrationId, channelType, externalSurfaceId, parentSurfaceId, workspaceId],
      )
      if (result.rows.length === 0) return null
      const row = result.rows[0]
      const credentials = decryptCredentials(row.credentials, key)
      return {
        id: row.id,
        channelId: row.channelId,
        channelType: row.channelType,
        teamId: row.teamId,
        teamName: row.teamName,
        botUserId: row.botUserId,
        identityGeneration: normalizeIdentityGeneration(row.identityGeneration),
        botUsername: row.botUsername,
        config: row.config ?? {},
        status: row.status,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        lastEventAt: row.lastEventAt,
        connectorInstanceId: row.connectorInstanceId,
        credentials,
      }
    },

    async diagnoseAssistantIntegrationRoutingSystem(
      workspaceId,
      assistantId,
      integrationId,
      channelType,
      externalSurfaceId,
    ) {
      const parsedSurface = parseTopicChannelId(externalSurfaceId)
      const parentSurfaceId = (parsedSurface.messageThreadId ?? parsedSurface.discussionRootId) == null
        ? externalSurfaceId
        : parsedSurface.chatId
      const result = await query<{
        integrationStatus: string
        channelStatus: string
        channelLabel: string
        requestedAssistantName: string | null
        routedAssistantId: string | null
        routedAssistantName: string | null
      }>(
        `WITH selected AS (
           SELECT
             ci.channel_id,
             ci.status AS integration_status,
             c.status AS channel_status,
             COALESCE(
               '@' || NULLIF(ci.bot_username, ''),
               NULLIF(c.display_name, ''),
               NULLIF(ci.team_name, ''),
               'Telegram channel'
             ) AS channel_label
           FROM channel_integrations ci
           JOIN channels c ON c.id = ci.channel_id
           WHERE ci.id = $2
             AND ci.channel_type = $3
             AND c.workspace_id = $6
           LIMIT 1
         ), winner AS (
           SELECT candidate.assistant_id
           FROM selected s
           JOIN LATERAL (
             SELECT ca.assistant_id
             FROM channel_assistants ca
             WHERE ca.channel_id = s.channel_id
               AND (
                 ca.external_surface_id IS NULL
                 OR ca.external_surface_id = $4
                 OR ca.external_surface_id = $5
               )
             ORDER BY CASE
               WHEN ca.external_surface_id = $4 THEN 0
               WHEN ca.external_surface_id = $5 THEN 1
               ELSE 2
             END
             LIMIT 1
           ) candidate ON true
         )
         SELECT
           s.integration_status AS "integrationStatus",
           s.channel_status AS "channelStatus",
           s.channel_label AS "channelLabel",
           requested.name AS "requestedAssistantName",
           winner.assistant_id AS "routedAssistantId",
           routed.name AS "routedAssistantName"
         FROM selected s
         LEFT JOIN winner ON true
         LEFT JOIN assistants requested
           ON requested.id = $1 AND requested.workspace_id = $6
         LEFT JOIN assistants routed ON routed.id = winner.assistant_id`,
        [assistantId, integrationId, channelType, externalSurfaceId, parentSurfaceId, workspaceId],
      )
      const row = result.rows[0]
      if (!row || row.integrationStatus !== 'active' || row.channelStatus !== 'active') {
        return {
          status: 'integration_unavailable',
          channelLabel: row?.channelLabel ?? null,
        }
      }
      if (!row.requestedAssistantName) {
        return {
          status: 'assistant_unavailable',
          channelLabel: row.channelLabel,
        }
      }
      const requestedAssistantName = row.requestedAssistantName
      if (!row.routedAssistantId) {
        return {
          status: 'destination_unassigned',
          channelLabel: row.channelLabel,
          requestedAssistantName,
        }
      }
      if (row.routedAssistantId !== assistantId) {
        return {
          status: 'assistant_mismatch',
          channelLabel: row.channelLabel,
          requestedAssistantName,
          routedAssistantName: row.routedAssistantName ?? row.routedAssistantId,
        }
      }
      return { status: 'available', channelLabel: row.channelLabel }
    },

    async getByBotUsernameSystem(botUsername, channelType) {
      const result = await query<CiRow & { credentials: Buffer }>(
        `SELECT ${CI_PUBLIC_COLS}, credentials
         FROM channel_integrations
         WHERE bot_username = $1 AND channel_type = $2 AND status = 'active'
         LIMIT 1`,
        [botUsername, channelType],
      )
      if (result.rows.length === 0) return null
      const row = result.rows[0]
      const credentials = decryptCredentials(row.credentials, key)
      return {
        id: row.id,
        channelId: row.channelId,
        channelType: row.channelType,
        teamId: row.teamId,
        teamName: row.teamName,
        botUserId: row.botUserId,
        identityGeneration: normalizeIdentityGeneration(row.identityGeneration),
        botUsername: row.botUsername,
        config: row.config ?? {},
        status: row.status,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        lastEventAt: row.lastEventAt,
        connectorInstanceId: row.connectorInstanceId,
        credentials,
      }
    },

    async getForUserWithCredentials(actingUserId, id) {
      const result = await queryWithRLS<CiRow & { credentials: Buffer }>(
        actingUserId,
        `SELECT ${CI_PUBLIC_COLS}, credentials
         FROM channel_integrations
         WHERE id = $1
         LIMIT 1`,
        [id],
      )
      if (result.rows.length === 0) return null
      const row = result.rows[0]
      const credentials = decryptCredentials(row.credentials, key)
      return {
        id: row.id,
        channelId: row.channelId,
        channelType: row.channelType,
        teamId: row.teamId,
        teamName: row.teamName,
        botUserId: row.botUserId,
        identityGeneration: normalizeIdentityGeneration(row.identityGeneration),
        botUsername: row.botUsername,
        config: row.config ?? {},
        status: row.status,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        lastEventAt: row.lastEventAt,
        connectorInstanceId: row.connectorInstanceId,
        credentials,
      }
    },

    async listForWorkspace(actingUserId, workspaceId) {
      const result = await queryWithRLS<CiRow>(
        actingUserId,
        `SELECT ${CI_PUBLIC_COLS}
         FROM channel_integrations
         WHERE channel_id IN (SELECT id FROM channels WHERE workspace_id = $1)
         ORDER BY created_at ASC`,
        [workspaceId],
      )
      return result.rows.map(normalizedIntegration)
    },

    async deleteForUser(actingUserId, id) {
      const result = await queryWithRLS(
        actingUserId,
        `DELETE FROM channel_integrations WHERE id = $1`,
        [id],
      )
      return (result.rowCount ?? 0) > 0
    },

    async updateConfig(params) {
      const authority = await queryWithRLS<{
        config: ChannelIntegrationConfig | null
        role: 'owner' | 'admin' | 'member'
      }>(
        params.actingUserId,
        `SELECT ci.config, wm.role
           FROM channel_integrations ci
           JOIN channels c ON c.id = ci.channel_id
           JOIN workspace_members wm
             ON wm.workspace_id = c.workspace_id AND wm.user_id = $2
          WHERE ci.id = $1
          LIMIT 1`,
        [params.id, params.actingUserId],
      )
      const current = authority.rows[0]
      if (!current) {
        throw new Error('Integration not found or not authorized')
      }
      if (
        current.role !== 'owner'
        && current.role !== 'admin'
        && (
          trustedGuestAuthorityChanged(current.config ?? {}, params.config)
          || params.replaceDeliveryAudienceBindings === true
        )
      ) {
        throw new Error('not authorized: channel authority changes require owner or admin')
      }

      // Revoke channel-provisioned workspace membership before persisting a
      // config that removes its durable numeric-id grant. If cleanup fails,
      // the config update must not succeed and leave a stale member authorized.
      const trustedNumericIds = params.config.userAccessMode === 'allowlist'
        && params.config.allowTrustedGuestFullAccess === true
        ? (params.config.allowedUserIds ?? [])
            .map((entry) => entry.trim())
            .filter((entry) => /^\d+$/.test(entry))
        : []
      await query(
        `DELETE FROM channel_trusted_access_grants
          WHERE integration_id = $1
            AND NOT (provider = 'telegram' AND provider_user_id = ANY($2::text[]))`,
        [params.id, trustedNumericIds],
      )

      const result = await queryWithRLS<CiRow>(
        params.actingUserId,
        `UPDATE channel_integrations ci
         SET config = CASE
           WHEN $3::boolean THEN $2::jsonb
           WHEN ci.config ? 'deliveryAudienceBindings' THEN
             jsonb_set($2::jsonb, '{deliveryAudienceBindings}', ci.config->'deliveryAudienceBindings')
           ELSE $2::jsonb - 'deliveryAudienceBindings' END, updated_at = now()
         WHERE ci.id = $1 AND (NOT $3::boolean OR EXISTS (
           SELECT 1 FROM channels c JOIN workspace_members wm ON wm.workspace_id=c.workspace_id
            WHERE c.id=ci.channel_id AND wm.user_id=$4 AND wm.role IN ('owner','admin')))
         RETURNING ${CI_PUBLIC_COLS}`,
        [params.id, JSON.stringify(params.config), params.replaceDeliveryAudienceBindings === true, params.actingUserId],
      )
      if (result.rows.length === 0) {
        throw new Error('Integration not found or not authorized')
      }
      return normalizedIntegration(result.rows[0])
    },

    async pinTrustedTelegramUsernameSystem(id, usernameEntry, providerUserId) {
      const client = await getPool().connect()
      try {
        await client.query('BEGIN')
        const locked = await client.query<{ config: ChannelIntegrationConfig | null }>(
          `SELECT config
             FROM channel_integrations
            WHERE id = $1
            FOR UPDATE`,
          [id],
        )
        const next = locked.rows[0]
          ? pinTrustedTelegramUsernameInConfig(
              locked.rows[0].config ?? {},
              usernameEntry,
              providerUserId,
            )
          : null
        if (!next) {
          await client.query('ROLLBACK')
          return false
        }
        await client.query(
          `UPDATE channel_integrations
              SET config = $2, updated_at = now()
            WHERE id = $1`,
          [id, JSON.stringify(next)],
        )
        await client.query('COMMIT')
        return true
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {})
        throw err
      } finally {
        client.release()
      }
    },

    async mergeConfigSystem(id, mutate) {
      // Row-locked: the Telegram webhook fires `seenChats` and the bot-add
      // audience approval for the same update without awaiting either, and a
      // plain read-modify-write let one silently erase the other.
      const client = await getPool().connect()
      try {
        await client.query('BEGIN')
        const current = await client.query<{ config: ChannelIntegrationConfig | null }>(
          `SELECT config FROM channel_integrations WHERE id = $1 FOR UPDATE`,
          [id],
        )
        if (current.rows.length > 0) {
          const next = mutate(current.rows[0].config ?? {})
          await client.query(
            `UPDATE channel_integrations SET config = $2 WHERE id = $1`,
            [id, JSON.stringify(next)],
          )
        }
        await client.query('COMMIT')
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {})
        throw err
      } finally {
        client.release()
      }
    },

    async touchLastEventAt(id) {
      await query(
        `UPDATE channel_integrations SET last_event_at = now() WHERE id = $1`,
        [id],
      )
    },

    async setStatusByChannelSystem(channelId, channelType, status, expected) {
      const result = await query(
        `UPDATE channel_integrations SET status = $3, updated_at = now(),
           identity_generation = identity_generation + CASE
             WHEN $4 AND status <> 'active' AND $3 = 'active' THEN 1 ELSE 0 END
         WHERE channel_id = $1 AND channel_type = $2
           AND ($5::uuid IS NULL OR (id = $5 AND identity_generation = $6::bigint))`,
        [channelId, channelType, status, isChannelConnectorProvider(channelType) || channelType === 'telegram', expected?.id ?? null, expected?.identityGeneration ?? null],
      )
      return (result.rowCount ?? 0) > 0
    },

    async listActiveWithCredentialsSystem(channelType) {
      const result = await query<{ channelId: string; botUserId: string | null; credentials: Buffer }>(
        `SELECT ci.channel_id AS "channelId", ci.bot_user_id AS "botUserId", ci.credentials
         FROM channel_integrations ci
         JOIN channels c ON c.id = ci.channel_id
         WHERE ci.channel_type = $1
           AND ci.status = 'active'
           AND c.status = 'active'`,
        [channelType],
      )
      return result.rows.map((row) => ({
        channelId: row.channelId,
        botUserId: row.botUserId,
        credentials: decryptCredentials(row.credentials, key),
      }))
    },

    async mergeCredentialsSystem(channelId, channelType, mutate) {
      const current = await query<{ id: string; credentials: Buffer }>(
        `SELECT id, credentials FROM channel_integrations
         WHERE channel_id = $1 AND channel_type = $2 AND status = 'active'
         LIMIT 1`,
        [channelId, channelType],
      )
      if (current.rows.length === 0) return
      const next = mutate(decryptCredentials(current.rows[0].credentials, key))
      await query(
        `UPDATE channel_integrations SET credentials = $2, updated_at = now() WHERE id = $1`,
        [current.rows[0].id, encryptCredentials(next, key)],
      )
    },
  }
}

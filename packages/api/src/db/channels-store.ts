/**
 * Channels store — workspace-owned channel installs + per-surface routing.
 *
 * Two tables (migration 153):
 *   - `channels`           — the workspace-owned connection (Slack install,
 *                            Telegram / WhatsApp bot). Owns clearance, the
 *                            enabled capability set, status, display name.
 *   - `channel_assistants` — routes chat per external surface. A row with
 *                            `external_surface_id = NULL` is the channel's
 *                            default (catch-all) assistant; a non-null row
 *                            routes one Slack channel / Telegram chat /
 *                            WhatsApp chat.
 *
 * Credentials stay on `channel_integrations`, which now links here via its
 * `channel_id` FK. This store never touches credentials.
 *
 * RLS posture — two access modes, deliberately:
 *   - User-facing reads/writes go through `queryWithRLS`. Migration 153's
 *     `channels_workspace_member` policy gates on workspace membership AND
 *     `sensitivity_rank(clearance) <= sensitivity_rank(member.clearance)`.
 *     The policy is `FOR ALL`, so its `USING` expression also serves as the
 *     INSERT/UPDATE `WITH CHECK` — a member therefore cannot create or raise
 *     a channel above their own clearance (the self-lockout guard from the
 *     migration plan is enforced by the policy, not by app code).
 *   - The inbound webhook hot path uses bare `query()`. It runs before the
 *     user is authenticated; upstream signature verification is the gate —
 *     same posture as `channel-integrations.ts`'s `getByChannelForWebhook`.
 *
 * See docs/architecture/channels/adapter-pattern.md.
 * Component tag: [COMP:channels/store].
 */

import type { PoolClient } from 'pg'
import { parseTopicChannelId } from '@use-brian/channels'
import { getPool, query, queryWithRLS } from './client.js'

// ── Types ──────────────────────────────────────────────────────

export type ChannelType = 'telegram' | 'slack' | 'whatsapp' | 'discord' | 'email' | 'msteams' | 'wechat' | 'custom' | 'feishu'
export type ChannelClearance = 'public' | 'internal' | 'confidential'
export type ChannelCapability = 'chat' | 'broadcast' | 'ingest'
export type ChannelStatus = 'active' | 'revoked' | 'invalid'
export type ChannelModelAlias = 'standard' | 'pro' | 'max'

export type Channel = {
  id: string
  workspaceId: string
  channelType: ChannelType
  clearance: ChannelClearance
  enabledCapabilities: ChannelCapability[]
  status: ChannelStatus
  displayName: string
  createdAt: Date
  updatedAt: Date
}

export type ChannelAssistant = {
  id: string
  channelId: string
  assistantId: string
  /** Slack channel / Telegram chat / WhatsApp chat ID. NULL = channel default. */
  externalSurfaceId: string | null
  /**
   * Per-routing model tier (migration 197) and the authoritative tier for
   * every channel that has a routing row — the webhook routes overwrite the
   * assistant's `default_model_alias` with this before the turn runs.
   * Defaults to 'pro' for fresh rows (migration 234); seeded from the
   * assistant's default tier at attach time (migration 416).
   */
  modelAlias: ChannelModelAlias
  createdAt: Date
}

/**
 * Per-platform capability availability — the set a channel of each type *can*
 * enable. A new channel's `enabled_capabilities` defaults to the full set;
 * `ingest` is the operator-toggleable one (Slack + WhatsApp). Mirrors the
 * platform defaults the Phase B backfill (migration 154) used.
 *
 * WhatsApp carries `ingest` for the read-only Bring-Your-Own-Number group
 * source (the assistant silently reads enabled groups into the brain and
 * never replies); `chat`/`broadcast` stay listed so the dormant responder
 * can be switched on later by enabling `'chat'` — see
 * docs/architecture/channels/whatsapp.md §"Leave room for later".
 */
export const CHANNEL_CAPABILITIES: Record<ChannelType, ChannelCapability[]> = {
  slack: ['chat', 'broadcast', 'ingest'],
  telegram: ['chat', 'broadcast'],
  whatsapp: ['chat', 'broadcast', 'ingest'],
  discord: ['chat', 'broadcast'],
  // Assistant inboxes converse (sender-gated) and ingest; there is no
  // broadcast surface (docs/architecture/integrations/agentmail.md).
  email: ['chat', 'ingest'],
  // Microsoft Teams mirrors Slack: chat + broadcast + passive ingest
  // (docs/architecture/channels/msteams.md).
  msteams: ['chat', 'broadcast', 'ingest'],
  // Feishu/Lark can passively ingest only observed groups with both the
  // tenant's all-group-message permission and an admin allowlist entry. The
  // capability is a global kill switch; the per-group gate remains default-off.
  feishu: ['chat', 'broadcast', 'ingest'],
  // WeChat iLink bots are DMs-only chat — no groups, no broadcast surface,
  // no ingest substrate (docs/architecture/channels/wechat.md).
  wechat: ['chat'],
  // Custom (bridge-driven) channels are chat only: the bridge protocol v1
  // models no broadcast surface and no ingest substrate
  // (docs/architecture/channels/custom-channel.md).
  custom: ['chat'],
}

/**
 * Seed tier for a freshly attached routing row: the assistant's one
 * `default_model_alias` (migration 416), which replaced the per-platform
 * `{slack,telegram,whatsapp}_model_alias` trio. Every channel type now seeds
 * the same way — Slack and Telegram stop being special-cased, matching what
 * Discord/email/Teams/WeChat already did.
 *
 * Returns 'pro' (the column default, migration 234) when the assistant row has
 * vanished mid-connect; the runtime resolver clamps it down for plans that
 * don't allow Pro, so an over-generous seed is safe.
 */
export async function seedAliasForAssistant(
  client: PoolClient,
  assistantId: string,
): Promise<ChannelModelAlias> {
  const row = await client.query<{ alias: string | null }>(
    `SELECT default_model_alias AS alias FROM assistants WHERE id = $1`,
    [assistantId],
  )
  return (row.rows[0]?.alias as ChannelModelAlias | undefined) ?? 'pro'
}

// ── Column aliases ─────────────────────────────────────────────

const CHANNEL_COLS = `
  id, workspace_id as "workspaceId", channel_type as "channelType",
  clearance, enabled_capabilities as "enabledCapabilities",
  status, display_name as "displayName",
  created_at as "createdAt", updated_at as "updatedAt"
`

const CHANNEL_ASSISTANT_COLS = `
  id, channel_id as "channelId", assistant_id as "assistantId",
  external_surface_id as "externalSurfaceId",
  model_alias as "modelAlias",
  created_at as "createdAt"
`

// ── Webhook hot path (system-level, no RLS) ────────────────────

/**
 * Fetch a channel by id for the inbound webhook hot path. System-level
 * (no RLS) — the webhook resolves a channel before any user is known.
 * Returns null if the channel no longer exists.
 */
export async function getChannelForWebhook(channelId: string): Promise<Channel | null> {
  const result = await query<Channel>(
    `SELECT ${CHANNEL_COLS} FROM channels WHERE id = $1 LIMIT 1`,
    [channelId],
  )
  return result.rows[0] ?? null
}

/**
 * Resolve which routing row answers on a given external surface.
 *
 * Surface-specific routing wins; the `external_surface_id IS NULL` row is the
 * catch-all default. Returns null when no candidate exists — i.e. the channel
 * has no chat routing (a broadcast-only channel, or one not yet configured).
 *
 * Pure so the routing rule can be unit-tested without a database. The
 * `pickAssistantForSurface` shim below preserves the older "just the
 * assistantId" contract for callers that don't need the model alias.
 */
export function pickRoutingForSurface(
  rows: ChannelAssistant[],
  externalSurfaceId: string | null,
): ChannelAssistant | null {
  if (externalSurfaceId !== null) {
    const surfaceMatch = rows.find((r) => r.externalSurfaceId === externalSurfaceId)
    if (surfaceMatch) return surfaceMatch
  }
  return rows.find((r) => r.externalSurfaceId === null) ?? null
}

/** Telegram inheritance: exact topic/discussion → base chat → default. */
export function pickTelegramRoutingForSurface(
  rows: ChannelAssistant[],
  externalSurfaceId: string | null,
): ChannelAssistant | null {
  if (externalSurfaceId !== null) {
    const surfaceMatch = rows.find((r) => r.externalSurfaceId === externalSurfaceId)
    if (surfaceMatch) return surfaceMatch
    const parsed = parseTopicChannelId(externalSurfaceId)
    if ((parsed.messageThreadId ?? parsed.discussionRootId) != null) {
      const baseChatMatch = rows.find((r) => r.externalSurfaceId === parsed.chatId)
      if (baseChatMatch) return baseChatMatch
    }
  }
  return rows.find((r) => r.externalSurfaceId === null) ?? null
}

export function pickAssistantForSurface(
  rows: ChannelAssistant[],
  externalSurfaceId: string | null,
): string | null {
  return pickRoutingForSurface(rows, externalSurfaceId)?.assistantId ?? null
}

/** Exact, channel-scoped routing key for one email sender. */
export function emailSenderSurfaceId(sender: string): string {
  return `sender:${sender.trim().toLowerCase()}`
}

/** Hidden continuity key for one provider email thread. */
export function emailThreadSurfaceId(threadId: string): string {
  return `thread:${threadId}`
}

/**
 * Email routing precedence: a hidden thread pin wins, then an exact sender
 * rule, then the inbox default. The legacy raw-thread lookup preserves any
 * routing rows created before email keys gained explicit prefixes.
 */
export function pickRoutingForEmail(
  rows: ChannelAssistant[],
  sender: string,
  threadId: string,
): ChannelAssistant | null {
  const threadKey = emailThreadSurfaceId(threadId)
  return rows.find((row) => row.externalSurfaceId === threadKey)
    ?? rows.find((row) => row.externalSurfaceId === threadId)
    ?? rows.find((row) => row.externalSurfaceId === emailSenderSurfaceId(sender))
    ?? rows.find((row) => row.externalSurfaceId === null)
    ?? null
}

/**
 * Webhook routing resolution: load a channel's `channel_assistants` rows and
 * pick the routing row for `externalSurfaceId`. System-level (no RLS) — runs
 * on the pre-auth webhook path. Returns the full routing row so callers can
 * read `modelAlias` for the per-routing model tier.
 */
export async function resolveRoutingForSurface(
  channelId: string,
  externalSurfaceId: string | null,
  transaction?: Pick<import('pg').PoolClient, 'query'>,
): Promise<ChannelAssistant | null> {
  const execute: typeof query = transaction ? (sql, values) => transaction.query(sql, values) : query
  const result = await execute<ChannelAssistant>(
    `SELECT ${CHANNEL_ASSISTANT_COLS} FROM channel_assistants WHERE channel_id = $1${transaction ? ' FOR SHARE' : ''}`,
    [channelId],
  )
  return pickRoutingForSurface(result.rows, externalSurfaceId)
}

export async function resolveTelegramRoutingForSurface(
  channelId: string,
  externalSurfaceId: string | null,
): Promise<ChannelAssistant | null> {
  const result = await query<ChannelAssistant>(
    `SELECT ${CHANNEL_ASSISTANT_COLS} FROM channel_assistants WHERE channel_id = $1`,
    [channelId],
  )
  return pickTelegramRoutingForSurface(result.rows, externalSurfaceId)
}

/**
 * Bootstrap a channel webhook that has surface routes but no catch-all.
 * Message handling must still resolve the actual external surface before use.
 */
export async function resolveAnyRoutingForChannel(
  channelId: string,
): Promise<ChannelAssistant | null> {
  const result = await query<ChannelAssistant>(
    `SELECT ${CHANNEL_ASSISTANT_COLS} FROM channel_assistants
     WHERE channel_id = $1
     ORDER BY external_surface_id NULLS FIRST, created_at ASC
     LIMIT 1`,
    [channelId],
  )
  return result.rows[0] ?? null
}

export async function resolveAssistantForSurface(
  channelId: string,
  externalSurfaceId: string | null,
): Promise<string | null> {
  const result = await query<ChannelAssistant>(
    `SELECT ${CHANNEL_ASSISTANT_COLS} FROM channel_assistants WHERE channel_id = $1`,
    [channelId],
  )
  return pickAssistantForSurface(result.rows, externalSurfaceId)
}

/**
 * Resolve an email thread's assistant and optionally pin a new thread to the
 * selected sender/default route. The pin copies both assistant and model tier.
 * `DO NOTHING` makes concurrent first deliveries converge on the first pin;
 * the follow-up read returns that winner instead of overwriting it.
 */
export async function resolveEmailRoutingForWebhook(
  channelId: string,
  sender: string,
  threadId: string,
  pinThread: boolean,
): Promise<ChannelAssistant | null> {
  const result = await query<ChannelAssistant>(
    `SELECT ${CHANNEL_ASSISTANT_COLS} FROM channel_assistants WHERE channel_id = $1`,
    [channelId],
  )
  const rows = result.rows
  const threadKey = emailThreadSurfaceId(threadId)
  const existingThread = rows.find((row) =>
    row.externalSurfaceId === threadKey || row.externalSurfaceId === threadId,
  )
  if (existingThread) return existingThread

  const selected = pickRoutingForEmail(rows, sender, threadId)
  if (!selected || !pinThread) return selected

  const inserted = await query<ChannelAssistant>(
    `INSERT INTO channel_assistants
       (channel_id, assistant_id, external_surface_id, model_alias)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (channel_id, external_surface_id)
       WHERE external_surface_id IS NOT NULL
     DO NOTHING
     RETURNING ${CHANNEL_ASSISTANT_COLS}`,
    [channelId, selected.assistantId, threadKey, selected.modelAlias],
  )
  if (inserted.rows[0]) return inserted.rows[0]

  const winner = await query<ChannelAssistant>(
    `SELECT ${CHANNEL_ASSISTANT_COLS}
       FROM channel_assistants
      WHERE channel_id = $1 AND external_surface_id = $2
      LIMIT 1`,
    [channelId, threadKey],
  )
  return winner.rows[0] ?? selected
}

/**
 * Resolve a workspace member by their exact normalized email for the inbound
 * email webhook. System-level because the signed webhook arrives before a
 * Brian user principal exists. Returning only the user id keeps membership
 * lookup separate from assistant access and makes this the sole trust-
 * elevation seam for email senders.
 */
export async function findWorkspaceMemberUserIdByEmailSystem(
  workspaceId: string,
  sender: string,
): Promise<string | null> {
  const result = await query<{ id: string }>(
    `SELECT u.id
       FROM workspace_members wm
       JOIN users u ON u.id = wm.user_id
      WHERE wm.workspace_id = $1
        AND lower(u.email) = $2
      LIMIT 1`,
    [workspaceId, sender.trim().toLowerCase()],
  )
  return result.rows[0]?.id ?? null
}

/**
 * Count recent replies to non-member email sessions pinned under one inbox.
 * This persistent system-level count is shared across API instances and stops
 * an open inbox from bypassing its guest ceiling with fresh provider threads.
 */
export async function countRecentEmailInboxGuestRepliesSystem(
  channelId: string,
  workspaceId: string,
): Promise<number> {
  const result = await query<{ count: string }>(
    `SELECT COUNT(*)::text AS count
       FROM session_messages sm
       JOIN sessions s ON s.id = sm.session_id
       JOIN channel_assistants ca
         ON ca.channel_id = $1
        AND ca.assistant_id = s.assistant_id
        AND ca.external_surface_id = 'thread:' || s.channel_id
       LEFT JOIN workspace_members wm
         ON wm.workspace_id = $2
        AND wm.user_id = s.user_id
      WHERE s.channel_type = 'email'
        AND wm.user_id IS NULL
        AND sm.role = 'assistant'
        AND sm.created_at > now() - interval '1 hour'`,
    [channelId, workspaceId],
  )
  return Number(result.rows[0]?.count ?? 0)
}

/**
 * Resolve the AgentMail connector instances whose email Channels are handled
 * by one assistant. This is the runtime mailbox-access boundary: an inbox is
 * usable only while its default (NULL-surface) channel routing row points at
 * the acting assistant. System-level because tool injection runs for channel,
 * workflow, and API callers where the message author is not necessarily the
 * workspace owner.
 */
export async function listAgentmailConnectorInstanceIdsForAssistantSystem(
  workspaceId: string,
  assistantId: string,
  selectedInstanceId?: string,
): Promise<string[]> {
  const result = await query<{ connectorInstanceId: string }>(
    `SELECT ci.connector_instance_id AS "connectorInstanceId"
       FROM channels c
       JOIN channel_integrations ci
         ON ci.channel_id = c.id
        AND ci.channel_type = 'email'
       JOIN channel_assistants ca
         ON ca.channel_id = c.id
        AND ca.external_surface_id IS NULL
      WHERE c.workspace_id = $1
        AND c.channel_type = 'email'
        AND ca.assistant_id = $2
        AND ci.connector_instance_id IS NOT NULL
        ${selectedInstanceId === undefined ? '' : 'AND ci.connector_instance_id = $3'}
      ORDER BY c.created_at ASC, ci.connector_instance_id ASC`,
    selectedInstanceId === undefined ? [workspaceId, assistantId] : [workspaceId, assistantId, selectedInstanceId],
  )
  return result.rows.map((row) => row.connectorInstanceId)
}

// ── Channel reads (RLS-gated) ──────────────────────────────────

/** List the channels in a workspace the acting user is cleared to see. */
export async function listChannelsForWorkspace(
  userId: string,
  workspaceId: string,
): Promise<Channel[]> {
  const result = await queryWithRLS<Channel>(
    userId,
    `SELECT ${CHANNEL_COLS} FROM channels
     WHERE workspace_id = $1
     ORDER BY created_at ASC`,
    [workspaceId],
  )
  return result.rows
}

/**
 * Fetch one channel. Returns null if it doesn't exist OR the acting user is
 * not cleared to see it — callers cannot distinguish, which is the intended
 * RLS behavior.
 */
export async function getChannelForUser(
  userId: string,
  channelId: string,
): Promise<Channel | null> {
  const result = await queryWithRLS<Channel>(
    userId,
    `SELECT ${CHANNEL_COLS} FROM channels WHERE id = $1 LIMIT 1`,
    [channelId],
  )
  return result.rows[0] ?? null
}

// ── Channel writes (RLS-gated) ─────────────────────────────────

/**
 * Partial-update a channel. RLS gates the write; raising `clearance` above
 * the acting user's own tier is rejected by the policy's `WITH CHECK`.
 * `updated_at` is bumped by the `channels_set_updated_at` trigger. Returns
 * null if the row doesn't exist or isn't visible to the user; an empty
 * `fields` is a no-op that returns the current row.
 */
export async function updateChannel(
  userId: string,
  channelId: string,
  fields: {
    clearance?: ChannelClearance
    enabledCapabilities?: ChannelCapability[]
    status?: ChannelStatus
    displayName?: string
  },
): Promise<Channel | null> {
  const sets: string[] = []
  const values: unknown[] = []
  let idx = 1

  if (fields.clearance !== undefined) {
    sets.push(`clearance = $${idx}`)
    values.push(fields.clearance)
    idx++
  }
  if (fields.enabledCapabilities !== undefined) {
    sets.push(`enabled_capabilities = $${idx}`)
    values.push(fields.enabledCapabilities)
    idx++
  }
  if (fields.status !== undefined) {
    sets.push(`status = $${idx}`)
    values.push(fields.status)
    idx++
  }
  if (fields.displayName !== undefined) {
    sets.push(`display_name = $${idx}`)
    values.push(fields.displayName)
    idx++
  }

  if (sets.length === 0) {
    return getChannelForUser(userId, channelId)
  }

  values.push(channelId)
  const result = await queryWithRLS<Channel>(
    userId,
    `UPDATE channels SET ${sets.join(', ')}
     WHERE id = $${idx}
     RETURNING ${CHANNEL_COLS}`,
    values,
  )
  return result.rows[0] ?? null
}

/** Delete a channel. RLS-gated. Cascades to `channel_integrations` and
 *  `channel_assistants`. Returns false if no row was deleted. */
export async function deleteChannel(userId: string, channelId: string): Promise<boolean> {
  const result = await queryWithRLS(
    userId,
    `DELETE FROM channels WHERE id = $1`,
    [channelId],
  )
  return (result.rowCount ?? 0) > 0
}

// ── Channel-assistant routing (RLS-gated) ──────────────────────

/**
 * Owner/admin projection for the routing picker. Linked identities are private
 * system data. Resolve only live workspace members on observed private chats
 * of the requested channels, without copying names into shared config.
 */
export async function listFeishuPrivateChatsForRouting(
  actorId: string, workspaceId: string, channelIds: string[], assistantId?: string,
): Promise<Array<{ channelId: string; chatId: string; memberId: string; name: string }>> {
  if (!channelIds.length) return []
  const result = await query<{ channelId: string; chatId: string; memberId: string; name: string }>(`
    WITH candidates AS (
      SELECT c.id, li.metadata->>'channelId' AS chat_id, li.user_id,
        count(*) OVER (PARTITION BY c.id, li.metadata->>'channelId') AS matches
      FROM channels c
      JOIN workspace_members actor ON actor.workspace_id=c.workspace_id AND actor.user_id=$1
        AND actor.role IN ('owner','admin')
      JOIN channel_integrations ci ON ci.channel_id=c.id AND ci.channel_type='feishu' AND ci.status='active'
      JOIN linked_identities li ON li.provider='feishu'
        AND li.metadata->>'reason' IS DISTINCT FROM 'email-discovery'
        AND nullif(li.metadata->>'channelId','') IS NOT NULL
        AND ci.config->'seenChats' @> jsonb_build_array(jsonb_build_object(
          'chatId',li.metadata->>'channelId','chatType','p2p'))
      WHERE c.workspace_id=$2 AND c.id=ANY($3::uuid[]) AND c.channel_type='feishu' AND c.status='active'
        AND CASE WHEN li.metadata ? 'integrationId' THEN
          li.metadata->>'integrationId'=ci.id::text AND li.metadata->>'chatType'='p2p'
        ELSE
          -- Older claims have a chat ID but no bot ID. Never guess between bots.
          NOT EXISTS (SELECT 1 FROM channel_integrations other
            WHERE other.id<>ci.id AND other.channel_type='feishu' AND other.status='active'
              AND other.config->'seenChats' @> jsonb_build_array(jsonb_build_object('chatId',li.metadata->>'channelId')))
        END
    )
    SELECT c.id AS "channelId", c.chat_id AS "chatId", u.id AS "memberId", btrim(u.name) AS name
    FROM candidates c
    JOIN workspace_members m ON m.workspace_id=$2 AND m.user_id=c.user_id
    JOIN users u ON u.id=m.user_id AND u.deleted_at IS NULL
    WHERE c.matches=1 AND nullif(btrim(u.name),'') IS NOT NULL
      AND ($4::uuid IS NULL OR (public.assistant_visible_to_member($1,$4)
        AND public.assistant_visible_to_member(u.id,$4)))`,
  [actorId, workspaceId, channelIds, assistantId ?? null])
  return result.rows
}

/** List the assistant routing rows for a channel the user can see. */
export async function listChannelAssistants(
  userId: string,
  channelId: string,
): Promise<ChannelAssistant[]> {
  const result = await queryWithRLS<ChannelAssistant>(
    userId,
    `SELECT ${CHANNEL_ASSISTANT_COLS} FROM channel_assistants
     WHERE channel_id = $1
     ORDER BY external_surface_id NULLS FIRST`,
    [channelId],
  )
  return result.rows
}

/**
 * Attach an assistant to a channel for chat routing. `externalSurfaceId`
 * omitted / null makes it the channel's default assistant. RLS gates the
 * insert; the `channel_assistants_workspace_match` trigger rejects an
 * assistant from a different workspace than the channel.
 *
 * Idempotent: the two partial unique indexes (`idx_channel_assistants_default`
 * on the channel's lone default, `idx_channel_assistants_surface` on each
 * surface mapping) make a second insert for the same slot collide. We upsert
 * instead — re-attaching the current default is a no-op success, and attaching
 * a different assistant re-points the existing routing row in place rather than
 * throwing a duplicate-key error. The conflict target switches on whether this
 * is the default slot (surface IS NULL) or a surface mapping, since the two
 * indexes carry different predicates.
 *
 * `modelAlias` seeds the per-routing model tier (migration 197). When the
 * caller omits it, the column default ('pro', migration 234) is used and an
 * upsert leaves any existing alias untouched.
 */
export async function attachAssistant(
  userId: string,
  params: {
    channelId: string
    assistantId: string
    externalSurfaceId?: string | null
    modelAlias?: ChannelModelAlias
  },
): Promise<ChannelAssistant> {
  const surface = params.externalSurfaceId ?? null
  const conflictTarget =
    surface === null
      ? '(channel_id) WHERE external_surface_id IS NULL'
      : '(channel_id, external_surface_id) WHERE external_surface_id IS NOT NULL'
  if (params.modelAlias) {
    const result = await queryWithRLS<ChannelAssistant>(
      userId,
      `INSERT INTO channel_assistants (channel_id, assistant_id, external_surface_id, model_alias)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT ${conflictTarget}
       DO UPDATE SET assistant_id = EXCLUDED.assistant_id, model_alias = EXCLUDED.model_alias
       RETURNING ${CHANNEL_ASSISTANT_COLS}`,
      [params.channelId, params.assistantId, surface, params.modelAlias],
    )
    return result.rows[0]
  }
  const result = await queryWithRLS<ChannelAssistant>(
    userId,
    `INSERT INTO channel_assistants (channel_id, assistant_id, external_surface_id)
     VALUES ($1, $2, $3)
     ON CONFLICT ${conflictTarget}
     DO UPDATE SET assistant_id = EXCLUDED.assistant_id
     RETURNING ${CHANNEL_ASSISTANT_COLS}`,
    [params.channelId, params.assistantId, surface],
  )
  return result.rows[0]
}

/**
 * Patch a routing row's `model_alias`. Today this is the only mutable field
 * on `channel_assistants` (assistant + surface assignments are immutable —
 * callers re-attach to change them). Returns null when the row doesn't
 * exist or RLS hides it.
 */
export async function updateChannelAssistant(
  userId: string,
  channelAssistantId: string,
  fields: { modelAlias?: ChannelModelAlias },
): Promise<ChannelAssistant | null> {
  if (fields.modelAlias === undefined) {
    const existing = await queryWithRLS<ChannelAssistant>(
      userId,
      `SELECT ${CHANNEL_ASSISTANT_COLS} FROM channel_assistants WHERE id = $1`,
      [channelAssistantId],
    )
    return existing.rows[0] ?? null
  }
  const result = await queryWithRLS<ChannelAssistant>(
    userId,
    `UPDATE channel_assistants SET model_alias = $1
     WHERE id = $2
     RETURNING ${CHANNEL_ASSISTANT_COLS}`,
    [fields.modelAlias, channelAssistantId],
  )
  return result.rows[0] ?? null
}

/** Remove an assistant routing row. RLS-gated. Returns false if nothing was
 *  deleted (unknown id, or the channel isn't visible to the user). */
export async function detachAssistant(
  userId: string,
  channelAssistantId: string,
): Promise<boolean> {
  const result = await queryWithRLS(
    userId,
    `DELETE FROM channel_assistants WHERE id = $1`,
    [channelAssistantId],
  )
  return (result.rowCount ?? 0) > 0
}

// ── Connect-flow channel provisioning (system-level) ───────────

/**
 * Find-or-create the workspace channel for a BYO connect.
 *
 * The connect-flow counterpart to the Phase B backfill (migration 154), run
 * *before* the `channel_integrations` row is written — its `channel_id` is
 * `NOT NULL` since migration 158, so the channel must exist first. The caller
 * then `upsert`s the integration with the returned `channelId`.
 *
 * Re-install detection: if a channel of `channelType` already exists in the
 * assistant's workspace with this assistant as its default routing
 * (`channel_assistants.external_surface_id IS NULL`), reuse it — so a
 * reconnect refreshes credentials in place. Otherwise create a fresh channel
 * and seed its default `channel_assistants` row. A retried connect whose
 * earlier attempt created the channel but failed before the integration
 * upsert re-finds that channel here, so there is no orphan-on-retry.
 *
 * Both writes share one transaction. System-level — the connect route already
 * RLS-gated the caller as an owner/admin of the assistant. Messaging channels
 * only (slack / telegram / whatsapp).
 */
export async function findOrCreateChannelForConnect(params: {
  assistantId: string
  channelType: ChannelType
  /** Seeds `channels.display_name` on a fresh channel — e.g. the Slack team name. */
  displayName?: string | null
}): Promise<string> {
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')

    const ws = await client.query<{ workspace_id: string | null }>(
      `SELECT workspace_id FROM assistants WHERE id = $1`,
      [params.assistantId],
    )
    const workspaceId = ws.rows[0]?.workspace_id
    if (!workspaceId) {
      await client.query('ROLLBACK')
      throw new Error(
        `findOrCreateChannelForConnect: assistant ${params.assistantId} has no workspace`,
      )
    }

    // Re-install: reuse the channel of this type whose default assistant is
    // the connecting one.
    const existing = await client.query<{ id: string }>(
      `SELECT c.id FROM channels c
       JOIN channel_assistants ca ON ca.channel_id = c.id
       WHERE c.workspace_id = $1 AND c.channel_type = $2
         AND ca.assistant_id = $3 AND ca.external_surface_id IS NULL
       LIMIT 1`,
      [workspaceId, params.channelType, params.assistantId],
    )
    if (existing.rows.length > 0) {
      await client.query('COMMIT')
      return existing.rows[0].id
    }

    const displayName =
      params.displayName?.trim() ||
      `${params.channelType[0].toUpperCase()}${params.channelType.slice(1)} connection`

    const created = await client.query<{ id: string }>(
      `INSERT INTO channels (workspace_id, channel_type, enabled_capabilities, display_name)
       VALUES ($1, $2, $3, $4)
       RETURNING id`,
      [workspaceId, params.channelType, CHANNEL_CAPABILITIES[params.channelType], displayName],
    )
    const channelId = created.rows[0].id

    // Seed the routing row's model_alias from the assistant's default tier
    // (Settings tab → Default model tier) so the "set it once on the
    // assistant" UX keeps working on first connect. From here on the routing
    // row is authoritative — Studio → Channels edits it per channel.
    const seeded = await seedAliasForAssistant(client, params.assistantId)

    await client.query(
      `INSERT INTO channel_assistants (channel_id, assistant_id, external_surface_id, model_alias)
       VALUES ($1, $2, NULL, $3)`,
      [channelId, params.assistantId, seeded],
    )

    await client.query('COMMIT')
    return channelId
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

/**
 * Find-or-create a workspace channel for the studio/channels Add-channel flow
 * (channel-driven, no assistant in scope).
 *
 * Unlike `findOrCreateChannelForConnect`, this version is keyed by the
 * external bot identity (Slack `team_id`, Telegram `bot_user_id`), matching
 * the migration plan's `UNIQUE (channel_type, team_id, bot_user_id)` intent:
 * a re-install of the same bot reuses its channel and the caller's subsequent
 * `integrationStore.upsert` refreshes credentials in place. A *different* bot
 * of the same platform yields a separate named channel — one workspace can
 * hold many Slack installs.
 *
 * `defaultAssistantId` is optional: when set, also seeds a default
 * `channel_assistants` row so the channel can answer chats immediately.
 * Skipped for re-installs (existing routing wins). The
 * `channel_assistants_workspace_match` trigger rejects cross-workspace
 * assistants; the caller maps that to a 400.
 *
 * System-level — the caller has already gated on workspace membership via
 * `WorkspaceStore.getRole`. The transaction guards the channel + routing
 * inserts so a retried connect that crashed mid-write doesn't orphan a
 * channel with no routing in the failure window.
 */
export async function findOrCreateChannelForWorkspaceConnect(params: {
  workspaceId: string
  channelType: ChannelType
  displayName?: string | null
  /**
   * External bot identity for re-install detection. If a channel of this type
   * exists in the workspace whose existing `channel_integrations` row matches
   * one of these, reuse it.
   */
  externalIdentity?: { teamId?: string | null; botUserId?: string | null }
  /**
   * If set, also create a default `channel_assistants` row pointing at this
   * assistant. Skipped for re-installs (existing routing wins). The trigger
   * rejects an assistant from a different workspace. The seeded row's
   * `model_alias` is seeded from the assistant's `default_model_alias`
   * (Settings tab → Default model tier) — migrations 197 + 416.
   */
  defaultAssistantId?: string | null
  /**
   * Override the new channel's `enabled_capabilities`. Defaults to the full
   * supported set for the type (`CHANNEL_CAPABILITIES`). WhatsApp ingest
   * connects with `['ingest']` only so the dormant responder (`chat` /
   * `broadcast`) never fires for a read-only Bring-Your-Own-Number channel —
   * see docs/architecture/channels/whatsapp.md.
   */
  enabledCapabilities?: ChannelCapability[]
}): Promise<{ channelId: string; reused: boolean }> {
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')

    const teamId = params.externalIdentity?.teamId ?? null
    const botUserId = params.externalIdentity?.botUserId ?? null

    // Re-install: look for an existing channel in this workspace whose
    // integration carries this bot's identity. NULL identity fields are
    // ignored — we never re-install on "both fields null".
    if (teamId || botUserId) {
      const existing = await client.query<{ id: string }>(
        `SELECT c.id FROM channels c
         JOIN channel_integrations ci ON ci.channel_id = c.id
         WHERE c.workspace_id = $1 AND c.channel_type = $2
           AND (
             ($3::text IS NOT NULL AND ci.team_id      IS NOT NULL AND ci.team_id      = $3) OR
             ($4::text IS NOT NULL AND ci.bot_user_id IS NOT NULL AND ci.bot_user_id = $4)
           )
         LIMIT 1`,
        [params.workspaceId, params.channelType, teamId, botUserId],
      )
      if (existing.rows.length > 0) {
        await client.query('COMMIT')
        return { channelId: existing.rows[0].id, reused: true }
      }
    }

    const displayName =
      params.displayName?.trim() ||
      `${params.channelType[0].toUpperCase()}${params.channelType.slice(1)} connection`

    const created = await client.query<{ id: string }>(
      `INSERT INTO channels (workspace_id, channel_type, enabled_capabilities, display_name)
       VALUES ($1, $2, $3, $4)
       RETURNING id`,
      [
        params.workspaceId,
        params.channelType,
        params.enabledCapabilities ?? CHANNEL_CAPABILITIES[params.channelType],
        displayName,
      ],
    )
    const channelId = created.rows[0].id

    if (params.defaultAssistantId) {
      // Seed the routing row's model_alias from the assistant's default tier
      // (Settings tab → Default model tier). Keeps the "set it once on the
      // assistant" UX working for a fresh connect; the per-routing picker in
      // Studio → Channels owns it from then on.
      const seeded = await seedAliasForAssistant(client, params.defaultAssistantId)
      await client.query(
        `INSERT INTO channel_assistants (channel_id, assistant_id, external_surface_id, model_alias)
         VALUES ($1, $2, NULL, $3)`,
        [channelId, params.defaultAssistantId, seeded],
      )
    }

    await client.query('COMMIT')
    return { channelId, reused: false }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

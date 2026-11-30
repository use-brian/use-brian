import { Router } from 'express'
import multer from 'multer'
import { query, queryWithRLS, getPool } from '../db/client.js'
import {
  findUserById,
  getDefaultAssistant,
  getUserAssistant,
  listAccessibleAssistants,
  updateUserTimezone,
  updateUserAvatar,
  clearUserAvatar,
  updateUserProfile,
} from '../db/users.js'
import { isAllowedMime } from './files.js'
import type { LinkedAccountStore } from '../db/linked-accounts.js'
import { getWorkspaceRoleSystem } from '../db/workspace-store.js'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
import type { LinkCodeStore } from '../db/link-codes.js'
import type { ChannelIdentityBindingStore } from '../db/channel-identity-bindings.js'
import type { GcsFilesClient } from '../files/gcs-client.js'
import { buildStorageKey, buildStorageUri } from '../files/gcs-client.js'
import type { FilesClientResolver } from '../files/files-api.js'
import { authSessionStore, type AuthSessionStore } from '../db/auth-session-store.js'
import { AccountTeardownBlockedError, deleteAccountFootprint, type AccountTeardownResult, type AccountTeardownRule } from '../db/account-teardown.js'
import { reassignDepartingAssignments } from '../db/account-departure.js'

type AccountRouteOptions = {
  /**
   * Teardown rules for tables an edition adds to the open schema (the hosted
   * overlay). See db/account-teardown.ts.
   */
  teardownRules?: Readonly<Record<string, AccountTeardownRule>>
  linkedAccountStore?: LinkedAccountStore
  /**
   * Shared link-code store for the Settings → Account → Connected accounts
   * Telegram, Slack, WhatsApp, and Feishu/Lark connect flows. When absent,
   * their link-code endpoints return 503.
   * See docs/architecture/platform/auth.md → "Linked accounts".
   */
  linkCodeStore?: LinkCodeStore
  /**
   * Canonical channel identity store (migration 743) backing the scoped
   * WeChat link-code, binding projection and self-revocation routes. Absent
   * (no CHANNEL_CREDENTIAL_KEY) → those routes return 503 and the projection
   * omits WeChat. See docs/architecture/channels/wechat.md → "Staff identity".
   */
  wechatIdentityStore?: ChannelIdentityBindingStore
  /**
   * Resolves the official bot's @username (boot-cached getMe) so the
   * Settings UI can render a `https://t.me/<bot>?start=<code>` deep link.
   * Absent or failing resolver degrades to `botUsername: null` — the UI
   * falls back to showing the code for manual paste.
   */
  getTelegramBotUsername?: () => Promise<string | null>
  /**
   * Resolves the official WhatsApp bot's number so the Settings UI can tell the
   * user where to send their code (and render a `wa.me` deep link). Hosted-only
   * — absent in OSS, which is what gates `POST /whatsapp/link-code` off.
   * See docs/architecture/channels/whatsapp.md → "Account linking".
   */
  getWhatsappOfficialNumber?: () => Promise<string | null>
  /**
   * Default blob client for legacy avatar rows and files-less route gating.
   * New writes route through `filesResolver` instead.
   */
  blobClient?: GcsFilesClient
  /** Routes avatar bytes through the active/recorded workspace backend. */
  filesResolver?: FilesClientResolver
  /** Authorizes the workspace selected by app-web for a new avatar write. */
  workspaceMembership?: (userId: string, workspaceId: string) => Promise<unknown | null>
  /** Canonical public API origin used in the persisted avatar proxy URL. */
  publicApiUrl?: string
  /** Revocable login/device ledger. Injectable for route tests. */
  authSessions?: AuthSessionStore
}

type StoredAvatar = {
  avatarStorageKey: string | null
  avatarStorageWorkspaceId: string | null
  avatarStorageUri: string | null
}

async function clientForStoredAvatar(
  avatar: StoredAvatar,
  blobClient: GcsFilesClient,
  filesResolver: FilesClientResolver,
): Promise<GcsFilesClient> {
  if (avatar.avatarStorageWorkspaceId && avatar.avatarStorageUri) {
    return filesResolver.forUri(avatar.avatarStorageWorkspaceId, avatar.avatarStorageUri)
  }
  return blobClient
}

// Avatars are small: cap at 5 MB and a single file. Memory storage keeps the
// bytes in `req.file.buffer` so we can hand them straight to the blob client.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
})

/**
 * Account / privacy routes.
 * See docs/architecture/features/privacy-controls.md for the full spec and the
 * rationale behind the team-ownership guard. Component tag: [COMP:api/account-route].
 *
 *   GET    /api/account/linked-accounts      — list linked provider accounts
 *   DELETE /api/account/linked-accounts/:id — unlink a provider account
 *   POST   /api/account/telegram/link-code   — mint a 6-char Telegram link code
 *                                              (first-owned assistant, Settings flow)
 *   POST   /api/account/slack/link-code      — mint a 6-char Slack link code (same rule;
 *                                              pasted to the Brian app in Slack)
 *   POST   /api/account/feishu/link-code     — mint a 6-char Feishu/Lark link code
 *   POST   /api/account/wechat/link-code     — mint a scoped 8-char code for one WeChat channel
 *   DELETE /api/account/wechat/bindings/:id  — revoke the caller's own WeChat binding
 *   DELETE /api/account/memories             — wipe memories + user_souls for the calling user
 *   DELETE /api/account                      — tear down the user's entire footprint
 *   PATCH  /api/account/profile              — update display name
 *   POST   /api/account/avatar               — upload an avatar (blob client required)
 *   DELETE /api/account/avatar               — remove the uploaded avatar
 *
 * All routes here require real auth (no guest fallback) — mounted behind
 * requireAuth, not optionalAuth. The PUBLIC avatar proxy
 * (`GET /api/account/avatar/:userId`) is a SEPARATE router
 * (`accountAvatarPublicRoutes`) mounted without auth — see its docstring and
 * docs/architecture/platform/user-profile.md.
 */
export function accountRoutes(options: AccountRouteOptions = {}): Router {
  const router = Router()
  const sessions = options.authSessions ?? authSessionStore

  // ── Account device sessions ───────────────────────────────────

  router.get('/sessions', async (req, res) => {
    const userId = req.userId
    if (!userId) {
      res.status(401).json({ error: 'Missing or invalid Authorization header' })
      return
    }
    try {
      const rows = await sessions.listForUser(userId)
      res.json({
        sessions: rows.map((row) => ({
          ...row,
          current: row.id === req.authSessionId,
        })),
      })
    } catch (error) {
      console.error('[account] list auth sessions failed:', error)
      res.status(500).json({ error: 'Failed to list devices' })
    }
  })

  router.delete('/sessions/current', async (req, res) => {
    const userId = req.userId
    if (!userId) {
      res.status(401).json({ error: 'Missing or invalid Authorization header' })
      return
    }
    try {
      if (req.authSessionId) {
        await sessions.revokeForUser(userId, req.authSessionId)
      }
      res.json({ ok: true })
    } catch (error) {
      console.error('[account] revoke current auth session failed:', error)
      res.status(500).json({ error: 'Failed to log out this device' })
    }
  })

  router.delete('/sessions/:sessionId', async (req, res) => {
    const userId = req.userId
    if (!userId) {
      res.status(401).json({ error: 'Missing or invalid Authorization header' })
      return
    }
    const sessionId = req.params.sessionId
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId)) {
      res.status(404).json({ error: 'Device not found' })
      return
    }
    try {
      const revoked = await sessions.revokeForUser(userId, sessionId)
      if (!revoked) {
        res.status(404).json({ error: 'Device not found' })
        return
      }
      res.json({ ok: true, current: sessionId === req.authSessionId })
    } catch (error) {
      console.error('[account] revoke auth session failed:', error)
      res.status(500).json({ error: 'Failed to log out device' })
    }
  })

  router.delete('/sessions', async (req, res) => {
    const userId = req.userId
    if (!userId) {
      res.status(401).json({ error: 'Missing or invalid Authorization header' })
      return
    }
    try {
      const revoked = await sessions.revokeAllForUser(userId)
      if (!revoked) {
        res.status(404).json({ error: 'Account not found' })
        return
      }
      res.json({ ok: true })
    } catch (error) {
      console.error('[account] revoke all auth sessions failed:', error)
      res.status(500).json({ error: 'Failed to log out all devices' })
    }
  })

  // ── GET /api/account/linked-accounts ──────────────────────────

  router.get('/linked-accounts', async (req, res) => {
    const userId = req.userId
    if (!userId) {
      res.status(401).json({ error: 'Missing or invalid Authorization header' })
      return
    }
    if (!options.linkedAccountStore) {
      res.json({ linkedAccounts: [] })
      return
    }
    try {
      const linkedAccounts = await options.linkedAccountStore.listForUser(userId)
      res.json({ linkedAccounts })
    } catch (err) {
      console.error('[account] list linked accounts failed:', err)
      res.status(500).json({ error: 'Failed to list linked accounts' })
    }
  })

  // ── GET /api/account/channel-identities ───────────────────────
  //
  // Who the caller is on each chat channel beyond explicit links: providers
  // whose sender was matched to this account by email (channel_user_cache),
  // and - for owners/admins of `workspaceId` only - each of that workspace's
  // channels' email-matching status (the newest channel_email_lookup_* row,
  // written on change by the channel route). Read by Settings -> Account ->
  // Connected accounts and the Studio channel footer.
  // Spec: docs/plans/channel-identity-binding.md §3, §4.

  router.get('/channel-identities', async (req, res) => {
    const userId = req.userId
    if (!userId) {
      res.status(401).json({ error: 'Missing or invalid Authorization header' })
      return
    }
    const rawWorkspaceId = typeof req.query.workspaceId === 'string' ? req.query.workspaceId : null
    const workspaceId = rawWorkspaceId && UUID_PATTERN.test(rawWorkspaceId) ? rawWorkspaceId : null
    try {
      const matches = await query<{ provider: string; providerId: string; displayName: string | null }>(
        `SELECT DISTINCT ON (provider) provider, provider_user_id AS "providerId", display_name AS "displayName"
           FROM channel_user_cache
          WHERE user_id = $1 AND email IS NOT NULL
          ORDER BY provider, cached_at DESC`,
        [userId],
      )
      let emailMatching: Array<{
        channelId: string
        status: 'on' | 'off'
        reason: string | null
        missingScopes: string[]
        providerCode: string | null
        at: string
      }> = []
      const role = workspaceId ? await getWorkspaceRoleSystem(userId, workspaceId) : null
      const emailMatchingVisible = Boolean(workspaceId) && (role === 'owner' || role === 'admin')
      if (emailMatchingVisible) {
        const rows = await query<{ channelId: string; eventName: string; metadata: Record<string, unknown> | null; at: Date }>(
          `SELECT DISTINCT ON (ae.metadata->>'integration_id')
                  ae.metadata->>'integration_id' AS "channelId", ae.event_name AS "eventName",
                  ae.metadata, ae.created_at AS at
             FROM analytics_events ae
             JOIN channels c ON c.id::text = ae.metadata->>'integration_id'
            WHERE ae.event_name IN ('channel_email_lookup_ok', 'channel_email_lookup_unavailable')
              AND c.workspace_id = $1
              AND ae.created_at > now() - interval '30 days'
            ORDER BY ae.metadata->>'integration_id', ae.created_at DESC`,
          [workspaceId],
        )
        emailMatching = rows.rows.map((row) => {
          const meta = row.metadata ?? {}
          const scopes = typeof meta.missing_scopes === 'string' ? meta.missing_scopes : ''
          return {
            channelId: row.channelId,
            status: row.eventName === 'channel_email_lookup_ok' ? 'on' : 'off',
            reason: typeof meta.reason === 'string' ? meta.reason : null,
            missingScopes: scopes ? scopes.split(',').filter(Boolean) : [],
            providerCode: typeof meta.provider_code === 'string' ? meta.provider_code : null,
            at: new Date(row.at).toISOString(),
          }
        })
      }
      // WeChat bindings are per channel and per workspace: the caller's own
      // rows (RLS-scoped), plus the per-channel summary for owners/admins.
      const wechatBindings = options.wechatIdentityStore
        ? await options.wechatIdentityStore.listOwnWechatBindings(userId, workspaceId)
        : []
      const wechatChannels = options.wechatIdentityStore && emailMatchingVisible && workspaceId
        ? await options.wechatIdentityStore.listWorkspaceWechatIdentitySummary(workspaceId)
        : []
      res.json({ emailMatches: matches.rows, emailMatching, emailMatchingVisible, wechatBindings, wechatChannels })
    } catch (err) {
      console.error('[account] channel identities failed:', err)
      res.status(500).json({ error: 'Failed to load channel identities' })
    }
  })

  // ── POST /api/account/wechat/link-code ──────────────────────────
  // Mints a scoped code for the AUTHENTICATED account on one WeChat channel.
  // The target account is the session's, never the body's. The staff member
  // sends `LINK <code>` from the QR-bound WeChat account; routes/wechat.ts
  // claims it. Spec: docs/architecture/channels/wechat.md → "Staff identity".

  router.post('/wechat/link-code', async (req, res) => {
    const userId = req.userId
    if (!userId) {
      res.status(401).json({ error: 'Missing or invalid Authorization header' })
      return
    }
    if (!options.wechatIdentityStore) {
      res.status(503).json({ error: 'WeChat linking not configured' })
      return
    }
    const body = (req.body ?? {}) as { workspaceId?: unknown; channelId?: unknown }
    const workspaceId = typeof body.workspaceId === 'string' && UUID_PATTERN.test(body.workspaceId) ? body.workspaceId : null
    const channelId = typeof body.channelId === 'string' && UUID_PATTERN.test(body.channelId) ? body.channelId : null
    if (!workspaceId || !channelId) {
      res.status(400).json({ error: 'workspaceId and channelId are required', code: 'invalid_input' })
      return
    }
    try {
      const minted = await options.wechatIdentityStore.mintWechatLinkCode({ accountId: userId, workspaceId, channelId })
      if (!minted.ok) {
        // Not a member and not found look the same: no existence oracle.
        const status = minted.reason === 'rate_limited' ? 429
          : minted.reason === 'linked_elsewhere' || minted.reason === 'conflict' ? 409
            : 404
        res.status(status).json({
          error: minted.reason === 'not_member' ? 'not_found' : minted.reason,
          code: minted.reason === 'not_member' ? 'not_found' : minted.reason,
        })
        return
      }
      res.json({ code: minted.code, expiresAt: minted.expiresAt, channelName: minted.channelName })
    } catch (err) {
      console.error('[account] wechat link-code failed:', err)
      res.status(500).json({ error: 'Failed to generate linking code' })
    }
  })

  // ── DELETE /api/account/wechat/bindings/:bindingId ──────────────
  // Revoke the caller's own WeChat binding (RLS-scoped) and its open codes.
  // Idempotent; another account's binding is indistinguishable from absent.

  router.delete('/wechat/bindings/:bindingId', async (req, res) => {
    const userId = req.userId
    if (!userId) {
      res.status(401).json({ error: 'Missing or invalid Authorization header' })
      return
    }
    if (!options.wechatIdentityStore) {
      res.status(503).json({ error: 'WeChat linking not configured' })
      return
    }
    if (!UUID_PATTERN.test(req.params.bindingId)) {
      res.status(404).json({ error: 'Not found' })
      return
    }
    try {
      const revoked = await options.wechatIdentityStore.revokeOwnWechatBinding(userId, req.params.bindingId)
      if (!revoked) {
        res.status(404).json({ error: 'Not found' })
        return
      }
      res.json({ ok: true })
    } catch (err) {
      console.error('[account] wechat binding revoke failed:', err)
      res.status(500).json({ error: 'Failed to disconnect' })
    }
  })

  // ── DELETE /api/account/linked-accounts/:id ─────────────────────

  router.delete('/linked-accounts/:id', async (req, res) => {
    const userId = req.userId
    if (!userId) {
      res.status(401).json({ error: 'Missing or invalid Authorization header' })
      return
    }
    if (!options.linkedAccountStore) {
      res.status(404).json({ error: 'Not found' })
      return
    }
    try {
      const deleted = await options.linkedAccountStore.deleteForUser(userId, req.params.id)
      if (!deleted) {
        res.status(404).json({ error: 'Not found' })
        return
      }
      res.json({ ok: true })
    } catch (err) {
      console.error('[account] delete linked account failed:', err)
      res.status(500).json({ error: 'Failed to delete linked account' })
    }
  })

  // ── POST /api/account/telegram/link-code ────────────────────────
  // Settings links through an accessible assistant and the official bot.
  // Studio passes a workspace and channel so the code matches the installed
  // bot's default route, even if the user owns no personal assistant.
  // Redemption upserts the existing provider identity; it grants no new
  // workspace access and does not change the bot installation.
  // See docs/architecture/platform/auth.md → "Linked accounts".

  router.post('/telegram/link-code', async (req, res) => {
    const userId = req.userId
    if (!userId) {
      res.status(401).json({ error: 'Missing or invalid Authorization header' })
      return
    }
    if (!options.linkCodeStore) {
      res.status(503).json({ error: 'Telegram linking not configured' })
      return
    }

    const { workspaceId, channelId } = req.query
    const scoped = workspaceId !== undefined || channelId !== undefined
    if (scoped && (typeof workspaceId !== 'string' || !UUID_PATTERN.test(workspaceId)
      || typeof channelId !== 'string' || !UUID_PATTERN.test(channelId))) {
      res.status(400).json({ error: 'A valid workspace and channel are required' })
      return
    }

    try {
      let assistantId: string | undefined
      let botUsername: string | null
      if (scoped) {
        const { rows: [route] } = await queryWithRLS<{ assistantId: string; botUsername: string | null }>(
          userId,
          `SELECT ca.assistant_id AS "assistantId", ci.bot_username AS "botUsername"
           FROM channels c
           JOIN channel_integrations ci ON ci.channel_id = c.id
           JOIN channel_assistants ca ON ca.channel_id = c.id AND ca.external_surface_id IS NULL
           WHERE c.workspace_id = $1 AND c.id = $2
             AND c.channel_type = 'telegram' AND c.status = 'active' AND 'chat' = ANY(c.enabled_capabilities)
             AND ci.channel_type = 'telegram' AND ci.status = 'active'`,
          [workspaceId, channelId],
        )
        const assistant = route && await getUserAssistant(userId, route.assistantId)
        if (!route || !assistant || assistant.workspaceId !== workspaceId) {
          res.status(404).json({ error: 'Telegram channel or default assistant unavailable' })
          return
        }
        assistantId = assistant.id
        // Never use the official bot on the Studio path. Older installs may
        // not have a username; the user can paste the code into this bot.
        botUsername = route.botUsername
      } else {
        const assistant = await getDefaultAssistant(userId) ?? (await listAccessibleAssistants(userId))[0]
        assistantId = assistant?.id
        if (!assistantId) {
          res.status(409).json({ error: 'no_assistant' })
          return
        }
        botUsername = await options.getTelegramBotUsername?.().catch(() => null) ?? null
      }

      const code = await options.linkCodeStore.create({ userId, assistantId })
      res.json({ code: code.code, expiresAt: code.expiresAt, botUsername })
    } catch (err) {
      console.error('[account] telegram link-code failed:', err)
      res.status(500).json({ error: 'Failed to generate linking code' })
    }
  })

  // ── POST /api/account/slack/link-code ───────────────────────────
  // Settings → Account → Connected accounts "Connect" flow for Slack. Same
  // shape as the Telegram route above: mint a 6-char code preferring the
  // account's accessible default assistant, then its first accessible assistant.
  // Canonical access checks select a link anchor; linking grants no new access.
  // The user sends the code to the Brian app
  // in Slack (a DM, or an @mention in a channel — the adapter strips the
  // mention) and the Slack message handler redeems it (slack.ts →
  // "5a-link"), upserting the `slack` identity; from then on
  // `resolveSlackSender` routes that Slack id to THIS account before the
  // profile-email path. This is the remedy for a Slack profile email that
  // is not the email of the account the person actually uses (the
  // 2026-08-18 non-member incident). Open in both editions: the Slack
  // route and the claim path are OSS. See
  // docs/architecture/channels/channel-user-identity.md → "Slack".

  router.post('/slack/link-code', async (req, res) => {
    const userId = req.userId
    if (!userId) {
      res.status(401).json({ error: 'Missing or invalid Authorization header' })
      return
    }
    if (!options.linkCodeStore) {
      res.status(503).json({ error: 'Slack linking not configured' })
      return
    }

    try {
      const assistant = await getDefaultAssistant(userId)
        ?? (await listAccessibleAssistants(userId))[0]
      const assistantId = assistant?.id
      if (!assistantId) {
        res.status(409).json({ error: 'no_assistant' })
        return
      }

      const code = await options.linkCodeStore.create({ userId, assistantId })
      res.json({ code: code.code, expiresAt: code.expiresAt })
    } catch (err) {
      console.error('[account] slack link-code failed:', err)
      res.status(500).json({ error: 'Failed to generate linking code' })
    }
  })

  // ── POST /api/account/feishu/link-code ────────────────────────
  // Same first-owned-assistant handshake as Telegram. The user sends the code
  // to Brian in Feishu/Lark; routes/feishu.ts redeems it and uses the claimed
  // identity before falling back to an anonymous channel shadow.

  router.post('/feishu/link-code', async (req, res) => {
    const userId = req.userId
    if (!userId) {
      res.status(401).json({ error: 'Missing or invalid Authorization header' })
      return
    }
    if (!options.linkCodeStore) {
      res.status(503).json({ error: 'Feishu linking not configured' })
      return
    }

    try {
      const assistantRow = await query<{ id: string }>(
        `SELECT id FROM assistants
         WHERE owner_user_id = $1
         ORDER BY created_at ASC
         LIMIT 1`,
        [userId],
      )
      const assistantId = assistantRow.rows[0]?.id
      if (!assistantId) {
        res.status(409).json({ error: 'no_assistant' })
        return
      }

      const code = await options.linkCodeStore.create({ userId, assistantId })
      res.json({ code: code.code, expiresAt: code.expiresAt })
    } catch (err) {
      console.error('[account] feishu link-code failed:', err)
      res.status(500).json({ error: 'Failed to generate linking code' })
    }
  })

  // ── POST /api/account/whatsapp/link-code ────────────────────────
  // Settings → Account → Connected accounts "Connect" flow for the official
  // WhatsApp bot. Same shape as the Telegram route above: mint a 6-char code
  // bound to the user's FIRST-OWNED assistant; the user sends it to the
  // official number and the bot redeems it (whatsapp.ts → "Step A: Link code
  // detection"), upserting the `whatsapp` identity.
  //
  // `officialNumber` is returned so the UI can name the number to message and
  // build a wa.me deep link. It doubles as the hosted gate: the resolver is
  // injected only by the hosted API, so OSS gets 503 rather than a code the
  // user has nowhere to send. See docs/architecture/channels/whatsapp.md →
  // "Account linking".

  router.post('/whatsapp/link-code', async (req, res) => {
    const userId = req.userId
    if (!userId) {
      res.status(401).json({ error: 'Missing or invalid Authorization header' })
      return
    }
    if (!options.linkCodeStore || !options.getWhatsappOfficialNumber) {
      res.status(503).json({ error: 'WhatsApp linking not configured' })
      return
    }

    try {
      // A code the user can't deliver is worse than an honest failure — resolve
      // the number first and refuse if the official bot isn't paired.
      const officialNumber = await options.getWhatsappOfficialNumber().catch(() => null)
      if (!officialNumber) {
        res.status(503).json({ error: 'official_bot_unavailable' })
        return
      }

      const assistantRow = await query<{ id: string }>(
        `SELECT id FROM assistants
         WHERE owner_user_id = $1
         ORDER BY created_at ASC
         LIMIT 1`,
        [userId],
      )
      const assistantId = assistantRow.rows[0]?.id
      if (!assistantId) {
        res.status(409).json({ error: 'no_assistant' })
        return
      }

      const code = await options.linkCodeStore.create({ userId, assistantId })
      res.json({ code: code.code, expiresAt: code.expiresAt, officialNumber })
    } catch (err) {
      console.error('[account] whatsapp link-code failed:', err)
      res.status(500).json({ error: 'Failed to generate linking code' })
    }
  })

  // ── PATCH /api/account/timezone ─────────────────────────────────

  router.patch('/timezone', async (req, res) => {
    const userId = req.userId
    if (!userId) {
      res.status(401).json({ error: 'Missing or invalid Authorization header' })
      return
    }

    const { timezone } = req.body as { timezone?: string }
    if (!timezone || typeof timezone !== 'string') {
      res.status(400).json({ error: 'Missing timezone' })
      return
    }

    // Validate IANA timezone
    try {
      Intl.DateTimeFormat(undefined, { timeZone: timezone })
    } catch {
      res.status(400).json({ error: 'Invalid IANA timezone' })
      return
    }

    try {
      await updateUserTimezone(userId, timezone)
      res.json({ ok: true, timezone })
    } catch (err) {
      console.error('[account] timezone update failed:', err)
      res.status(500).json({ error: 'Failed to update timezone' })
    }
  })

  // ── DELETE /api/account/memories ───────────────────────────────

  router.delete('/memories', async (req, res) => {
    const userId = req.userId
    if (!userId) {
      res.status(401).json({ error: 'Missing or invalid Authorization header' })
      return
    }

    try {
      // Erasure-class path (privacy-controls): the user asked for these
      // memories GONE, so no brain-history before-image is captured, and
      // any copies earlier destructive mutations parked in the version
      // sidecar are wiped to tombstones below (the applyHardPurge rule).
      const doomedIds = await queryWithRLS<{ id: string }>(
        userId,
        `SELECT id FROM memories WHERE user_id = $1`,
        [userId],
      )
      // RLS double-scopes by user_id, but we still pass the predicate
      // explicitly so the DELETE is obvious on inspection.
      const mem = await queryWithRLS(
        userId,
        `DELETE FROM memories WHERE user_id = $1`,
        [userId],
      )
      if (doomedIds.rows.length > 0) {
        await query(
          `UPDATE brain_row_versions
              SET before_image = NULL, erased_at = now()
            WHERE primitive = 'memory' AND row_id = ANY($1::uuid[]) AND erased_at IS NULL`,
          [doomedIds.rows.map((r) => r.id)],
        )
      }
      const souls = await queryWithRLS(
        userId,
        `DELETE FROM user_souls WHERE user_id = $1`,
        [userId],
      )

      // Fire-and-forget analytics event — do not block on failure.
      query(
        `INSERT INTO analytics_events (user_id, event_name, metadata, channel_type)
         VALUES ($1, $2, $3, 'web')`,
        [
          userId,
          'memories_wiped',
          JSON.stringify({ count: (mem.rowCount ?? 0) + (souls.rowCount ?? 0) }),
        ],
      ).catch((err) => console.error('memories_wiped analytics log failed:', err))

      res.json({
        ok: true,
        memoriesDeleted: mem.rowCount ?? 0,
        soulsDeleted: souls.rowCount ?? 0,
      })
    } catch (err) {
      console.error('Delete memories error:', err)
      res.status(500).json({ error: 'Failed to delete memories' })
    }
  })

  // ── DELETE /api/account ────────────────────────────────────────

  router.delete('/', async (req, res) => {
    const userId = req.userId
    if (!userId) {
      res.status(401).json({ error: 'Missing or invalid Authorization header' })
      return
    }

    try {
      // Capture a snapshot of the user for the final analytics event + logs.
      // If the user is already gone, treat it as idempotent success (204).
      const user = await findUserById(userId)
      if (!user) {
        res.status(204).end()
        return
      }

      // ── Pre-flight: team-ownership guard ─────────────────────
      // Any assistant the user owns that has OTHER members must be
      // transferred first. We refuse the delete rather than silently
      // destroying shared team data. See migration 007's comment on
      // why assistants.owner_user_id stays RESTRICT.
      //
      // Post-089 (team-connector promotion Stage 5): team assistants
      // have NULL owner_user_id, so this query only catches shared
      // personal assistants (the pre-promotion case). The separate
      // team-ownership guard below catches the post-promotion case.
      const teamOwned = await query<{ id: string; name: string; member_count: string }>(
        `SELECT a.id, a.name, COUNT(am.*) as member_count
         FROM assistants a
         JOIN assistant_members am ON am.assistant_id = a.id
         WHERE a.owner_user_id = $1
         GROUP BY a.id, a.name
         HAVING COUNT(am.*) > 1`,
        [userId],
      )

      if (teamOwned.rows.length > 0) {
        res.status(409).json({
          error: 'transfer_ownership_required',
          message:
            'You still own assistants with other members. Transfer ownership or remove the other members before deleting your account.',
          assistants: teamOwned.rows.map((r) => ({
            id: r.id,
            name: r.name,
            memberCount: Number(r.member_count),
          })),
        })
        return
      }

      // ── Pre-flight: team-owner guard ─────────────────────────
      // Owned workspaces cascade via FK on `workspaces.owner_user_id
      // ON DELETE CASCADE`, which would silently wipe workspace
      // assistants + sessions + memories + KB. That is only a problem
      // when the workspace has OTHER members — so the guard blocks on
      // shared workspaces only. Solo-owned workspaces (including the
      // auto-created Personal one, which is never user-deletable) hold
      // nobody else's data and are torn down by the cascade below.
      // The pre-2026-07-21 version blocked on ANY owned workspace,
      // which made account deletion unsatisfiable for every user: the
      // Personal workspace exists since signup and can't be deleted.
      const ownedTeams = await query<{ id: string; name: string; member_count: string }>(
        `SELECT w.id, w.name,
                (SELECT COUNT(*) FROM workspace_members wm
                  WHERE wm.workspace_id = w.id AND wm.user_id <> $1) AS member_count
           FROM workspaces w
          WHERE w.owner_user_id = $1
            AND EXISTS (
              SELECT 1 FROM workspace_members wm
               WHERE wm.workspace_id = w.id AND wm.user_id <> $1
            )`,
        [userId],
      )

      if (ownedTeams.rows.length > 0) {
        res.status(409).json({
          error: 'transfer_team_ownership_required',
          message:
            'You still own workspaces with other members. Transfer ownership, remove the other members, or delete these workspaces before deleting your account — otherwise their shared data (assistants, memories, knowledge) would be lost.',
          teams: ownedTeams.rows.map((r) => ({
            id: r.id,
            name: r.name,
            memberCount: Number(r.member_count),
          })),
        })
        return
      }

      // ── Departure phase (privacy-controls.md) ───────────────
      // Assigned tasks move to each workspace owner through the canonical
      // non-owner task writer, while the user is still a member; the owner
      // transaction below cannot change a canonical task.
      const departure = await reassignDepartingAssignments(userId)
      if (departure.unassigned > 0) {
        console.warn(`[account-delete] ${departure.unassigned} assigned tasks could not move for user ${userId}; they are unassigned with the membership`)
      }

      // ── Transactional teardown ───────────────────────────────
      // Single pooled client wrapping BEGIN/COMMIT. Every statement rolls
      // back together on failure — nothing half-deleted.
      const client = await getPool().connect()
      let removed: AccountTeardownResult = { mode: 'deleted', workspacesDeleted: 0, assistantsDeleted: 0 }
      try {
        await client.query('BEGIN')

        // Lock the user row before anything references it: a concurrent
        // second delete waits here, then finds the account gone or already
        // tombstoned and answers 204 (the analytics FK below would otherwise
        // contend with the teardown's lock, or fail on a deleted row).
        const locked = await client.query<{ deleted_at: Date | null }>(
          `SELECT deleted_at FROM users WHERE id = $1 FOR UPDATE`, [userId],
        )
        if (locked.rows.length === 0 || locked.rows[0]!.deleted_at) {
          await client.query('COMMIT')
          res.status(204).end()
          return
        }

        // Final analytics event goes FIRST — the user row still exists
        // so the FK is valid. It'll be cascade-deleted along with the user
        // below, but that's fine because analytics is fire-and-forget and
        // the event would only matter in a future warehouse sink anyway.
        await client.query(
          `INSERT INTO analytics_events (user_id, event_name, metadata, channel_type)
           VALUES ($1, $2, $3, 'web')`,
          [
            userId,
            'account_deleted',
            JSON.stringify({
              had_stripe_customer: user.stripeCustomerId !== null,
              auth_provider: user.authProvider,
            }),
          ],
        )

        removed = await deleteAccountFootprint(client, userId, options.teardownRules)

        await client.query('COMMIT')
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {})
        throw err
      } finally {
        client.release()
      }

      // ── Deferred Stripe cleanup (see privacy-controls.md) ──
      if (user.stripeCustomerId) {
        console.warn(
          `[account-delete] Stripe customer cleanup owed: ${user.stripeCustomerId} (user ${userId})`,
        )
      }
      console.log(
        `[account-delete] ${removed.mode} user ${userId}: ${removed.workspacesDeleted} solo workspaces, ${removed.assistantsDeleted} other solo assistants`,
      )

      res.status(204).end()
    } catch (err) {
      if (err instanceof AccountTeardownBlockedError) {
        // A reference the teardown rule could not resolve. Not something
        // the user can fix: log which tables refused (names only) so the
        // rule can be extended, and keep the client on its error branch.
        console.error(
          `[account-delete] blocked for user ${userId}: ${err.blockers.map((b) => `${b.step}: ${b.error}`).join(' | ')}`,
        )
        res.status(500).json({ error: 'Failed to delete account', code: err.code })
        return
      }
      console.error('Delete account error:', err)
      res.status(500).json({ error: 'Failed to delete account' })
    }
  })

  // ── PATCH /api/account/profile ─────────────────────────────────
  // Update the display name. Avatar routes follow, gated on a blob client.

  router.patch('/profile', async (req, res) => {
    const userId = req.userId
    if (!userId) {
      res.status(401).json({ error: 'Missing or invalid Authorization header' })
      return
    }

    const raw = (req.body as { name?: unknown }).name
    if (typeof raw !== 'string') {
      res.status(400).json({ error: 'Missing name' })
      return
    }
    const name = raw.trim()
    if (name.length < 1 || name.length > 80) {
      res.status(400).json({ error: 'Name must be 1–80 characters' })
      return
    }

    try {
      await updateUserProfile(userId, { name })
      res.json({ name })
    } catch (err) {
      console.error('[account] profile update failed:', err)
      res.status(500).json({ error: 'Failed to update profile' })
    }
  })

  // ── Avatar upload / remove (only when storage + membership are wired) ──
  // GET /api/account/avatar/:userId is served by the separate PUBLIC router
  // (accountAvatarPublicRoutes) — it must be reachable without a Bearer token.

  if (options.blobClient && options.filesResolver && options.workspaceMembership) {
    const blobClient = options.blobClient
    const filesResolver = options.filesResolver
    const workspaceMembership = options.workspaceMembership

    // POST /api/account/avatar — multipart fields "file" + "workspaceId".
    router.post('/avatar', upload.single('file'), async (req, res) => {
      const userId = req.userId
      if (!userId) {
        res.status(401).json({ error: 'Missing or invalid Authorization header' })
        return
      }

      const file = req.file
      if (!file) {
        res.status(400).json({ error: 'No file provided' })
        return
      }
      if (!isAllowedMime(file.mimetype) || !file.mimetype.startsWith('image/')) {
        res.status(400).json({ error: 'Avatar must be an image' })
        return
      }

      const workspaceId = typeof req.body.workspaceId === 'string' ? req.body.workspaceId.trim() : ''
      if (!workspaceId) {
        res.status(400).json({ error: 'Missing workspaceId' })
        return
      }

      try {
        if (!(await workspaceMembership(userId, workspaceId))) {
          res.status(403).json({ error: 'Not a member of this workspace' })
          return
        }

        const current = await findUserById(userId)
        const avatarId = crypto.randomUUID()
        const key = buildStorageKey(workspaceId, avatarId)
        const resolved = await filesResolver.forWorkspace(workspaceId)
        const storageUri = buildStorageUri(resolved.bucket, workspaceId, avatarId, resolved.uriScheme)
        await resolved.gcs.writeBlob(key, file.buffer, {
          workspaceId,
          createdByUserId: userId,
          mime: file.mimetype,
        })

        // Use the configured PUBLIC API origin in hosted deployments. Cloud
        // Run terminates TLS before Express, so req.protocol is `http` unless
        // proxy trust is enabled; persisting that internal scheme makes every
        // browser reject the avatar as mixed content. Tests/dev without a
        // configured origin keep the request-derived fallback.
        const v = avatarId.slice(0, 8)
        const publicOrigin = options.publicApiUrl?.replace(/\/$/, '')
          ?? `${req.protocol}://${req.get('host')}`
        const avatarUrl = `${publicOrigin}/api/account/avatar/${userId}?v=${v}`
        try {
          const updated = await updateUserAvatar(userId, {
            url: avatarUrl,
            storageKey: key,
            storageWorkspaceId: workspaceId,
            storageUri,
            previousStorageKey: current?.avatarStorageKey ?? null,
          })
          if (!updated) {
            await resolved.gcs.deleteBlob(key).catch(() => {})
            res.status(409).json({ error: 'Avatar changed concurrently. Try again.' })
            return
          }
        } catch (err) {
          await resolved.gcs.deleteBlob(key).catch(() => {})
          throw err
        }

        // Persist the new provenance before deleting the old object. A failed
        // cleanup leaves an orphan, not a user with a broken avatar URL.
        if (current?.avatarStorageKey) {
          const previousClient = await clientForStoredAvatar(current, blobClient, filesResolver).catch(() => null)
          await previousClient?.deleteBlob(current.avatarStorageKey).catch(() => {})
        }
        res.json({ avatarUrl })
      } catch (err) {
        console.error('[account] avatar upload failed:', err)
        res.status(500).json({ error: 'Failed to upload avatar' })
      }
    })

    // DELETE /api/account/avatar — remove the uploaded photo.
    router.delete('/avatar', async (req, res) => {
      const userId = req.userId
      if (!userId) {
        res.status(401).json({ error: 'Missing or invalid Authorization header' })
        return
      }

      try {
        const current = await findUserById(userId)
        if (current?.avatarStorageKey) {
          const storedClient = await clientForStoredAvatar(current, blobClient, filesResolver)
          await storedClient.deleteBlob(current.avatarStorageKey).catch(() => {})
        }
        const cleared = await clearUserAvatar(userId, current?.avatarStorageKey ?? null)
        if (!cleared) {
          res.status(409).json({ error: 'Avatar changed concurrently. Try again.' })
          return
        }
        res.json({ ok: true })
      } catch (err) {
        console.error('[account] avatar delete failed:', err)
        res.status(500).json({ error: 'Failed to remove avatar' })
      }
    })
  }

  return router
}

/**
 * Public avatar proxy. Separate router so `GET /:userId` is reachable WITHOUT
 * a Bearer token — an `<img>` can't send one, and the photo renders cross-app
 * and for other members. Mounted at `/api/account/avatar` BEFORE the authed
 * `/api/account` router; the authed POST/DELETE `/avatar` handlers have no
 * match here so Express falls through to them. Only uploaded avatars use this
 * URL (Google users keep their hot-link). Avatars are low-sensitivity —
 * consistent with Google avatar URLs already being world-readable.
 *
 * See docs/architecture/platform/user-profile.md → "Uploading your own photo".
 */
export function accountAvatarPublicRoutes(options: {
  blobClient: GcsFilesClient
  filesResolver: FilesClientResolver
}): Router {
  const router = Router()

  router.get('/:userId', async (req, res) => {
    try {
      const user = await findUserById(req.params.userId)
      if (!user || !user.avatarStorageKey) {
        res.status(404).json({ error: 'Not found' })
        return
      }
      const storedClient = await clientForStoredAvatar(user, options.blobClient, options.filesResolver)
      const blob = await storedClient.readBlob(user.avatarStorageKey)
      if (!blob) {
        res.status(404).json({ error: 'Not found' })
        return
      }
      res.setHeader('Content-Type', blob.mime)
      res.setHeader('Cache-Control', 'public, max-age=3600')
      res.send(blob.bytes)
    } catch (err) {
      console.error('[account] avatar proxy failed:', err)
      res.status(500).json({ error: 'Failed to load avatar' })
    }
  })

  return router
}

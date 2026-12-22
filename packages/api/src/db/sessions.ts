import { listSessionChatAssistants } from '../workspace-access/chat-assistants.js'
import { gateLegacySessionRead } from '../session-read-authority.js'
import { conversationReadersActive } from './conversation-visibility.js'
import { introspectionSessionScope, introspectionSessionPredicate } from './introspection-session-authority.js'
import {z} from 'zod'
import { publishNativeSessionMessage } from './conversation-store.js'
import { publicConversationBindingValues, type PublicTurnConversationBinding } from './public-conversation.js'
import { exactTelegramQuoteSql, type TelegramTextWindow } from './verified-channel-record.js'
import { hostObservationReplay } from '@use-brian/shared'
import { readSessionContextRevisions, writeSessionContextRevision, type SessionContextRevision } from './session-context-revisions.js'
import { classifySession, isExternalTransport, policyFor, sessionKindSql } from '../session-kind.js'
import type pg from 'pg'
import type { SessionContextAuthority } from '@use-brian/core/memory/session-state-types.js'
import {
  deriveResourceScope,
  deriveWriteScope,
  DerivedScopeError,
  resourceScopeKey,
  type DerivedWriteEvidence,
  type ResourceScope,
  type ScopeSource,
} from '@use-brian/agent-runtime/security/derived-scope.js'
import { maxSensitivity } from '@use-brian/agent-runtime/security/sensitivity.js'
import {
  bindScopeSource,
  bindScopeSources,
  boundScopeSources,
  inheritScopeSources,
} from '@use-brian/agent-runtime/security/source-evidence.js'
import { getPool, getAppPool, applyRLSGucs, query } from './client.js'
import { readCurrentScopeSources, recordDerivedResource, validateDerivedMemoryInputs, validateDerivedWriteInputs } from './derived-scope-store.js'
import { admitAnchoredSession, admitLinkedChannelSession, admitSessionCreate, admitPersonalWebSession, type LinkedChannelPrincipal, type PersonalWebSessionPrincipal } from '../workspace-access/session-create-admission.js'
import { notifyWorkspaceChange } from '../brain-stream/notify.js'

/**
 * Read immutable obligations in the writer's transaction, before D1 can remove
 * their native carrier. Owner-only metadata facades reveal no content or allow
 * decision; an app connection must use its admitted facades instead.
 */
async function transcriptAncestorSources(db: Pick<pg.ClientBase, 'query'>,
  workspaceId: string, roots: readonly ScopeSource[]): Promise<ScopeSource[]> {
  const permissions = (await db.query<{ external: boolean; field: boolean }>(
    `SELECT has_function_privilege(current_user,'read_external_source_dependencies(uuid,text[],uuid[],text[])','EXECUTE') AS external,
      has_function_privilege(current_user,'read_application_field_dependencies(uuid,text[],uuid[],text[])','EXECUTE') AS field`,
  )).rows[0]
  const external = permissions?.external ? 'read_external_source_dependencies' : 'read_admitted_external_source_dependencies'
  const field = permissions?.field ? 'read_application_field_dependencies' : 'read_admitted_application_field_dependencies'
  const sources = new Map<string, ScopeSource>()
  for (let offset = 0; offset < roots.length; offset += 100) {
    const part = roots.slice(offset, offset + 100)
    const rows = (await db.query<{ kind: string; nodeVersion: string; source: ScopeSource | null }>(
      `SELECT 'external_source' AS kind,node_version AS "nodeVersion",source FROM ${external}($1,$2,$3,$4)
       UNION ALL SELECT 'application_field',node_version,source FROM ${field}($1,$2,$3,$4)`,
      [workspaceId, part.map(source => source.resourceKind), part.map(source => source.resourceId), part.map(source => source.version)],
    )).rows
    for (const row of rows) {
      const source = row.source
      if (!source || source.workspaceId !== workspaceId || source.resourceKind !== row.kind || source.version !== row.nodeVersion) {
        throw new DerivedScopeError('scope_source_changed')
      }
      const key = `${source.resourceKind}:${source.resourceId}`, previous = sources.get(key)
      if (previous && (previous.version !== source.version || resourceScopeKey(previous) !== resourceScopeKey(source))) {
        throw new DerivedScopeError('scope_source_changed')
      }
      sources.set(key, source)
    }
  }
  return [...sources.values()]
}

/**
 * Store-seam emitter for the `session` workspace primitive (Live roster —
 * docs/architecture/features/live-work.md §4). Fired ONLY at the turn
 * lifecycle seams (`updateSessionStatus`, `releaseTurnLease`,
 * `reclaimStaleTurn`, `sweepStuckSessions`) — never per token, never per
 * heartbeat touch; the 2s coalescer folds bursts per (workspace,
 * primitive). Resolves the workspace through the owning assistant the way
 * `job-store.ts#notifyJobChange` does; a personal (non-workspace)
 * assistant resolves to null and `notifyWorkspaceChange` drops it, so
 * personal-assistant sessions never signal a workspace. Fire-and-forget:
 * the write path must never feel a NOTIFY failure.
 */
function notifySessionChange(sessionId: string): void {
  void (async () => {
    const r = await query<{ workspaceId: string | null }>(
      `SELECT a.workspace_id AS "workspaceId"
         FROM sessions s
         JOIN assistants a ON a.id = s.assistant_id
        WHERE s.id = $1`,
      [sessionId],
    )
    notifyWorkspaceChange(r.rows[0]?.workspaceId, 'session', 'update', sessionId)
  })().catch(() => {})
}

export type Session = {
  id: string
  assistantId: string
  userId: string
  channelType: string
  channelId: string
  appId: string
  providerConversationContext?: boolean
  providerContextIdentity?: { integrationId: string; botId: string; generation: number } | null
  roomCapture?: boolean
  providerContextGeneration?: number | null
  /**
   * Which app surface the session was created from (`brain`, `studio`,
   * `workflow`, `doc`, `chat`). Null for sessions older than
   * migration 187 — treated by the UI as "visible across all surfaces"
   * so old recents don't disappear from any surface's Recents list.
   */
  appOrigin: string | null
  status: string
  /** Current lease's start, unchanged by heartbeat or reconnect reads. */
  turnStartedAt?: Date | null
  turnId?: string | null
  turnEndReason?: TurnEndReason | null
  /** Deprecated scalar slot; semantic reads require readCompactSummary. Always null in native DTOs. */
  compactSummary: string | null
  compactionCount: number
  /**
   * sequence_num of the most recent compaction boundary in this session's
   * session_messages, or null if the session has never been compacted.
   * Loaders pass this to getSessionMessages({ fromSequence }) to skip the
   * already-compacted head on subsequent turns.
   */
  compactBoundarySequence: number | null
  title: string | null
  /**
   * True once the "Running on the standard model — usage limit reached"
   * downgrade notice has been delivered for this session. Cleared when the
   * budget returns to ok. See `markDowngradeNoticeSent` / `clearDowngradeNotice`.
   */
  downgradeNoticeSent: boolean
  /**
   * Channel-native message id of the pinned downgrade notice (Telegram only).
   * Other channels store null — they send the notice but don't pin.
   */
  downgradeNoticePinMessageId: string | null
  /**
   * Explicit session purpose. `'draft'` opts the session into the
   * draft-cardboard UX (proposeDrafts tool injection, system prompt
   * addendum, draft-sessions list filter). `null` is the default for
   * tuning chat and platform-channel sessions. Replaced the legacy
   * `channel_id LIKE 'draft:%'` discriminator (migration 098).
   */
  mode: string | null
  /**
   * The AUDIENCE (migrations 223, 741). `'personal'` → only the session's
   * `user_id` can read it (sessions_own RLS). `'workspace'` → any member of
   * the owning assistant's workspace can read it (sessions_workspace_shared
   * RLS): rooms, drafts, doc / Office / feed threads, converged groups. On a
   * workspace row `user_id` means "created by" and grants nothing (D9).
   */
  visibility: string
  /** What the conversation is attached to (migration 741); read via `classifySession`. */
  anchorKind: string
  anchorRef: string | null
  /** Where `effective_clearance` comes from: the assistant or the anchor (D10). */
  clearanceSource: string
  /**
   * Denormalized read-clearance (migration 224) = the owning assistant's
   * clearance, for `visibility='workspace'` sessions. Backs the clearance
   * predicate in `sessions_workspace_shared` and the GET /:id/messages route
   * check. NULL for owner-scoped sessions.
   */
  effectiveClearance: string | null
  /**
   * Denormalized workspace pointer. Native transcript admission keys on
   * `sessions.workspace_id` (`session_context_parent_snapshot`). Optional on
   * readers that do not project it; when projected, `null` means the row is
   * still legacy-unscoped and must not take the native transcript path.
   */
  workspaceId?: string | null
  /** Immutable Team/Project binding for this conversation (migration 473). */
  contextGroupId: string | null
  contextProjectId: string | null
  contextCompartments: string[]
  contextLockedAt: Date | null
  contextBindingOrigin?: 'legacy' | 'explicit' | 'reviewed' | 'held'
  classificationMode?: 'legacy' | 'review' | 'strict'
  createdAt: Date
  lastActiveAt: Date
}

export type SessionMessage = {
  id: string
  sessionId: string
  role: string
  content: unknown // JSONB
  sequenceNum: number
  createdAt: Date
  replyToText: string | null
  topicLabel: string | null
  topicConfidence: number | null
  channelMessageId: string | null
  /**
   * Per-message author. Set by the chat route on every append for
   * `sessions.mode='draft'` sessions so team-shared draft UIs can render
   * "alice asked, bob refined" attribution. NULL for non-draft sessions
   * and for rows older than migration 101.
   */
  senderUserId: string | null
  /**
   * The answering ASSISTANT per assistant row (migration 390 — the
   * assistant-side twin of `sender_user_id`). Multi-assistant rooms
   * (multiplayer chat T9) render per-reply avatars from it and label
   * foreign-assistant turns at assembly. NULL for human rows and rows
   * predating the migration (treated as the session's bound assistant).
   */
  senderAssistantId: string | null
  /** Public provider bot label; empty string marks a neutral external sender. */
  publishedSenderName?: string | null
  /**
   * Outbound file attachments on assistant messages (migration 273, the
   * `sendFile` tool). Soft references to `workspace_files` rows — rendered
   * as file cards on web; informational parity on messaging rows. `[]` for
   * everything else.
   */
  attachments: SessionMessageAttachment[]
}

const exactTelegramHistoryQuotes = new WeakSet<SessionMessage>()
export const isExactTelegramHistoryQuote = (message: SessionMessage): boolean => exactTelegramHistoryQuotes.has(message)

type ScopedSessionMessageRow = SessionMessage & {
  scopeWorkspaceId: string | null
  scopeUserId: string | null
  scopeAssistantId: string | null
  scopeSensitivity: ResourceScope['sensitivity'] | null
  scopeCompartments: string[] | null
  scopeProjectIds: string[] | null
  scopeVersion: string | null
  scopeHeld: boolean | null
}

function bindStoredMessageScope(row: ScopedSessionMessageRow): SessionMessage {
  const {
    scopeWorkspaceId, scopeUserId, scopeAssistantId, scopeSensitivity,
    scopeCompartments, scopeProjectIds, scopeVersion, scopeHeld, ...message
  } = row
  if (scopeWorkspaceId && (scopeAssistantId === null || typeof scopeAssistantId === 'string') && scopeSensitivity && scopeCompartments
    && scopeProjectIds && scopeVersion && scopeHeld === false) {
    return bindScopeSource(message, {
      workspaceId: scopeWorkspaceId, userId: scopeUserId, assistantId: scopeAssistantId,
      sensitivity: scopeSensitivity, compartments: scopeCompartments,
      projectIds: scopeProjectIds, resourceKind: 'session_message',
      resourceId: message.id, version: scopeVersion,
    })
  }
  return message
}

/** One outbound attachment — mirrors `OutboundAttachment` in @use-brian/core. */
export type SessionMessageAttachment = {
  fileId: string
  workspaceId: string
  path: string
  name: string
  mime: string
  sizeBytes: number
  caption?: string
}




// Keep existing imports compatible while metadata-only consumers avoid loading
// the entire session/authority graph merely to normalize an address.
import { providerChannelIdFromSession } from './session-channel-id.js'
export { buildThreadSessionChannelId, buildSlackSessionChannelId, providerChannelIdFromSession, SLACK_THREAD_SESSION_DELIMITER } from './session-channel-id.js'

/**
 * Create a workspace-shared chat session (the Chat app's "New workspace chat").
 *
 * Uses the existing `visibility` switch with **no schema change** — the
 * starter is the `user_id` owner row and other members address the session
 * **by id**, so the `(assistant_id, user_id, channel_type, channel_id, app_id)`
 * unique key is untouched. This is the doc-comment-thread insert shape
 * (`comment-thread-store.ts`), which sets all three of `visibility`,
 * `workspace_id` and `effective_clearance` — miss one and the RLS predicate
 * or the clearance filter silently excludes the row.
 */
export async function createWorkspaceChatSession(params: {
  assistantId: string
  starterUserId: string
  workspaceId: string
  /** The owning assistant's clearance — the session's read floor. */
  effectiveClearance: string | null
  contextGroupId?: string | null
  contextProjectId?: string | null
  expectedPolicyRevision?: string
  /** Set only by the authenticated web route, never from request JSON. */
  authenticatedHuman?: true
}): Promise<Session> {
  return findOrCreateSessionInternal({
    assistantId: params.assistantId,
    userId: params.starterUserId,
    channelType: 'web',
    // A fresh UUID, so the identity tuple is unique and the upsert always
    // inserts — "New workspace chat" starts a new thread, never resumes one.
    channelId: crypto.randomUUID(),
    appOrigin: 'chat',
    visibility: 'workspace',
    workspaceId: params.workspaceId,
    effectiveClearance: params.effectiveClearance,
    expectedPolicyRevision: params.expectedPolicyRevision,
    ...(params.contextGroupId !== undefined
      ? { contextGroupId: params.contextGroupId }
      : {}),
    ...(params.contextProjectId !== undefined
      ? { contextProjectId: params.contextProjectId }
      : {}),
  }, params.authenticatedHuman === true)
}

/**
 * Find or create a session for the given tuple.
 * Updates lastActiveAt on access.
 */
type CreateSessionParams = {
  assistantId: string
  userId: string
  channelType: string
  channelId: string
  /** Unconverged provider groups also have personal rows, but are not DMs. */
  providerGroup?: boolean
  appId?: string
  /**
   * UI surface the session was created from. Persisted on first
   * insert; the ON CONFLICT branch deliberately does NOT update this
   * column so a session keeps its original surface when reopened
   * elsewhere. Accepted values: brain | studio | workflow | doc |
   * chat. Null when omitted (visible everywhere).
   */
  appOrigin?: string | null
  /**
   * The audience (migrations 223, 741). Omit → `'personal'`. Pass
   * `'workspace'` for a shared conversation. The ON CONFLICT branch
   * deliberately does NOT update it: the audience is fixed at first insert.
   */
  visibility?: 'personal' | 'workspace'
  /**
   * What the conversation is attached to (migration 741). Omit for a plain
   * conversation; an anchored workspace thread names its anchor so creation
   * admission can mint the anchored receipt (L12).
   */
  anchorKind?: 'doc_thread' | 'office_file' | 'feed_draft' | 'feed_thread'
  anchorRef?: string | null
  /** Set when a guest (the sentinel user) opens a doc thread on a public page. */
  guestAnchor?: true
  /**
   * Denormalized workspace pointer that backs the `sessions_workspace_shared`
   * RLS policy (migration 223) and native transcript parent admission.
   * Required for `visibility:'workspace'` sessions so a teammate read
   * resolves. Personal inserts inherit `assistants.workspace_id` when omitted.
   * The personal ON CONFLICT resume fills a NULL `workspace_id` from the
   * proposed row (assistant workspace) but never overwrites a non-NULL value.
   * Audience/visibility stay fixed at first insert.
   */
  workspaceId?: string | null
  /**
   * Admitted clearance for shared sessions or an additional limit for a
   * connector DM. Fixed at insert.
   */
  effectiveClearance?: string | null
  /** Context is fixed on insert; the first message locks it in the database. */
  contextGroupId?: string | null
  contextProjectId?: string | null
  contextCompartments?: string[]
  expectedPolicyRevision?: string
}

/** Explicit machine admission; the database verifies the finite parent key. */
export async function findOrCreateWorkspaceMcpSession(scope: Omit<CreateSessionParams, 'channelId' | 'visibility'>,
  credential: { kind: 'brain_key' | 'assistant_key' | 'oauth_token'; id: string; selectionId?: string },
  purpose: 'discovery' | 'invocation' = 'invocation'): Promise<Session> {
  const params: CreateSessionParams = { ...scope, visibility: 'workspace',
    channelId: `workspace-mcp:${credential.kind}:${credential.id}${credential.selectionId ? `:${credential.selectionId}` : ''}` }
  // Like shared native session creation, metadata uses the canonical session writer.
  // The database trigger still validates the machine receipt and live key.
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    await applyRLSGucs(client, params.userId)
    const lookup = async () => (await client.query<Session>(
      `SELECT ${SESSION_CREATE_PROJECTION} FROM sessions
        WHERE ${SESSION_IDENTITY_PREDICATE} AND workspace_id=$7`,
      [...sessionIdentity(params), params.workspaceId],
    )).rows[0]
    let session = purpose === 'discovery' ? await lookup() : undefined
    if (!session) {
      await client.query('SELECT id FROM workspaces WHERE id=$1 FOR UPDATE', [params.workspaceId])
      // Another discoverer may have created this identity while we waited.
      if (purpose === 'discovery') session = await lookup()
      if (!session) {
        await client.query("SELECT set_config('app.session_creation_admission',$1,true)", [JSON.stringify({
          protocol: '1', provenance: 'workspace_mcp', keyKind: credential.kind, keyId: credential.id, selectionId: credential.selectionId,
        })])
        session = await insertSession(params, (sql, values) => client.query(sql, values), purpose === 'invocation')
      }
    }
    await client.query('COMMIT')
    return session
  } catch (error) { await client.query('ROLLBACK'); throw error }
  finally { client.release() }
}

function isConnectorDm(params: CreateSessionParams) {
  const kind = classifySession({ ...params, anchorKind: params.anchorKind ?? null }, { providerGroup: params.providerGroup })
  return kind.audience === 'personal' && kind.lane === 'conversation' && kind.anchor.kind === 'none'
    && isExternalTransport(kind.transport)
}

export async function findOrCreateSession(params: CreateSessionParams, principal?: LinkedChannelPrincipal): Promise<Session> {
  if (!principal) return findOrCreateSessionInternal(params, false)
  if (!isConnectorDm(params)) throw new Error('A linked channel principal requires a direct conversation')
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    const admitted = await admitLinkedChannelSession(client, params, principal)
    const session = await insertSession({ ...admitted, visibility: 'personal' }, (sql, values) => client.query(sql, values))
    await client.query('COMMIT')
    return session
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally { client.release() }
}

/** Per-call authenticated personal transport; no request-supplied visibility. */
export async function createPersonalWebSession(params: Omit<CreateSessionParams, 'visibility' | 'effectiveClearance' | 'contextCompartments'>,
  principal: PersonalWebSessionPrincipal, transactionClient?: pg.PoolClient): Promise<Session> {
  const client = transactionClient ?? await getAppPool().connect()
  let savepoint = false
  try {
    if (!transactionClient) await client.query('BEGIN')
    if (transactionClient) {
      const role = await client.query<{ allowed: boolean }>(`SELECT NOT EXISTS(
        SELECT 1 FROM pg_roles r JOIN pg_class c ON c.oid='public.sessions'::regclass
        WHERE r.rolname IN(session_user,current_user) AND (r.rolsuper OR r.rolbypassrls OR pg_has_role(r.oid,c.relowner,'USAGE'))
      ) AS allowed`)
      if (role.rows[0]?.allowed !== true) throw new DerivedScopeError('scope_evidence_missing')
      await client.query('SAVEPOINT personal_web_session_create')
      savepoint = true
    }
    await applyRLSGucs(client, principal.actorUserId)
    const admitted = await admitPersonalWebSession(client, params, principal)
    const session = await insertSession({ ...admitted, visibility: 'personal' }, (sql, values) => client.query(sql, values), true, true)
    if (savepoint) await client.query('RELEASE SAVEPOINT personal_web_session_create')
    if (!transactionClient) await client.query('COMMIT')
    return session
  } catch (error) {
    if (!transactionClient) await client.query('ROLLBACK')
    if (savepoint) {
      await client.query('ROLLBACK TO SAVEPOINT personal_web_session_create')
      await client.query('RELEASE SAVEPOINT personal_web_session_create')
    }
    throw error
  }
  finally { if (!transactionClient) client.release() }
}

async function findOrCreateSessionInternal(params: CreateSessionParams, authenticatedHuman: boolean): Promise<Session> {
  const kind = classifySession({
    channelType: params.channelType, channelId: params.channelId, appOrigin: params.appOrigin ?? null,
    visibility: params.visibility ?? 'personal', anchorKind: params.anchorKind ?? null,
  })
  // A personal Chat app conversation resumes its existing row first.
  if (kind.audience === 'personal') return insertSession(params, query, kind.transport === 'web' && kind.surface === 'chat')
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    await applyRLSGucs(client, params.userId)
    // An anchored thread is admitted by its anchor (L12); a room by the
    // authenticated chat-root receipt.
    const admitted = params.anchorKind
      ? await admitAnchoredSession(client, { ...params, anchorKind: params.anchorKind })
      : await admitSessionCreate(client, params, authenticatedHuman)
    const session = await insertSession(admitted, (sql, values) => client.query(sql, values), true)
    await client.query('COMMIT')
    return session
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally { client.release() }
}

const SESSION_CREATE_PROJECTION = `id, assistant_id as "assistantId", user_id as "userId",
 channel_type as "channelType", channel_id as "channelId", app_id as "appId", app_origin as "appOrigin",
 status, NULL::text as "compactSummary", compaction_count as "compactionCount", compact_boundary_sequence as "compactBoundarySequence",
 NULL::text AS title, downgrade_notice_sent as "downgradeNoticeSent", downgrade_notice_pin_message_id as "downgradeNoticePinMessageId",
 mode, visibility, effective_clearance as "effectiveClearance", workspace_id as "workspaceId", anchor_kind as "anchorKind",
 anchor_ref as "anchorRef", clearance_source as "clearanceSource", context_group_id as "contextGroupId",
 context_project_id as "contextProjectId", context_compartments as "contextCompartments", context_locked_at as "contextLockedAt",
 created_at as "createdAt", last_active_at as "lastActiveAt"`

const SESSION_IDENTITY_PREDICATE = 'assistant_id=$1 AND user_id=$2 AND channel_type=$3 AND channel_id=$4 AND app_id=$5 AND visibility=$6'

function sessionIdentity(params: CreateSessionParams) {
  return [params.assistantId, params.userId, params.channelType, params.channelId, params.appId ?? 'Use Brian', params.visibility ?? 'personal']
}

// The envelope initializer uses this INSERT's effective_clearance before it
// falls back to the member alone. Read both principals in the same snapshot,
// preserving stricter destination and department tiers. Missing membership
// leaves the guest/workspace-less classifier in charge. This grants no access:
// department membership and live permissions are still checked on every turn.
const MEMBER_DM_CLEARANCE_SQL = `(
  SELECT limit_tier FROM workspace_members m JOIN workspaces w ON w.id=m.workspace_id
  CROSS JOIN LATERAL (VALUES
    (CASE WHEN m.role IN ('owner','admin') THEN 'confidential' ELSE m.clearance END), (a.clearance), ($9::text),
    (CASE WHEN w.department_read_v2 AND g.id IS NOT NULL THEN department_clearance_in('user',m.user_id,g.id) END),
    (CASE WHEN w.department_read_v2 AND g.id IS NOT NULL THEN department_clearance_in('assistant',a.id,g.id) END)
  ) AS limits(limit_tier)
  WHERE m.user_id=$2 AND m.workspace_id=a.workspace_id AND m.workspace_id=COALESCE($8::uuid,a.workspace_id)
    AND limit_tier IS NOT NULL
  ORDER BY sensitivity_rank(limit_tier) LIMIT 1
)`

async function insertSession(params: CreateSessionParams, execute: typeof query, resumeFirst = false, readAfterInsert = false): Promise<Session> {
  const appId = params.appId ?? 'Use Brian'
  const appOrigin = params.appOrigin ?? null
  const visibility = params.visibility ?? 'personal'
  const workspaceId = params.workspaceId ?? null
  const effectiveClearance = params.effectiveClearance ?? null
  const inheritAssistantGroup = params.contextGroupId === undefined
  const inheritAssistantProject = params.contextProjectId === undefined
  const contextGroupId = params.contextGroupId ?? null
  const contextProjectId = params.contextProjectId ?? null
  const contextCompartments = params.contextCompartments ?? null

  const identity = sessionIdentity(params)
  const resume = async () => (await execute<Session>(
      `UPDATE sessions SET last_active_at=now()
       WHERE ${SESSION_IDENTITY_PREDICATE}
       RETURNING ${SESSION_CREATE_PROJECTION}`, identity)).rows[0]

  // The existing row resumes before proposing a fresh creation receipt.
  if (resumeFirst) {
    const resumed=await resume()
    if (resumed) return resumed
  }

  const result = await execute<Session>(
    `INSERT INTO sessions (
       assistant_id, user_id, channel_type, channel_id, app_id, app_origin,
       visibility, workspace_id, effective_clearance, context_group_id,
       context_project_id, context_compartments, anchor_kind, anchor_ref
     )
     SELECT $1, $2, $3, $4, $5, $6, $7,
            COALESCE($8::uuid, a.workspace_id), ${isConnectorDm(params) ? MEMBER_DM_CLEARANCE_SQL : '$9'},
            selected.context_group_id, selected.context_project_id,
            CASE
              WHEN $12::text[] IS NOT NULL THEN $12::text[]
              WHEN g.compartment_key IS NOT NULL THEN ARRAY[g.compartment_key]::text[]
              ELSE ARRAY[]::text[]
            END,
            COALESCE($15::text, 'none'), $16::text
       FROM assistants a
       CROSS JOIN LATERAL (
         SELECT CASE WHEN $13::boolean THEN a.default_workspace_group_id ELSE $10::uuid END AS context_group_id,
                CASE WHEN $14::boolean THEN a.default_project_id ELSE $11::uuid END AS context_project_id
       ) selected
       LEFT JOIN workspace_groups g ON g.id = selected.context_group_id
      WHERE a.id = $1
     ${readAfterInsert ? 'ON CONFLICT DO NOTHING' : `ON CONFLICT ${sessionKindSql.personalIdentityConflict()} DO UPDATE
       SET last_active_at = now(),
           workspace_id = COALESCE(sessions.workspace_id, EXCLUDED.workspace_id)
     RETURNING ${SESSION_CREATE_PROJECTION}`}`,
    [
      params.assistantId,
      params.userId,
      params.channelType,
      params.channelId,
      appId,
      appOrigin,
      visibility,
      workspaceId,
      effectiveClearance,
      contextGroupId,
      contextProjectId,
      contextCompartments,
      inheritAssistantGroup,
      inheritAssistantProject,
      params.anchorKind ?? null,
      params.anchorRef ?? null,
    ],
  )

  if (!readAfterInsert) return result.rows[0]
  // The INSERT and its envelope initializer settle before the app role reads
  // the row through its SELECT policy. The caller owns this same transaction.
  const session=result.rowCount===1
    ? (await execute<Session>(`SELECT ${SESSION_CREATE_PROJECTION} FROM sessions WHERE ${SESSION_IDENTITY_PREDICATE}`,identity)).rows[0]
    : await resume()
  if (!session) throw new DerivedScopeError('scope_source_changed')
  return session
}

/**
 * Read-only lookup by the session's identity tuple. Returns null when
 * no row exists — callers MUST NOT auto-create. Used by GET-only paths
 * (history endpoints, etc.) where `findOrCreateSession` would mint a
 * row on read and pollute the table.
 */
export async function findSessionByChannel(params: {
  assistantId: string
  userId: string
  channelType: string
  channelId: string
  appId?: string
}): Promise<Session | null> {
  const appId = params.appId ?? 'Use Brian'
  const result = await query<Session>(
    `SELECT id, assistant_id as "assistantId", user_id as "userId",
            workspace_id as "workspaceId",
            channel_type as "channelType", channel_id as "channelId",
            app_id as "appId", app_origin as "appOrigin", status, NULL::text as "compactSummary",
            compaction_count as "compactionCount",
            compact_boundary_sequence as "compactBoundarySequence", NULL::text AS title,
            downgrade_notice_sent as "downgradeNoticeSent",
            downgrade_notice_pin_message_id as "downgradeNoticePinMessageId",
            mode, visibility, effective_clearance as "effectiveClearance",
            anchor_kind as "anchorKind", anchor_ref as "anchorRef", clearance_source as "clearanceSource",
            context_group_id as "contextGroupId",
            context_project_id as "contextProjectId",
            context_compartments as "contextCompartments",
            context_locked_at as "contextLockedAt",
            context_binding_origin as "contextBindingOrigin",
            coalesce((SELECT classification_mode FROM workspace_access_policies
              WHERE workspace_id=(SELECT workspace_id FROM assistants WHERE id=sessions.assistant_id)),'legacy') as "classificationMode",
            created_at as "createdAt", last_active_at as "lastActiveAt"
     FROM sessions
     WHERE session_recording_read_allowed(id) AND assistant_id = $1 AND user_id = $2 AND channel_type = $3
       AND channel_id = $4 AND app_id = $5`,
    [params.assistantId, params.userId, params.channelType, params.channelId, appId],
  )
  return result.rows[0] ?? null
}

/**
 * Brain-inspection ephemeral session — spawned by the inbox "Ask
 * about this" affordance.
 *
 * Marked `transient=true` so it stays out of the sidebar; pinned to
 * `channel_type='brain_inspection'` and a UUID `channel_id` so the
 * sidebar's `channel_type IN ('web', 'notification')` filter ignores
 * it naturally. The session runs against the user's primary
 * assistant (caller resolves) with a tool registry filtered to
 * inspection + brain-read tools — see
 * [`docs/architecture/brain/corrections.md`](../../../../docs/architecture/brain/corrections.md)
 * §"Ephemeral chat session".
 *
 * Always creates a fresh session per call (no upsert) because each
 * inbox-item Ask is a one-off deliberation — reusing prior
 * inspection sessions would conflate distinct decisions.
 *
 * System-level — caller enforces workspace membership + auth.
 */
export async function createInspectionSession(params: {
  primaryAssistantId: string
  userId: string
  appId?: string
}): Promise<Session> {
  // Fresh UUID per call: each Ask thread is an unrelated deliberation.
  return createTransientBrainSession({
    primaryAssistantId: params.primaryAssistantId,
    userId: params.userId,
    appId: params.appId,
    channelType: 'brain_inspection',
    channelId: crypto.randomUUID(),
  })
}

/**
 * Brain-entry editing session. The channel id is the immutable server-bound
 * target for this transient conversation; any model-supplied target must
 * match it exactly. A superseding apply rotates the client to a fresh session
 * for the live row while preserving the temporary transcript in local UI state.
 */
export async function createBrainEditSession(params: {
  primaryAssistantId: string
  userId: string
  primitive: string
  rowId: string
  appId?: string
}): Promise<Session> {
  return createTransientBrainSession({
    primaryAssistantId: params.primaryAssistantId,
    userId: params.userId,
    appId: params.appId,
    channelType: 'brain_edit',
    channelId: `${params.primitive}:${params.rowId}:${crypto.randomUUID()}`,
  })
}

async function createTransientBrainSession(params: {
  primaryAssistantId: string
  userId: string
  appId?: string
  channelType: 'brain_inspection' | 'brain_edit'
  channelId: string
}): Promise<Session> {
  const result = await query<Session>(
    `INSERT INTO sessions (
       assistant_id, user_id, channel_type, channel_id, app_id, transient,
       workspace_id, context_group_id, context_project_id, context_compartments
     )
     SELECT a.id, $2, $3, $4, $5, TRUE, a.workspace_id,
            a.default_workspace_group_id, a.default_project_id,
            CASE WHEN g.compartment_key IS NULL THEN ARRAY[]::text[]
                 ELSE ARRAY[g.compartment_key]::text[] END
       FROM assistants a
       LEFT JOIN workspace_groups g ON g.id = a.default_workspace_group_id
      WHERE a.id = $1
     RETURNING id, assistant_id as "assistantId", user_id as "userId",
               channel_type as "channelType", channel_id as "channelId",
               app_id as "appId", app_origin as "appOrigin", status, NULL::text as "compactSummary",
               compaction_count as "compactionCount",
               compact_boundary_sequence as "compactBoundarySequence", NULL::text AS title,
               downgrade_notice_sent as "downgradeNoticeSent",
               downgrade_notice_pin_message_id as "downgradeNoticePinMessageId",
               mode, visibility, effective_clearance as "effectiveClearance",
               anchor_kind as "anchorKind", anchor_ref as "anchorRef", clearance_source as "clearanceSource",
               context_group_id as "contextGroupId",
               context_project_id as "contextProjectId",
               context_compartments as "contextCompartments",
               context_locked_at as "contextLockedAt",
               created_at as "createdAt", last_active_at as "lastActiveAt"`,
    [
      params.primaryAssistantId,
      params.userId,
      params.channelType,
      params.channelId,
      params.appId ?? 'Use Brian',
    ],
  )
  return result.rows[0]
}

/**
 * Find a session by its primary key ID.
 */
/** Full session snapshot without a recency write. Safe for authority checks
 * while another connection holds the session row lock. */
export async function readSessionById(id: string): Promise<Session | null> {
  const result = await query<Session>(
    `SELECT id, assistant_id as "assistantId", user_id as "userId",
            workspace_id as "workspaceId",
            provider_conversation_context AS "providerConversationContext", provider_context_identity AS "providerContextIdentity", provider_context_generation AS "providerContextGeneration", room_capture AS "roomCapture",
            channel_type as "channelType", channel_id as "channelId",
            app_id as "appId", app_origin as "appOrigin", status, turn_started_at as "turnStartedAt", native_session_public_turn_id(workspace_id,id,last_turn_lease_token) AS "turnId", turn_end_reason AS "turnEndReason", NULL::text as "compactSummary",
            compaction_count as "compactionCount",
            compact_boundary_sequence as "compactBoundarySequence", NULL::text AS title,
            downgrade_notice_sent as "downgradeNoticeSent",
            downgrade_notice_pin_message_id as "downgradeNoticePinMessageId",
            mode, visibility, effective_clearance as "effectiveClearance",
            anchor_kind as "anchorKind", anchor_ref as "anchorRef", clearance_source as "clearanceSource",
            context_group_id as "contextGroupId",
            context_project_id as "contextProjectId",
            context_compartments as "contextCompartments",
            context_locked_at as "contextLockedAt",
            created_at as "createdAt", last_active_at as "lastActiveAt"
     FROM sessions WHERE id = $1 AND session_recording_read_allowed(id)`,
    [id],
  )
  return result.rows[0] ?? null
}

export async function findSessionById(id: string): Promise<Session | null> {
  // Polls and authority checks are readers, not conversation activity. Writes
  // at admission/publication/turn completion own recency; the turn heartbeat
  // separately owns liveness. An open old chat must not reorder the rail.
  return readSessionById(id)
}

/** Read-only session identity/binding snapshot for per-boundary authority renewal. */
export async function findSessionAuthorityById(id: string): Promise<Pick<Session,
  'id' | 'assistantId' | 'userId' | 'contextGroupId' | 'contextProjectId' | 'contextLockedAt' | 'visibility' | 'effectiveClearance' | 'contextCompartments' | 'channelType' | 'channelId' | 'appOrigin' | 'anchorKind' | 'anchorRef' | 'mode'
> | null> {
  const result = await query<Pick<Session,
    'id' | 'assistantId' | 'userId' | 'contextGroupId' | 'contextProjectId' | 'contextLockedAt' | 'visibility' | 'effectiveClearance' | 'contextCompartments' | 'channelType' | 'channelId' | 'appOrigin' | 'anchorKind' | 'anchorRef' | 'mode'
  >>(
    `SELECT id, assistant_id as "assistantId", user_id as "userId",
            context_group_id as "contextGroupId",
            context_project_id as "contextProjectId",
            context_locked_at as "contextLockedAt", visibility,
            effective_clearance as "effectiveClearance", context_compartments as "contextCompartments", channel_type as "channelType", channel_id as "channelId", app_origin as "appOrigin", anchor_kind as "anchorKind", anchor_ref as "anchorRef", mode
       FROM sessions WHERE id = $1 AND session_recording_read_allowed(id)`,
    [id],
  )
  return result.rows[0] ?? null
}

/**
 * Internal-only current-turn identity used to correlate durable pending input.
 * Kept separate from `Session` so ordinary readers cannot accidentally
 * serialize the private lease token.
 */
export async function findSessionTurnLeaseState(id: string): Promise<{
  status: string
  turnLeaseToken: string | null
} | null> {
  const result = await query<{ status: string; turnLeaseToken: string | null }>(
    `SELECT status, turn_lease_token AS "turnLeaseToken"
       FROM sessions
      WHERE id = $1`,
    [id],
  )
  return result.rows[0] ?? null
}

/**
 * Record that the downgrade reminder has been delivered for this session.
 * `pinMessageId` is the channel-native message id of the pinned notice
 * (Telegram only). Other channels pass null.
 */
export async function markDowngradeNoticeSent(
  sessionId: string,
  pinMessageId: string | null,
): Promise<void> {
  await query(
    `UPDATE sessions
     SET downgrade_notice_sent = true,
         downgrade_notice_pin_message_id = $1
     WHERE id = $2`,
    [pinMessageId, sessionId],
  )
}

/**
 * Clear the downgrade reminder state. Called when the budget returns to ok
 * so the next overage re-arms the notice.
 */
export async function clearDowngradeNotice(sessionId: string): Promise<void> {
  await query(
    `UPDATE sessions
     SET downgrade_notice_sent = false,
         downgrade_notice_pin_message_id = NULL
     WHERE id = $1`,
    [sessionId],
  )
}

/**
 * Update session status.
 */
export async function updateSessionStatus(sessionId: string, status: string): Promise<void> {
  await query(
    `UPDATE sessions SET status = $1, last_active_at = now() WHERE id = $2`,
    [status, sessionId],
  )
  notifySessionChange(sessionId)
}

// ── Turn lease (migration 424) ────────────────────────────────────────────
//
// `sessions.status='running'` is a lock. Before migration 424 it had no owner
// and no lease: the chat route released it on the happy path and in the catch,
// and any exit reaching neither pinned the session forever. The sweeper that
// was supposed to rescue it keyed staleness off `last_active_at`, which
// `findSessionById` refreshes on every READ, so a client watching the session
// held the backstop off indefinitely (2026-08-08: ~31 minutes).
//
// The lease fixes both halves. `turn_heartbeat_at` is written only by the
// running turn, so no read can refresh it; `turn_lease_token` says who holds
// the lock, so an orphan cannot disturb its successor.
//
// Spec: docs/architecture/context-engine/session-messages.md
//       → "Turn lease and recovery".

/** How often a running turn refreshes its lease. */
export const TURN_HEARTBEAT_INTERVAL_MS = 20_000

/**
 * How long a lease survives without a heartbeat before it may be reclaimed.
 * 4.5x the heartbeat, so a live turn under load or GC pause is never stolen.
 * Unlike the old `last_active_at` threshold this need NOT clear Cloud Run's
 * 300s request cap: a turn running past the cap keeps heartbeating (the
 * interval is independent of the request), and one that stopped heartbeating
 * is dead regardless of how long its request was allowed to be.
 */
export const TURN_LEASE_STALE_AFTER_MS = 90_000

/** Why a turn's lock was released. Persisted so a heal can explain itself. */
export type TurnEndReason =
  | 'completed'
  | 'publication_recovered'
  | 'failed'
  | 'stopped_by_user'
  | 'stalled_reclaimed'
  | 'timeout'

/** Atomically claim an idle/stale session and create its owner token. There is
 * no intermediate running-without-token state and no personal-session race. */
const publicTurnId=z.string().regex(/^[a-f0-9]{64}$/).nullable()
const endReason=z.enum(['completed','publication_recovered','failed','stopped_by_user','stalled_reclaimed','timeout'])
const recoveredTurn=z.object({turnId:publicTurnId,reason:z.enum(['publication_recovered','stalled_reclaimed','stopped_by_user'])}).strict()
export type RecoveredTurn=z.infer<typeof recoveredTurn>
export type TurnClaim=Readonly<{token:string;turnId:string|null;recovered?:RecoveredTurn}>
const transition=z.discriminatedUnion('state',[
 z.object({state:z.literal('claimed'),token:z.string().uuid(),turnId:publicTurnId,recovered:recoveredTurn.nullable()}).strict(),
 z.object({state:z.literal('recovered'),recovered:recoveredTurn}).strict(),
 z.object({state:z.literal('cancel_requested'),token:z.string().uuid(),turnId:publicTurnId,stale:z.boolean()}).strict(),
 z.object({state:z.literal('busy')}).strict(),z.object({state:z.literal('not_running')}).strict(),
 z.object({state:z.literal('superseded')}).strict(),
 z.object({state:z.literal('stopped_legacy'),turnId:z.null(),reason:z.literal('stopped_by_user')}).strict(),
]).nullable()
async function turnTransition(sessionId:string,action:'claim'|'reclaim'|'cancel',assistantId:string|null,startedAt:Date|null,
 staleAfterMs:number,expectedToken:string|null|undefined,expectedTurnId:string|null=null,idleOnly=false){
 if(!Number.isSafeInteger(staleAfterMs)||staleAfterMs<1||staleAfterMs>2147483647)throw new Error('Invalid turn lease duration')
 const sql = 'SELECT native_session_turn_transition($1,$2,$3,$4,$5,$6,$7,$8) AS value'
 const raw=(await query<{value:unknown}>(
  idleOnly ? sql + " FROM sessions WHERE id=$1 AND status<>'running'" : sql,
  [sessionId,action,assistantId,startedAt,String(staleAfterMs),expectedToken??null,expectedTurnId,expectedToken!==undefined])).rows[0]?.value
 const result=transition.parse(idleOnly && raw===undefined ? null : raw)
 return result
}
/** One SQL-owned locked claim, including exact original recovered outcome. */
export async function claimTurnLeaseOutcome(sessionId:string,assistantId:string|null=null,startedAt:Date|null=null,
 options?: { idleOnly: true }):Promise<TurnClaim|null>{
 // The WHERE also excludes a legacy running row with no token. The native
 // transition checks the null token after locking to catch a concurrent owner.
 const idleOnly = options?.idleOnly === true
 const result=await turnTransition(sessionId,'claim',assistantId,startedAt,TURN_LEASE_STALE_AFTER_MS,
  idleOnly ? null : undefined,null,idleOnly)
 if(result?.state!=='claimed')return null
 notifySessionChange(sessionId)
 return{token:result.token,turnId:result.turnId,...result.recovered?{recovered:result.recovered}:{}}
}
/** Compatibility for existing callers; the underlying transition is shared. */
export async function claimTurnLease(sessionId:string,assistantId:string|null=null,startedAt:Date|null=null,onReclaimed?:(outcome:RecoveredTurn)=>void):Promise<string|null>{
 const result=await claimTurnLeaseOutcome(sessionId,assistantId,startedAt)
 if(result?.recovered)onReclaimed?.(result.recovered)
 return result?.token??null
}

/**
 * One heartbeat tick. Refreshes the lease AND reports whether a stop was
 * requested, in a single statement — that is how a stop reaches a turn running
 * in another process without a bus round-trip.
 *
 * `held: false` means the lease is no longer ours (reclaimed as stale, or
 * released). The caller must abort: continuing would let an orphan turn write
 * a reply into a session another turn now owns.
 */
export async function touchTurnLease(
  sessionId: string,
  token: string,
): Promise<{ held: boolean; cancelRequested: boolean }> {
  const result = await query<{ cancel_requested_at: Date | null }>(
    `UPDATE sessions
        SET turn_heartbeat_at = now()
      WHERE id = $1 AND turn_lease_token = $2 AND status = 'running'
      RETURNING cancel_requested_at`,
    [sessionId, token],
  )
  const row = result.rows[0]
  if (!row) return { held: false, cancelRequested: false }
  return { held: true, cancelRequested: row.cancel_requested_at !== null }
}

/**
 * Did a DIFFERENT turn claim this session after `token`'s turn? True only when
 * another, non-null lease token is now current. A plain stop releases the
 * lease to NULL (`releaseTurnLease(..., null)`), which is not a successor: the
 * stopped turn still owns what it streamed. Stop-then-retry is.
 */
export async function isTurnLeaseSuperseded(sessionId: string, token: string): Promise<boolean> {
  const result = await query<{ token: string | null }>(
    `SELECT turn_lease_token AS token FROM sessions WHERE id = $1`,
    [sessionId],
  )
  const current = result.rows[0]?.token ?? null
  return current !== null && current !== token
}

/**
 * Ask the turn holding this session's lock to stop. Picked up by the holder's
 * next heartbeat tick (<= `TURN_HEARTBEAT_INTERVAL_MS`) when it runs in another
 * process; the same-process path aborts its `AbortController` directly and does
 * not wait for this. No-op when nothing is running.
 */
/** Capture/cancel before local abort. The private token never enters a DTO. */
export async function captureTurnCancellation(sessionId:string,expectedTurnId?:string|null){
 const result=await turnTransition(sessionId,'cancel',null,null,TURN_LEASE_STALE_AFTER_MS,expectedTurnId===null?null:undefined,
  expectedTurnId===undefined?null:publicTurnId.parse(expectedTurnId))
 if(result?.state==='cancel_requested'||result?.state==='stopped_legacy')notifySessionChange(sessionId)
 return result
}
export async function requestTurnCancel(sessionId:string):Promise<boolean>{
 return(await captureTurnCancellation(sessionId))?.state==='cancel_requested'
}

/** Exact-token release cannot clear a successor; SQL owns resting status. */
export type ReleasedTurn=Readonly<{turnId:string|null;reason:TurnEndReason}>
/** Exact owner release; canonical SQL preserves a recorded Stop over completed. */
export async function releaseTurnOutcome(sessionId:string,reason:TurnEndReason,token:string):Promise<ReleasedTurn|null>{
 if(reason==='publication_recovered'||!token)throw new Error('Invalid requested turn release')
 const released=(await query<{value:unknown;workspaceId:string|null}>(`WITH settled AS MATERIALIZED (
  SELECT native_session_release_turn($1,$2,$3) AS value
 ) SELECT settled.value,CASE WHEN settled.value IS NOT NULL THEN (
  SELECT a.workspace_id FROM sessions s JOIN assistants a ON a.id=s.assistant_id WHERE s.id=$1
 ) END AS "workspaceId" FROM settled`,[sessionId,token,reason])).rows[0]
 const result=z.object({turnId:publicTurnId,reason:endReason}).strict().nullable().parse(released?.value)
 if(result)notifyWorkspaceChange(released?.workspaceId,'session','update',sessionId)
 return result
}
export async function releaseTurnLease(sessionId:string,reason:TurnEndReason,token:string):Promise<boolean>{
 return !!await releaseTurnOutcome(sessionId,reason,token)
}

/**
 * On-demand heal: reclaim this session's lock if, and only if, its lease has
 * gone stale. Returns true when the caller now owns nothing (the lock is free)
 * — the caller re-claims normally afterwards.
 *
 * This is the fastest of the three recovery paths: a user's own next message
 * repairs the session instead of queueing behind a lock nobody holds. The
 * sweeper (<= `TURN_LEASE_STALE_AFTER_MS` + its tick) covers the case where
 * nobody sends anything, and the stop route covers the impatient case.
 *
 * A NULL heartbeat is a pre-migration-424 row: fall back to `last_active_at`
 * so those still recover, accepting that reads refresh it.
 */
export async function reclaimStaleTurnOutcome(sessionId:string,staleAfterMs:number=TURN_LEASE_STALE_AFTER_MS,
 expectedToken?:string|null):Promise<RecoveredTurn|null>{
 const result=await turnTransition(sessionId,'reclaim',null,null,staleAfterMs,expectedToken)
 if(result?.state!=='recovered')return null
 notifySessionChange(sessionId);return result.recovered
}
export async function reclaimStaleTurn(sessionId:string,staleAfterMs:number=TURN_LEASE_STALE_AFTER_MS):Promise<boolean>{
 return !!await reclaimStaleTurnOutcome(sessionId,staleAfterMs)
}

/**
 * Reset every session whose `status='running'` lease has gone stale to
 * `status='timeout'`. Returns the rows that were touched so callers can emit
 * per-session telemetry / bus events.
 *
 * Staleness is the LEASE (`turn_heartbeat_at`), never `last_active_at` — see
 * the block comment above and `findSessionById`. `COALESCE` keeps
 * pre-migration-424 rows sweepable.
 *
 * See `packages/api/src/scheduling/stuck-session-sweeper.ts` and
 * `docs/architecture/context-engine/session-messages.md` →
 * "Turn lease and recovery".
 */
export async function sweepStuckSessions(staleAfterMs:number):Promise<Array<{
 id:string;mode:string|null;userId:string;visibility:string;channelType:string;anchorKind:string;turnId:string|null;reason:RecoveredTurn['reason']
}>>{
 const candidates=await query<{id:string;token:string|null;mode:string|null;userId:string;visibility:string;channelType:string;anchorKind:string}>(
  `SELECT id,turn_lease_token AS token,mode,user_id AS "userId",visibility,channel_type AS "channelType",anchor_kind AS "anchorKind"
   FROM sessions WHERE status='running' AND coalesce(turn_heartbeat_at,last_active_at)<clock_timestamp()-($1||' milliseconds')::interval
   ORDER BY workspace_id,id LIMIT 100`,[String(staleAfterMs)])
 const recovered=[]
 for(const row of candidates.rows){
  const outcome=await reclaimStaleTurnOutcome(row.id,staleAfterMs,row.token)
  if(outcome){const {token:_privateToken,...publicRow}=row;recovered.push({...publicRow,...outcome})}
 }
 return recovered
}

/** Exact admitted compact-summary payload; its trusted binding is process-private. */
export type SessionCompactSummary = { id: string; summary: string; boundarySequence: number }

function compactAuthorityChanged(): never {
  throw Object.assign(new DerivedScopeError('scope_source_changed'), { reason: 'authority_changed' as const, retrySafe: false })
}
function compactRecord(row: SessionContextRevision): SessionCompactSummary {
  const { summary, boundarySequence } = row.content
  if (typeof summary !== 'string' || typeof boundarySequence !== 'number'
    || !Number.isSafeInteger(boundarySequence) || boundarySequence < 0) compactAuthorityChanged()
  return bindScopeSources({ id: row.id, summary, boundarySequence }, boundScopeSources(row))
}

/** No scalar fallback, and no source access derived from a session DTO. */
export async function readCompactSummary(sessionId: string, authority?: SessionContextAuthority): Promise<SessionCompactSummary | null> {
  if (!authority) return null
  if (authority.execution.lifecycle.sessionId !== sessionId) compactAuthorityChanged()
  try {
    const rows = await readSessionContextRevisions(sessionId, 'compact_summary', authority)
    if (rows.length > 1) compactAuthorityChanged()
    if (rows.length === 1) {
      const record = compactRecord(rows[0])
      authority.accumulator.note({ sources: boundScopeSources(record) })
      return record
    }
    // Content-free presence metadata distinguishes a never-compacted session
    // from held current/historical content. It grants no payload access.
    await authority.execution.security.authority.assertCurrent()
    const marker = (await query<{ present: boolean; cursor: number | null }>(`SELECT
      (compact_scope_revision_id IS NOT NULL OR compact_summary IS NOT NULL) AS present,
      compact_boundary_sequence AS cursor FROM sessions WHERE id=$1`, [sessionId])).rows[0]
    await authority.execution.security.authority.assertCurrent()
    if (!marker || marker.present || marker.cursor !== null) compactAuthorityChanged()
    return null
  } catch (error) {
    if (error instanceof DerivedScopeError) throw Object.assign(error, { reason: 'authority_changed' as const, retrySafe: false })
    throw error
  }
}

/** Pointer, cursor, immutable payload and complete source receipt commit together. */
export async function setCompactSummaryAndBoundary(
  sessionId: string, summary: string, newCursor: number, expectedCurrentCursor: number | null,
  context?: { authority: SessionContextAuthority; derivation: DerivedWriteEvidence },
): Promise<SessionCompactSummary | null> {
  const row = await writeSessionContextRevision({ sessionId, kind: 'compact_summary',
    content: { summary, boundarySequence: newCursor }, expectedCursor: expectedCurrentCursor,
    authority: context?.authority, derivation: context?.derivation })
  return row ? compactRecord(row) : null
}

/**
 * Auto-update a session title (from the LLM auto-titler). Skips sessions
 * that have been manually renamed by the user so we never overwrite their
 * choice.
 *
 * Returns true if the title was actually written.
 */
export async function updateSessionTitle(sessionId: string, title: string): Promise<boolean> {
  const result = await query(
    `UPDATE sessions
     SET title = $1
     WHERE id = $2 AND title_manually_set = false`,
    [title, sessionId],
  )
  return (result.rowCount ?? 0) > 0
}

/**
 * Manually rename a session. Sets the title_manually_set flag so the
 * auto-titler stops touching it.
 */
export async function renameSession(sessionId: string, title: string): Promise<void> {
  await query(
    `UPDATE sessions SET title = $1, title_manually_set = true WHERE id = $2`,
    [title, sessionId],
  )
}

/**
 * Repoint a workspace room at another assistant — its DEFAULT voice from the
 * next turn on (`PATCH /api/sessions/:id/assistant`).
 *
 * Only `assistant_id` moves. `effective_clearance` is deliberately NOT
 * recomputed: it is the room's read floor, fixed at creation, and the route
 * only admits an assistant that already satisfies it
 * (`mayAssistantAnswerInRoom`). Lowering it would retroactively widen the
 * audience of a transcript written under a higher bar; raising it would evict
 * members from a room they have already read. Neither is wanted, and neither
 * is needed — see docs/architecture/features/chat-app.md → "Choosing an
 * assistant".
 *
 * Recheck candidate eligibility and current room scope in the transaction that
 * writes the binding. Serialize competing writes and evaluate audience grants
 * against one snapshot. The ordinary application role has SELECT-only access
 * to workspace rooms. Use the same trusted metadata writer as room creation,
 * with the caller's read authority and responder eligibility checked explicitly.
 */
export async function rebindSessionAssistant(sessionId: string, assistantId: string, actorUserId: string): Promise<boolean> {
  const client = await getPool().connect()
  try {
    await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE')
    await applyRLSGucs(client, actorUserId)
    const session = (await client.query<Session>(`SELECT ${SESSION_CREATE_PROJECTION}
      FROM sessions WHERE id=$1 FOR UPDATE`, [sessionId])).rows[0]
    if (!session || !policyFor(session).post) { await client.query('ROLLBACK'); return false }
    const workspaceId = session.workspaceId ?? (await client.query<{workspace_id:string|null}>(
      'SELECT workspace_id FROM assistants WHERE id=$1', [session.assistantId],
    )).rows[0]?.workspace_id
    if (!workspaceId) { await client.query('ROLLBACK'); return false }
    const allowed = conversationReadersActive()
      ? (await client.query("SELECT 1 FROM public.read_conversation_member_tiers(ARRAY[$1::uuid],false) WHERE tier='full'", [sessionId])).rowCount
      : !(await gateLegacySessionRead(actorUserId, session, (sql, values) => client.query(sql, values)))
    const candidates = allowed && await listSessionChatAssistants(actorUserId, workspaceId, session,
      session.effectiveClearance, [assistantId], false, client)
    if (!candidates || !candidates.length) { await client.query('ROLLBACK'); return false }
    await client.query('UPDATE sessions SET assistant_id=$1 WHERE id=$2', [assistantId, sessionId])
    await client.query('COMMIT')
    return true
  } catch (error) {
    await client.query('ROLLBACK')
    if ((error as {code?:string}).code === '40001') return false
    throw error
  } finally { client.release() }
}

/**
 * Count user+assistant turns in a session (for auto-titling triggers).
 */
export async function countSessionTurns(sessionId: string): Promise<number> {
  const result = await query<{ count: string }>(
    `SELECT COUNT(*) as count FROM session_messages WHERE session_id = $1 AND session_recording_read_allowed(session_id) AND role IN ('user', 'assistant')`,
    [sessionId],
  )
  return parseInt(result.rows[0]?.count ?? '0')
}

/**
 * How many humans take part in each session, as the caller would see it:
 * the starter (`user_id`), every human who has posted (`sender_user_id`),
 * and the caller, who is about to take part by sending. One batched read for
 * the room rail and one session for the chat route's address gate.
 *
 * The count decides addressing (`SessionTurnFacts.humanCount`, chat-parity
 * D2): with one human every message runs a turn, and the gate turns
 * mention-based the moment a second human posts. There is no participants
 * table; posting is what joins a room. Personal sessions store no sender, so
 * they always count one. Spec: docs/architecture/features/chat-app.md ->
 * "Addressing follows the humans".
 */
export async function countSessionHumans(
  sessionIds: readonly string[],
  callerUserId: string,
): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  if (sessionIds.length === 0) return out
  const result = await query<{ sessionId: string; count: number }>(
    `SELECT h.session_id AS "sessionId", COUNT(DISTINCT h.user_id)::int AS count
       FROM (
         SELECT s.id AS session_id, s.user_id FROM sessions s WHERE s.id = ANY($1::uuid[]) AND session_recording_read_allowed(s.id)
         UNION
         SELECT m.session_id, m.sender_user_id FROM session_messages m
          WHERE m.session_id = ANY($1::uuid[]) AND session_recording_read_allowed(m.session_id) AND m.role = 'user' AND m.sender_user_id IS NOT NULL
         UNION
         SELECT s.id, $2::uuid FROM sessions s WHERE s.id = ANY($1::uuid[]) AND session_recording_read_allowed(s.id)
       ) h
      GROUP BY h.session_id`,
    [sessionIds, callerUserId],
  )
  for (const row of result.rows) out.set(row.sessionId, Number(row.count))
  return out
}

/**
 * Get messages for a session, ordered by sequence number.
 *
 * `fromSequence` is inclusive (returns rows with sequence_num >= N) and is
 * the cursor used by the compaction path to skip already-compacted history.
 * `afterSequence` is exclusive (sequence_num > N) and predates the cursor.
 * Prefer `fromSequence` for new code.
 */
export async function getSessionMessages(
  sessionId: string,
  opts?: {
    limit?: number
    afterSequence?: number
    fromSequence?: number | null
    /** Inclusive last row for a fixed history window before the current input. */
    throughSequence?: number
    /** Fixed prior dialogue window and optional exact Telegram reply address. */
    telegramTextWindow?: TelegramTextWindow & { firstSequence: number }
    /**
     * Withhold rows whose scope is held for review. This read runs on the
     * owner pool, which bypasses the RLS policy that withholds them
     * everywhere else, so every caller that turns history into MODEL context
     * must pass it: a held row carries no bound source, so its labels would
     * never reach the turn's writes or delivery check.
     */
    excludeHeld?: boolean
    /** A public turn uses its addressed record, under the original live credential. */
    publicConversation?: PublicTurnConversationBinding
  },
  /** Host-owned current app transaction; its source receipts never travel on the wire. */
  admittedClient?: pg.PoolClient,
): Promise<SessionMessage[]> {
  const conditions = ['session_id = $1', 'session_recording_read_allowed(session_id)']
  const values: unknown[] = [sessionId]
  let cte = ''
  let quoteColumn = ''
  let paramIdx = 2
  if (opts?.excludeHeld) conditions.push('scope_held IS NOT TRUE')
  if (admittedClient) {
    const role = (await admittedClient.query<{ bypass: boolean }>(`SELECT r.rolsuper OR r.rolbypassrls OR pg_has_role(r.oid,c.relowner,'USAGE') AS bypass
      FROM pg_roles r JOIN pg_class c ON c.oid='session_messages'::regclass WHERE r.rolname=current_user`)).rows[0]
    if (role?.bypass !== false) throw new DerivedScopeError('scope_source_changed')
    // These facades authenticate the actual SQL actor. Evaluate them before
    // protected text selection/ranking; an expired/missing receipt never allows.
    conditions.push(`scope_held=false
      AND NOT EXISTS(SELECT 1 FROM read_admitted_application_field_dependencies(workspace_id,ARRAY['session_message'],ARRAY[id],ARRAY[scope_version::text]) d
        WHERE d.source IS NULL OR d.source->>'version' IS DISTINCT FROM d.node_version)
      AND NOT EXISTS(SELECT 1 FROM read_admitted_external_source_dependencies(workspace_id,ARRAY['session_message'],ARRAY[id],ARRAY[scope_version::text]) d
        WHERE d.source IS NULL OR d.source->>'version' IS DISTINCT FROM d.node_version
          OR external_source_snapshot(workspace_id,(d.source->>'resourceId')::uuid)->>'held' IS DISTINCT FROM 'false')`)
  } else {
    // The owner pool has no actor or live external/field proof. Its historical
    // native read cannot turn independent observations into ordinary text.
    conditions.push(`(workspace_id IS NULL OR (
      NOT EXISTS(SELECT 1 FROM read_application_field_dependencies(workspace_id,ARRAY['session_message'],ARRAY[id],ARRAY[scope_version::text]))
      AND NOT EXISTS(SELECT 1 FROM read_external_source_dependencies(workspace_id,ARRAY['session_message'],ARRAY[id],ARRAY[scope_version::text]))))`)
  }

  if (opts?.afterSequence !== undefined) {
    conditions.push(`sequence_num > $${paramIdx}`)
    values.push(opts.afterSequence)
    paramIdx++
  }

  if (opts?.fromSequence !== undefined && opts.fromSequence !== null) {
    conditions.push(`sequence_num >= $${paramIdx}`)
    values.push(opts.fromSequence)
    paramIdx++
  }
  if (opts?.telegramTextWindow) {
    const {beforeSequence, firstSequence, quoteId, includeUnaddressedDialogue} = opts.telegramTextWindow
    const through = `$${paramIdx}`
    const first = `$${paramIdx+1}`
    const quote = `$${paramIdx+2}`
    const includeUnaddressed = `$${paramIdx+3}`
    cte = `WITH telegram_quote AS MATERIALIZED (${exactTelegramQuoteSql('$1',quote,through)}),
      telegram_dialogue AS MATERIALIZED (
        SELECT id FROM public.session_messages WHERE session_id=$1 AND sequence_num BETWEEN ${first} AND ${through}
        UNION ALL SELECT id FROM telegram_quote WHERE sequence_num<${first}
      )`
    quoteColumn = ', id=(SELECT id FROM telegram_quote) AS "exactTelegramQuote"'
    conditions.push(`id IN (SELECT id FROM telegram_dialogue)
      AND role IN ('user','assistant') AND (channel_message_id IS NOT NULL OR ${includeUnaddressed}::boolean)
      AND octet_length(content::text)<=16384
      AND NOT scope_review_state_held('session_message',id)
      AND NOT jsonb_path_exists(content,'$[*] ? (@.type == "tool_use" || @.type == "tool_result" || @.type == "host_observation")')`)
    values.push(beforeSequence-1, firstSequence, quoteId ?? null, includeUnaddressedDialogue === true)
    paramIdx += 4
  }

  let through = 'NULL'
  if (opts?.throughSequence !== undefined) {
    through = `$${paramIdx++}`
    values.push(opts.throughSequence)
    conditions.push(`sequence_num <= ${through}`)
  }
  const limitClause = opts?.limit ? `LIMIT $${paramIdx}` : ''
  if (opts?.limit) values.push(opts.limit)
  let relation = 'session_messages'
  if (opts?.publicConversation) {
    const binding = opts.publicConversation
    if (admittedClient || cte || binding.sessionId !== sessionId) throw new DerivedScopeError('scope_source_changed')
    const credentials = publicConversationBindingValues(binding, binding.version)
    const markers = credentials.map((_, index) => `$${values.length + index + 1}`)
    values.push(...credentials)
    relation = 'public_record_history'
    cte = `WITH public_record_history AS MATERIALIZED (
      SELECT message.* FROM public.public_conversation_session_current(${markers.join(',')}) envelope
      CROSS JOIN LATERAL public.conversation_record_rows(envelope,$${values.length + 1},${through},false,envelope.starter_user_id,false) message
    )`
    values.push(Math.max(0, opts.fromSequence == null ? 0 : opts.fromSequence - 1, opts.afterSequence ?? 0))
  }

  const execute = admittedClient ? <T extends pg.QueryResultRow>(sql: string, params: unknown[]) => admittedClient.query<T>(sql, params) : query
  const result = await execute<ScopedSessionMessageRow & {exactTelegramQuote?: boolean}>(
    `${cte} SELECT id, session_id as "sessionId", role, content,
            sequence_num as "sequenceNum", created_at as "createdAt",
            reply_to_text as "replyToText",
            topic_label as "topicLabel",
            topic_confidence as "topicConfidence",
            channel_message_id as "channelMessageId",
            sender_user_id as "senderUserId",
            sender_assistant_id as "senderAssistantId",
            published_sender_name AS "publishedSenderName",
            attachments,
            workspace_id as "scopeWorkspaceId",
            user_id as "scopeUserId",
            assistant_id as "scopeAssistantId",
            sensitivity as "scopeSensitivity",
            compartments as "scopeCompartments",
            project_ids as "scopeProjectIds",
            scope_version::text as "scopeVersion",
            scope_held as "scopeHeld"${quoteColumn}
     FROM ${relation} WHERE ${conditions.join(' AND ')}
     ORDER BY sequence_num ASC ${limitClause}`,
    values,
  )

  return result.rows.map(({exactTelegramQuote,...row}) => {
    const message = bindStoredMessageScope(row)
    if (exactTelegramQuote) exactTelegramHistoryQuotes.add(message)
    return message
  })
}

/** Recent canonical transcript window for background procedural review. */
export async function getRecentSessionMessages(
  sessionId: string,
  limit: number,
): Promise<SessionMessage[]> {
  const result = await query<ScopedSessionMessageRow>(
    `SELECT * FROM (
       SELECT id,session_id AS "sessionId",role,content,sequence_num AS "sequenceNum",
              created_at AS "createdAt",reply_to_text AS "replyToText",
              topic_label AS "topicLabel",topic_confidence AS "topicConfidence",
              channel_message_id AS "channelMessageId",sender_user_id AS "senderUserId",
              sender_assistant_id AS "senderAssistantId", published_sender_name AS "publishedSenderName",attachments,
              workspace_id AS "scopeWorkspaceId",user_id AS "scopeUserId",
              assistant_id AS "scopeAssistantId",sensitivity AS "scopeSensitivity",
              compartments AS "scopeCompartments",project_ids AS "scopeProjectIds",
              scope_version::text AS "scopeVersion",scope_held AS "scopeHeld"
         FROM session_messages WHERE session_id=$1 AND session_recording_read_allowed(session_id)
         ORDER BY sequence_num DESC LIMIT $2
     ) recent ORDER BY "sequenceNum" ASC`,
    [sessionId, limit],
  )
  return result.rows.map(bindStoredMessageScope)
}

/** One stored message, by id. */
export async function getSessionMessageById(
  messageId: string,
): Promise<SessionMessage | null> {
  const result = await query<SessionMessage>(
    `SELECT id, session_id as "sessionId", role, content,
            sequence_num as "sequenceNum", created_at as "createdAt",
            reply_to_text as "replyToText",
            topic_label as "topicLabel",
            topic_confidence as "topicConfidence",
            channel_message_id as "channelMessageId",
            sender_user_id as "senderUserId",
            sender_assistant_id as "senderAssistantId",
            published_sender_name AS "publishedSenderName",
            attachments
     FROM session_messages WHERE id = $1 AND session_recording_read_allowed(session_id)`,
    [messageId],
  )
  return result.rows[0] ?? null
}

/**
 * Rewrite the text of one stored message, in place.
 *
 * Deliberately narrow: it replaces `content` wholesale with a single text
 * block, which is the exact shape a room post is written in. The caller
 * authorizes the edit AND verifies the row is that shape — an assistant turn's
 * `tool_use` chain or a message carrying attachments must never be flattened
 * into a text block by an edit.
 */
export async function updateSessionMessageText(params: {
  messageId: string
  sessionId: string
  text: string
}): Promise<SessionMessage | null> {
  const result = await query<SessionMessage>(
    `UPDATE session_messages
        SET content = $3
      WHERE id = $1 AND session_id = $2
     RETURNING id, session_id as "sessionId", role, content,
               sequence_num as "sequenceNum", created_at as "createdAt",
               reply_to_text as "replyToText",
               topic_label as "topicLabel",
               topic_confidence as "topicConfidence",
               channel_message_id as "channelMessageId",
               sender_user_id as "senderUserId",
               sender_assistant_id as "senderAssistantId",
            published_sender_name AS "publishedSenderName",
               attachments`,
    [params.messageId, params.sessionId, JSON.stringify([{ type: 'text', text: params.text }])],
  )
  if(result.rows[0])notifySessionChange(params.sessionId)
  return result.rows[0] ?? null
}

/**
 * Map DB session messages to LLM Message format, prepending a compact
 * timestamp to user messages so the model always knows when each message
 * was sent. Uses the DB's `created_at` (actual arrival time), not the
 * current time. Only modifies the in-memory representation — stored
 * content stays clean for UI display.
 *
 * Format: `[Wed, Apr 15, 12:33 PM HKT] ` — compact, includes day-of-week.
 *
 * **Speaker attribution.** In a multi-participant session (a workspace-shared
 * chat, a feed draft, a doc comment thread) "the user" is several people, and
 * a reply that cannot tell them apart is wrong in a way the transcript cannot
 * show. Pass `senderNames` (a `sender_user_id` → display-name map) and each
 * human turn is labelled `[stamp] Alice: …`. This is the SAME seam as the
 * timestamp, and for the same reason: the label is assembly-time only, so
 * `session_messages.content` stays clean and turning the feature off does not
 * leave name prefixes baked into history. Omit the map (every personal
 * session) and nothing changes.
 */
export function toStampedMessages(
  dbMessages: SessionMessage[],
  timezone: string,
  senderNames?: ReadonlyMap<string, string>,
  /**
   * Multi-assistant rooms (T9): label FOREIGN assistant turns. When a room
   * turn runs as assistant X, any assistant row answered by a different
   * assistant gets a `[Name]:` prefix at assembly — the model must never
   * mistake another assistant's words for its own. Same seam and reason as
   * the human stamp: assembly-time only, stored content stays clean. Rows
   * with a NULL `sender_assistant_id` (legacy, single-voice sessions) are
   * left untouched.
   */
  assistantVoices?: {
    names: ReadonlyMap<string, string>
    currentAssistantId: string
  },
): Array<{ role: 'user' | 'assistant' | 'system'; content: unknown }> {
  let formatter: Intl.DateTimeFormat | undefined
  return dbMessages.map((m) => {
    const observation = Array.isArray(m.content) && m.content.some(block => block?.type === 'host_observation') ? hostObservationReplay(m.content, {recordedAt:m.createdAt.toISOString(),timeZone:timezone||'UTC',
      assistant:m.senderAssistantId && assistantVoices
        ? assistantVoices.names.get(m.senderAssistantId) ?? (m.senderAssistantId===assistantVoices.currentAssistantId?'current assistant':'another assistant')
        : 'unspecified assistant'}) : null
    if (observation) {
      if (m.role !== 'assistant') throw new Error('Host observations require an assistant-owned transcript row')
      return observation
    }
    const base = {
      role: m.role as 'user' | 'assistant' | 'system',
      content: m.content,
    }
    if (
      m.role === 'assistant' &&
      assistantVoices &&
      m.senderAssistantId &&
      m.senderAssistantId !== assistantVoices.currentAssistantId &&
      Array.isArray(m.content)
    ) {
      const name = assistantVoices.names.get(m.senderAssistantId)
      if (name) {
        const content = m.content as Array<{ type?: string; text?: string }>
        for (let i = 0; i < content.length; i++) {
          const block = content[i]
          if (block.type === 'text' && typeof block.text === 'string') {
            return {
              ...base,
              content: [
                ...content.slice(0, i),
                { ...block, text: `[${name}]: ${block.text}` },
                ...content.slice(i + 1),
              ],
            }
          }
        }
      }
      return base
    }
    if (m.role !== 'user' || !Array.isArray(m.content)) return base

    const time = m.createdAt.getTime()
    const stamp = Number.isNaN(time) ? 'Invalid Date' : (formatter ??= new Intl.DateTimeFormat('en-US', {
      timeZone: timezone || 'UTC',
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
      timeZoneName: 'short',
    })).format(time)
    const speaker =
      m.senderUserId && senderNames?.get(m.senderUserId)
        ? ` ${senderNames.get(m.senderUserId)}:`
        : ''
    const prefix = `[${stamp}]${speaker}`

    // Find the first text block and prepend the timestamp
    const content = m.content as Array<{ type?: string; text?: string }>
    for (let i = 0; i < content.length; i++) {
      const block = content[i]
      if (block.type === 'text' && typeof block.text === 'string') {
        return {
          ...base,
          content: [
            ...content.slice(0, i),
            { ...block, text: `${prefix} ${block.text}` },
            ...content.slice(i + 1),
          ],
        }
      }
    }
    // No text block — prepend one with just the timestamp
    return {
      ...base,
      content: [{ type: 'text', text: prefix }, ...content],
    }
  }).map((message, index) => inheritScopeSources(message, dbMessages[index]))
}

/**
 * Coalescing cap (multiplayer chat T12): a merge group keeps its most recent
 * N user rows; older rows collapse into one "earlier messages omitted" line.
 * Normal compaction owns long-session history — this only bounds one
 * assembled turn.
 */
export const COALESCE_MAX_MERGED_ROWS = 100

/**
 * Merge CONSECUTIVE plain user messages into one user turn (multiplayer chat
 * T4). The provider wire contract is strict `(user, assistant)` alternation,
 * and a room accumulates one user ROW per post (T2) — so at assembly time
 * every run of adjacent user messages must collapse into a single user turn
 * whose content carries each post as its own (already stamped + attributed)
 * text block. Lives beside `toStampedMessages` because it is the same seam:
 * assembly-time only, stored rows stay untouched.
 *
 * Scope rules:
 *  - Only PLAIN user messages merge (string or block content with no
 *    `tool_result`). A tool_result-bearing user row is a pairing carrier
 *    (query-loop tool-pairing invariant) and both breaks the group and stays
 *    untouched.
 *  - Applies to ANY consecutive-user-row history, not just rooms — an aborted
 *    or errored turn can leave consecutive user rows in a personal session
 *    too (the pre-existing edge this also fixes).
 *  - A group longer than `maxMerged` keeps its most recent `maxMerged` rows
 *    and prepends one omission note (T12; `omittedNote` carries the copy so
 *    this stays i18n-free at the db layer).
 */
export function coalesceConsecutiveUserMessages<
  M extends { role: string; content: unknown },
>(
  messages: M[],
  opts?: { maxMerged?: number; omittedNote?: string },
): M[] {
  const maxMerged = opts?.maxMerged ?? COALESCE_MAX_MERGED_ROWS
  const omittedNote = opts?.omittedNote ?? '[Earlier messages omitted]'

  const isPlainUser = (m: M): boolean => {
    if (m.role !== 'user') return false
    if (typeof m.content === 'string') return true
    if (!Array.isArray(m.content)) return false
    return !m.content.some(
      (b: { type?: string }) => b?.type === 'tool_result',
    )
  }
  const toBlocks = (content: unknown): Array<Record<string, unknown>> =>
    typeof content === 'string'
      ? [{ type: 'text', text: content }]
      : (content as Array<Record<string, unknown>>)

  const out: M[] = []
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (!isPlainUser(m)) {
      out.push(m)
      continue
    }
    // Collect the full run of adjacent plain user messages.
    let j = i
    while (j + 1 < messages.length && isPlainUser(messages[j + 1])) j++
    if (j === i) {
      out.push(m)
      continue
    }
    let group = messages.slice(i, j + 1)
    let omitted = 0
    if (group.length > maxMerged) {
      omitted = group.length - maxMerged
      group = group.slice(omitted)
    }
    const blocks = group.flatMap((g) => toBlocks(g.content))
    out.push(bindScopeSources({
      ...m,
      content: [
        ...(omitted > 0 ? [{ type: 'text', text: omittedNote }] : []),
        ...blocks,
      ],
    }, group.flatMap((message) => boundScopeSources(message))))
    i = j
  }
  return out
}

/**
 * Append a message to a session. Auto-increments sequence_num.
 *
 * Optional fields:
 * - replyToText:       snapshot text of the message being replied to, if any
 * - topicLabel:        normalized topic label from the classifier
 * - topicConfidence:   0..1 classifier confidence
 * - channelMessageId:  channel-native ID of this message (Telegram, Slack, Feishu/Lark, WhatsApp)
 * - senderUserId:      per-message author. Set for `mode='draft'` sessions so
 *                      team-shared UIs can render per-turn attribution.
 */
export async function addSessionMessage(params: {
  sessionId: string
  role: string
  content: unknown
  replyToText?: string | null
  topicLabel?: string | null
  topicConfidence?: number | null
  channelMessageId?: string | null
  senderUserId?: string | null
  /** The answering assistant (assistant rows in multi-assistant rooms — T9). */
  senderAssistantId?: string | null
  publishedSenderName?: string | null
  /** Outbound file attachments (assistant rows only — `sendFile`, migration 273). */
  attachments?: SessionMessageAttachment[]
  /** Canonical input envelope. Required for new workspace input rows. */
  scope?: ResourceScope
  /** Complete trusted inputs for model/tool-derived rows. */
  derivation?: DerivedWriteEvidence
  /** Host-bound transcript audience for mixed visibility inputs; never substitutes for ancestry. */
  derivationTarget?: ResourceScope
  /** Actual canonical native invocation for field-aware transcript publication. */
  authority?: SessionContextAuthority
}, client?: Pick<pg.ClientBase, 'query'>): Promise<SessionMessage> {
  if (params.scope && params.derivation || params.derivationTarget && (!params.derivation || params.scope)) {
    throw new Error('session_message_scope_conflict')
  }
  if(Array.isArray(params.content)&&params.content.some(block=>block?.type==='host_observation'))throw new Error('Host observations require the native executor batch publisher')
  if(params.authority&&params.derivation)return publishNativeSessionMessage({...params,derivation:params.derivation,authority:params.authority},client)
  const sql =
    `INSERT INTO session_messages
       (session_id, role, content, sequence_num,
        reply_to_text, topic_label, topic_confidence, channel_message_id, sender_user_id, sender_assistant_id, attachments, published_sender_name,
        workspace_id, user_id, assistant_id, sensitivity, compartments, project_ids, scope_version, scope_held)
     VALUES ($1, $2, $3,
       COALESCE((SELECT MAX(sequence_num) FROM session_messages WHERE session_id = $1), 0) + 1,
       $4, $5, $6, $7, $8, $9, $10, $19,
       $11, $12, $13, $14, $15, $16, $17, $18
     )
     RETURNING id, session_id as "sessionId", role, content,
               sequence_num as "sequenceNum", created_at as "createdAt",
               reply_to_text as "replyToText",
               topic_label as "topicLabel",
               topic_confidence as "topicConfidence",
               channel_message_id as "channelMessageId",
               sender_user_id as "senderUserId",
               sender_assistant_id as "senderAssistantId",
            published_sender_name AS "publishedSenderName",
               attachments`

  const write = async (db: Pick<pg.ClientBase, 'query'>): Promise<SessionMessage> => {
    let derivation = params.derivation ? structuredClone(params.derivation) : undefined
    let scope = params.scope
    if (derivation) {
      // Validate/detach the original input before any asynchronous metadata read.
      const originalFloor = params.derivationTarget
        ? deriveWriteScope(derivation, params.derivationTarget, params.derivationTarget.userId)
        : deriveResourceScope(derivation)
      const ancestors = await transcriptAncestorSources(db, originalFloor.workspaceId, derivation.sources)
      derivation = { ...derivation, sources: [...derivation.sources, ...ancestors] }
      // A transcript row records what was SAID, not a derived fact. A source
      // the turn itself edited or removed (list then close a task, forget a
      // memory) must not block saving a reply the user already received
      // (decision D1): lineage keeps only still-current sources, while the row
      // carries the labels of every source it was derived from, raised to the
      // current labels of any that changed. Independent field/query/external
      // obligations were expanded above and cannot disappear with that native
      // row. Held sources and changed causal inputs still refuse.
      const certified = params.derivationTarget
        ? deriveWriteScope(derivation, params.derivationTarget, params.derivationTarget.userId)
        : deriveResourceScope(derivation)
      const states = await readCurrentScopeSources(db, certified.workspaceId, derivation.sources)
      if (states.some((state) => state.state === 'held' || state.state === 'unverifiable' || state.state === 'stale_input')) {
        throw new DerivedScopeError('scope_source_changed')
      }
      const labels = { ...certified }
      for (const state of states) {
        if (state.state !== 'changed') continue
        labels.sensitivity = maxSensitivity(labels.sensitivity, state.current.sensitivity)
        labels.compartments = [...new Set([...labels.compartments, ...state.current.compartments])].sort()
        labels.projectIds = [...new Set([...labels.projectIds, ...state.current.projectIds])].sort()
      }
      scope = labels
      const current = states.filter((state) => state.state === 'current').map((state) => state.source)
      derivation = current.length ? { ...derivation, sources: current } : undefined
      if (derivation) {
        if (params.derivationTarget) await validateDerivedWriteInputs(db, derivation)
        else await validateDerivedMemoryInputs(db, derivation)
      }
    }
    const values = [
      params.sessionId,
      params.role,
      JSON.stringify(params.content),
      params.replyToText ?? null,
      params.topicLabel ?? null,
      params.topicConfidence ?? null,
      params.channelMessageId ?? null,
      params.senderUserId ?? null,
      params.senderAssistantId ?? null,
      JSON.stringify(params.attachments ?? []),
      scope?.workspaceId ?? null,
      scope?.userId ?? null,
      scope?.assistantId ?? null,
      scope?.sensitivity ?? null,
      scope?.compartments ?? null,
      scope?.projectIds ?? null,
      scope ? 1 : null,
      scope ? false : null,
      params.publishedSenderName ?? null,
    ]
    const result = await db.query<SessionMessage>(sql, values)
    const stored = result.rows[0]
    if (!scope) return stored
    const source: ScopeSource = {
      ...scope,
      resourceKind: 'session_message',
      resourceId: stored.id,
      version: '1',
    }
    if (derivation) {
      await recordDerivedResource(db, derivation, source, params.derivationTarget?.userId)
    }
    return bindScopeSource(stored, source)
  }

  if (client) return write(client)
  // An authored input is a single INSERT, including the scope and sequence
  // triggers. Its implicit transaction commits before returning the saved row.
  // A caller-owned transaction or derived output can also write ancestry.
  if (!params.derivation && (!params.scope || params.role === 'user')) {
    // The wrapper supports the text/values overload used by this statement.
    return write({ query } as unknown as Pick<pg.ClientBase, 'query'>)
  }
  const tx = await getPool().connect()
  try {
    await tx.query('BEGIN')
    const stored = await write(tx)
    await tx.query('COMMIT')
    return stored
  } catch (error) {
    await tx.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    tx.release()
  }
}

/** Trusted source lookup for a persisted workspace message. */
export async function readSessionMessageScopeSource(
  workspaceId: string | null | undefined,
  messageId: string,
  client?: Pick<pg.ClientBase, 'query'>,
  authoredInput?: {sessionId: string; sequenceNum: number},
): Promise<ScopeSource | null> {
  if (!workspaceId) return null
  const db = client ?? { query }
  const result = await db.query<{ source: ScopeSource | null }>(
    authoredInput
      ? `SELECT read_scope_source($1,'session_message',$2) AS source
           FROM session_messages WHERE id=$2 AND session_id=$3 AND sequence_num=$4 AND role='user'
             AND (workspace_id=$1 OR workspace_id IS NULL)`
      : `SELECT read_scope_source($1,'session_message',$2) AS source`,
    authoredInput ? [workspaceId, messageId, authoredInput.sessionId, authoredInput.sequenceNum] : [workspaceId, messageId],
  )
  const source = result.rows[0]?.source as (ScopeSource & { held?: boolean }) | null | undefined
  if (!source || source.held === true) return null
  // Lifecycle flags belong to the snapshot check, never the retained descriptor.
  // Native publication compares this exact canonical tuple with current evidence.
  const {
    workspaceId: sourceWorkspace, userId, assistantId, sensitivity,
    compartments, projectIds, resourceKind, resourceId, version,
  } = source
  return {
    workspaceId: sourceWorkspace, userId, assistantId, sensitivity,
    compartments, projectIds, resourceKind, resourceId, version,
  }
}

/**
 * Fetch distinct non-null topic labels for a session, newest first.
 * Used by the topic classifier to detect `resume` (returning to a topic
 * discussed earlier in the session but not in the previous turn).
 */
export async function getSessionTopicLabels(sessionId: string, limit = 20): Promise<string[]> {
  const result = await query<{ topicLabel: string }>(
    `SELECT DISTINCT ON (topic_label) topic_label as "topicLabel"
     FROM session_messages
     WHERE session_id = $1 AND session_recording_read_allowed(session_id) AND topic_label IS NOT NULL
     ORDER BY topic_label, sequence_num DESC
     LIMIT $2`,
    [sessionId, limit],
  )
  return result.rows.map((r) => r.topicLabel)
}

/**
 * Locate a session message by the channel-native triple
 * (channel_type, provider channel_id, channel_message_id). Used by the
 * Slack `reaction_added` and Telegram `message_reaction` handlers to
 * route an emoji reaction back to the assistant turn it referred to.
 * Slack's reaction payload omits the parent thread timestamp, so its base
 * channel id also matches thread-qualified session ids under that channel.
 *
 * Returns the session_message row + session row (for the workspace
 * scope the feedback writer needs). Returns `null` if no row matches
 * — common when the reacted-to message predates the channel-id
 * round-trip plumbing, or when the reactor reacts to a non-bot
 * message.
 *
 * Performance note: this lookup is NOT indexed on
 * `channel_message_id` alone today — the existing partial index is
 * `(session_id, channel_message_id)`. For v1 reaction throughput
 * (occasional events, not per-turn) a sequential scan is acceptable;
 * if reaction volume grows, add an index on
 * `(channel_message_id) WHERE channel_message_id IS NOT NULL`.
 */
export async function findSessionMessageByChannelTriple(
  channelType: string,
  channelId: string,
  channelMessageId: string,
): Promise<{
  messageId: string
  sessionId: string
  assistantId: string
  workspaceId: string | null
} | null> {
  const result = await query<{
    messageId: string
    sessionId: string
    assistantId: string
    workspaceId: string | null
  }>(
    `SELECT sm.id        AS "messageId",
            sm.session_id AS "sessionId",
            s.assistant_id AS "assistantId",
            a.workspace_id AS "workspaceId"
     FROM session_messages sm
     JOIN sessions s ON s.id = sm.session_id
     JOIN assistants a ON a.id = s.assistant_id
     WHERE session_recording_read_allowed(s.id) AND s.channel_type = $1
       AND (
         s.channel_id = $2
         OR (
           s.channel_type = 'slack'
           AND s.channel_id LIKE $2 || ':thread:%'
         )
       )
       AND sm.channel_message_id = $3
       AND sm.role = 'assistant'
     LIMIT 1`,
    [channelType, channelId, channelMessageId],
  )
  return result.rows[0] ?? null
}

/**
 * Stamp the channel-native ID onto a previously-inserted message.
 *
 * Outgoing assistant turns are persisted by the channel pipeline
 * BEFORE the adapter actually delivers them — the adapter returns
 * the channel-native id (Slack `ts`, Telegram/Feishu-Lark `message_id`) only
 * after sending. This helper closes that gap so reaction handlers
 * can later look the row up via `findSessionMessageByChannelId` and
 * route feedback to the correct memory-recall events. Best-effort:
 * if the row no longer exists (truncate-on-retry, race), this is
 * a no-op rather than an error.
 *
 * No-ops when `channelMessageId` is empty or null.
 *
 * Spec: docs/architecture/brain/corrections.md → "Emoji reactions
 * as feedback signal" — the channel-id round-trip.
 */
export async function setSessionMessageChannelId(
  sessionMessageId: string,
  channelMessageId: string | null | undefined,
): Promise<void> {
  if (!channelMessageId) return
  await query(
    `UPDATE session_messages
       SET channel_message_id = $2
     WHERE id = $1
       AND channel_message_id IS NULL`,
    [sessionMessageId, channelMessageId],
  )
}

/**
 * Lookup a session message's text by its channel-native ID. Used by
 * resolveReplyText for Slack (thread_ts) and WhatsApp (quotedMessageId)
 * where the webhook hands us the channel-native ID but not the text.
 *
 * Returns null if no match.
 */
export async function findSessionMessageByChannelId(
  sessionId: string,
  channelMessageId: string,
): Promise<SessionMessage | null> {
  const result = await query<SessionMessage>(
    `SELECT id, session_id as "sessionId", role, content,
            sequence_num as "sequenceNum", created_at as "createdAt",
            reply_to_text as "replyToText",
            topic_label as "topicLabel",
            topic_confidence as "topicConfidence",
            channel_message_id as "channelMessageId",
            sender_user_id as "senderUserId"
     FROM session_messages
     WHERE session_id = $1 AND session_recording_read_allowed(session_id) AND channel_message_id = $2
     LIMIT 1`,
    [sessionId, channelMessageId],
  )
  return result.rows[0] ?? null
}

/**
 * Find the visible Slack message carrying one exact provider timestamp across
 * the bare-channel and thread-qualified session shapes. This is deliberately
 * narrower than a transcript search: it is the compatibility fallback for a
 * session-key cutover where the current thread session cannot resolve its root
 * but an older session stored that same Slack message id.
 *
 * The lookup stays bound to the current assistant and bare Slack channel. It
 * never accepts a model-provided target and never returns neighbouring rows
 * from the legacy channel-wide session (which could belong to another thread).
 */
export async function findSlackVisibleMessageByChannelId(params: {
  assistantId: string
  channelId: string
  channelMessageId: string
}): Promise<Pick<SessionMessage, 'role' | 'content' | 'channelMessageId'> | null> {
  const result = await query<Pick<SessionMessage, 'role' | 'content' | 'channelMessageId'>>(
    `SELECT sm.role, sm.content,
            sm.channel_message_id as "channelMessageId"
     FROM session_messages sm
     JOIN sessions s ON s.id = sm.session_id
     WHERE session_recording_read_allowed(s.id) AND s.assistant_id = $1
       AND s.channel_type = 'slack'
       AND (
         s.channel_id = $2
         OR s.channel_id LIKE $2 || ':thread:%'
       )
       AND sm.channel_message_id = $3
     ORDER BY sm.created_at DESC
     LIMIT 1`,
    [params.assistantId, params.channelId, params.channelMessageId],
  )
  return result.rows[0] ?? null
}

/**
 * Delete a message and all subsequent messages in the session
 * (by sequence_num). Used for retry/edit — destroy-and-regenerate semantics.
 *
 * Returns the deleted messages so the caller can log them to analytics
 * (preserving the signal that a retry/edit happened).
 */
export async function truncateMessagesFrom(
  messageId: string,
  expectedSessionId?: string,
  client?: Pick<pg.ClientBase, 'query'>,
): Promise<{
  deleted: number
  sessionId: string | null
  deletedMessages: SessionMessage[]
}> {
  const execute = client ? <T extends pg.QueryResultRow>(sql: string, values: unknown[]) => client.query<T>(sql, values) : query
  // Find the message to get session + sequence
  const info = await execute<{ sessionId: string; sequenceNum: number }>(
    `SELECT session_id as "sessionId", sequence_num as "sequenceNum"
     FROM session_messages WHERE id = $1 AND session_recording_read_allowed(session_id)`,
    [messageId],
  )
  if (info.rows.length === 0) return { deleted: 0, sessionId: null, deletedMessages: [] }

  const { sessionId, sequenceNum } = info.rows[0]

  // This primitive resolves the session FROM the message id, so a leaked
  // message id from another session could delete that session's history.
  // When the caller names the session it believes it is truncating, refuse a
  // message that lives in a different session (treated as not-found). WS3
  // cross-session chat-deletion fix, 2026-07-07 — the public-API twin already
  // guards this at the route; this makes the primitive safe by construction.
  if (expectedSessionId != null && sessionId !== expectedSessionId) {
    return { deleted: 0, sessionId: null, deletedMessages: [] }
  }

  // Capture what we're about to delete
  const deletedMessages = await execute<SessionMessage>(
    `SELECT id, session_id as "sessionId", role, content,
            sequence_num as "sequenceNum", created_at as "createdAt",
            reply_to_text as "replyToText",
            topic_label as "topicLabel",
            topic_confidence as "topicConfidence",
            channel_message_id as "channelMessageId",
            sender_user_id as "senderUserId"
     FROM session_messages
     WHERE session_id = $1 AND session_recording_read_allowed(session_id) AND sequence_num >= $2
     ORDER BY sequence_num ASC`,
    [sessionId, sequenceNum],
  )

  const result = await execute(
    `DELETE FROM session_messages
     WHERE session_id = $1 AND sequence_num >= $2`,
    [sessionId, sequenceNum],
  )

  return {
    deleted: result.rowCount ?? 0,
    sessionId,
    deletedMessages: deletedMessages.rows,
  }
}


/**
 * Find the user's most-active messaging channel.
 * Returns the channel_type and provider delivery channel id of the session
 * with the most recent activity, excluding 'web' and 'cron' sessions. A
 * thread-qualified Slack session is normalized back to its base channel;
 * scheduled delivery expresses threading separately.
 * Returns null if the user has never used a messaging channel.
 */
export async function getPreferredChannel(
  assistantId: string,
  userId: string,
): Promise<{ channelType: string; channelId: string } | null> {
  const result = await query<{ channelType: string; channelId: string }>(
    preferredDeliveryChannelSql(), [assistantId, userId],
  )
  const row = result.rows[0]
  return row
    ? { ...row, channelId: providerChannelIdFromSession(row.channelType, row.channelId) }
    : null
}

/** The preferred transport selector used by both prompt readers. */
export function preferredDeliveryChannelSql(): string {
  return `SELECT channel_type as "channelType", channel_id as "channelId"
     FROM sessions
     WHERE session_recording_read_allowed(id) AND assistant_id = $1 AND user_id = $2
       AND ${sessionKindSql.proactiveDeliveryTransport('sessions')}
       AND ${sessionKindSql.notInbox('sessions')}
       AND channel_id <> 'default'
       AND (channel_type != 'whatsapp' OR channel_id LIKE '%@%')
     ORDER BY last_active_at DESC
     LIMIT 1`
}

// ── Introspection: workspace session history (audit §6-a) ────────────
//
// Both tools use the caller's verified member authority and current audience.
// See docs/architecture/engine/introspection-tools.md.

/** One session-list row for the introspection tool (assistant name joined). */
export type WorkspaceSessionSummary = {
  id: string
  assistantId: string
  assistantName: string
  channelType: string
  status: string
  createdAt: Date
  lastActiveAt: Date
}

/** One transcript-message gist for the introspection tool (text-only). */
export type WorkspaceTranscriptMessage = {
  role: string
  gist: string
}

/**
 * List readable sessions with a visible assistant, newest-active first.
 */
export async function listSessionsForWorkspaceSystem(
  workspaceId: string,
  opts: { limit: number; channelType?: string; authority?: SessionContextAuthority },
): Promise<WorkspaceSessionSummary[]> {
  const { authority } = opts
  const scope = introspectionSessionScope(workspaceId, authority)
  if (!authority || !scope) return []
  const { readSessionQueryFrame } = await import('./session-context-revisions.js')
  return readSessionQueryFrame(authority, [], async client => {
    const { rows } = await client.query<WorkspaceSessionSummary>(
      `SELECT s.id,s.assistant_id AS "assistantId",a.name AS "assistantName",
              s.channel_type AS "channelType",s.status,s.created_at AS "createdAt",s.last_active_at AS "lastActiveAt"
       FROM sessions s JOIN assistants a ON a.id=s.assistant_id
       WHERE ${introspectionSessionPredicate} AND ($6::text IS NULL OR s.channel_type=$6)
       ORDER BY s.last_active_at DESC,s.id LIMIT $7`,
      [...scope, opts.channelType ?? null, Math.max(1, Math.min(opts.limit, 50))])
    return { value: rows, sources: [] }
  })
}

/**
 * The sessions that make up ONE conversation on a user channel — every
 * session whose `(channel_type, channel_id)` equals the given target and
 * whose assistant belongs to `workspaceId` (same `assistants.workspace_id`
 * join; a teammate's
 * personal assistant bound to the same chat is never returned). A multi-bot
 * chat yields one row per assistant, newest-active first.
 *
 * Used by the callee executor to bridge the session-state tier into a
 * scheduled run that DELIVERS into this conversation (workflow
 * `assistant_call` steps + scheduled-job reminders). System-level and
 * read-only. See docs/architecture/context-engine/session-state.md →
 * "Delivery-conversation bridging".
 */
export async function listSessionsByChannelForWorkspaceSystem(params: {
  workspaceId: string
  channelType: string
  channelId: string
  /** Defaults to 10; clamped to [1, 25]. */
  limit?: number
}): Promise<Array<{ id: string; assistantId: string; assistantName: string }>> {
  const limit = Math.max(1, Math.min(params.limit ?? 10, 25))
  const result = await query<{ id: string; assistantId: string; assistantName: string }>(
    `SELECT s.id,
            s.assistant_id AS "assistantId",
            a.name         AS "assistantName"
     FROM sessions s
     JOIN assistants a ON a.id = s.assistant_id
     WHERE a.workspace_id = $1
       AND s.channel_type = $2
       AND s.channel_id = $3
       AND s.recording_revision IS NULL AND session_recording_read_allowed(s.id)
     ORDER BY s.last_active_at DESC
     LIMIT $4`,
    [params.workspaceId, params.channelType, params.channelId, limit],
  )
  return result.rows
}

/**
 * Read admitted recent messages of one visible session and record their evidence.
 * Returns null for both unknown and inaccessible sessions.
 */
export async function getSessionTranscriptForWorkspaceSystem(
  sessionId: string,
  workspaceId: string,
  opts: { limit: number; authority?: SessionContextAuthority },
): Promise<WorkspaceTranscriptMessage[] | null> {
  const { authority } = opts
  const scope = introspectionSessionScope(workspaceId, authority)
  if (!authority || !scope) return null
  const { readSessionQueryFrame } = await import('./session-context-revisions.js')
  const { captureConversationQuery, conversationCaptureSources, sessionQueryRootMetadata } = await import('./conversation-store.js')
  const eligible = `FROM sessions s JOIN assistants a ON a.id=s.assistant_id WHERE s.id=$6 AND ${introspectionSessionPredicate}`
  const params = [...scope, sessionId]
  // Resolve metadata only. The payload acquisition below revalidates membership inside
  // its own transaction and records the actual field/dependency evidence for delivery.
  const head = await readSessionQueryFrame(authority, [], async client => {
    const { rows } = await client.query<{ head: number }>(`SELECT coalesce((SELECT max(m.sequence_num)
      FROM session_messages m WHERE m.session_id=s.id),0) AS head ${eligible}`, params)
    return { value: rows[0]?.head ?? null, sources: [] }
  })
  if (head === null) return null
  const roots = await sessionQueryRootMetadata(workspaceId, sessionId, head, 0)
  const frame = await readSessionQueryFrame(authority, roots, async client => {
    if (!(await client.query(`SELECT 1 ${eligible}`, params)).rowCount) return { value: null, sources: [] }
    const captured = await captureConversationQuery(client, workspaceId, { sessionId, throughSequence: head, topicThroughSequence: 0 })
    const sources = conversationCaptureSources(captured, workspaceId)
    const messages = captured.history.flatMap(({ row }) => row ? [{ role: row.role, gist: gistMessageContent(row.content) }] : [])
    return { value: { messages: messages.slice(-Math.max(1, Math.min(opts.limit, 100))), sources }, sources }
  })
  if (!frame) return null
  authority.accumulator.note({ sources: frame.sources })
  return frame.messages
}

/**
 * Reduce a session_messages JSONB `content` to a single text-only gist for
 * the transcript tool. Text blocks are joined; `tool_use` / `tool_result`
 * blocks collapse to one-line markers (`[tool: <name>]` / `[tool result]`)
 * so no frozen tool payload is ever surfaced. A bare string content is
 * returned as-is; anything unrecognized becomes `(non-text content)` rather
 * than throwing (a read tool must not fail on an odd row).
 */
function gistMessageContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return '(non-text content)'
  const parts: string[] = []
  for (const block of content as Array<Record<string, unknown>>) {
    const type = typeof block?.type === 'string' ? block.type : ''
    if (type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    } else if (type === 'tool_use') {
      const name = typeof block.name === 'string' ? block.name : 'tool'
      parts.push(`[tool: ${name}]`)
    } else if (type === 'tool_result') {
      parts.push('[tool result]')
    }
    // Other block kinds (image, thinking, …) are dropped from the gist.
  }
  const joined = parts.join(' ').trim()
  return joined === '' ? '(non-text content)' : joined
}

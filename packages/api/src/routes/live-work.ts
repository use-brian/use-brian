/**
 * Live — the all-activity roster route (docs/architecture/features/live-work.md §3).
 *
 *   GET /api/workspaces/:workspaceId/live
 *
 * One merged, server-side-tiered list of everything the workspace's
 * assistants are doing right now: running + recently-settled sessions
 * (web, rooms, doc threads, channels) and workflow runs (which, post
 * Phase-2 cutover, ARE the scheduled jobs). Read/watch-only v1 — this
 * route ships projections, never verbs.
 *
 * Tiering is decided here, per row, before anything leaves the server
 * (D9): `full` rows carry the content-derived `title`; `presence` rows
 * carry EXACTLY the §6.1 allowlist (built from named fields — never a
 * spread of the session row); above-clearance workspace sessions are
 * omitted entirely (D5); sessions on personal assistants outside the
 * workspace are structurally excluded by the `assistants.workspace_id`
 * join (§6-a). The tier predicate is the shared `liveSessionTier` /
 * `decideSessionRead` (../session-read-access.ts) — the exact
 * `gateSessionRead` rule, reused not re-implemented.
 *
 * [COMP:api/live-work-roster]
 */
import { Router } from 'express'
import { query, queryWithRLS } from '../db/client.js'
import { getWorkspaceMembershipWithReadScopeSystem } from '../db/workspace-store.js'
import { TURN_LEASE_STALE_AFTER_MS } from '../db/sessions.js'
import { liveSessionTier } from '../session-read-access.js'
import { anchorReadGate } from '../session-read-authority.js'
import { conversationReadersActive, readConversationMemberTiers } from '../db/conversation-visibility.js'
import { pinSessionTitleClaims, sessionTitleProjections } from './session-title-authority.js'
import { classifySession, policyFor, sessionKindSql, sessionPolicy } from '../session-kind.js'

/** How long a settled item stays on the roster — a read-time window, no stored state (§3.2). */
export const LIVE_RECENT_WINDOW_MINUTES = 30

/** Roster size guard: newest-activity-first, beyond this the tail is noise. */
const ROSTER_LIMIT = 200

export type LiveWorkState = 'working' | 'waiting' | 'stalled' | 'settled'

export type LiveSessionItem = {
  kind: 'session'
  tier: 'full' | 'presence'
  id: string
  assistantId: string
  assistantName: string
  assistantIconSeed: number
  ownerUserId: string | null
  ownerName: string | null
  channelType: string
  state: LiveWorkState
  startedAt: string
  lastActiveAt: string
  /** FULL tier only — §6.1: a presence row carries EXACTLY the allowlist. */
  visibility?: string | null
  /** FULL tier only — content-derived, never on a presence row (§6.1). */
  title?: string
  /** FULL tier only — true when this active lane owns a turn inbox. */
  canSteer?: boolean
  turnId?:string|null
  turnEndReason?:string|null
}

export type LiveWorkflowRunItem = {
  kind: 'workflow_run'
  id: string
  workflowId: string
  workflowName: string
  assistantId: string | null
  assistantName: string | null
  trigger: 'scheduled' | 'manual' | 'event'
  state: LiveWorkState
  startedAt: string
  lastActiveAt: string
  stepSummary?: string
}

export type LiveWorkItem = LiveSessionItem | LiveWorkflowRunItem

/**
 * Session `state` derivation (§3.2): `working` = running + fresh
 * heartbeat; `waiting` = running + an unresolved blocking
 * confirmation/question; `stalled` = running + stale lease — the
 * sweeper's own predicate (`COALESCE(turn_heartbeat_at,
 * last_active_at)`), read-only here: the roster never reclaims;
 * `settled` = anything not running inside the recent window.
 */
export function deriveSessionState(row: {
  status: string
  waiting: boolean
  turnHeartbeatAt: Date | null
  lastActiveAt: Date
  now?: Date
  staleAfterMs?: number
}): LiveWorkState {
  if (row.status !== 'running') return 'settled'
  if (row.waiting) return 'waiting'
  const now = row.now ?? new Date()
  const staleAfterMs = row.staleAfterMs ?? TURN_LEASE_STALE_AFTER_MS
  const liveness = row.turnHeartbeatAt ?? row.lastActiveAt
  if (now.getTime() - liveness.getTime() > staleAfterMs) return 'stalled'
  return 'working'
}

/**
 * Run `state` derivation (§3.2): runs have no session lock — their
 * liveness is `workflow_runs.status` + `last_active_at` recency, mapped
 * analogously to sessions. `awaiting_input` / `awaiting_wait` are the
 * run-side "waiting"; a pending/running run whose `last_active_at` went
 * stale past the same derived threshold is `stalled`.
 */
export function deriveRunState(row: {
  status: string
  lastActiveAt: Date
  now?: Date
  staleAfterMs?: number
}): LiveWorkState {
  if (row.status === 'awaiting_input' || row.status === 'awaiting_wait') return 'waiting'
  if (row.status === 'pending' || row.status === 'running') {
    const now = row.now ?? new Date()
    const staleAfterMs = row.staleAfterMs ?? TURN_LEASE_STALE_AFTER_MS
    if (now.getTime() - row.lastActiveAt.getTime() > staleAfterMs) return 'stalled'
    return 'working'
  }
  return 'settled'
}

type SessionRosterRow = {
  id: string
  assistantId: string
  assistantName: string
  assistantIconSeed: number
  assistantWorkspaceId: string
  /**
   * The latest turn's answering assistant (`sessions.turn_assistant_id`),
   * resolved only inside the bound assistant's workspace; null = the bound
   * assistant answered (or no re-addressed turn yet).
   */
  voiceAssistantId: string | null
  voiceAssistantName: string | null
  voiceAssistantIconSeed: number | null
  userId: string
  ownerName: string | null
  channelType: string
  anchorKind: string | null
  appOrigin: string | null
  visibility: string | null
  mode: string | null
  status: string
  effectiveClearance: string | null
  contextCompartments: string[]
  contextProjectId: string | null
  title: string | null
  createdAt: Date
  lastActiveAt: Date
  turnHeartbeatAt: Date | null
  turnId?:string|null
  turnEndReason?:string|null
  waiting: boolean
}

type RunRosterRow = {
  id: string
  workflowId: string
  workflowName: string
  triggerKind: string
  status: string
  currentStepId: string | null
  startedAt: Date
  lastActiveAt: Date
}

/**
 * Build one roster item from a session row, or null when the row is
 * omitted (D5). The presence projection is built from NAMED fields only
 * — the §6.1 allowlist is the feature; adding a field here is a spec
 * change, not a convenience.
 */
export function projectSessionRow(
  row: SessionRosterRow,
  callerUserId: string,
  membershipClearance: 'public' | 'internal' | 'confidential',
  now?: Date,
  membershipCompartments: string[] | null = null,
  membershipProjectIds: string[] | null = null,
  departmentAccess?: NonNullable<Awaited<ReturnType<typeof getWorkspaceMembershipWithReadScopeSystem>>>['departmentAccess'],
  currentTier?: 'full' | 'presence' | 'omitted',
): LiveSessionItem | null {
  const tier = currentTier ?? liveSessionTier({
    callerUserId,
    session: {
      userId: row.userId,
      visibility: row.visibility,
      mode: row.mode,
      effectiveClearance: row.effectiveClearance,
      contextCompartments: row.contextCompartments,
      contextProjectId: row.contextProjectId,
    },
    assistantWorkspaceId: row.assistantWorkspaceId,
    membershipClearance,
    membershipCompartments,
    membershipProjectIds,
    departmentAccess,
    now,
  })
  if (tier === 'omitted') return null
  const state = deriveSessionState({
    status: row.status,
    waiting: row.waiting,
    turnHeartbeatAt: row.turnHeartbeatAt,
    lastActiveAt: row.lastActiveAt,
    now,
  })
  // The assistant fields name the VOICE of the latest turn, not the binding:
  // a doc-dock or room send re-addresses per turn (§"Voice label").
  const voice = row.voiceAssistantId && row.voiceAssistantName !== null
    ? { id: row.voiceAssistantId, name: row.voiceAssistantName, iconSeed: row.voiceAssistantIconSeed ?? 0 }
    : { id: row.assistantId, name: row.assistantName, iconSeed: row.assistantIconSeed }
  // The §6.1 presence allowlist, built from NAMED fields — this object IS
  // the projection boundary; full tier extends it, presence ships it as-is.
  const base: LiveSessionItem = {
    kind: 'session',
    tier,
    id: row.id,
    assistantId: voice.id,
    assistantName: voice.name,
    assistantIconSeed: voice.iconSeed,
    ownerUserId: row.userId,
    ownerName: row.ownerName,
    channelType: row.channelType,
    state,
    startedAt: row.createdAt.toISOString(),
    lastActiveAt: row.lastActiveAt.toISOString(),
  }
  if (tier === 'full') {
    base.visibility = row.visibility
    base.turnId=row.turnId??null
    base.turnEndReason=row.turnEndReason??null
    // Steering lands only through the per-session turn inbox, which exists
    // for personal-admission web conversations (D11): workspace sessions
    // answer a mid-turn message with a follow-up turn instead.
    const kind = classifySession(row)
    base.canSteer =
      (state === 'working' || state === 'waiting') &&
      sessionPolicy(kind).admission === 'personal' &&
      kind.transport === 'web' &&
      kind.lane === 'conversation'
    if (row.title) base.title = row.title
  }
  return base
}

/** Map `workflow_runs.trigger_kind` onto the roster's trigger vocabulary. */
function rosterTrigger(triggerKind: string): 'scheduled' | 'manual' | 'event' {
  if (triggerKind === 'schedule') return 'scheduled'
  if (triggerKind === 'event') return 'event'
  return 'manual'
}

export function projectRunRow(row: RunRosterRow, now?: Date): LiveWorkflowRunItem {
  const item: LiveWorkflowRunItem = {
    kind: 'workflow_run',
    id: row.id,
    workflowId: row.workflowId,
    workflowName: row.workflowName,
    // workflow_runs carries no assistant binding; the callee session's
    // assistant surfaces through the watch pane instead (§5.3).
    assistantId: null,
    assistantName: null,
    trigger: rosterTrigger(row.triggerKind),
    state: deriveRunState({ status: row.status, lastActiveAt: row.lastActiveAt, now }),
    startedAt: row.startedAt.toISOString(),
    lastActiveAt: row.lastActiveAt.toISOString(),
  }
  if (row.currentStepId) item.stepSummary = row.currentStepId
  return item
}

/**
 * The two source queries (§3.2), scoped and merged. Sessions scope by the
 * `assistants.workspace_id = $ws` join — the §6-a boundary that
 * structurally excludes teammates' personal assistants — and exclude the
 * callee lanes (`workflow` / `assistant-call`), which never hold the
 * session lock and appear as workflow-run rows instead (D2). The
 * `waiting` flag reads `pending_approvals.blocking_session_id`. Tool
 * confirmations also have to match the session's current private turn token;
 * stale rows from stopped/superseded turns cannot classify later work.
 */
async function fetchSessionRows(workspaceId: string, userId: string): Promise<SessionRosterRow[]> {
  const result = await query<SessionRosterRow>(
    `SELECT s.id,
            s.assistant_id           AS "assistantId",
            a.name                   AS "assistantName",
            COALESCE(a.icon_seed, 0) AS "assistantIconSeed",
            a.workspace_id           AS "assistantWorkspaceId",
            v.id                     AS "voiceAssistantId",
            v.name                   AS "voiceAssistantName",
            v.icon_seed              AS "voiceAssistantIconSeed",
            s.user_id                AS "userId",
            u.name                   AS "ownerName",
            s.channel_type           AS "channelType",
            s.anchor_kind            AS "anchorKind",
            s.app_origin             AS "appOrigin",
            s.visibility,
            s.mode,
            s.status,
            s.effective_clearance    AS "effectiveClearance",
            s.context_compartments   AS "contextCompartments",
            s.context_project_id     AS "contextProjectId",
            s.title,
            s.created_at             AS "createdAt",
            s.last_active_at         AS "lastActiveAt",
            s.turn_heartbeat_at      AS "turnHeartbeatAt",
            native_session_public_turn_id(s.workspace_id,s.id,s.last_turn_lease_token) AS "turnId",s.turn_end_reason AS "turnEndReason",
            EXISTS (
              SELECT 1 FROM pending_approvals pa
               WHERE pa.blocking_session_id = s.id
                 AND pa.status = 'pending'
                 AND (pa.expires_at IS NULL OR pa.expires_at > now())
                 AND (
                   pa.kind = 'question'
                   OR (
                     pa.kind = 'tool_invocation'
                     AND pa.approval_payload->>'turnLeaseToken' = s.turn_lease_token::text
                   )
                 )
            ) AS "waiting"
       FROM sessions s
       JOIN assistants a ON a.id = s.assistant_id
       -- The latest turn's voice, only from the SAME workspace as the
       -- binding: a voice resolved anywhere else would name an assistant
       -- the §6-a boundary keeps off this roster.
       LEFT JOIN assistants v ON v.id = s.turn_assistant_id
                             AND v.id <> s.assistant_id
                             AND v.workspace_id = a.workspace_id
                             AND public.assistant_visible_to_member($4, v.id)
       LEFT JOIN users u ON u.id = s.user_id
      WHERE a.workspace_id = $1 AND public.assistant_visible_to_member($4, a.id) AND session_recording_read_allowed(s.id) AND feed_draft_audience_allowed(s.id)
        -- An Office file's thread is read by the file's audience only; its
        -- live view is the file's Brian tab (office.md "Brian conversation in the file").
        AND ${sessionKindSql.conversationLane('s')}
        AND ${sessionKindSql.surfacesBeyondAnchor('s')}
        AND (s.status = 'running'
             OR s.last_active_at > now() - ($2 || ' minutes')::interval)
      ORDER BY s.last_active_at DESC
      LIMIT $3`,
    [workspaceId, String(LIVE_RECENT_WINDOW_MINUTES), ROSTER_LIMIT, userId],
  )
  return result.rows
}

async function fetchRunRows(workspaceId: string, callerUserId: string): Promise<RunRosterRow[]> {
  const result = await queryWithRLS<RunRosterRow>(
    callerUserId,
    `SELECT r.id,
            r.workflow_id     AS "workflowId",
            w.name            AS "workflowName",
            r.trigger_kind    AS "triggerKind",
            r.status,
            r.current_step_id AS "currentStepId",
            r.started_at      AS "startedAt",
            r.last_active_at  AS "lastActiveAt"
       FROM workflow_runs r
       JOIN workflows w ON w.id = r.workflow_id
      WHERE r.workspace_id = $1
        AND (r.status IN ('pending', 'running', 'awaiting_input', 'awaiting_wait')
             OR r.last_active_at > now() - ($2 || ' minutes')::interval)
      ORDER BY r.last_active_at DESC
      LIMIT $3`,
    [workspaceId, String(LIVE_RECENT_WINDOW_MINUTES), ROSTER_LIMIT],
  )
  return result.rows
}

/**
 * Mounted at `/api` behind `requireAuth` alongside the other open authed
 * routers (boot.ts). Membership + clearance resolve ONCE per request;
 * workflow-run rows follow the existing run-read authorization (any
 * workspace member — the same access the run-detail surfaces grant).
 */
export function liveWorkRoutes(): Router {
  const router = Router()

  router.get('/workspaces/:workspaceId/live', async (req, res) => {
    try {
      const callerUserId = req.userId
      if (!callerUserId) {
        res.status(401).json({ error: 'Unauthorized' })
        return
      }
      const { workspaceId } = req.params
      const membership = await getWorkspaceMembershipWithReadScopeSystem(callerUserId, workspaceId)
      if (!membership) {
        res.status(403).json({ error: 'Not a member of this workspace' })
        return
      }

      const [sessionRows, runRows] = await Promise.all([
        fetchSessionRows(workspaceId, callerUserId),
        fetchRunRows(workspaceId, callerUserId),
      ])
      const now = new Date()
      const currentTiers = conversationReadersActive()
        ? await readConversationMemberTiers(callerUserId, sessionRows.map(row => row.id), true) : null
      const recordTitles = currentTiers ? await sessionTitleProjections({ claims: pinSessionTitleClaims(req),
        sessionIds: sessionRows.filter(row => currentTiers.get(row.id) === 'full').map(row => row.id) }) : null
      const receivingTiers = currentTiers ? await readConversationMemberTiers(callerUserId, sessionRows.map(row => row.id), true) : null
      const projected = sessionRows.map((row) => ({
        row,
        item: projectSessionRow(
          recordTitles ? { ...row, title: recordTitles.get(row.id)?.title ?? null } : row,
          callerUserId,
          membership.clearance,
          now,
          membership.compartments,
          membership.projectIds,
          membership.departmentAccess,
          receivingTiers ? receivingTiers.get(row.id) ?? 'omitted' : undefined,
        ),
      }))
      // The roster obeys the SAME read rule as the gate: a workspace row
      // bound to an anchor (feed draft, feed thread, Office file) is listed
      // only when the anchor's audience includes the caller (L3). An
      // anchor refusal is invisible, never presence (D5).
      const sessionItems = await Promise.all(projected.map(async ({ row, item }) => {
        if (!item || currentTiers) return item
        const read = policyFor(row).read
        if (read.rule !== 'workspace' || read.anchorGate === 'none') return item
        const verdict = await anchorReadGate(callerUserId, row)
        return verdict === 'continue' || verdict === null ? item : null
      }))
      const items: LiveWorkItem[] = [
        ...sessionItems.filter((item): item is LiveSessionItem => item !== null),
        ...runRows.map((row) => projectRunRow(row, now)),
      ].sort((a, b) => (a.lastActiveAt < b.lastActiveAt ? 1 : a.lastActiveAt > b.lastActiveAt ? -1 : 0))

      res.json({ items })
    } catch (err) {
      console.error('[live-work] roster failed:', err)
      res.status(500).json({ error: 'Failed to load live activity' })
    }
  })

  return router
}

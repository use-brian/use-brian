import { listSessionChatAssistants } from '../workspace-access/chat-assistants.js'
import {usesPrivateChatPresentation} from '../session-kind.js'
import {pinSessionTitleClaims,sessionTitleProjection,sessionTitleProjections,renameCurrentSessionTitle,resolveSessionTitleAuthority} from './session-title-authority.js'
import {sessionRecoveryRoutes} from './session-recovery.js'
import {sessionLegacyHistoryRoutes} from './session-legacy-history.js'
import {sessionDisplayHistoryRoutes} from './session-display-history.js'
import {readNativeConversationHistory,readPrivateChatPresentation} from '../db/chat-presentation.js'
import {DerivedScopeError} from '@use-brian/agent-runtime/security/derived-scope.js'
import {executionToolContext} from '@use-brian/agent-runtime/security/execution-context.js'
import {readAttendedSessionHistory} from './attended-session-context.js'
import {admitModelOutput} from '../context-scope/admission.js'
import {isAuthorityChangedError} from '../context-scope/authority-lease.js'
import { z } from 'zod'
import { PersonalChatAccessError, WorkspaceAccessError } from '../workspace-access/policy.js'
import { SSE_MAX_LIFETIME_MS } from './brain-stream.js'
import { webChatSourcesHandler, WEB_CHAT_SOURCE_SQL, type WebChatSourceSession } from './_web-chat-sources.js'
import { dispatchPersistedWebInput } from './_incoming-chat-event.js'
import { createSessionStreamAuthority } from '../session-stream-authority.js'
import { guardFeedStream } from '../content-planning/source-authority.js'
import { Router } from 'express'
import { findOrCreateUser, getDefaultAssistant, getUserAssistant, getUserProfilesByIds, getWorkspacePrimaryAssistant } from '../db/users.js'
import { addSessionMessage, countSessionHumans, createPersonalWebSession, createWorkspaceChatSession, findSessionByChannel, findSessionById, getSessionMessageById, readSessionById, rebindSessionAssistant, updateSessionMessageText, type Session } from '../db/sessions.js'
import { isWorkspaceAdmin, setRoomCapture } from '../channel-room/room.js'
import {
  roomClearanceFit,
  DOC_DOCK_RESUME_ROW,
  ASSISTANT_CLEARANCE_BELOW_CONVERSATION,
  clearanceBelowRoomDefaultCopy,
} from './_room-binding.js'
import { query, queryWithRLS } from '../db/client.js'
import { getTurnTrace } from '../ledger/turn-trace.js'
import { getLedgerPayloadStore } from '../ledger/runtime.js'
import { resolveUser } from './route-helpers.js'
import { getWorkspaceRoleSystem, getWorkspaceMembershipWithReadScopeSystem } from '../db/workspace-store.js'
import { decideSessionRead } from '../session-read-access.js'
import { classifySession, clientSessionPolicy, feedAnchoredRead, policyFor, sessionKindSql, sessionPolicy } from '../session-kind.js'
import { canRead, type Sensitivity } from '@use-brian/agent-runtime/security/sensitivity.js'
import {
  ContextNotAvailableError,
  nativeTranscriptWriteScope,
  resolveTurnScopeSystem,
  sessionMessageInputScope,
  type TurnScopeAssistant,
} from '../context-scope/resolve-turn-scope.js'
import { assertContextActivationReady } from '../context-scope/context-readiness.js'
import {
  recordRoomMentionsForMessage,
  reconcileRoomMentionsForEdit,
  fetchRoomMentionRosters,
} from '../room-mentions.js'
import {
  type GetSessionPresence,
  type PublishSessionEvent,
  type SessionEvent,
  type SetSessionTyping,
  type SubscribeSessionEvents,
  emptySessionPresence,
  noopPublishSessionEvent,
  noopSetSessionTyping,
  noopSubscribeSessionEvents,
} from '../session-event-port.js'
import {
  addSessionPin,
  listSessionPins,
  removeSessionPin,
  validateSessionPinPayload,
} from '../db/session-pins-store.js'
import { resolveSessionPinLabels } from '../resolve-session-pins.js'
import { guestAuthorNameForSession, guestSenderProfile } from '../db/guest-comment-store.js'
import { gateSessionRead } from '../session-read-authority.js'
import type { ResolveSessionChannelNames } from '../session-channel-names.js'
import { changeConversationVisibility, conversationCapMutationSchema, conversationProjectMutationSchema,
  conversationReadersActive, conversationSettingsActive, conversationVisibilityMutationSchema, ConversationVisibilityError,
  moveConversationProject, raiseConversationCap, readConversationMemberTiers, readConversationVisibility,
  type ConversationVisibilityActor } from '../db/conversation-visibility.js'
import { notifyWorkspaceChange } from '../brain-stream/notify.js'
import { authSessionStore } from '../db/auth-session-store.js'

export { gateSessionRead } from '../session-read-authority.js'

/**
 * Session API routes for web UI.
 * GET /api/sessions — list user's web sessions
 * GET /api/sessions/:id/messages — get messages for a session
 */
export type SessionRouteOptions = {
  /** Best-effort source labels for already-admitted personal history only. */
  resolveChannelNames?: ResolveSessionChannelNames
  /**
   * Live session-event bus subscribe — backs the `GET /:id/stream` reconnect
   * relay (the doc-comment live-reconnect feature). The composition root injects
   * the real `subscribeSessionEvents` (the open session-event bus); when unset
   * the relay no-ops. See oss-local-brain-wedge.md §12.5.
   */
  subscribeSessionEvents?: SubscribeSessionEvents
  /**
   * True while an answered/decided suspension of this session has a durable
   * resume enqueued that the lease-holding owner has not yet started (its
   * resume point exists and its approval was approved, rejected or expired). Lets the
   * reconnect stream wait for that owner's `turn_started` instead of closing
   * before the resumed turn exists. Absent = no wait (unit tests, compositions
   * without durable resume). See askquestion-suspend-resume.md "Resume attach
   * and poll retirement".
   */
  pendingSessionResume?: (sessionId: string) => Promise<boolean>
  /**
   * Live session-event bus publish — the room post path (`POST /:id/messages`)
   * emits `user_message_saved` here so every open viewer fans the post in
   * live (multiplayer chat T2). No-op when unset (unit tests).
   */
  publishSessionEvent?: PublishSessionEvent
  /**
   * Room ambient-capture hook (multiplayer chat P2): called fire-and-forget
   * with every accepted room post AFTER it is persisted + fanned out, so
   * silent teammate exchange reaches the brain-ingest pipeline. Absent = no
   * capture (unit tests; hosts that haven't wired the ingestor).
   */
  onRoomPost?: (input: {
    sessionId: string
    workspaceId: string
    assistantId: string
    senderUserId: string
    senderName: string | null
    text: string
    effectiveClearance: string | null
    compartments: string[]
    projectIds: string[]
    contextBindingOrigin: 'legacy' | 'explicit' | 'reviewed' | 'held'
    classificationMode: 'legacy' | 'review' | 'strict'
  }) => void
  /**
   * Room human `@mention` badge signal (docs/plans/room-human-mentions.md
   * T-H8): called fire-and-forget after `recordRoomMentionsForMessage` /
   * `reconcileRoomMentionsForEdit` actually change a recipient's unread
   * state — a fresh notification (added) or a retraction that removed an
   * unread row — so the live Inbox badge can repair without a mount-effect
   * refetch. Absent = no live fan-out (unit tests; hosts that haven't wired
   * the emitter). Follows the same call-after-persist, fire-and-forget shape
   * as `onRoomPost` above. Owned by E-inbox; this route only calls it.
   */
  onRoomMentionRecorded?: (input: {
    workspaceId: string
    sessionId: string
    recipientUserIds: string[]
  }) => void
  /**
   * Room typing beacon (`POST /:id/typing`) — updates the viewer's presence
   * entry on the bus; the follow stream relays the resulting `presence`
   * events. No-op when unset (unit tests).
   */
  setSessionTyping?: SetSessionTyping
  /**
   * Presence snapshot for the follow stream's initial frame, so a viewer
   * joining a room sees who is already typing without waiting for the next
   * transition. Empty when unset.
   */
  getSessionPresence?: GetSessionPresence
}

/** Max characters accepted for one room post (text-only in P1 — T12). */
const ROOM_POST_MAX_CHARS = 32_000

const archiveListQuery = z.object({ archived: z.enum(['true', 'false']).optional() })
const personalListCursor = z.object({
  before: z.string().datetime({ offset: true }).optional(),
  beforeId: z.string().uuid().optional(),
}).refine(value => Boolean(value.before) === Boolean(value.beforeId))

function nativeSettingsActor(req: { userId?: string; authSessionId?: string; authVersion?: number }): ConversationVisibilityActor | null {
  return req.userId && req.authSessionId && req.authVersion !== undefined
    ? { userId: req.userId, authSessionId: req.authSessionId, authVersion: req.authVersion } : null
}

async function sessionDetail(session: Session, viewer: string, titleClaims: ReturnType<typeof pinSessionTitleClaims>) {
  const kind = classifySession(session)
  const shared = kind.audience === 'workspace'
  const [humanCount, profiles, title, binding] = await Promise.all([
    shared ? countSessionHumans([session.id], viewer).then(count => count.get(session.id) ?? null).catch(() => null) : 1,
    shared ? getUserProfilesByIds([session.userId]) : null,
    sessionTitleProjection({ claims: titleClaims, sessionId: session.id }),
    query<{ sourceId: string | null; assistantId: string | null }>(`SELECT
      CASE WHEN public.assistant_visible_to_member($2,a.id) THEN a.id END AS "assistantId",
      r.source_session_id AS "sourceId" FROM sessions target
      JOIN assistants a ON a.id=target.assistant_id
      LEFT JOIN session_recoveries r ON r.target_session_id=target.id AND r.user_id=$2
        AND r.workspace_id=target.workspace_id AND a.workspace_id=r.workspace_id
        AND EXISTS (SELECT 1 FROM sessions source WHERE source.id=r.source_session_id
          AND ${sessionKindSql.memberHistoryVisible('source', '$2')})
      WHERE target.id=$1`, [session.id, viewer]),
  ])
  const starter = profiles?.get(session.userId)
  const recoveredFrom = binding.rows[0]?.sourceId
  return {
    id: session.id,
    ...(recoveredFrom ? { recoveredFromSessionId: recoveredFrom } : {}),
    title: title.title ?? 'New Chat', titleRevisionId: title.titleRevisionId,
    channelId: session.channelId, lastActive: session.lastActiveAt,
    status: session.status, turnId: session.turnId ?? null, turnEndReason: session.turnEndReason ?? null,
    appOrigin: session.appOrigin, assistantId: binding.rows[0]?.assistantId ?? null, transport: kind.transport, audience: kind.audience,
    contextGroupId: session.contextGroupId, contextProjectId: session.contextProjectId,
    ...(shared ? { startedByUserId: session.userId, startedByName: starter?.name ?? null, startedByAvatarUrl: starter?.avatarUrl ?? null } : {}),
    humanCount, policy: clientSessionPolicy(sessionPolicy(kind, { humanCount: humanCount ?? undefined })),
  }
}

const settingsMutations = {
  visibility: (actor: ConversationVisibilityActor, id: string, body: unknown) =>
    changeConversationVisibility(actor, id, conversationVisibilityMutationSchema.parse(body)),
  cap: (actor: ConversationVisibilityActor, id: string, body: unknown) =>
    raiseConversationCap(actor, id, conversationCapMutationSchema.parse(body)),
  project: (actor: ConversationVisibilityActor, id: string, body: unknown) =>
    moveConversationProject(actor, id, conversationProjectMutationSchema.parse(body)),
}

/** One SSE frame the reconnect relay writes: `event:` name + JSON `data:`. */
export type ReconnectRelayFrame = { event: string; data: unknown }

/**
 * Reconnect-mode relay decision for `GET /:id/stream` (the non-room branch),
 * kept pure so the bus-event -> SSE-frame mapping is unit-testable without a
 * socket (`[COMP:api/session-turn-reconnect]`).
 *
 * A client whose `POST /api/chat` body was severed mid-turn (2026-08-24: Cloud
 * Run cut a personal stream at its request cap while the turn kept running,
 * and the client had nothing to re-attach to) re-attaches here and must see
 * the same feed the direct stream carried:
 *   - `turn_stream`    -> `snapshot`  (payload as-is: `{ text, activity }`)
 *   - `turn_activity`  -> `activity`  (payload as-is; `event` is `tool_start`
 *     | `tool_input` | `tool_result` | `tool_dropped` | `status` |
 *     `worker_start` | `tool_confirmation_required` |
 *     `tool_confirmation_resolved`)
 *   - `turn_completed` -> `turn_completed` (payload as-is: `{ senderUserId,
 *     reason?, stoppedByName? }`) THEN `done {}`, with `finalize` true: the
 *     relay writes both frames and ends the response. The server never
 *     reopens; a client that wants more opens a new stream.
 *   - `pins_changed` -> `pins_changed` (a signal, never data): a personal
 *     chat pins too (chat-parity D1), and its assistant may pin mid-turn,
 *     so the Work Bench refetches.
 * Every other bus kind (room posts, presence, the room-only
 * `turn_started`) is not part of a personal turn and yields no frame.
 */
export function reconnectRelayFrames(
  event: SessionEvent,expectedTurnId?:string|null,
): { frames: ReconnectRelayFrame[]; finalize: boolean } {
  switch (event.kind) {
    case 'turn_stream':
      return { frames: [{ event: 'snapshot', data: event.payload }], finalize: false }
    case 'turn_activity':
      return { frames: [{ event: 'activity', data: event.payload }], finalize: false }
    case 'pins_changed':
      return { frames: [{ event: 'pins_changed', data: {} }], finalize: false }
    case 'turn_completed':
      if(expectedTurnId!==undefined&&(expectedTurnId===null||event.payload.turnId!==expectedTurnId))return{frames:[{event:'turn_completed',data:event.payload}],finalize:false}
      return {
        frames: [
          { event: 'turn_completed', data: event.payload },
          { event: 'done', data: {turnId:event.payload.turnId??null} },
        ],
        finalize: true,
      }
    default:
      return { frames: [], finalize: false }
  }
}

/** How long a reconnect stream waits for an enqueued durable resume's owner to
 * start: the poll worker's 60 s tick plus its slot wait, then a bounded close. */
export const RESUME_FOLLOW_LIMIT_MS = 120_000

/**
 * While a reconnect stream waits for an enqueued resume, the resumed owner's
 * `turn_started` (published after it holds the lease) becomes `status running`
 * with that owner's `turnId`, the same frame a stream opened on a running turn
 * starts with. Anything else yields nothing.
 */
export function resumeStartFrames(event: SessionEvent, now: number = Date.now()): ReconnectRelayFrame[] {
  if (event.kind !== 'turn_started') return []
  return [{ event: 'status', data: { status: 'running', turnId: event.payload.turnId ?? null, turnEndReason: null, startedAt: now } }]
}

/**
 * What the reconnect stream's 5s DB-status backstop sends when it, not the
 * bus, notices the turn ended: the same terminal pair, retaining abnormal
 * status without inventing an author or exposing exception details.
 */
export function reconnectBackstopFrames(status?:string,turnId:string|null=null,turnEndReason?:string|null):readonly ReconnectRelayFrame[]{
 const reason=turnEndReason&&turnEndReason!=='completed'?turnEndReason:status==='timeout'||status==='failed'?status:undefined
 return[{event:'turn_completed',data:{turnId,...reason?{reason}:{}}},{event:'done',data:{turnId}}]
}

// Discover just the viewer's indexed preference markers under app RLS. The
// rail candidate reads still use owner-only metadata and gate each conversation.
async function listSessionArchiveIds(viewerId: string): Promise<string[]> {
  const result = await queryWithRLS<{ sessionId: string }>(viewerId,
    'SELECT session_id AS "sessionId" FROM session_archives WHERE user_id=$1', [viewerId])
  return result.rows.map(row => row.sessionId)
}

export function sessionRoutes(opts: SessionRouteOptions = {}): Router {
  const subscribeSessionEvents = opts.subscribeSessionEvents ?? noopSubscribeSessionEvents
  const publishSessionEvent = opts.publishSessionEvent ?? noopPublishSessionEvent
  const setSessionTyping = opts.setSessionTyping ?? noopSetSessionTyping
  const getSessionPresence = opts.getSessionPresence ?? emptySessionPresence
  const router = Router()
  router.use('/:id/recovery',sessionRecoveryRoutes())
  router.use('/:id/legacy-history',sessionLegacyHistoryRoutes())
  router.use('/:id/display-history',sessionDisplayHistoryRoutes())

  // Register before /:id routes. Explicit JWT required; no local default user.
  router.get('/incoming-event-sources', webChatSourcesHandler({
    isWorkspaceMember: async (userId, workspaceId) =>
      !!await getWorkspaceRoleSystem(userId, workspaceId),
    listCandidates: async (workspaceId) =>
      (await query<WebChatSourceSession>(WEB_CHAT_SOURCE_SQL, [workspaceId])).rows,
    canReadSession: async (userId, session) =>
      !!await getUserAssistant(userId, session.assistantId) &&
      !(await gateSessionRead(userId, session)),
  }))

  router.get('/', async (req, res) => {
    const titleClaims=pinSessionTitleClaims(req)
    res.setHeader('Cache-Control','no-store')
    try {
      const archiveFilter = archiveListQuery.safeParse(req.query)
      const cursor = personalListCursor.safeParse(req.query)
      if (!archiveFilter.success || !cursor.success) {
        res.status(400).json({ error: 'Invalid session archive filter or cursor' }); return
      }
      const archived = archiveFilter.data.archived === 'true'
      const jwtUserId = (req as { userId?: string }).userId
      const user = await resolveUser(jwtUserId)
      if (!user) { res.json([]); return }

      // Resolve the assistant whose sessions we list. Mirrors the chat
      // route's workspace-aware routing (routes/chat.ts → "assistant
      // resolution") so Recents are scoped to the SAME assistant a new chat
      // from this surface would target:
      //   1. assistantId given → that assistant (access-checked).
      //   2. workspaceId given, no assistantId → that workspace's primary
      //      assistant (membership-checked). This is what the chat-home
      //      sends. WITHOUT it the list fell through to getDefaultAssistant
      //      below — the *Personal* workspace's primary — so every other
      //      workspace's Recents leaked the user's personal chat history
      //      (cross-workspace history leak).
      //   3. neither → the user's default (Personal-workspace primary).
      //      Back-compat for callers that predate the workspaceId param.
      const requestedAssistantId = req.query.assistantId as string | undefined
      const requestedWorkspaceId = req.query.workspaceId as string | undefined
      const workspaceScope = req.query.scope === 'workspace' && Boolean(requestedWorkspaceId)
      const assistant = requestedAssistantId
        ? await getUserAssistant(user.id, requestedAssistantId)
        : workspaceScope ? null : requestedWorkspaceId
          ? await getWorkspacePrimaryAssistant(user.id, requestedWorkspaceId)
          : await getDefaultAssistant(user.id)
      if ((!workspaceScope || requestedAssistantId) && !assistant) { res.json([]); return }

      // Optional surface scope (migration 187, extended by 255). When the
      // chat panel is mounted from a specific app surface (Brain / Studio /
      // Workflow / Doc / Chat / Approvals / Knowledge-base), pass
      // `?appOrigin=<surface>` to filter Recents to that surface plus the
      // unscoped (null app_origin) sessions that predate the migration.
      // Omitting the param returns everything — back-compat for callers that
      // don't know about the field. Keep in sync with the CHECK in
      // migration 255 + the KNOWN_ORIGINS set in chat.ts.
      const KNOWN_ORIGINS = ['brain', 'studio', 'workflow', 'doc', 'chat', 'approvals', 'knowledge-base'] as const
      const rawOrigin = typeof req.query.appOrigin === 'string' ? req.query.appOrigin : null // session-kind-exempt: request query field, not a session row
      const appOrigin = rawOrigin && (KNOWN_ORIGINS as readonly string[]).includes(rawOrigin) ? rawOrigin : null

      // `scope=workspace` — list the caller's own sessions across EVERY
      // assistant in the workspace instead of one assistant's. The doc dock's
      // resume uses it: its personal thread is per-turn addressable
      // (chat-app.md → "Choosing an assistant" → the doc-dock bullet), so
      // the thread's BOUND assistant is just whoever founded it and a
      // reload must re-attach the latest doc thread regardless of the
      // current pick. Workspace membership and the room's stored audience
      // authorize history even when the bound assistant is unavailable.
      // `scope=workspace&channels=all` - the chat-audit browser's list: the
      // caller's OWN sessions across every assistant AND every channel
      // (web, Telegram, Slack, ...) in the workspace, newest first. The
      // owner-visibility / draft / tuning exclusions below still apply;
      // only the surface filter is lifted. Sessions from other channels
      // are where most real usage lives, and an audit that could not see
      // them would review the quiet half of the history.
      // Spec: docs/architecture/features/chat-audit.md -> "Session list".
      const allChannels = workspaceScope && req.query.channels === 'all'

      // …and because that thread is per-turn ADDRESSABLE, the resume may only
      // return rows another workspace assistant is allowed to answer on —
      // the `docSurface` policy, the same rule `crossAssistantSendPolicy` applies
      // in `chat.ts`. Built from `DOC_DOCK_RESUME_ROW` so the two cannot
      // drift; the surrounding filters (owner visibility, the caller's own
      // rows, the feed-surface exclusions) are unchanged.
      //
      // This deliberately drops TWO shapes the generic list still accepts:
      // `channel_type='notification'` (the notifications inbox thread) and
      // the `app_origin IS NULL` pre-migration-187 back-compat. Neither
      // has the `docSurface` policy, so the dock could attach them but never
      // re-address them — the 2026-09-01 dead-thread bug. Losing them costs
      // only same-assistant continuation of a legacy NULL-origin thread; the
      // dock mints a fresh doc row on the next send instead.
      const surfaceFilter = allChannels
        ? ''
        : workspaceScope
          ? `AND s.channel_type = $3 AND ${sessionKindSql.surfaceIs('s', '$4')}`
          : `AND s.channel_type = 'web'
             AND ${sessionKindSql.surfaceOrUnscoped('s', '$3')}`

      // Hide feed-web's single-thread surfaces from the main web sidebar:
      // post-drafting sessions (`mode='draft'`) and the sticky tuning /
      // per-draft-iteration channels documented in
      // docs/architecture/context-engine/session-messages.md → "Web
      // (sticky per-surface chat)". They're hydrated by their owning
      // surface via `/api/sessions/by-channel`, not by this list. A chat
      // started in apps/web — even against a `kind='app'` assistant — has
      // `mode IS NULL` and a UUID channel_id, so it remains visible after
      // refresh.
      const listParams: unknown[] = allChannels
        ? [requestedWorkspaceId, user.id]
        : workspaceScope
          ? [requestedWorkspaceId, user.id, DOC_DOCK_RESUME_ROW.channelType, DOC_DOCK_RESUME_ROW.appOrigin]
          : [assistant!.id, user.id, appOrigin]
      const cursorIndex = listParams.length + 1
      listParams.push(cursor.data.before ?? null, cursor.data.beforeId ?? null)
      const archiveIndex = listParams.length + 1
      type PersonalRailRow = {
        recoveredFromSessionId: string | null
        id: string; title: string | null; channelId: string;
        lastActiveAt: Date; status: string; turnId?:string|null;turnEndReason?:string|null; appOrigin: string | null
        assistantId: string | null; channelType: string
        contextGroupId: string | null; contextProjectId: string | null
        userId: string; visibility: string | null; mode: string | null
        effectiveClearance: string | null; contextCompartments: string[] | null
        anchorKind: string | null
      }
      const listWorkspaceId = workspaceScope ? requestedWorkspaceId! : assistant!.workspaceId
      const membership = listWorkspaceId
        ? await getWorkspaceMembershipWithReadScopeSystem(user.id, listWorkspaceId)
        : null
      if (listWorkspaceId && !membership) { res.json([]); return }
      const archiveIds = await listSessionArchiveIds(user.id)
      if (archived && archiveIds.length === 0) { res.json([]); return }
      listParams.push(archiveIds)
      const now = new Date()
      const readable: PersonalRailRow[] = []
      const pageSize = allChannels && !archived ? 200 : 50
      // Archived rows can lose read authority. Scan past those rows so they
      // neither leak nor hide readable older archives behind a short page.
      while (readable.length < pageSize) {
      const result = await query<PersonalRailRow>(
        `SELECT s.id, NULL::text AS title, s.channel_id as "channelId",
                recovery.source_session_id AS "recoveredFromSessionId",
                s.last_active_at as "lastActiveAt", s.status,native_session_public_turn_id(s.workspace_id,s.id,s.last_turn_lease_token) AS "turnId",s.turn_end_reason AS "turnEndReason",
                s.app_origin as "appOrigin",
                s.anchor_kind as "anchorKind",
                CASE WHEN public.assistant_visible_to_member($2,s.assistant_id) THEN s.assistant_id END as "assistantId",
                s.channel_type as "channelType",
                s.context_group_id as "contextGroupId",
                s.context_project_id as "contextProjectId",
                s.user_id as "userId", s.visibility, s.mode,
                s.effective_clearance as "effectiveClearance",
                s.context_compartments as "contextCompartments"
         FROM (SELECT * FROM sessions WHERE session_recording_read_allowed(id) AND feed_draft_audience_allowed(id)) s
         LEFT JOIN session_recoveries recovery ON recovery.target_session_id=s.id AND recovery.user_id=$2 AND recovery.workspace_id=s.workspace_id
           AND EXISTS (SELECT 1 FROM sessions source WHERE source.id=recovery.source_session_id
             AND ${sessionKindSql.memberHistoryVisible('source', '$2')})
         WHERE ${workspaceScope
           ? `s.assistant_id IN (SELECT a.id FROM assistants a WHERE a.workspace_id = $1)`
           : `s.assistant_id = $1`} AND s.user_id = $2
           AND public.assistant_placement_visible($2,s.assistant_id)
           -- Enumerations list only personal history. Workspace sessions
           -- (rooms, drafts, doc / Office / feed threads) are reached by id via
           -- their surface, never by this list; since migration 741 anchored
           -- threads are stored on the web transport, so the audience and
           -- anchor predicate, not the channel type, is what excludes them.
           AND ${sessionKindSql.personalHistory('s')}
           AND ${sessionKindSql.memberHistoryVisible('s', '$2')}
           AND s.id ${archived ? '= ANY' : '<> ALL'}($${archiveIndex}::uuid[])
           ${surfaceFilter}
           AND ($${cursorIndex}::timestamptz IS NULL OR (s.last_active_at,s.id)<($${cursorIndex}::timestamptz,$${cursorIndex + 1}::uuid))
         ORDER BY s.last_active_at DESC,s.id DESC
         LIMIT ${pageSize}`,
        [...listParams],
      )

      // Never disclose a title for a row the current viewer cannot read.
      const currentTiers = conversationReadersActive()
        ? await readConversationMemberTiers(user.id, result.rows.map(row => row.id)) : null
      const admitted = result.rows.filter((s) => currentTiers ? currentTiers.has(s.id) : !listWorkspaceId || decideSessionRead({
        callerUserId: user.id,
        session: {
          userId: s.userId,
          visibility: s.visibility,
          mode: s.mode,
          effectiveClearance: s.effectiveClearance,
          contextCompartments: s.contextCompartments ?? [],
          contextProjectId: s.contextProjectId,
        },
        assistantWorkspaceId: listWorkspaceId,
        membershipClearance: membership!.clearance,
        membershipCompartments: membership!.compartments,
        membershipProjectIds: membership!.projectIds,
        departmentAccess: membership!.departmentAccess,
        now,
      }).readable)
      readable.push(...admitted.slice(0, pageSize - readable.length))
      const last = result.rows.at(-1)
      if (!archived || result.rows.length < pageSize || !last) break
      listParams[cursorIndex - 1] = new Date(last.lastActiveAt).toISOString()
      listParams[cursorIndex] = last.id
      }


      // A disconnected list stops its optional title work (optional-evidence.ts).
      const titleAbort=new AbortController();res.once('close',()=>{if(!res.writableFinished)titleAbort.abort()})
      const titles=await sessionTitleProjections({claims:titleClaims,sessionIds:readable.map(s=>s.id),signal:titleAbort.signal})
      const channelNames = listWorkspaceId && opts.resolveChannelNames
        ? await opts.resolveChannelNames({ userId: user.id, workspaceId: listWorkspaceId, rows: readable }).catch(() => new Map<string, string>())
        : new Map<string, string>()
      const currentTiers = conversationReadersActive() ? await readConversationMemberTiers(user.id, readable.map(row => row.id)) : null
      res.json(readable.filter(row => !currentTiers || currentTiers.has(row.id)).map((s) => ({
        id: s.id,
        ...(s.recoveredFromSessionId ? {recoveredFromSessionId:s.recoveredFromSessionId} : {}),
        title: titles.get(s.id)?.title ?? 'New Chat',
        titleRevisionId: titles.get(s.id)?.titleRevisionId ?? null,
        channelId: s.channelId,
        ...(channelNames.has(s.id) ? { channelName: channelNames.get(s.id) } : {}),
        lastActive: s.lastActiveAt,
        // The minting surface (or null pre-migration). The Chat app's rail
        // splits on it — chat-origin rows are "Chats", the rest are the
        // dock's ambient threads under "Other conversations".
        appOrigin: s.appOrigin,
        // The session's BOUND assistant. Under `scope=workspace` rows span
        // assistants, so the caller needs it; on the per-assistant path it
        // simply echoes the requested id.
        assistantId: s.assistantId,
        // Where the conversation happened (`web`, `telegram`, `slack`, ...).
        // Always echoed; only `channels=all` returns anything but web.
        channelType: s.channelType,
        contextGroupId: s.contextGroupId,
        contextProjectId: s.contextProjectId,
        // The turn slot, so the rail's working pulse reads personal rows the
        // same way it reads rooms (chat-parity T4).
        status: s.status,turnId:s.turnId??null,turnEndReason:s.turnEndReason??null,
        // What the Chat app renders from (chat-parity T1): a personal chat is
        // a room with one human, never worked out from which list it is in.
        policy: clientSessionPolicy(policyFor(s)),
        humanCount: 1,
      })))
    } catch (err) {
      console.error('Sessions list error:', err)
      res.status(500).json({ error: 'Failed to load sessions' })
    }
  })

  /**
   * GET /api/sessions/workspace?workspaceId=X — the Chat app's Workspace view.
   *
   * A SEPARATE query from the owner-scoped list above, deliberately. That
   * query's `visibility = 'owner'` filter is load-bearing (its comment explains
   * why) and relaxing it would leak every doc comment thread and feed draft
   * into everyone's recents. Shared chats are their own list with their own
   * predicate: `visibility='workspace' AND channel_type='web' AND
   * app_origin='chat'`, scoped to the workspace, clearance-filtered against
   * the caller's membership clearance, `last_active_at DESC`.
   *
   * A member below a session's clearance simply never sees the row — there is
   * no "you lack clearance" state, because the existence of the conversation
   * is itself the thing being withheld.
   *
   * Spec: docs/architecture/features/chat-app.md → "Workspace view".
   */
  router.get('/workspace', async (req, res) => {
    const titleClaims=pinSessionTitleClaims(req)
    res.setHeader('Cache-Control','no-store')
    try {
      const archiveFilter = archiveListQuery.safeParse(req.query)
      if (!archiveFilter.success) {
        res.status(400).json({ error: 'Invalid session archive filter' }); return
      }
      const archived = archiveFilter.data.archived === 'true'
      const jwtUserId = (req as { userId?: string }).userId
      const user = await resolveUser(jwtUserId)
      if (!user) { res.json([]); return }

      const workspaceId = req.query.workspaceId as string | undefined
      if (!workspaceId) {
        res.status(400).json({ error: 'Missing workspaceId' })
        return
      }

      // Membership + clearance in one read. Non-members get 403 rather than an
      // empty list: "you are not in this workspace" is not the same answer as
      // "this workspace has no shared chats", and conflating them makes a
      // broken workspace switch look like an empty feature.
      const membership = await getWorkspaceMembershipWithReadScopeSystem(user.id, workspaceId)
      if (!membership) {
        res.status(403).json({ error: 'Not a member of this workspace' })
        return
      }

      const projectFilter = req.query.contextProjectId
      const before = req.query.before as string | undefined
      const beforeId = req.query.beforeId as string | undefined
      const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
      if ((projectFilter !== undefined && projectFilter !== 'general' && (typeof projectFilter !== 'string' || !uuid.test(projectFilter)))
        || (!!before !== !!beforeId) || (before && (!Number.isFinite(Date.parse(before)) || !uuid.test(beforeId!)))) {
        res.status(400).json({ error: 'Invalid session scope or cursor' }); return
      }
      const archiveIds = await listSessionArchiveIds(user.id)
      if (archived && archiveIds.length === 0) { res.json([]); return }
      type RailRow = {
        id: string; title: string | null; channelId: string
        lastActiveAt: Date; status: string;turnId?:string|null;turnEndReason?:string|null
        starterUserId: string; effectiveClearance: string | null
        assistantId: string | null; visibility: string | null; mode: string | null
        contextGroupId: string | null; contextProjectId: string | null
        contextCompartments: string[] | null
        channelType: string; anchorKind: string; roomCapture: boolean; recordingRevision: number | null
        appOrigin: string | null
      }
      const visible: RailRow[] = []
      let cursorDate = before ?? null
      let cursorId = beforeId ?? null
      const now = new Date()
      // Scan through denied rows, applying the exact open gate before the
      // visible page limit. Busy Projects cannot starve another Project.
      while (visible.length < 50) {
      const result = await query<RailRow>(
        `SELECT s.id, NULL::text AS title, s.channel_id AS "channelId",
                s.channel_type AS "channelType", s.anchor_kind AS "anchorKind",
                s.app_origin AS "appOrigin",
                s.room_capture AS "roomCapture", s.recording_revision AS "recordingRevision",
                s.last_active_at AS "lastActiveAt", s.status,native_session_public_turn_id(s.workspace_id,s.id,s.last_turn_lease_token) AS "turnId",s.turn_end_reason AS "turnEndReason",
                s.user_id AS "starterUserId",
                s.effective_clearance AS "effectiveClearance",
                CASE WHEN public.assistant_visible_to_member($6,s.assistant_id) THEN s.assistant_id END AS "assistantId",
                s.visibility, s.mode,
                s.context_group_id AS "contextGroupId",
                s.context_project_id AS "contextProjectId",
                s.context_compartments AS "contextCompartments"
           FROM (SELECT * FROM sessions WHERE session_recording_read_allowed(id) AND feed_draft_audience_allowed(id)) s
           JOIN assistants a ON a.id = s.assistant_id
          WHERE a.workspace_id = $1 AND public.assistant_placement_visible($6,a.id)
            AND ${sessionKindSql.railRoom('s')}
            AND s.id ${archived ? '= ANY' : '<> ALL'}($5::uuid[])
            AND ($2::text IS NULL OR ($2='general' AND s.context_project_id IS NULL) OR s.context_project_id::text=$2)
            AND ($3::timestamptz IS NULL OR (s.last_active_at,s.id)<($3::timestamptz,$4::uuid))
          ORDER BY s.last_active_at DESC,s.id DESC
          LIMIT 100`,
        [workspaceId, projectFilter ?? null, cursorDate, cursorId, archiveIds, user.id],
      )

      // The list never outruns the read gate (L4): the same decision the
      // gate applies (clearance AND current Team/Project/department reach),
      // so a room the caller could not open is not listed, title and all.
      const currentTiers = conversationReadersActive()
        ? await readConversationMemberTiers(user.id, result.rows.map(row => row.id)) : null
      const admitted = result.rows.filter((r) => currentTiers ? currentTiers.has(r.id) : decideSessionRead({
        callerUserId: user.id,
        session: {
          userId: r.starterUserId,
          visibility: r.visibility,
          mode: r.mode,
          effectiveClearance: r.effectiveClearance,
          contextCompartments: r.contextCompartments ?? [],
          contextProjectId: r.contextProjectId,
        },
        assistantWorkspaceId: workspaceId,
        membershipClearance: membership.clearance,
        membershipCompartments: membership.compartments,
        membershipProjectIds: membership.projectIds,
        departmentAccess: membership.departmentAccess,
        now,
      }).readable)
      visible.push(...admitted.slice(0, 50 - visible.length))
      const last = result.rows.at(-1)
      if (result.rows.length < 100 || !last) break
      cursorDate = new Date(last.lastActiveAt).toISOString()
      cursorId = last.id
      }


      // Starter identity for the "Started by" chip. One batched lookup;
      // `users` RLS is own-row only, so this is a system read — membership
      // above already authorized seeing who is in this workspace.
      const profiles = await getUserProfilesByIds(visible.map((r) => r.starterUserId))
      // D2: addressing follows the humans in each room, the caller counted.
      // Best-effort: an unknown count leaves a room mention-gated.
      const humans = await countSessionHumans(visible.map((r) => r.id), user.id)
        .catch((err) => {
          console.warn('[sessions] room human count failed (rooms stay mention-gated):', err)
          return new Map<string, number>()
        })
      // A disconnected list stops its optional title work (optional-evidence.ts).
      const titleAbort=new AbortController();res.once('close',()=>{if(!res.writableFinished)titleAbort.abort()})
      const titles=await sessionTitleProjections({claims:titleClaims,sessionIds:visible.map(s=>s.id),signal:titleAbort.signal})
      const currentTiers = conversationReadersActive() ? await readConversationMemberTiers(user.id, visible.map(row => row.id)) : null
      res.json(visible.filter(row => !currentTiers || currentTiers.has(row.id)).map((s) => ({
        id: s.id,
        title: titles.get(s.id)?.title ?? 'New Chat',
        titleRevisionId: titles.get(s.id)?.titleRevisionId ?? null,
        channelId: s.channelId,
        lastActive: s.lastActiveAt,
        status: s.status,turnId:s.turnId??null,turnEndReason:s.turnEndReason??null,
        startedByUserId: s.starterUserId,
        startedByName: profiles.get(s.starterUserId)?.name ?? null,
        startedByAvatarUrl: profiles.get(s.starterUserId)?.avatarUrl ?? null,
        // The room's bound assistant — the client's avatar / mention / Ask
        // labels resolve from it (rooms may bind any workspace assistant at
        // creation, not just the primary).
        assistantId: s.assistantId,
        contextGroupId: s.contextGroupId,
        contextProjectId: s.contextProjectId,
        // A converged group on another transport (multiplayer-chat T10): the
        // rail badges it, and its brain capture is an admin setting (D4).
        transport: classifySession(s).transport,
        ...(classifySession(s).anchor.kind === 'channel' && s.recordingRevision == null ? { roomCapture: s.roomCapture } : {}),
        humanCount: humans.get(s.id) ?? null,
        policy: clientSessionPolicy(sessionPolicy(classifySession(s), { humanCount: humans.get(s.id) })),
      })))
    } catch (err) {
      console.error('Workspace sessions list error:', err)
      res.status(500).json({ error: 'Failed to load workspace chats' })
    }
  })

  /**
   * POST /api/sessions/workspace — start a workspace-shared chat.
   * Body: { workspaceId: string }
   *
   * An explicit create (rather than a `shared: true` flag on the first
   * `POST /api/chat`) so the session exists — and is listable by teammates —
   * from the moment the user starts it, not from the moment they happen to
   * send their first message.
   *
   * Any workspace member may create one; the session's read floor is the
   * assistant's clearance, so a shared chat can never be more readable than
   * the assistant it runs on.
   */
  // Explicit authenticated personal chat creation/resumption. This route is
  // mounted by the production session router; proof never comes from JSON.
  router.post('/personal', async (req, res) => {
    if (!req.userId || !req.authSessionId || req.authVersion === undefined) return void res.status(401).json({ error: 'authenticated_session_required' })
    const parsed = z.object({
      assistantId: z.string().uuid(), workspaceId: z.string().uuid(), channelId: z.string().uuid(),
      contextGroupId: z.string().uuid().nullable().optional(), contextProjectId: z.string().uuid().nullable().optional(),
      expectedPolicyRevision: z.string().regex(/^\d+$/).optional(),
    }).strict().safeParse(req.body)
    if (!parsed.success) return void res.status(400).json({ error: 'invalid_personal_session_request' })
    try {
      const session = await createPersonalWebSession({ ...parsed.data, userId: req.userId, channelType: 'web', appOrigin: 'chat' },
        { actorUserId: req.userId, authSessionId: req.authSessionId, authVersion: req.authVersion })
      res.status(201).json({ session })
    } catch (error) {
      if (error instanceof PersonalChatAccessError) return void res.status(error.status).json({ error: error.code, code: error.refusalCode, message: error.userMessage })
      if (error instanceof WorkspaceAccessError) return void res.status(error.status).json({ error: error.code })
      if (error instanceof ContextNotAvailableError) return void res.status(404).json({ error: error.code })
      throw error
    }
  })

  router.post('/workspace', async (req, res) => {
    try {
      const jwtUserId = (req as { userId?: string }).userId
      const user = await resolveUser(jwtUserId)
      if (!user) { res.status(401).json({ error: 'Unauthorized' }); return }

      const { workspaceId, assistantId, contextGroupId, contextProjectId, expectedPolicyRevision } = req.body as {
        workspaceId?: string
        assistantId?: string
        contextGroupId?: string | null
        contextProjectId?: string | null
        expectedPolicyRevision?: string
      }
      if (expectedPolicyRevision !== undefined && typeof expectedPolicyRevision !== 'string') {
        res.status(400).json({ error: 'invalid_policy_revision' }); return
      }
      if (!workspaceId) {
        res.status(400).json({ error: 'Missing workspaceId' })
        return
      }

      // Which assistant the room binds to. The starter may pick ANY
      // workspace assistant at creation (the binding stays per-room for its
      // lifetime — per-turn multi-assistant routing is the separate P3
      // work); omitted → the workspace primary. `getUserAssistant` is the
      // access check; the workspace guard stops a stale client id from
      // binding another workspace's assistant into this room.
      // `getWorkspacePrimaryAssistant` is membership-checked, so the default
      // path is both "which assistant" and "may this user be here".
      let assistant: { id: string; workspaceId?: string | null } | null = null
      if (assistantId) {
        const candidate = await getUserAssistant(user.id, assistantId)
        if (!candidate || candidate.workspaceId !== workspaceId) {
          res.status(403).json({ error: 'Assistant not available in this workspace' })
          return
        }
        assistant = candidate
      } else {
        assistant = await getWorkspacePrimaryAssistant(user.id, workspaceId)
      }
      if (!assistant) {
        res.status(403).json({ error: 'Not a member of this workspace' })
        return
      }

      const clearanceRow = await query<TurnScopeAssistant>(
        `SELECT id, workspace_id AS "workspaceId", kind, clearance, compartments,
                default_compartments AS "defaultCompartments",
                team_scope_mode AS "teamScopeMode",
                default_workspace_group_id AS "defaultWorkspaceGroupId",
                project_scope_mode AS "projectScopeMode",
                default_project_id AS "defaultProjectId"
           FROM assistants WHERE id = $1`,
        [assistant.id],
      )
      const scopedAssistant = clearanceRow.rows[0]
      const requestedContext = contextGroupId !== undefined || contextProjectId !== undefined
      if (requestedContext) {
        try {
          if (contextGroupId || contextProjectId) {
            await assertContextActivationReady(workspaceId)
          }
          if (!scopedAssistant) throw new ContextNotAvailableError('workspace', 'not_found')
          await resolveTurnScopeSystem({
            userId: user.id,
            assistant: scopedAssistant,
            workspaceId,
            session: {
              contextGroupId: contextGroupId ?? null,
              contextProjectId: contextProjectId ?? null,
            },
          })
        } catch (error) {
          const code = (error as { code?: string }).code
          res.status(code === 'context_activation_blocked' ? 409 : 404).json({
            error: code ?? 'context_not_available',
            ...((error as { failedChecks?: string[] }).failedChecks
              ? { failedChecks: (error as { failedChecks: string[] }).failedChecks }
              : {}),
          })
          return
        }
      }

      const session = await createWorkspaceChatSession({
        assistantId: assistant.id,
        starterUserId: user.id,
        ...(jwtUserId ? { authenticatedHuman: true as const } : {}),
        ...(expectedPolicyRevision !== undefined ? { expectedPolicyRevision } : {}),
        workspaceId,
        effectiveClearance: scopedAssistant?.clearance ?? null,
        ...(contextGroupId !== undefined ? { contextGroupId } : {}),
        ...(contextProjectId !== undefined ? { contextProjectId } : {}),
      })

      res.status(201).json({
        id: session.id,
        title: session.title ?? 'New Chat',
        channelId: session.channelId,
        lastActive: session.lastActiveAt,
        status: session.status,turnId:session.turnId??null,turnEndReason:session.turnEndReason??null,
        startedByUserId: user.id,
        assistantId: session.assistantId,
        contextGroupId: session.contextGroupId,
        contextProjectId: session.contextProjectId,
        // A fresh room has one human, its starter (chat-parity D2).
        humanCount: 1,
        policy: clientSessionPolicy(policyFor(session, { humanCount: 1 })),
      })
    } catch (err) {
      if (['40001', '40P01'].includes((err as { code?: string }).code ?? '')) {
        res.status(409).json({ error: 'access_policy_conflict' }); return
      }
      if (err instanceof WorkspaceAccessError) {
        res.status(err.status).json({ error: err.code }); return
      }
      if (err instanceof ContextNotAvailableError) {
        res.status(404).json({ error: err.code }); return
      }
      console.error('Workspace session create error:', err)
      res.status(500).json({ error: 'Failed to start a workspace chat' })
    }
  })

  /**
   * PUT /api/sessions/:id/context
   *
   * The only context mutation path for an existing conversation. It is
   * intentionally limited to the creator and to sessions with no messages;
   * after the first message the immutable binding is part of the security
   * boundary and cannot be changed by a generic session patch.
   */
  router.put('/:id/context', async (req, res) => {
    try {
      const user = await resolveUser((req as { userId?: string }).userId)
      if (!user) { res.status(401).json({ error: 'Unauthorized' }); return }

      const { contextGroupId, contextProjectId } = req.body as {
        contextGroupId?: string | null
        contextProjectId?: string | null
      }
      if (contextGroupId === undefined && contextProjectId === undefined) {
        res.status(400).json({ error: 'Missing context binding' })
        return
      }

      const sessionResult = await query<TurnScopeAssistant & {
        sessionId: string
        contextGroupId: string | null
        contextProjectId: string | null
        messageCount: number
      }>(
        `SELECT s.id AS "sessionId", s.context_group_id AS "contextGroupId",
                s.context_project_id AS "contextProjectId",
                (SELECT count(*)::int FROM session_messages sm WHERE sm.session_id = s.id) AS "messageCount",
                a.id, a.workspace_id AS "workspaceId", a.kind, a.clearance, a.compartments,
                a.default_compartments AS "defaultCompartments",
                a.team_scope_mode AS "teamScopeMode",
                a.default_workspace_group_id AS "defaultWorkspaceGroupId",
                a.project_scope_mode AS "projectScopeMode",
                a.default_project_id AS "defaultProjectId"
           FROM (SELECT * FROM sessions WHERE feed_draft_audience_allowed(id)) s
           JOIN assistants a ON a.id = s.assistant_id
          WHERE s.id = $1 AND s.user_id = $2 AND ${sessionKindSql.memberHistoryVisible('s', '$2')}`,
        [req.params.id, user.id],
      )
      const session = sessionResult.rows[0]
      if (!session) { res.status(404).json({ error: 'not_found' }); return }
      if (session.messageCount > 0) {
        res.status(409).json({ error: 'context_locked' })
        return
      }

      const nextGroupId = contextGroupId === undefined ? session.contextGroupId : contextGroupId
      const nextProjectId = contextProjectId === undefined ? session.contextProjectId : contextProjectId
      try {
        if (nextGroupId || nextProjectId) {
          await assertContextActivationReady(session.workspaceId!)
        }
        await resolveTurnScopeSystem({
          userId: user.id,
          assistant: session,
          workspaceId: session.workspaceId,
          session: {
            contextGroupId: nextGroupId,
            contextProjectId: nextProjectId,
          },
        })
      } catch (error) {
        const code = (error as { code?: string }).code
        res.status(code === 'context_activation_blocked' ? 409 : 404).json({
          error: code ?? 'context_not_available',
          ...((error as { failedChecks?: string[] }).failedChecks
            ? { failedChecks: (error as { failedChecks: string[] }).failedChecks }
            : {}),
        })
        return
      }

      const updated = await query<{ contextGroupId: string | null; contextProjectId: string | null }>(
        `UPDATE sessions
            SET context_group_id = $3,
                context_project_id = $4,
                context_binding_origin = 'explicit',
                context_locked_at = CASE
                  WHEN $3::uuid IS NOT NULL OR $4::uuid IS NOT NULL THEN now()
                  ELSE NULL
                END
          WHERE id = $1 AND user_id = $2
            AND NOT EXISTS (SELECT 1 FROM session_messages WHERE session_id = sessions.id)
        RETURNING context_group_id AS "contextGroupId",
                  context_project_id AS "contextProjectId"`,
        [session.sessionId, user.id, nextGroupId, nextProjectId],
      )
      if (!updated.rows[0]) { res.status(409).json({ error: 'context_locked' }); return }
      res.json(updated.rows[0])
    } catch (error) {
      console.error('Session context update error:', error)
      res.status(500).json({ error: 'Failed to update session context' })
    }
  })

  /**
   * GET /api/sessions/by-channel?assistantId=X&channelId=Y[&channelType=web]
   *
   * Lookup an existing session by its identity tuple — does NOT create one.
   * Used by feed-web's tuning chat and per-draft iteration chat to resume
   * a sticky session when the surface is reopened. Returns 404 when the
   * tuple has never been used. Channel type defaults to 'web'.
   */
  router.get('/by-channel', async (req, res) => {
    const titleClaims=pinSessionTitleClaims(req)
    res.setHeader('Cache-Control','no-store')
    try {
      const jwtUserId = (req as { userId?: string }).userId
      const user = await resolveUser(jwtUserId)
      if (!user) { res.status(404).json({ error: 'No session' }); return }

      const assistantId = req.query.assistantId as string | undefined
      const channelId = req.query.channelId as string | undefined
      const channelType = (req.query.channelType as string | undefined) ?? 'web'

      if (!assistantId || !channelId) {
        res.status(400).json({ error: 'Missing assistantId or channelId' })
        return
      }

      // Verify the user actually owns/has access to the assistant before
      // we leak any session ids. getUserAssistant returns null when the
      // user doesn't have access.
      const assistant = await getUserAssistant(user.id, assistantId)
      if (!assistant) { res.status(404).json({ error: 'No session' }); return }

      const session = await findSessionByChannel({
        assistantId: assistant.id,
        userId: user.id,
        channelType,
        channelId,
      })
      if (!session || (conversationReadersActive() && await gateSessionRead(user.id, session))) {
        res.status(404).json({ error: 'No session' }); return
      }

      const title=await sessionTitleProjection({claims:titleClaims,sessionId:session.id})
      res.json({
        id: session.id,
        assistantId: session.assistantId,
        channelType: session.channelType,
        channelId: session.channelId,
        title: title.title,
        titleRevisionId: title.titleRevisionId,
        lastActive: session.lastActiveAt,
      })
    } catch (err) {
      console.error('Session by-channel error:', err)
      res.status(500).json({ error: 'Failed to lookup session' })
    }
  })

  /**
   * GET /api/sessions/:id — the session read (chat-parity T1).
   *
   * One conversation's summary plus the policy flags and `humanCount` the
   * Chat app renders from, for a thread that is not (yet) in a list the
   * client holds: a deep link, a room shared a moment ago, a just-minted
   * chat. Same read gate as `/:id/messages`; a session the caller cannot
   * read is a 404, never a "forbidden" that confirms it exists. Reads
   * without touching `last_active_at`.
   */
  router.get('/:id', async (req, res) => {
    const titleClaims=pinSessionTitleClaims(req)
    res.setHeader('Cache-Control','no-store')
    try {
      const jwtUserId = (req as { userId?: string }).userId
      const user = await resolveUser(jwtUserId)
      if (!user) { res.status(401).json({ error: 'Unauthorized' }); return }
      const id = String(req.params.id ?? '')
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
        res.status(404).json({ error: 'Session not found' }); return
      }
      const session = await readSessionById(id)
      if (!session) { res.status(404).json({ error: 'Session not found' }); return }
      const denied = await gateSessionRead(user.id, session)
      if (denied) { res.status(404).json({ error: 'Session not found' }); return }
      const actor = conversationSettingsActive() ? nativeSettingsActor(req) : null
      const detail = await sessionDetail(session, user.id, titleClaims)
      const metadata = actor ? await readConversationVisibility(actor, session.id) : null
      if (actor && !metadata) { res.status(404).json({ error: 'Session not found' }); return }
      res.json({ ...detail, ...metadata })
    } catch (err) {
      console.error('Session read error:', err)
      res.status(500).json({ error: 'Failed to load session' })
    }
  })

  for (const [setting, mutate] of Object.entries(settingsMutations)) {
    router.patch(`/:id/${setting}`, async (req, res) => {
      res.setHeader('Cache-Control', 'no-store')
      if (!conversationSettingsActive()) { res.status(404).json({ error: 'Session not found' }); return }
      const actor = nativeSettingsActor(req)
      if (!actor) { res.status(401).json({ error: 'authenticated_session_required' }); return }
      const id = z.string().uuid().safeParse(req.params.id)
      if (!id.success) { res.status(404).json({ error: 'Session not found' }); return }
      try {
        // Settings return version receipts even when a change removes read
        // access. Do not disclose or modify a hidden DM through that route.
        const visible = await query(
          `SELECT 1 FROM sessions s WHERE s.id=$1 AND ${sessionKindSql.memberHistoryVisible('s', '$2')}`,
          [id.data, actor.userId])
        if (!visible.rows.length) throw new ConversationVisibilityError('conversation_access_denied', 403)
        const result = await mutate(actor, id.data, req.body)
        if (result.version !== req.body.expectedVersion) {
          publishSessionEvent({ kind: 'conversation_access_changed', sessionId: id.data, payload: { version: result.version } })
          void query<{ id: string }>('SELECT workspace_id AS id FROM conversation_envelopes WHERE session_id=$1', [id.data])
            .then(workspace => notifyWorkspaceChange(workspace.rows[0]?.id, 'session', 'update'))
            .catch(error => console.warn('Conversation workspace refresh failed:', error))
        }
        if (!result.readable) { res.json(result); return }
        const unreadable = { committed: true, readable: false, sessionId: id.data, version: result.version, code: 'conversation_access_denied' }
        const session = await readSessionById(id.data)
        if (!session || await gateSessionRead(actor.userId, session)) { res.json(unreadable); return }
        const detail = await sessionDetail(session, actor.userId, pinSessionTitleClaims(req))
        const metadata = await readConversationVisibility(actor, id.data)
        res.json(metadata ? { ...detail, ...metadata } : unreadable)
      } catch (error) {
        if (error instanceof z.ZodError) { res.status(400).json({ error: 'Invalid conversation settings' }); return }
        if (error instanceof ConversationVisibilityError) { res.status(error.status).json({ error: error.code, code: error.code }); return }
        console.error('Conversation settings update failed:', error)
        res.status(500).json({ error: 'Failed to update conversation settings' })
      }
    })
  }

  /**
   * Per-viewer organization only; the canonical read gate still applies.
   */
  router.patch('/:id/archive', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    try {
      const userId = (req as { userId?: string }).userId
      if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return }
      const body = z.object({ archived: z.boolean() }).strict().safeParse(req.body)
      if (!body.success) { res.status(400).json({ error: 'Invalid archive request' }); return }
      const id = z.string().uuid().safeParse(req.params.id)
      if (!id.success) { res.status(404).json({ error: 'Session not found' }); return }
      const session = await readSessionById(id.data)
      if (!session || await gateSessionRead(userId, session)) {
        res.status(404).json({ error: 'Session not found' }); return
      }
      if (body.data.archived) {
        await queryWithRLS(userId, `INSERT INTO session_archives(user_id,session_id) VALUES($1,$2)
          ON CONFLICT (user_id,session_id) DO NOTHING`, [userId, session.id])
      } else {
        await queryWithRLS(userId, 'DELETE FROM session_archives WHERE user_id=$1 AND session_id=$2', [userId, session.id])
      }
      res.json({ archived: body.data.archived })
    } catch (err) {
      console.error('Session archive error:', err)
      res.status(500).json({ error: 'Failed to update session archive' })
    }
  })

  /** Rename with a manual override so the auto-titler leaves it alone. */
  router.patch('/:id', async (req, res) => {
    const titleClaims=pinSessionTitleClaims(req)
    res.setHeader('Cache-Control','no-store')
    try {
      const sessionId = req.params.id
      const { title } = req.body as { title?: string }

      if (!title || typeof title !== 'string') {
        res.status(400).json({ error: 'Missing title' })
        return
      }
      const trimmed = title.trim()
      if (trimmed.length === 0) {
        res.status(400).json({ error: 'Title cannot be empty' })
        return
      }
      if (trimmed.length > 200) {
        res.status(400).json({ error: 'Title too long (max 200 chars)' })
        return
      }

      // Rename authority is the `lifecycle` row of sessionPolicy (L11): the
      // owner of a personal session; any participant who can read a
      // workspace session (a shared thread nobody but its starter can
      // retitle is a shared thread with a private owner).
      const sessionResult = await query<{
        id: string
        userId: string
        mode: string | null
        visibility: string | null
        channelType: string
        anchorKind: string
        appOrigin: string | null
        workspaceId: string | null
      }>(
        `SELECT s.id,
                s.user_id as "userId",
                s.mode,
                s.visibility,
                s.channel_type as "channelType",
                s.anchor_kind as "anchorKind",
                s.app_origin as "appOrigin",
                a.workspace_id as "workspaceId"
           FROM (SELECT * FROM sessions WHERE feed_draft_audience_allowed(id)) s
           LEFT JOIN assistants a ON a.id = s.assistant_id
          WHERE s.id = $1 AND ${sessionKindSql.memberHistoryVisible('s', '$2')}`,
        [sessionId, req.userId ?? null],
      )
      if (sessionResult.rows.length === 0) {
        res.status(404).json({ error: 'Session not found' })
        return
      }
      const session = sessionResult.rows[0]

      const jwtUserId = (req as { userId?: string }).userId
      let allowed = false
      if (jwtUserId) {
        // L11: a personal session is renamed by its owner; a workspace session
        // by any participant who can read it (the read gate, anchor included).
        if (policyFor(session).lifecycle.rename === 'participants') {
          const full = await findSessionById(sessionId)
          allowed = !!full && !(await gateSessionRead(jwtUserId, full))
        } else {
          allowed = session.userId === jwtUserId
        }
      } else {
        const { user: guestUser } = await findOrCreateUser({
          authProvider: 'web-guest',
          authProviderId: 'guest-local',
        })
        if (session.userId === guestUser.id) allowed = true
      }
      if (!allowed) {
        res.status(403).json({ error: 'Not your session' })
        return
      }

      const published=await renameCurrentSessionTitle({claims:titleClaims,sessionId,title:trimmed})
      if(!published){res.status(409).json({error:'Session title changed'});return}
      res.json({ ok: true, title: published.title, titleRevisionId: published.revisionId })
    } catch (err) {
      if(err instanceof DerivedScopeError||isAuthorityChangedError(err)){res.status(403).json({error:'Session title unavailable'});return}
      console.error('Session rename error:', err)
      res.status(500).json({ error: 'Failed to rename session' })
    }
  })

  router.delete('/:id', async (req, res) => {
    try {
      const sessionId = req.params.id

      // 1. Verify session exists and get ownership info
      const sessionResult = await query<{
        id: string; userId: string; status: string; channelType: string
        mode: string | null; visibility: string | null; appOrigin: string | null
        anchorKind: string
        workspaceId: string | null
      }>(
        `SELECT s.id, s.user_id as "userId", s.status,
                s.channel_type as "channelType", s.mode, s.visibility, s.anchor_kind as "anchorKind",
                s.app_origin as "appOrigin",
                a.workspace_id as "workspaceId"
           FROM (SELECT * FROM sessions WHERE feed_draft_audience_allowed(id)) s
           LEFT JOIN assistants a ON a.id = s.assistant_id
          WHERE s.id = $1 AND ${sessionKindSql.memberHistoryVisible('s', '$2')}`,
        [sessionId, req.userId ?? null],
      )

      if (sessionResult.rows.length === 0) {
        res.status(404).json({ error: 'Session not found' })
        return
      }

      const session = sessionResult.rows[0]

      // 2. Verify delete authority (sessionPolicy lifecycle row, L11).
      const jwtUserId = (req as { userId?: string }).userId
      if (jwtUserId) {
        // L11, D9: a personal session is deleted by its owner; a workspace
        // session by a workspace admin, whoever started it (its `user_id`
        // means "created by" and grants nothing). The anchor's cascade runs
        // through the foreign keys (a doc thread takes its `comment_threads`
        // row and every comment with it).
        let allowed = false
        if (policyFor(session).lifecycle.delete === 'admin') {
          if (session.workspaceId) {
            const role = await getWorkspaceRoleSystem(jwtUserId, session.workspaceId)
            allowed = role === 'admin' || role === 'owner'
          }
        } else {
          allowed = session.userId === jwtUserId
        }
        if (!allowed) {
          res.status(403).json({ error: 'Not your session' })
          return
        }
      } else {
        // Guest — verify session belongs to the guest user
        const { user: guestUser } = await findOrCreateUser({
          authProvider: 'web-guest',
          authProviderId: 'guest-local',
        })
        if (session.userId !== guestUser.id) {
          res.status(403).json({ error: 'Not your session' })
          return
        }
      }

      // 3. Block deleting a running session
      if (session.status === 'running') {
        res.status(409).json({ error: 'Cannot delete a session that is currently running. Try again in a moment.' })
        return
      }

      // 4. Delete the session. session_messages / tool_result_cache /
      // file_cache cascade. usage_tracking is intentionally PRESERVED: its
      // session_id FK is ON DELETE SET NULL (migration 253), so the billing /
      // credit / COGS ledger survives history deletion. Deleting it here (the
      // old "defense in depth") erased real cost and let anyone zero their
      // credit usage by clearing chat — and it's what made doc authoring
      // un-billable, since its transient sessions wiped their own per-turn
      // rows on cleanup. The credit derivation counts the now-orphaned
      // main_response rows. See cost-and-pricing.md → "Credit accounting".
      await query(`DELETE FROM sessions WHERE id = $1`, [sessionId])

      res.json({ ok: true })
    } catch (err) {
      console.error('Session delete error:', err)
      res.status(500).json({ error: 'Failed to delete session' })
    }
  })

  // ── Turn trace (the audit read model; plan §9) ────────────────
  // Post-epoch turns resolve their full turn_events trace; pre-epoch
  // turns compose a best-effort legacy view from session_messages +
  // usage_tracking (fidelity: 'legacy', permanent - never backfilled).
  // Read access = session read access (gateSessionRead), and the trace
  // must belong to the session in the URL - a member of one session can
  // never walk another session's traces by message-id guessing.
  router.get('/:id/turns/:messageId/trace', async (req, res) => {
    try {
      const jwtUserId = (req as { userId?: string }).userId
      if (!jwtUserId) {
        res.status(401).json({ error: 'Unauthorized' })
        return
      }
      const session = await findSessionById(req.params.id)
      if (!session) {
        res.status(404).json({ error: 'Session not found' })
        return
      }
      const denied = await gateSessionRead(jwtUserId, session)
      if (denied) {
        res.status(denied.status).json({ error: denied.error })
        return
      }
      const trace = await getTurnTrace(req.params.messageId)
      if (!trace || trace.sessionId !== req.params.id) {
        res.status(404).json({ error: 'No trace for this turn' })
        return
      }
      res.json(trace)
    } catch (err) {
      console.error('[sessions] turn trace failed:', err)
      res.status(500).json({ error: 'Failed to load turn trace' })
    }
  })

  // Ledger payload fetch - the ONLY content path (D1: operators see shape
  // and pointers; this member-gated route is where bytes come out).
  router.get('/:id/turns/payloads/:hash', async (req, res) => {
    try {
      const jwtUserId = (req as { userId?: string }).userId
      if (!jwtUserId) {
        res.status(401).json({ error: 'Unauthorized' })
        return
      }
      const session = await findSessionById(req.params.id)
      if (!session) {
        res.status(404).json({ error: 'Session not found' })
        return
      }
      const denied = await gateSessionRead(jwtUserId, session)
      if (denied) {
        res.status(denied.status).json({ error: denied.error })
        return
      }
      const ws = await query<{ workspace_id: string | null }>(
        `SELECT workspace_id FROM assistants WHERE id = $1`,
        [session.assistantId],
      )
      const workspaceId = ws.rows[0]?.workspace_id ?? null
      const payload = await getLedgerPayloadStore().get(workspaceId, req.params.hash)
      if (!payload) {
        res.status(404).json({ error: 'Unknown payload' })
        return
      }
      if ('erased' in payload) {
        res.status(410).json({ erased: true })
        return
      }
      res.type(payload.mediaType).send(payload.content)
    } catch (err) {
      console.error('[sessions] payload fetch failed:', err)
      res.status(500).json({ error: 'Failed to load payload' })
    }
  })

  router.get('/:id/messages', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    try {
      const jwtUserId = (req as { userId?: string }).userId
      if (!jwtUserId) {
        res.status(401).json({ error: 'Unauthorized' })
        return
      }

      if (conversationReadersActive()) {
        const actor = nativeSettingsActor(req)
        if (!actor) { res.status(401).json({ error: 'authenticated_session_required' }); return }
        const id = z.string().uuid().safeParse(req.params.id)
        if (!id.success) { res.status(404).json({ error: 'Session not found' }); return }
        res.json(await readNativeConversationHistory(actor, id.data))
        return
      }

      // Workspace-shared sessions need an explicit auth branch: the session's
      // user_id is the original starter, so a per-message history read for a
      // teammate would otherwise fail. `gateSessionRead` authorizes any
      // workspace member at/above the session's `effective_clearance` for a
      // `visibility='workspace'` (doc comment threads, migration 223) or
      // `mode='draft'` session; every other session stays owner-only. See
      // docs/plans/doc-brain-distillation.md → "Session model".
      const session = await readSessionById(req.params.id)
      if (!session) {
        res.status(404).json({ error: 'Session not found' })
        return
      }
      const denied = await gateSessionRead(jwtUserId, session)
      if (denied) {
        res.status(denied.status).json({ error: denied.error })
        return
      }

      if (req.authSessionId && req.authVersion !== undefined && session.userId === jwtUserId
        && usesPrivateChatPresentation(session)) {
        const messages = await readPrivateChatPresentation({ sessionId: session.id,
          claims: { userId: jwtUserId, sessionId: req.authSessionId, authVersion: req.authVersion } })
        res.json(messages)
        return
      }
      const authority = await resolveSessionTitleAuthority({
        claims: pinSessionTitleClaims(req), sessionId: session.id, readOnly: true,
      })
      const messages = (await readAttendedSessionHistory(authority,session.id)).messages
      // Resolve sender profiles (name + avatar) so the client can attribute
      // *other* members' messages (a comment thread otherwise only knows the
      // current viewer's identity and renders a "?" avatar for everyone else).
      // One batched lookup; `users` RLS is own-row only, so this is a system
      // read — the membership/clearance gate above already authorized the
      // conversation.
      const profiles = await getUserProfilesByIds(
        messages
          .map((m) => m.senderUserId)
          .filter((id): id is string => Boolean(id)),
      )
      // A doc comment thread opened by a GUEST on the public page: its rows are
      // authored by the shared sentinel user, so the profile lookup would name
      // every guest "Canvas Guest". Attribute those rows to the thread's
      // `external_author_name` instead (one system read, comment threads only).
      const guestName =
        classifySession(session).anchor.kind === 'doc_thread'
          ? await guestAuthorNameForSession(session.id)
          : null
      // Profiles and anchor attribution may await other reads. Recheck the
      // original query's sources and caller at the actual response boundary.
      await admitModelOutput({
        ...executionToolContext(authority.execution, { appId: 'native-session-history' }),
        scopeAccumulator: authority.accumulator,
      })
      res.json(messages.map((m) => {
        const guest = guestSenderProfile(m.senderUserId, guestName)
        return {
        id: m.id,
        role: m.role,
        content: m.content,
        timestamp: m.createdAt,
        senderUserId: m.senderUserId,
        senderName: guest ? guest.name : m.senderUserId ? profiles.get(m.senderUserId)?.name ?? null : null,
        senderAvatarUrl: guest ? null : m.senderUserId ? profiles.get(m.senderUserId)?.avatarUrl ?? null : null,
        // The answering assistant per reply (multi-assistant rooms, T9) —
        // the client resolves the avatar from its roster. Null on human rows
        // and pre-390 history (rendered as the session's bound assistant).
        senderAssistantId: m.senderAssistantId,
        publishedSenderName: m.publishedSenderName ?? null,
        // Outbound file attachments (sendFile, migration 273) — rendered
        // as file cards. Omitted when empty to keep the payload lean.
        attachments: m.attachments.length > 0 ? m.attachments : undefined,
        // The quote this message replied to, if any. A text SNAPSHOT, not a
        // link: it renders as the quoted block above the bubble, which is why
        // a reply survives a reload. Null on every ordinary row.
        replyToText: m.replyToText,
        }
      }))
    } catch (err) {
      if (err instanceof WorkspaceAccessError) {
        if (err.code === 'conversation_access_denied') { res.status(err.status).json({ error: err.code, code: err.code }); return }
        res.status(err.status).json({ error: 'Session history is unavailable with your current access', code: 'session_history_unavailable' })
        return
      }
      if (err instanceof DerivedScopeError || isAuthorityChangedError(err)
        || err instanceof Error && 'code' in err && err.code === 'source_access_denied') {
        res.status(403).json({ error: 'Session history is unavailable with your current access', code: 'session_history_unavailable' })
        return
      }
      console.error('Messages load error:', err)
      res.status(500).json({ error: 'Failed to load messages' })
    }
  })

  /**
   * POST /api/sessions/:id/messages — the room POST path (multiplayer chat
   * T2). Body: `{ message: string, replyTo?: { text: string } }`.
   *
   * Persists ONE `role='user'` row with `sender_user_id`, emits
   * `user_message_saved` on the per-session bus so every open viewer fans the
   * post in live, and runs NO turn — posting is free (D2); the assistant
   * speaks only when addressed, via `POST /api/chat` (T3). Never busy-gated:
   * a post during a live turn is accepted and lands as a durable row the next
   * coalesced assembly reads (T4; rows-not-buffers keeps the §7 steering door
   * open).
   *
   * Web rooms ONLY (`sessionPolicy(kind).post`) — a personal chat has
   * no silent-post semantics, and doc threads / feed drafts keep their own
   * lifecycle. Write access = read access (`gateSessionRead`): whoever can
   * read the room can post, attributed.
   */
  /**
   * PATCH /api/sessions/:id/room-capture — switch a converged channel room's
   * brain capture (unified-sessions D4). Body: { enabled: boolean }. A
   * workspace owner or admin only; un-mentioned messages stay in the room's
   * context either way.
   */
  router.patch('/:id/room-capture', async (req, res) => {
    try {
      const user = await resolveUser((req as { userId?: string }).userId)
      if (!user) { res.status(401).json({ error: 'Unauthorized' }); return }
      const parsed = z.object({ enabled: z.boolean() }).strict().safeParse(req.body)
      if (!parsed.success) { res.status(400).json({ error: 'invalid_room_capture_request' }); return }
      const session = await readSessionById(req.params.id)
      if (!session || classifySession(session).anchor.kind !== 'channel') {
        res.status(404).json({ error: 'Session not found' })
        return
      }
      const workspace = (await query<{ workspaceId: string | null }>(
        'SELECT workspace_id AS "workspaceId" FROM assistants WHERE id = $1', [session.assistantId])).rows[0]?.workspaceId
      if (!workspace || !(await isWorkspaceAdmin(user.id, workspace))) {
        res.status(403).json({ error: 'Only a workspace admin can change capture for this group' })
        return
      }
      await setRoomCapture(session.id, parsed.data.enabled)
      res.json({ ok: true, roomCapture: parsed.data.enabled })
    } catch (err) {
      console.error('Room capture update error:', err)
      res.status(500).json({ error: 'Failed to update capture' })
    }
  })

  router.post('/:id/messages', async (req, res) => {
    try {
      const jwtUserId = (req as { userId?: string }).userId
      const user = await resolveUser(jwtUserId)
      if (!user) { res.status(401).json({ error: 'Unauthorized' }); return }

      const raw = (req.body as { message?: unknown })?.message
      const text = typeof raw === 'string' ? raw.trim() : ''
      if (!text) {
        res.status(400).json({ error: 'Missing message' })
        return
      }
      if (text.length > ROOM_POST_MAX_CHARS) {
        res.status(400).json({ error: 'Message too long' })
        return
      }
      // The quote, when this post replies to something. A SNAPSHOT of the
      // quoted text, capped like the post itself — `/api/chat` stores the same
      // field on the addressed path, so a reply reads identically whether or
      // not it happened to summon an assistant. No id is stored: see
      // `_reply-context.ts`. A reply that quotes NOTHING is just a post.
      const rawReply = (req.body as { replyTo?: { text?: unknown } })?.replyTo
      const replyToText =
        typeof rawReply?.text === 'string' && rawReply.text.trim()
          ? rawReply.text.trim().slice(0, ROOM_POST_MAX_CHARS)
          : null

      const session = await findSessionById(req.params.id)
      if (!session) {
        res.status(404).json({ error: 'Session not found' })
        return
      }
      if (!policyFor(session).post) {
        res.status(403).json({ error: 'Posting is only available in workspace chats' })
        return
      }
      const denied = await gateSessionRead(user.id, session)
      if (denied) {
        res.status(denied.status).json({ error: denied.error })
        return
      }

      const assistantResult = await query<TurnScopeAssistant>(
        `SELECT id, workspace_id AS "workspaceId", kind, clearance, compartments,
                default_compartments AS "defaultCompartments",
                team_scope_mode AS "teamScopeMode",
                default_workspace_group_id AS "defaultWorkspaceGroupId",
                project_scope_mode AS "projectScopeMode",
                default_project_id AS "defaultProjectId"
           FROM assistants WHERE id = $1`,
        [session.assistantId],
      )
      const scopedAssistant = assistantResult.rows[0]
      const workspaceId = scopedAssistant?.workspaceId ?? null
      const turnScope = scopedAssistant && workspaceId
        ? await resolveTurnScopeSystem({ userId: user.id, assistant: scopedAssistant, workspaceId, session })
        : null
      const messageScope = turnScope ? sessionMessageInputScope({
        scope: conversationReadersActive() && session.workspaceId === workspaceId
          ? nativeTranscriptWriteScope(turnScope, session) : turnScope,
        workspaceId,
        userId: user.id,
        sharedAudience: true,
      }) : undefined

      const stored = await addSessionMessage({
        sessionId: session.id,
        role: 'user',
        content: [{ type: 'text', text }],
        replyToText,
        senderUserId: user.id,
        scope: messageScope,
      })
      dispatchPersistedWebInput({
        workspaceId, session, userId: user.id, stored, text,
      })
      publishSessionEvent({
        kind: 'user_message_saved',
        sessionId: session.id,
        payload: {
          id: stored.id,
          sequenceNum: stored.sequenceNum,
          senderUserId: user.id,
          content: stored.content,
        },
      })

      // Resolve the room's workspace once — feeds both the ambient-capture
      // hook below and room-mention recording (docs/plans/room-human-mentions.md
      // T-H1/T-H2), which the onRoomPost lookup used to compute for itself
      // alone.
      // Room human @mentions — a silent post still writes an Inbox row for
      // any mentioned teammate (D-H1). No turn runs on this path (D-H2);
      // this only persists a durable notification. A recording failure must
      // not fail the post — the row is already committed — so it's isolated
      // and logged like onRoomPost below (a swallowed failure here silently
      // drops the notification rather than double-posting on retry).
      let unreachableMentions: { id: string; name: string }[] = []
      if (workspaceId) {
        try {
          const mentions = await recordRoomMentionsForMessage({
            binding: session,
            workspaceId,
            sessionId: session.id,
            sessionMessageId: stored.id,
            text,
            actorUserId: user.id,
            sessionClearance: (session.effectiveClearance as Sensitivity | null) ?? null,
          })
          unreachableMentions = mentions.unreachable
          if (mentions.recipientUserIds.length > 0 && opts.onRoomMentionRecorded) {
            try {
              opts.onRoomMentionRecorded({
                workspaceId,
                sessionId: session.id,
                recipientUserIds: mentions.recipientUserIds,
              })
            } catch (err) {
              console.error('[sessions] onRoomMentionRecorded hook failed:', err)
            }
          }
        } catch (err) {
          console.error('[sessions] room mention recording failed:', err)
        }
      }

      // Ambient brain capture (P2) — fire-and-forget so a slow or failing
      // ingest path can never delay the post's 201.
      if (opts.onRoomPost && workspaceId) {
        try {
          opts.onRoomPost({
            sessionId: session.id,
            workspaceId,
            assistantId: session.assistantId,
            senderUserId: user.id,
            senderName: user.name ?? null,
            text,
            effectiveClearance: session.effectiveClearance,
            compartments: session.contextCompartments,
            projectIds: session.contextProjectId ? [session.contextProjectId] : [],
            contextBindingOrigin: session.contextBindingOrigin ?? 'legacy',
            classificationMode: session.classificationMode ?? 'legacy',
          })
        } catch (err) {
          console.error('[sessions] room post capture hook failed:', err)
        }
      }

      res.status(201).json({
        id: stored.id,
        sequenceNum: stored.sequenceNum,
        timestamp: stored.createdAt,
        // D-H4: names matched in the text that could not be reached because
        // they fail the room's clearance. Empty on every ordinary post.
        unreachableMentions,
      })
    } catch (err) {
      console.error('Room post error:', err)
      res.status(500).json({ error: 'Failed to post message' })
    }
  })

  /**
   * PATCH /api/sessions/:id/messages/:messageId — rewrite one of your own room
   * posts in place. Body: `{ message: string }`.
   *
   * The silent half of editing (the other half is `/api/chat` with
   * `truncateFromMessageId`, which destroys and regenerates because it needs a
   * turn). A post nobody was asked to answer is repaired where it stands: no
   * turn runs, the row keeps its id, its sequence and its attribution, and the
   * `user_message_saved` emit fans the new text to every open viewer through
   * the same refetch a new post triggers.
   *
   * Narrower than posting on purpose:
   * - **Your own row only.** Read access lets a member post into the room; it
   *   does not let them rewrite what a teammate said. `gateSessionRead` still
   *   runs first, so a non-member gets the room's own 403/404 either way.
   * - **Plain human text only.** A row carrying anything but text blocks (an
   *   assistant turn's `tool_use` chain, a message with attachments) would be
   *   FLATTENED by a text-block rewrite, so it is refused rather than
   *   silently reshaped.
   */
  router.patch('/:id/messages/:messageId', async (req, res) => {
    try {
      const jwtUserId = (req as { userId?: string }).userId
      const user = await resolveUser(jwtUserId)
      if (!user) { res.status(401).json({ error: 'Unauthorized' }); return }

      const raw = (req.body as { message?: unknown })?.message
      const text = typeof raw === 'string' ? raw.trim() : ''
      if (!text) {
        res.status(400).json({ error: 'Missing message' })
        return
      }
      if (text.length > ROOM_POST_MAX_CHARS) {
        res.status(400).json({ error: 'Message too long' })
        return
      }

      const session = await findSessionById(req.params.id)
      if (!session) {
        res.status(404).json({ error: 'Session not found' })
        return
      }
      if (!policyFor(session).post) {
        res.status(403).json({ error: 'Editing is only available in workspace chats' })
        return
      }
      const denied = await gateSessionRead(user.id, session)
      if (denied) {
        res.status(denied.status).json({ error: denied.error })
        return
      }

      const existing = await getSessionMessageById(req.params.messageId)
      if (!existing || existing.sessionId !== session.id) {
        res.status(404).json({ error: 'Message not found' })
        return
      }
      if (existing.role !== 'user' || existing.senderUserId !== user.id) {
        res.status(403).json({ error: 'You can only edit your own messages' })
        return
      }
      const blocks = Array.isArray(existing.content) ? existing.content : null
      const isPlainText =
        !!blocks &&
        blocks.length > 0 &&
        blocks.every(
          (block) =>
            !!block &&
            typeof block === 'object' &&
            (block as { type?: unknown }).type === 'text',
        )
      if (!isPlainText || (existing.attachments?.length ?? 0) > 0) {
        res.status(409).json({ error: 'This message cannot be edited' })
        return
      }
      // The pre-edit text, for the room-mention diff-reconcile below
      // (D-H6) — must be captured BEFORE the update overwrites the row.
      // `isPlainText` above already proved every block is `{type:'text'}`.
      const oldText = blocks!
        .map((block) => (block as { type: 'text'; text?: unknown }).text)
        .filter((t): t is string => typeof t === 'string')
        .join('\n')

      const updated = await updateSessionMessageText({
        messageId: existing.id,
        sessionId: session.id,
        text,
      })
      if (!updated) {
        res.status(404).json({ error: 'Message not found' })
        return
      }
      publishSessionEvent({
        kind: 'user_message_saved',
        sessionId: session.id,
        payload: {
          id: updated.id,
          sequenceNum: updated.sequenceNum,
          senderUserId: user.id,
          content: updated.content,
        },
      })

      // Room human @mentions — diff-reconcile (D-H6): a name newly present
      // is notified, an unchanged name is not re-notified (its preview is
      // refreshed), a removed name is retracted (only while unread). See
      // room-mentions.ts for why this needs oldText/newText rather than a
      // stored "previous mention set". Isolated + logged, same rationale as
      // the silent-post path above: the edit already committed.
      let unreachableMentions: { id: string; name: string }[] = []
      try {
        const wsRow = await query<{ workspaceId: string | null }>(
          `SELECT workspace_id AS "workspaceId" FROM assistants WHERE id = $1`,
          [session.assistantId],
        )
        const workspaceId = wsRow.rows[0]?.workspaceId ?? null
        if (workspaceId) {
          const reconciled = await reconcileRoomMentionsForEdit({
            binding: session,
            workspaceId,
            sessionId: session.id,
            sessionMessageId: updated.id,
            oldText,
            newText: text,
            actorUserId: user.id,
            sessionClearance: (session.effectiveClearance as Sensitivity | null) ?? null,
          })
          unreachableMentions = reconciled.unreachable
          const changedRecipientIds = [...reconciled.added, ...reconciled.removed]
          if (changedRecipientIds.length > 0 && opts.onRoomMentionRecorded) {
            try {
              opts.onRoomMentionRecorded({
                workspaceId,
                sessionId: session.id,
                recipientUserIds: changedRecipientIds,
              })
            } catch (err) {
              console.error('[sessions] onRoomMentionRecorded hook failed:', err)
            }
          }
        }
      } catch (err) {
        console.error('[sessions] room mention reconcile failed:', err)
      }

      res.json({
        id: updated.id,
        sequenceNum: updated.sequenceNum,
        timestamp: updated.createdAt,
        unreachableMentions,
      })
    } catch (err) {
      console.error('Room message edit error:', err)
      res.status(500).json({ error: 'Failed to edit message' })
    }
  })

  /**
   * GET /api/sessions/:id/mentionable — the room's `@mention` roster
   * (docs/plans/room-human-mentions.md T-H4). Returns the assistants the
   * caller can address here plus the workspace members who pass this room's
   * `effective_clearance` — one already-filtered list. The client never
   * sees clearance values or does clearance logic (D-H4); the filter here
   * and the recorder's enforcement in `room-mentions.ts` are independent —
   * this is a convenience, not the boundary.
   */
  router.get('/:id/mentionable', async (req, res) => {
    res.set('Cache-Control', 'private, no-store')
    try {
      const jwtUserId = (req as { userId?: string }).userId
      const user = await resolveUser(jwtUserId)
      if (!user) { res.status(401).json({ error: 'Unauthorized' }); return }

      const session = await findSessionById(req.params.id)
      if (!session) {
        res.status(404).json({ error: 'Session not found' })
        return
      }
      const denied = await gateSessionRead(user.id, session)
      if (denied) {
        res.status(denied.status).json({ error: denied.error })
        return
      }

      const workspaceId = session.workspaceId ?? (await query<{ workspaceId: string | null }>(
        'SELECT workspace_id AS "workspaceId" FROM assistants WHERE id=$1', [session.assistantId],
      )).rows[0]?.workspaceId ?? null
      if (!workspaceId) {
        res.json({ purpose: 'chat', eligibility: 'session', workspaceId, sessionId: session.id, assistantId: null, assistants: [], members: [] })
        return
      }

      const sessionClearance = (session.effectiveClearance as Sensitivity | null) ?? null
      const { assistants, members } = await fetchRoomMentionRosters(workspaceId, user.id, session,
        policyFor(session).post ? sessionClearance : undefined)
      const reachableMembers = members
        .filter((m) => !sessionClearance || canRead(m.clearance, sessionClearance))
        .map((m) => ({ id: m.id, name: m.name }))

      res.json({
        purpose: 'chat', eligibility: 'session', workspaceId, sessionId: session.id,
        assistantId: assistants.some(candidate => candidate.id === session.assistantId) ? session.assistantId : null,
        assistants,
        members: reachableMembers,
      })
    } catch (err) {
      if (err instanceof WorkspaceAccessError) {
        res.status(err.status).json({ error: err.code })
        return
      }
      console.error('Mentionable roster error:', err)
      res.status(500).json({ error: 'Failed to load mentionable roster' })
    }
  })

  /**
   * POST /api/sessions/:id/typing — the room typing beacon. Body:
   * `{ isTyping: boolean }`.
   *
   * Presence is in-memory bus state, never a row: the beacon updates this
   * viewer's entry and the bus broadcasts a `presence` event on transitions
   * only (plus the staleness sweep), which the follow stream relays to every
   * open viewer. A beacon from a viewer with no live follow subscription is
   * a no-op by design. Rooms only — a personal chat has no second human to
   * signal — and the gate matches posting: whoever can read can signal.
   */
  router.post('/:id/typing', async (req, res) => {
    try {
      const jwtUserId = (req as { userId?: string }).userId
      if (!jwtUserId) { res.status(401).json({ error: 'Unauthorized' }); return }
      const session = await findSessionById(req.params.id)
      if (!session) { res.status(404).json({ error: 'Session not found' }); return }
      if (!policyFor(session).post) {
        res.status(403).json({ error: 'Typing signals are only available in workspace chats' })
        return
      }
      const denied = await gateSessionRead(jwtUserId, session)
      if (denied) { res.status(denied.status).json({ error: denied.error }); return }
      setSessionTyping({
        sessionId: session.id,
        userId: jwtUserId,
        isTyping: (req.body as { isTyping?: unknown })?.isTyping === true,
      })
      res.status(204).end()
    } catch (err) {
      console.error('Room typing beacon error:', err)
      res.status(500).json({ error: 'Failed to update typing state' })
    }
  })

  /**
   * PATCH /api/sessions/:id/assistant — move a ROOM's bound (default)
   * assistant. Body: `{ assistantId }`.
   *
   * The binding is the room's default voice: what the Ask affordance asks,
   * whose avatar fronts the chip, and who answers a message that mentions
   * nobody. A rebind grants **no capability a mention did not already
   * grant** — any member could have summoned this assistant into this room
   * by typing its name — so the gates are exactly the `@` path's, and the
   * room's `effective_clearance` never moves:
   *
   *   - post access, not ownership (`gateSessionRead` on a shared chat) —
   *     the pin rule, deliberately NOT the starter-or-admin rename rule;
   *   - same workspace as the currently-bound assistant, via
   *     `getUserAssistant` (an unreachable assistant and a nonexistent one
   *     are indistinguishable by design);
   *   - `roomClearanceFit` (behind `mayAssistantAnswerInRoom`), the shared
   *     predicate, so this can never drift from the mention path: above the
   *     room is `assistant_clearance_exceeds_room`, below it (the assistant
   *     could not read the room) is `assistant_clearance_below_conversation`.
   *
   * NOT gated on `status='running'`: the live turn resolved its assistant at
   * start and finishes as that one, and a room wedged behind a phantom lock
   * must stay rebindable. Emits `session_assistant_changed` so every open
   * viewer's chip follows — a stale label would have a teammate asking the
   * assistant that is no longer there.
   *
   * See docs/architecture/features/chat-app.md → "Choosing an assistant".
   */
  router.patch('/:id/assistant', async (req, res) => {
    try {
      const jwtUserId = (req as { userId?: string }).userId
      const user = await resolveUser(jwtUserId)
      if (!user) { res.status(401).json({ error: 'Unauthorized' }); return }

      const { assistantId } = req.body as { assistantId?: string }
      if (!assistantId || typeof assistantId !== 'string') {
        res.status(400).json({ error: 'Missing assistantId' })
        return
      }

      const session = await findSessionById(req.params.id)
      if (!session) { res.status(404).json({ error: 'Session not found' }); return }
      if (!policyFor(session).post) {
        // Personal threads stay bound for their lifetime — one person, one
        // assistant, no second participant to want the switch.
        res.status(403).json({ error: 'Only a workspace chat can change assistant' })
        return
      }
      const denied = await gateSessionRead(user.id, session)
      if (denied) { res.status(denied.status).json({ error: denied.error }); return }

      const roomWorkspaceId = session.workspaceId ?? (await query<{ workspaceId: string | null }>(
        'SELECT workspace_id AS "workspaceId" FROM assistants WHERE id=$1', [session.assistantId],
      )).rows[0]?.workspaceId
      const candidate = await getUserAssistant(user.id, assistantId)
      if (!candidate || !roomWorkspaceId || candidate.workspaceId !== roomWorkspaceId) {
        res.status(403).json({ error: 'Assistant not available in this workspace' })
        return
      }
      const clearanceFit = roomClearanceFit({
        assistantClearance: candidate.clearance ?? null,
        roomClearance: session.effectiveClearance,
      })
      if (clearanceFit === 'exceeds') {
        res.status(403).json({
          code: 'assistant_clearance_exceeds_room',
          error: 'That assistant is cleared above this room and cannot answer here.',
        })
        return
      }
      if (clearanceFit === 'below') {
        res.status(403).json({
          code: ASSISTANT_CLEARANCE_BELOW_CONVERSATION,
          error: clearanceBelowRoomDefaultCopy(candidate.name),
        })
        return
      }

      const unchanged = session.assistantId === candidate.id
      const allowed = unchanged
        ? (await listSessionChatAssistants(user.id, roomWorkspaceId, session, session.effectiveClearance, [candidate.id])).length > 0
        : await rebindSessionAssistant(session.id, candidate.id, user.id)
      if (!allowed) {
        res.status(403).json({ code: 'context_not_available', error: 'Assistant unavailable in this conversation' })
        return
      }
      if (unchanged) { res.json({ ok: true, assistantId: candidate.id }); return }
      publishSessionEvent({
        kind: 'session_assistant_changed',
        sessionId: session.id,
        payload: { assistantId: candidate.id, byUserId: user.id },
      })
      res.json({ ok: true, assistantId: candidate.id })
    } catch (err) {
      console.error('Room assistant rebind error:', err)
      res.status(500).json({ error: 'Failed to change the assistant' })
    }
  })

  // ── Room pins (multiplayer chat P1b, T14/D10) ──────────────────────
  //
  // Pins are the room's working frame — references to brain primitives,
  // URLs, and freeform instructions the assistant assembles inside every
  // turn (resolution + clearance live at assembly, `resolve-session-pins`).
  // Write access = post access (`gateSessionRead` on a shared chat), so
  // whoever can talk in the room can pin, attributed. Changes emit
  // `pins_changed` on the per-session bus so every viewer's chip row
  // refetches (signals, never data). Session-generic on the storage side;
  // shared chat sessions only at the route for now (the room surface is the
  // first renderer).

  const gatePinAccess = async (req: {
    userId?: string
    params: Record<string, string | string[] | undefined>
  }): Promise<
    | { ok: true; userId: string; sessionId: string }
    | { ok: false; status: number; error: string }
  > => {
    const jwtUserId = req.userId
    const user = await resolveUser(jwtUserId)
    if (!user) return { ok: false, status: 401, error: 'Unauthorized' }
    const session = await findSessionById(String(req.params.id ?? ''))
    if (!session) return { ok: false, status: 404, error: 'Session not found' }
    // Every Chat conversation pins: a room, and a personal chat, which is a
    // room with one human (chat-parity D1/T2). The read gate below keeps a
    // personal chat's pins its owner's alone.
    if (!policyFor(session).pins) {
      return { ok: false, status: 403, error: 'Pins are only available in Chat conversations' }
    }
    const denied = await gateSessionRead(user.id, session)
    if (denied) return { ok: false, status: denied.status, error: denied.error }
    return { ok: true, userId: user.id, sessionId: session.id }
  }

  router.get('/:id/pins', async (req, res) => {
    try {
      const gate = await gatePinAccess(req)
      if (!gate.ok) { res.status(gate.status).json({ error: gate.error }); return }
      const pins = await listSessionPins(gate.sessionId)
      // Chip labels resolve under the SESSION's clearance ceiling — the read
      // gate already guarantees every reader is at/above it, so a label can
      // never out-leak the room. `null` label = unavailable chip state.
      const session = await findSessionById(gate.sessionId)
      const wsRow = await query<{ workspaceId: string | null }>(
        `SELECT workspace_id AS "workspaceId" FROM assistants WHERE id = $1`,
        [session?.assistantId],
      )
      const workspaceId = wsRow.rows[0]?.workspaceId
      const labels = workspaceId
        ? await resolveSessionPinLabels(pins, workspaceId, session?.effectiveClearance ?? null)
        : new Map<string, string | null>()
      const profiles = await getUserProfilesByIds(
        pins.map((p) => p.addedByUserId).filter((id): id is string => Boolean(id)),
      )
      // Assistant-added pins (migration 421) attribute by assistant name.
      const assistantIds = [...new Set(
        pins.map((p) => p.addedByAssistantId).filter((id): id is string => Boolean(id)),
      )]
      const assistantNames = new Map<string, string>()
      if (assistantIds.length > 0) {
        const rows = await query<{ id: string; name: string }>(
          `SELECT id, name FROM assistants WHERE id = ANY($1::uuid[]) AND public.assistant_visible_to_member($2, id)`,
          [assistantIds, gate.userId],
        )
        for (const row of rows.rows) assistantNames.set(row.id, row.name)
      }
      res.json(pins.map((p) => ({
        id: p.id,
        kind: p.kind,
        refId: p.refId,
        url: p.url,
        text: p.text,
        label: labels.get(p.id) ?? null,
        position: p.position,
        addedByUserId: p.addedByUserId,
        addedByAssistantId: p.addedByAssistantId && assistantNames.has(p.addedByAssistantId) ? p.addedByAssistantId : null,
        addedByName: p.addedByUserId
          ? profiles.get(p.addedByUserId)?.name ?? null
          : p.addedByAssistantId
            ? assistantNames.get(p.addedByAssistantId) ?? null
            : null,
        createdAt: p.createdAt,
      })))
    } catch (err) {
      console.error('Pins list error:', err)
      res.status(500).json({ error: 'Failed to load pins' })
    }
  })

  router.post('/:id/pins', async (req, res) => {
    try {
      const gate = await gatePinAccess(req)
      if (!gate.ok) { res.status(gate.status).json({ error: gate.error }); return }

      const body = req.body as { kind?: string; refId?: string; url?: string; text?: string }
      const payload = validateSessionPinPayload(body)
      if (!payload.ok) {
        res.status(400).json({ error: payload.error })
        return
      }

      const pin = await addSessionPin({
        sessionId: gate.sessionId,
        kind: payload.kind,
        refId: payload.refId,
        url: payload.url,
        text: payload.text,
        addedByUserId: gate.userId,
      })
      publishSessionEvent({
        kind: 'pins_changed',
        sessionId: gate.sessionId,
        payload: { byUserId: gate.userId },
      })
      res.status(201).json({ id: pin.id, kind: pin.kind, position: pin.position })
    } catch (err) {
      console.error('Pin add error:', err)
      res.status(500).json({ error: 'Failed to add pin' })
    }
  })

  router.delete('/:id/pins/:pinId', async (req, res) => {
    try {
      const gate = await gatePinAccess(req)
      if (!gate.ok) { res.status(gate.status).json({ error: gate.error }); return }
      const removed = await removeSessionPin(gate.sessionId, String(req.params.pinId))
      if (!removed) { res.status(404).json({ error: 'Pin not found' }); return }
      publishSessionEvent({
        kind: 'pins_changed',
        sessionId: gate.sessionId,
        payload: { byUserId: gate.userId },
      })
      res.json({ ok: true })
    } catch (err) {
      console.error('Pin remove error:', err)
      res.status(500).json({ error: 'Failed to remove pin' })
    }
  })

  // GET /api/sessions/:id/stream — reconnect to an in-flight turn.
  //
  // Every chat turn runs to completion in the background once its
  // `POST /api/chat` body is gone (chat.ts; since 2026-08-24 that is every
  // session, not only `doc_thread` comment replies: Cloud Run severed a
  // personal stream at its request cap and the client had nothing to
  // re-attach to). A reloaded or cut-off client re-attaches here.
  //
  // RECONNECT mode (every non-room session): emit the session's current
  // `status`; if it isn't `running` there's nothing in flight, so send `done`
  // and close. While `running`, subscribe to the session turn bus and relay
  // through the pure `reconnectRelayFrames`:
  //   `turn_stream`    -> `snapshot`       (full reply-so-far + running tool)
  //   `turn_activity`  -> `activity`       (tool steps, confirmation cards)
  //   `turn_completed` -> `turn_completed`, then `done`, then close.
  // A 5s DB-status poll is the backstop finalizer for any missed completion
  // signal (a cross-instance turn end, a dropped NOTIFY); it sends
  // `turn_completed {}` then `done {}`. A `: keepalive` comment every 25s
  // defeats proxy idle timeouts (100s). The server never reopens; the client
  // reopens on a bare close. Same access gate as `/:id/messages`.
  //
  // FOLLOW mode (workspace-shared rooms, below) is unchanged.
  // See docs/architecture/features/doc-comments.md → "Live turn reconnect".
  router.get('/:id/stream', async (req, res) => {
    const jwtUserId = (req as { userId?: string }).userId
    if (!jwtUserId) {
      res.status(401).json({ error: 'Unauthorized' })
      return
    }
    const session = await findSessionById(req.params.id)
    if (!session) {
      res.status(404).json({ error: 'Session not found' })
      return
    }
    const denied = await gateSessionRead(jwtUserId, session)
    if (denied) {
      res.status(denied.status).json({ error: denied.error })
      return
    }

    res.setHeader('Content-Type', 'text/event-stream')
    // `no-transform` keeps compressing proxies (Next dev rewrites included)
    // from buffering the stream into one end-of-turn chunk.
    res.setHeader('Cache-Control', 'no-cache, no-transform')
    res.setHeader('Connection', 'keep-alive')
    res.setHeader('X-Accel-Buffering', 'no')
    res.flushHeaders()

    const send = (event: string, data: unknown) => {
      if (res.writableEnded || res.destroyed) return
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    }

    send('status', {
      status: session.status,turnId:session.turnId??null,turnEndReason:session.turnEndReason??null,
      startedAt: session.status === 'running' ? session.turnStartedAt?.getTime() ?? null : null,
    })
    let closeForAuthority = () => { res.end() }
    let authorizedSession = session
    const viewerClaims = pinSessionTitleClaims(req)
    const authority = createSessionStreamAuthority(async () => {
      if (conversationReadersActive() && (!viewerClaims || !await authSessionStore.validateAccess(viewerClaims))) return false
      const current = await findSessionById(req.params.id)
      if (!current || await gateSessionRead(jwtUserId, current)) return false
      authorizedSession = current
      return true
    }, reason => {
      if (reason === 'denied' && conversationReadersActive()) send('access_denied', { code: 'conversation_access_denied' })
      closeForAuthority()
    })
    const authorityPoll = setInterval(() => authority.run(() => {}), 5_000)
    authorityPoll.unref?.()
    res.on('close', () => { authority.dispose(); clearInterval(authorityPoll) })

    // Workspace-shared chat sessions get FOLLOW mode (multiplayer chat T13):
    // the stream stays open regardless of turn state and relays the room's
    // live events — teammate posts (`user_message_saved`), committed turns
    // (`assistant_message_saved`), turn lifecycle (`turn_started` /
    // `turn_completed`), the throttled text/reasoning snapshot (`snapshot`),
    // the discrete activity mirror (`activity`: tool steps, research status,
    // pending tool confirmations). Events
    // are signals + capped data — the client refetches the persisted
    // transcript at settle. Current authority is rechecked before each relay
    // and while idle by the guard below. A 25s comment ping defeats proxy idle
    // timeouts.
    // Rooms and Office file threads are followed for their whole life, not
    // only while a turn runs. An Office thread is followed from every open
    // file rail, so it bounds its own lifetime (the rail reconnects).
    const followPolicy = policyFor(session)
    const officeThread = followPolicy.read.rule === 'workspace' && followPolicy.read.anchorGate === 'office_file'
    if (followPolicy.presence) {
      let closed = false
      // The viewer joins the room's presence set under their display name —
      // that name is what teammates' typing indicators render.
      const viewerName = await getUserProfilesByIds([jwtUserId])
        .then((profiles) => profiles.get(jwtUserId)?.name ?? null)
        .catch(() => null)
      if (res.destroyed || res.writableEnded) return
      // Who is already here (and possibly mid-typing) before the first
      // transition arrives. Sent before subscribing; the join emit that
      // follows updates every viewer, this one included.
      authority.run(() => send('presence', { viewers: getSessionPresence(req.params.id) }))
      const unsubscribeRoom = subscribeSessionEvents({
        sessionId: req.params.id,
        userId: jwtUserId,
        name: viewerName,
        cb: (event: SessionEvent) => authority.run(binding => {
          switch (event.kind) {
            case 'user_message_saved':
              send('user_message_saved', event.payload)
              break
            case 'assistant_message_saved':
              send('assistant_message_saved', event.payload)
              break
            case 'turn_started':
              send('turn_started', event.payload)
              break
            case 'turn_stream':
              send('snapshot', event.payload)
              break
            case 'turn_activity':
              send('activity', event.payload)
              break
            case 'turn_completed':
              send('turn_completed', event.payload)
              break
            case 'pins_changed':
              send('pins_changed', {})
              break
            case 'session_assistant_changed':
              send('assistant_changed', binding)
              break
            case 'presence':
              send('presence', event.payload)
              break
            default:
              break
          }
        }, event.kind === 'session_assistant_changed' ? async () => {
          // Room history and its current assistant have separate audiences. Resolve
          // the latest binding in case another rebind already superseded this event.
          const current = authorizedSession
          const workspaceId = current.workspaceId ?? (await query<{ workspaceId: string | null }>(
            'SELECT workspace_id AS "workspaceId" FROM assistants WHERE id=$1', [current.assistantId],
          )).rows[0]?.workspaceId
          if (!workspaceId) return { assistantId: null }
          const eligible = await listSessionChatAssistants(jwtUserId, workspaceId, current, current.effectiveClearance, [current.assistantId])
          if (!eligible.some(row => row.id === current.assistantId)) return { assistantId: null }
          return current.assistantId === event.payload.assistantId ? event.payload : { assistantId: current.assistantId }
        } : undefined),
      })
      const ping = setInterval(() => {
        if (!res.writableEnded) res.write(': ping\n\n')
      }, 25_000)
      ping.unref?.()
      const lifetime = officeThread
        ? setTimeout(() => {
            if (!res.writableEnded) res.write(': cycle\n\n')
            closeForAuthority()
          }, Math.round(SSE_MAX_LIFETIME_MS * (0.8 + Math.random() * 0.4)))
        : null
      lifetime?.unref?.()
      const closeRoom = () => {
        if (closed) return
        closed = true
        authority.dispose()
        clearInterval(authorityPoll)
        clearInterval(ping)
        if (lifetime) clearTimeout(lifetime)
        unsubscribeRoom()
      }
      closeForAuthority = () => { closeRoom(); res.end() }
      req.on('close', closeRoom)
      return
    }

    // Nothing in flight — tell the client immediately so it stops showing a
    // "working…" state and closes the stream. One exception: an answered
    // question (or decided approval) whose durable resume is enqueued but not
    // yet started. The answer route only enqueues; the resumed turn belongs to
    // the lease-holding owner, which publishes `turn_started` once it holds the
    // slot. Hold the stream for that owner (relayed as `status running`) up to
    // RESUME_FOLLOW_LIMIT_MS rather than closing before the turn exists.
    let awaitingResume = false
    if (session.status !== 'running') {
      awaitingResume = await (opts.pendingSessionResume?.(session.id) ?? Promise.resolve(false)).catch(() => false)
      if (res.destroyed || res.writableEnded) return
      if (!awaitingResume) {
        send('done', {turnId:session.turnId??null})
        res.end()
        return
      }
    }

    let closed = false
    let resumeLimit: NodeJS.Timeout | null = null
    // While awaiting a resume, the previous turn's identity is not the one to follow.
    let subscribedTurnId=awaitingResume?null:session.turnId??null
    let lifecycleRevision=0
    let statusRequest=0
    let unsubscribe: (() => void) | null = null
    let poll: NodeJS.Timeout | null = null
    let keepalive: NodeJS.Timeout | null = null
    const finalize = (frames: readonly ReconnectRelayFrame[]) => {
      if (closed) return
      closed = true
      authority.dispose()
      clearInterval(authorityPoll)
      if (poll) clearInterval(poll)
      if (keepalive) clearInterval(keepalive)
      if (resumeLimit) clearTimeout(resumeLimit)
      unsubscribe?.()
      for (const frame of frames) send(frame.event, frame.data)
      res.end()
    }

    closeForAuthority = () => finalize([])
    const relayEvent = (event: SessionEvent) => authority.run(() => {
      if (closed) return
      if(event.kind==='turn_started')lifecycleRevision++
      if (awaitingResume) {
        // Only the resumed owner's start ends the wait; nothing else is this turn yet.
        const start = resumeStartFrames(event)
        if (!start.length || event.kind !== 'turn_started') return
        awaitingResume = false
        subscribedTurnId = event.payload.turnId ?? null
        if (resumeLimit) { clearTimeout(resumeLimit); resumeLimit = null }
        for (const frame of start) send(frame.event, frame.data)
        return
      }
      const relay = reconnectRelayFrames(event,subscribedTurnId)
      if (relay.finalize) { finalize(relay.frames); return }
      for (const frame of relay.frames) send(frame.event, frame.data)
    })
    unsubscribe = subscribeSessionEvents({
      sessionId: req.params.id,
      userId: jwtUserId,
      name: null,
      cb: feedAnchoredRead(policyFor(session))
        ? guardFeedStream({ query }, req.params.id, jwtUserId, relayEvent, () => finalize([]))
        : relayEvent,
    })

    // Backstop: the bus event can be missed (a turn that ended on another
    // instance, a dropped NOTIFY). Poll the authoritative DB status so the
    // client never hangs on "working" past the turn. The stuck-session-sweeper
    // flips an abandoned turn to 'timeout', which is also caught here. There
    // is no bus payload to relay; preserve the terminal status so an abandoned
    // turn cannot look like a successful reply with an empty transcript.
    const pollCurrentStatus=()=>{
      const revision=lifecycleRevision,request=++statusRequest
      void findSessionById(req.params.id).then(s=>{
        if(closed||revision!==lifecycleRevision||request!==statusRequest)return
        if(!s){authority.run(()=>finalize([]));return}
        if(awaitingResume&&s.status!=='running'){
          // Still waiting: keep waiting while the resume is pending; if it is
          // gone, the resumed turn already ran (its bus events were missed).
          void (opts.pendingSessionResume?.(req.params.id)??Promise.resolve(false)).catch(()=>false).then(pending=>{
            if(closed||!awaitingResume||pending)return
            authority.run(()=>finalize(s.turnId&&s.turnId!==session.turnId?reconnectBackstopFrames(s.status,s.turnId,s.turnEndReason):[{event:'done',data:{turnId:null}}]))
          })
          return
        }
        if(s.status==='running'){
          awaitingResume=false
          if(resumeLimit){clearTimeout(resumeLimit);resumeLimit=null}
          if((s.turnId??null)!==subscribedTurnId){
            subscribedTurnId=s.turnId??null
            authority.run(()=>send('status',{status:s.status,turnId:subscribedTurnId,turnEndReason:s.turnEndReason??null,
              startedAt:s.turnStartedAt?.getTime()??null}))
          }
        }else authority.run(()=>finalize(reconnectBackstopFrames(s.status,s.turnId??null,s.turnEndReason)))
      }).catch(()=>{})
    }
    poll=setInterval(pollCurrentStatus,5_000)
    poll.unref?.()
    if (awaitingResume) {
      // Bounded: an owner that never starts (worker down, refused authority)
      // ends the wait with the ordinary nothing-in-flight close.
      resumeLimit = setTimeout(() => authority.run(() => { if (awaitingResume) finalize([{ event: 'done', data: { turnId: null } }]) }), RESUME_FOLLOW_LIMIT_MS)
      resumeLimit.unref?.()
    }

    // A long tool call writes nothing for minutes and a proxy cuts an idle
    // response at 100s; now that every turn can be followed here, not just a
    // comment reply, that idle window is ordinary (2026-08-24). A comment line
    // every 25s keeps the relay non-idle; SSE parsers ignore ':' lines.
    keepalive = setInterval(() => {
      if (!res.writableEnded) res.write(': keepalive\n\n')
    }, 25_000)
    keepalive.unref?.()

    req.on('close', () => {
      if (closed) return
      closed = true
      authority.dispose()
      clearInterval(authorityPoll)
      if (poll) clearInterval(poll)
      if (keepalive) clearInterval(keepalive)
      if (resumeLimit) clearTimeout(resumeLimit)
      unsubscribe?.()
    })
  })

  return router
}

/**
 * Postgres LISTEN/NOTIFY fan-out for the brain realtime stream.
 *
 * Mirrors the feed inbox SSE pattern (`../feed/sse-fanout.ts`). Subscribers
 * register a callback against a `workspaceId`; whenever a writer calls
 * `notifyBrainChange({ workspaceId, primitive, rowId?, action })`, the
 * Postgres NOTIFY fans out to every interested subscriber across this
 * process — and across every other Cloud Run instance.
 *
 * The LISTEN side rides the process-wide shared connection
 * (`../db/notify-listener.ts`), which owns connect, reconnect-with-backoff, and
 * re-subscribe. This module used to hold its own `pg.Client`; three fan-out
 * modules each doing that put six dedicated connections against a 22-slot
 * fleet budget. See that module's header for the incident.
 *
 * Spec: docs/architecture/platform/realtime-sync.md.
 *
 * [COMP:api/brain-stream-fanout]
 */
import { registerNotifyChannel, startNotifyListener, unregisterNotifyChannel } from '../db/notify-listener.js'

export const BRAIN_CHANNEL = 'brain_events'

/**
 * Single-process mode (OSS local boot — one api process on embedded PGLite).
 * Unlike the session-event bus, the brain stream is NOT local-first: writes
 * emit only `pg_notify` and subscribers receive only via the LISTEN connection.
 * The PGLite socket server does not propagate LISTEN/NOTIFY, so in single-
 * process mode the writer dispatches straight into local subscribers (same
 * process) via `dispatchBrainChangeLocal`, and the LISTEN connection is skipped.
 * The launcher sets USEBRIAN_SINGLE_PROCESS=1. See oss-local-brain-wedge §12.4/§12.7.
 */
const SINGLE_PROCESS = process.env.USEBRIAN_SINGLE_PROCESS === '1'

export function isSingleProcessBrainStream(): boolean {
  return SINGLE_PROCESS
}

/** Dispatch a brain-change payload into the local in-process subscribers. */
export function dispatchBrainChangeLocal(payload: BrainChangePayload): void {
  if (!payload.workspaceId) return
  for (const sub of subscribers) {
    if (sub.workspaceId === payload.workspaceId) {
      try {
        sub.cb(payload)
      } catch (err) {
        console.warn('[brain-stream] subscriber callback threw:', err)
      }
    }
  }
}

/**
 * The workspace-change vocabulary. Brain rows were the original scope; the
 * 2026-07 realtime-sync generalization (docs/plans/realtime-sync-audit.md)
 * added the orchestration/governance primitives — workflow, workflow_run,
 * approval, skill, scheduled_job — which emit from their db stores (bounded
 * write rates), unlike brain primitives which emit at user-facing write
 * surfaces only (hot ingest loops share their stores). Unknown primitives
 * must be ignored by clients, so widening here is additive.
 */
export type BrainPrimitive =
  | 'memory'
  | 'task'
  | 'contact'
  | 'company'
  | 'deal'
  | 'file'
  | 'entity'
  | 'edge'
  | 'kb_chunk'
  | 'workflow'
  | 'workflow_run'
  | 'approval'
  | 'skill'
  | 'scheduled_job'
  | 'assistant'
  /**
   * WORKSPACE CONFIGURATION changed — today, the Home app-bar strip
   * (`workspaces.home_apps`) and the custom-app registry behind its
   * `custom:<id>` entries. Carries no rowId: the whole config is one small
   * read, and a signal-not-data payload keeps this identical to every other
   * primitive.
   *
   * This primitive exists because the app-bar renders inside the workspace
   * layout, which NEVER unmounts during SPA navigation — a mount-only effect
   * there fires once per full page load and can therefore never self-heal. One
   * server write has to repair every open tab, device, and teammate. See
   * docs/architecture/platform/realtime-sync.md.
   */
  | 'workspace_config'
  /**
   * The doc INBOX changed — today, a room `@mention` recorded for a
   * teammate (migration 469, docs/plans/room-human-mentions.md T-H8).
   * Carries no rowId: the payload is a workspace-wide signal, not a
   * per-recipient one (`notifyWorkspaceChange` has no per-user targeting),
   * so every open tab in the workspace refetches its OWN Inbox via the
   * authed `GET /workspaces/:id/inbox` — a teammate who wasn't mentioned
   * just sees no change.
   *
   * This primitive exists for the same reason as `workspace_config`:
   * `InboxPanel` and the sidebar unread badge (`doc-sidebar.tsx`) are both
   * mounted by the `/w/[workspaceId]` layout, which NEVER unmounts during
   * SPA navigation, so a mount-only effect there can never self-heal. See
   * docs/architecture/platform/realtime-sync.md.
   */
  | 'inbox'
  /**
   * A SESSION's turn lifecycle changed — claimed running, released,
   * reclaimed, or swept (docs/architecture/features/live-work.md §4). The
   * Live roster refetches its tiered projection off this signal, so the
   * payload can never leak content past a tier: `rowId` is the session id,
   * nothing else travels. Emission is store-seam only (`db/sessions.ts` —
   * `updateSessionStatus` / `releaseTurnLease` / `reclaimStaleTurn` /
   * `sweepStuckSessions`): turn lifecycle is human/turn-paced and bounded,
   * the same reasoning as `workflow_run`. Never per token, never per
   * heartbeat touch.
   */
  | 'session'
  /**
   * A GOAL row changed — created, confirmed / armed, amended, narrowed,
   * status-transitioned, completion-stamped or abandoned (the goals board,
   * the Triage panel and the goal detail page —
   * docs/architecture/features/goals.md). Those panels used to depend on a
   * local `refetchTick` that only the acting tab could bump, so a draft the
   * triage judge minted, or a goal an assistant confirmed from chat, never
   * reached an open board until it was re-opened. Emission is store-seam only
   * (`db/goals.ts` — `createGoal`, `updateGoalSystem`, `setGoalStatusSystem`,
   * `transitionRunningGoalStatusSystem`, `stampGoalCompletionSystem`,
   * `narrowGoalContextSystem`, `abandonGoalsForHostTaskSystem`): goal
   * lifecycle is human / iteration-paced and bounded, the same reasoning as
   * `session`. Never per tick claim (`tryClaimGoalForTick` flips
   * `active -> running` on every acting-loop iteration) and never for the
   * `until:event` park markers. `rowId` is the goal id, nothing else travels.
   */
  | 'goal'
  /**
   * An OFFICE job changed status or recorded progress
   * (docs/architecture/features/office.md -> "Live job progress"). The Office
   * home list and template library stale-mark their `office-*` caches off it
   * instead of waiting for metadata renewal. Emitted only by the Office
   * job-event bus, which receives migration 738's NOTIFY on every instance and
   * dispatches into that instance's LOCAL subscribers (never re-notified),
   * coalesced per workspace. `rowId` is the job id, nothing else travels.
   */
  | 'office'
  /**
   * Saved research changed (features/research.md -> "UI"): an activity
   * settled, a follow-up was recorded or relabelled, a lesson was decided or
   * an improvement/comparison was recorded. Signal only (`rowId` = the
   * activity, lesson or improvement id); every tab refetches through its own
   * viewer-scoped read, so the signal never carries research content.
   */
  | 'research'

/** Alias reflecting the widened, workspace-wide scope. */
export type WorkspacePrimitive = BrainPrimitive

export type BrainChangeAction = 'create' | 'update' | 'delete'

export type BrainChangePayload = {
  workspaceId: string
  primitive: BrainPrimitive
  /** Identifies an additive legacy roster write without broadcasting either identity. */
  change?: 'project_member_added'
  rowId?: string
  action: BrainChangeAction
}

export type BrainSubscriber = (payload: BrainChangePayload) => void

type Subscriber = {
  workspaceId: string
  cb: BrainSubscriber
}

const subscribers = new Set<Subscriber>()

/** Shared-connection handler for `brain_events`. Parses, then dispatches locally. */
function handleBrainNotification(payload: string): void {
  let parsed: BrainChangePayload
  try {
    parsed = JSON.parse(payload) as BrainChangePayload
  } catch {
    return
  }
  if (!parsed.workspaceId) return
  dispatchBrainChangeLocal(parsed)
}

/**
 * Boot-time entry point. Idempotent — safe to call multiple times. Wired in
 * `apps/api/src/index.ts` before the server starts accepting traffic so the
 * brain stream has a live LISTEN by the time the first client connects.
 */
export function startBrainStreamFanout(): void {
  // Single-process boot skips the LISTEN connection entirely — writes reach
  // local subscribers directly via dispatchBrainChangeLocal (see notify.ts).
  if (SINGLE_PROCESS) return
  registerNotifyChannel(BRAIN_CHANNEL, handleBrainNotification)
  startNotifyListener()
}

/**
 * Subscribe to brain change events for a workspace. Returns the
 * unsubscribe function — call it on SSE-client disconnect to free the
 * slot.
 */
export function subscribeToBrainChanges(
  workspaceId: string,
  cb: BrainSubscriber,
): () => void {
  const sub: Subscriber = { workspaceId, cb }
  subscribers.add(sub)
  // Lazy-start the listener so tests / scripts that don't open SSE don't pay
  // the cost. First subscriber wins; later subscribers are no-ops.
  startBrainStreamFanout()
  return () => {
    subscribers.delete(sub)
  }
}

/** Test helper — number of currently-attached subscribers. */
export function _getBrainSubscriberCount(): number {
  return subscribers.size
}

/** Test helper — dispatch a payload directly into local subscribers without going through Postgres. */
export function _dispatchLocalForTests(payload: BrainChangePayload): void {
  dispatchBrainChangeLocal(payload)
}

/**
 * Test helper — graceful shutdown for vitest cleanup. Deregisters only THIS
 * module's channel; the shared connection closes itself once the last channel
 * goes, so tearing this fan-out down never silences the others.
 */
export async function _shutdownBrainStreamFanout(): Promise<void> {
  await unregisterNotifyChannel(BRAIN_CHANNEL)
  subscribers.clear()
}

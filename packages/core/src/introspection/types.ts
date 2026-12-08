/**
 * Introspection store ports — back the read-only workspace-visibility
 * toolkit that closes the P1 gaps in the assistant ability audit
 * (docs/plans/assistant-ability-audit.md §1.3 / §6-a). Five tools let the
 * workspace primary answer operational-state questions about its own
 * workspace: what is waiting on the user (pending approvals), what will
 * the assistant do and when (scheduled jobs), what happened to a research
 * job (worker runs), and — the session-history pair (§6-a) — what the
 * workspace's assistants have been talking about (list sessions) and what
 * was said in one of those sessions (read transcript).
 *
 * Pure orchestration in `tools.ts` consumes these ports; the DB-backed
 * adapters live in `packages/api/src/db/*`:
 *   - pending approvals  → `pending-approvals-store.ts` (`listPendingForWorkspace`, reused as-is, RLS-gated)
 *   - scheduled jobs     → `job-store.ts` (`JobStore.search`, reused as-is, workspace-visibility arm)
 *   - worker runs        → `worker-runs-store.ts` (`WorkerRunsStore.listRecentForWorkspace`, added for this toolkit)
 *   - session history    → `sessions.ts` (`listSessionsForWorkspaceSystem` / `getSessionForWorkspaceSystem`, added for this toolkit)
 *
 * Every read uses the host workspace. Conversation and worker reads use
 * the current member's conversation authority and destination audience.
 *
 * Spec: docs/architecture/engine/introspection-tools.md.
 */

import type { SessionContextAuthority } from '../memory/session-state-types.js'
import type { StructuredSchedule } from '../scheduling/schedule.js'

// ── Pending approvals ────────────────────────────────────────────────

/**
 * The slice of a `pending_approvals` row the toolkit renders. A structural
 * subset of the api store's `PendingApproval` so
 * `PendingApprovalsIntrospectionPort` is satisfied by the existing
 * `listPendingForWorkspace` return with no shape adapter.
 */
export type IntrospectionPendingApproval = {
  id: string
  /** Discriminator — workflow_step / tool_invocation / staged_write / question / … */
  kind: string
  blockingSessionId: string | null
  /** The tool this approval will run on approve. NULL for kinds that carry no tool. */
  toolName: string | null
  createdAt: Date
  /** Detached-pattern approvals may never expire → null. */
  expiresAt: Date | null
  /** Frozen tool input — read only for a short gist, never echoed wholesale. */
  arguments: Record<string, unknown>
  /** Per-kind payload — `description` is the human gist when present. */
  approvalPayload: Record<string, unknown>
}

/**
 * Port for the pending-approvals read. Fulfilled AS-IS by
 * `packages/api/src/db/pending-approvals-store.ts` →
 * `listPendingForWorkspace(userId, workspaceId)` (RLS-gated: workspace
 * members only, `status = 'pending'`, newest first). The api store is not
 * edited for this toolkit — the method already exists.
 */
export type PendingApprovalsIntrospectionPort = {
  listPendingForWorkspace(
    userId: string,
    workspaceId: string,
  ): Promise<IntrospectionPendingApproval[]>
}

// ── Scheduled jobs ───────────────────────────────────────────────────

/**
 * The slice of a `scheduled_jobs` row the toolkit renders. A structural
 * subset of the core `ScheduledJob`, so the port below is satisfied by the
 * existing `JobStore.search` return.
 */
export type IntrospectionScheduledJob = {
  id: string
  /** The job's instructions — the gist of what it does. */
  instructions: string
  schedule: StructuredSchedule
  nextRunAt: Date
  lastRunAt: Date | null
  lastStatus: string | null
  enabled: boolean
  /** Set when the job is a workflow trigger / wait wake-up. NULL = plain reminder. */
  workflowId: string | null
  /** `'workflow'` for trigger rows; a messaging/doc channel for reminders. */
  channelType: string
}

/**
 * Port for the scheduled-jobs read. Fulfilled AS-IS by
 * `packages/api/src/db/job-store.ts` → `JobStore.search`, whose
 * workspace-visibility arm already returns the caller's own reminders PLUS
 * workflow-trigger jobs from accessible workspace assistants, regardless of
 * creator (a member never sees teammates' private reminders). We take only
 * the first page — the toolkit answers "what will you do and when", not a
 * paginated audit — so `nextCursor` is ignored.
 */
export type ScheduledJobsIntrospectionPort = {
  search(params: {
    assistantId: string
    userId: string
    workspaceId?: string
    delivery?: { channelType: string; channelId: string }
    limit: number
  }): Promise<{ jobs: IntrospectionScheduledJob[] }>
}

// ── Research (worker) runs ───────────────────────────────────────────

export type WorkerRunStatus = 'running' | 'completed' | 'failed' | 'stopped'

/**
 * One recent `worker_runs` row — a research fan-out worker spawned from a
 * session. NOTE: the `worker_runs` table carries no `workflow_run_id`
 * column, so there is no direct originating-workflow-run handle; the
 * originating `session_id` is the join key to any workflow run that spawned
 * the worker (see the doc's "Origin handle" note). `finishedAt` is only
 * meaningful for terminal statuses — for a `running` row `updated_at` is
 * the last-checkpoint time, not a finish, so the toolkit reports it as
 * "(running)".
 */
export type IntrospectionWorkerRun = {
  id: string
  status: WorkerRunStatus
  /** Originating session — the origin handle (no workflow_run_id on this table). */
  sessionId: string
  /** Spawn time. */
  createdAt: Date
  /** Last update — a real finish time only for terminal rows. */
  updatedAt: Date
}

/**
 * Recent runs in conversations the attended member may read in this turn.
 * Worker task and prompt text have no source evidence for a new turn.
 */
export type WorkerRunsIntrospectionPort = {
  listRecentForWorkspace(
    workspaceId: string,
    limit: number,
    authority: SessionContextAuthority,
  ): Promise<IntrospectionWorkerRun[]>
}

// ── Session history (§6-a) ───────────────────────────────────────────

/**
 * Visible assistant and activity metadata for a readable conversation.
 */
export type IntrospectionSessionSummary = {
  id: string
  /** Owning assistant id — the join key back to `assistants`. */
  assistantId: string
  /** Owning assistant display name (from the `assistants` join). */
  assistantName: string
  /** `web` / `telegram` / `slack` / `cron` / `workflow` / … */
  channelType: string
  status: string
  /** Session start. */
  createdAt: Date
  /** Last activity — the cheap `last_active_at` column, no message scan. */
  lastActiveAt: Date
}

/**
 * One transcript message gist — role plus a text-only, capped gist of the
 * message. Tool-use / tool-result blocks are collapsed to one-line markers
 * (`[tool: <name>]` / `[tool result]`) by the store adapter, never the full
 * payload — the transcript is for orientation, not exfiltration. Each gist
 * is ≤ ~300 chars.
 */
export type IntrospectionTranscriptMessage = {
  role: string
  /** Text-only gist of the message content (markers for tool blocks). */
  gist: string
}

/**
 * Both reads require host-bound member authority and the current audience.
 * A missing or inaccessible session yields null. The transcript contains
 * chronological text gists of messages admitted to this model turn.
 */
export type SessionHistoryIntrospectionPort = {
  listSessionsForWorkspaceSystem(
    workspaceId: string,
    opts: { limit: number; channelType?: string; authority: SessionContextAuthority },
  ): Promise<IntrospectionSessionSummary[]>
  getSessionTranscriptForWorkspaceSystem(
    sessionId: string,
    workspaceId: string,
    opts: { limit: number; authority: SessionContextAuthority },
  ): Promise<IntrospectionTranscriptMessage[] | null>
}

// ── Aggregate deps ───────────────────────────────────────────────────

/**
 * The ports `createIntrospectionTools` needs. Wired at api boot from the
 * DB-backed stores. Kept as narrow per-concern ports (not one fat store) so
 * a surface that only needs one read can supply stubs for the others.
 */
export type IntrospectionDeps = {
  pendingApprovals: PendingApprovalsIntrospectionPort
  scheduledJobs: ScheduledJobsIntrospectionPort
  workerRuns: WorkerRunsIntrospectionPort
  /** Session-history reads (§6-a) — list workspace sessions + read one transcript. */
  sessionHistory: SessionHistoryIntrospectionPort
}

/**
 * Event run queue — the bounded drain behind event-triggered workflow runs.
 *
 * Event dispatch ENQUEUES (creates a `workflow_runs` row, status `pending` —
 * the row IS the queue entry) and never executes inline; this worker drains
 * pending runs at a bounded rate. Before it existed, dispatch awaited the
 * full multi-step executor inside the producer's write path, so a bulk event
 * burst (a 1000-task import, a connector backfill) spawned that many
 * concurrent LLM pipelines against the shared DB pool.
 *
 * Claiming is delegated to the injected `RunQueueStore` (concrete impl:
 * `packages/api/src/db/workflow-store.ts` → `claimNextPendingRunSystem`,
 * `FOR UPDATE SKIP LOCKED`), which encodes the fairness rules — per-workflow
 * serialization, per-workspace in-flight cap, lease reclaim, attempts cap.
 * The worker owns pacing only: a poll interval as the durable fallback, a
 * `nudge()` fast path producers call right after enqueueing (near-inline
 * latency in a quiet system), a bounded number of concurrently-advancing
 * runs per replica, and the stale-`running` reaper (re-queue crashed runs —
 * `advanceWorkflowRun` is re-entrant over persisted step state).
 *
 * Manual / webhook / scheduled / wait-wakeup paths still advance inline —
 * the queue governs the machine-paced event path only.
 *
 * Spec: docs/architecture/features/workflow.md → "Event run queue".
 *
 * [COMP:workflow/run-queue]
 */

import { concurrencyLimit } from '../concurrency.js'

/** A claimed pending run, ready to advance. */
export type ClaimedRun = {
  runId: string
  workflowId: string
  workspaceId: string
}

/**
 * The queue's persistence port (concrete impl in
 * `packages/api/src/db/workflow-store.ts`). All methods are system-level —
 * the queue has no acting user.
 */
export type RunQueueStore = {
  /**
   * Claim the oldest eligible `pending` run: stamp `claimed_at`, increment
   * `claim_attempts`, return it — or null when nothing is claimable.
   * Eligibility (evaluated in the claim query, `FOR UPDATE SKIP LOCKED`):
   * unclaimed or lease-expired; attempts below the cap; no sibling run of
   * the same workflow running or freshly claimed (per-workflow
   * serialization); workspace active-run count below `workspaceCap`.
   */
  claimNextPendingRunSystem(params: {
    leaseSeconds: number
    maxClaimAttempts: number
    workspaceCap: number
  }): Promise<ClaimedRun | null>
  /**
   * Fail `pending` runs whose lease expired with no attempts remaining —
   * nothing will ever claim them again, so fail them visibly
   * (`reason: 'run_queue_exhausted'`) instead of leaving invisible rows.
   * Returns the number failed.
   */
  failExhaustedPendingRunsSystem(params: {
    leaseSeconds: number
    maxClaimAttempts: number
  }): Promise<number>
  /**
   * Re-queue `running` runs whose `last_active_at` is older than the
   * staleness window (the executor bumps it on every step write — a stale
   * one lost its process). Attempts remaining → back to `pending` for a
   * fresh claim; exhausted → failed (`reason: 'run_queue_stale'`). Returns
   * the number touched. Also heals pre-queue crash-orphaned `running` runs.
   */
  requeueStaleRunningRunsSystem(params: {
    staleSeconds: number
    maxClaimAttempts: number
  }): Promise<number>
  /**
   * Mark ABANDONED inline-path runs dead — the runs this queue deliberately
   * does NOT own (`trigger_kind <> 'event'`, i.e. `schedule`, `manual` — which
   * webhook receivers also stamp — and `button`). Every other method here
   * refuses to touch them, for a good reason
   * documented at `claimNextPendingRunSystem`: re-running an inline run
   * re-fires its delivery, and a reminder re-sent hours late is never right.
   *
   * But "never re-run" was implemented as "never look at them", which left a
   * second failure mode with no owner. When the process advancing an inline run
   * dies, SIGKILL writes no status: the row stays `pending` (killed before the
   * first step write) or `running` (killed mid-step) forever. Nothing reaps it,
   * the UI reports it as in-flight indefinitely, and the operator cannot tell a
   * dead run from a slow one. On 2026-07-28 a crash-looping worker container
   * minted 216 such rows in two days.
   *
   * So: **fail them, never re-queue them.** Failing is safe — it fires no side
   * effect and only records what already happened. Resurrecting is the unsafe
   * direction, and this method never does it. Runs parked legitimately
   * (`awaiting_wait`, `awaiting_input`) are out of scope by status.
   *
   * Returns the number failed.
   */
  failAbandonedInlineRunsSystem(params: { abandonedSeconds: number }): Promise<number>
}

export type RunQueueWorkerDeps = {
  store: RunQueueStore
  /** Advance one run — `advanceWorkflowRun` bound to the executor deps. */
  advance: (runId: string) => Promise<unknown>
  /** Failure sink; the worker never throws out of a tick. */
  onError?: (err: unknown, ctx: { runId?: string }) => void
  /** Poll interval — the durable fallback behind `nudge()`. */
  intervalMs?: number
  /** Max runs this replica advances concurrently. */
  maxConcurrent?: number
  leaseSeconds?: number
  staleSeconds?: number
  /** Inactivity after which an inline-path run is presumed dead, not slow. */
  abandonedSeconds?: number
  maxClaimAttempts?: number
  workspaceCap?: number
}

export type RunQueueWorker = {
  start(): void
  stop(): void
  /** Fire-and-forget drain — producers call this right after enqueueing. */
  nudge(): void
  /** One drain pass: reap, then claim-and-advance up to capacity. */
  tick(): Promise<void>
}

export const RUN_QUEUE_DEFAULTS = {
  intervalMs: 15_000,
  /** Each run is a multi-step LLM pipeline; the bound protects the DB pool
   *  and provider rate limits, not CPU. */
  get maxConcurrent() { return concurrencyLimit('WORKFLOW_RUN_CONCURRENCY') },
  /** Covers the claim→advance gap only (advance flips the run to `running`
   *  within its first store write). */
  leaseSeconds: 120,
  /** Must exceed the longest legal single step (the 300 s deep-tier
   *  consult) with a wide margin — every step write bumps
   *  `last_active_at`. */
  staleSeconds: 1_800,
  /**
   * Inline-path runs only, and only to mark them dead. Deliberately much
   * wider than `staleSeconds`: nothing is retried off the back of it, so the
   * cost of waiting is a stale-looking row, while the cost of firing too early
   * is calling a live run dead. An hour with zero step writes (12x the longest
   * legal single step, the 300 s deep-tier consult) is not a slow run.
   */
  abandonedSeconds: 3_600,
  maxClaimAttempts: 3,
  get workspaceCap() { return concurrencyLimit('WORKFLOW_WORKSPACE_CONCURRENCY') },
} as const

export function createRunQueueWorker(deps: RunQueueWorkerDeps): RunQueueWorker {
  const intervalMs = deps.intervalMs ?? RUN_QUEUE_DEFAULTS.intervalMs
  const maxConcurrent = deps.maxConcurrent ?? RUN_QUEUE_DEFAULTS.maxConcurrent
  const leaseSeconds = deps.leaseSeconds ?? RUN_QUEUE_DEFAULTS.leaseSeconds
  const staleSeconds = deps.staleSeconds ?? RUN_QUEUE_DEFAULTS.staleSeconds
  const abandonedSeconds = deps.abandonedSeconds ?? RUN_QUEUE_DEFAULTS.abandonedSeconds
  const maxClaimAttempts = deps.maxClaimAttempts ?? RUN_QUEUE_DEFAULTS.maxClaimAttempts
  const workspaceCap = deps.workspaceCap ?? RUN_QUEUE_DEFAULTS.workspaceCap
  const onError = deps.onError ?? (() => {})

  let timer: ReturnType<typeof setInterval> | null = null
  let inFlight = 0
  // Direct tick() remains usable before start(); stop requires a fresh start.
  let stopped = false
  let generation = 0
  const current = (epoch: number) => !stopped && generation === epoch
  /** Serialize claim loops — concurrent nudges collapse into one pass plus
   *  one queued re-pass (so a nudge landing mid-pass is never lost). */
  let draining = false
  let repass = false

  async function reap(epoch: number): Promise<void> {
    if (!current(epoch)) return
    try {
      await deps.store.failExhaustedPendingRunsSystem({ leaseSeconds, maxClaimAttempts })
      if (!current(epoch)) return
      await deps.store.requeueStaleRunningRunsSystem({ staleSeconds, maxClaimAttempts })
      if (!current(epoch)) return
      // Inline-path runs the queue does not own, and never will. It reaps them
      // anyway because this is the only ticking sweeper over `workflow_runs`,
      // and the alternative is what shipped: nobody owning them at all. Marking
      // dead is not claiming — see `failAbandonedInlineRunsSystem`.
      const abandoned = await deps.store.failAbandonedInlineRunsSystem({ abandonedSeconds })
      if (!current(epoch)) return
      if (abandoned > 0) {
        console.warn(
          `[run-queue] failed ${abandoned} abandoned inline-path run(s) ` +
          `(no step activity for ${abandonedSeconds}s — the process advancing them died)`,
        )
      }
    } catch (err) {
      onError(err, {})
    }
  }

  async function drainOnce(epoch: number): Promise<void> {
    while (current(epoch) && inFlight < maxConcurrent) {
      let claimed: ClaimedRun | null
      try {
        claimed = await deps.store.claimNextPendingRunSystem({
          leaseSeconds,
          maxClaimAttempts,
          workspaceCap,
        })
      } catch (err) {
        onError(err, {})
        return
      }
      // The durable claim stays pending until its normal lease expires.
      // Never execute a claim returned to a stopped/replaced local drain.
      if (!claimed || !current(epoch)) return
      inFlight++
      const { runId } = claimed
      void deps
        .advance(runId)
        .catch((err) => onError(err, { runId }))
        .finally(() => {
          inFlight--
          // A finished run may unblock its workflow's next queued run
          // (per-workflow serialization) — pull it without waiting a tick.
          if (!stopped) nudge()
        })
    }
  }

  async function tick(): Promise<void> {
    if (stopped) return
    if (draining) {
      repass = true
      return
    }
    draining = true
    const epoch = generation
    try {
      await reap(epoch)
      do {
        repass = false
        await drainOnce(epoch)
      } while (current(epoch) && repass)
    } finally {
      draining = false
      // start() may have queued a fresh pass while an old claim was awaited.
      if (!stopped && generation !== epoch) nudge()
    }
  }

  function nudge(): void {
    void tick().catch((err) => onError(err, {}))
  }

  return {
    start() {
      if (timer) return
      stopped = false
      generation++
      timer = setInterval(nudge, intervalMs)
      // unref so a lingering interval never holds a shutting-down process
      if (typeof timer.unref === 'function') timer.unref()
      nudge()
    },
    stop() {
      stopped = true
      generation++
      repass = false
      if (timer) clearInterval(timer)
      timer = null
    },
    nudge,
    tick,
  }
}

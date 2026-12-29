/**
 * `recording-jobs-store.ts` — the async recording-process queue
 * (channel-media-ingest Phase 2, migration 288).
 *
 * Recording transcription runs OFF the inline HTTP request: the `/process` route
 * (and, later, the channel media-ingest paths) `enqueueRecordingJob`, and the
 * recording-process worker on `brian-api-workers` drains via
 * `claimNextRecordingJob` (`FOR UPDATE SKIP LOCKED`), then `markRecordingJobDone`
 * / `markRecordingJobFailed` (with bounded retry).
 *
 * Queue access uses the owner pool (`query()`, RLS-open). Blueprint resolution
 * before enqueue uses the acting user's RLS scope and the recording workspace.
 * The route does its own membership check; the worker has no user context.
 *
 * [COMP:recordings/recording-jobs-store]
 */

import type { PoolClient } from 'pg'
import { query } from './client.js'
import { createDbPageTemplateStore } from './page-templates-store.js'
import { resolveRecordingBlueprint } from '../recordings/resolve-blueprint.js'

export type RecordingJobStatus = 'pending' | 'processing' | 'done' | 'failed'

export type RecordingJob = {
  id: string
  recordingId: string
  workspaceId: string
  actingUserId: string
  blueprintSlug: string | null
  /**
   * Destination page for the synthesized brief — becomes the brief page's
   * `nest_parent_id` (migration 353). NULL files it at the workspace root,
   * which is what every caller got before the pre-flight destination picker.
   */
  parentPageId: string | null
  status: RecordingJobStatus
  attempts: number
  lastError: string | null
}

/** A job is retried up to this many times (counting the first attempt) before it
 *  is parked in `failed`. */
export const RECORDING_JOB_MAX_ATTEMPTS = 3
export const RECORDING_JOB_LEASE_MS = 15 * 60 * 1000

const RETURNING = `
  id,
  recording_id   AS "recordingId",
  workspace_id   AS "workspaceId",
  acting_user_id AS "actingUserId",
  blueprint_slug AS "blueprintSlug",
  parent_page_id AS "parentPageId",
  status,
  attempts,
  last_error     AS "lastError"
`

/**
 * Enqueue a recording for async processing. Idempotent: the partial unique index
 * on `recording_id WHERE status IN ('pending','processing')` makes a second
 * enqueue while one is in-flight a no-op (`enqueued: false`).
 * Optional transaction joins a caller-owned atomic status transition; this
 * function does not begin/commit it. Existing callers retain autocommit behavior.
 */
export async function enqueueRecordingJob(input: {
  recordingId: string
  workspaceId: string
  actingUserId: string
  /** An explicit first transcription must never turn into a later re-run. */
  firstTranscription?: boolean
  blueprintSlug?: string | null
  /** Destination page for the brief (migration 353). Omit → workspace root. */
  parentPageId?: string | null
}, transaction?: PoolClient): Promise<{ enqueued: boolean; jobId: string | null }> {
  // Every caller (chat, channels, HTTP) shares this boundary. Reject a bad
  // blueprint before the expensive worker transcribes, not afterwards in SQL.
  const selection = input.blueprintSlug?.trim()
  const blueprintId = selection
    ? (await resolveRecordingBlueprint(createDbPageTemplateStore(), {
        userId: input.actingUserId,
        workspaceId: input.workspaceId,
        selection,
      })).id
    : null
  // Lock and recheck the staged row at the write boundary. A worker can
  // finish between a tool lookup and this call. Publish queued status only
  // if this statement inserted the job, never over a worker's newer status.
  const insert = `INSERT INTO recording_jobs (recording_id, workspace_id, acting_user_id, blueprint_slug, parent_page_id)`
  const sql = input.firstTranscription
    ? `WITH staged AS (
         SELECT id, workspace_id FROM recordings
         WHERE id = $1 AND workspace_id = $2 AND status = 'awaiting_upload'
           AND duration_ms > 0 AND gcs_key IS NOT NULL AND transcript_file_id IS NULL
           AND valid_to IS NULL AND retracted_at IS NULL AND NOT scope_held
           AND NOT EXISTS (SELECT 1 FROM recording_jobs WHERE recording_id = $1 AND status = 'done')
         FOR UPDATE
       ), inserted AS (
         ${insert} SELECT id, workspace_id, $3, $4, $5 FROM staged
         ON CONFLICT DO NOTHING RETURNING id, recording_id
       )
       UPDATE recordings r SET status = 'queued', updated_at = now()
       FROM inserted WHERE r.id = inserted.recording_id RETURNING inserted.id`
    : `${insert} VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING RETURNING id`
  const values = [
    input.recordingId,
    input.workspaceId,
    input.actingUserId,
    blueprintId,
    input.parentPageId ?? null,
  ]
  const { rows } = transaction
    ? await transaction.query<{ id: string }>(sql, values)
    : await query<{ id: string }>(sql, values)
  return rows[0] ? { enqueued: true, jobId: rows[0].id } : { enqueued: false, jobId: null }
}

/**
 * Atomically claim the oldest pending job, flipping it to `processing` and
 * bumping `attempts`. `FOR UPDATE SKIP LOCKED` lets multiple worker instances
 * (or ticks) coexist without double-claiming. Returns null when the queue is
 * empty.
 */
export async function claimNextRecordingJob(): Promise<RecordingJob | null> {
  const { rows } = await query<RecordingJob>(
    `WITH stale AS (
       UPDATE recording_jobs
          SET status = CASE WHEN attempts >= $2 THEN 'failed' ELSE 'pending' END,
              last_error = CASE WHEN attempts >= $2 THEN 'worker lease expired after final attempt' ELSE last_error END,
              locked_at = NULL,
              updated_at = now()
        WHERE status = 'processing'
          AND locked_at < now() - ($1::double precision * interval '1 millisecond')
     )
     UPDATE recording_jobs
        SET status = 'processing', attempts = attempts + 1, locked_at = now(), updated_at = now()
      WHERE id = (
        SELECT id FROM recording_jobs
         WHERE status = 'pending'
         ORDER BY created_at
         FOR UPDATE SKIP LOCKED
         LIMIT 1
      )
      RETURNING ${RETURNING}`,
    [RECORDING_JOB_LEASE_MS, RECORDING_JOB_MAX_ATTEMPTS],
  )
  return rows[0] ?? null
}

export async function markRecordingJobDone(id: string): Promise<void> {
  await query(`UPDATE recording_jobs SET status = 'done', updated_at = now() WHERE id = $1`, [id])
}

/**
 * Record a failure. Re-queues (`pending`) when there are attempts left, else
 * parks the job in `failed`. `attempts` was already incremented at claim time.
 */
export async function markRecordingJobFailed(
  id: string,
  error: string,
): Promise<{ retrying: boolean }> {
  const { rows } = await query<{ attempts: number }>(
    `UPDATE recording_jobs
        SET status = CASE WHEN attempts >= $2 THEN 'failed' ELSE 'pending' END,
            last_error = $3,
            locked_at = NULL,
            updated_at = now()
      WHERE id = $1
      RETURNING attempts`,
    [id, RECORDING_JOB_MAX_ATTEMPTS, error.slice(0, 2000)],
  )
  const attempts = rows[0]?.attempts ?? RECORDING_JOB_MAX_ATTEMPTS
  return { retrying: attempts < RECORDING_JOB_MAX_ATTEMPTS }
}

/**
 * True when a processing run already COMPLETED for this recording — the
 * re-process confirmation gate (an already-processed recording never silently
 * re-runs; see transcription.md §"Re-processing"). Pending/processing jobs
 * don't count: those are guarded by the active-job unique index instead.
 */
export async function hasCompletedRecordingJob(recordingId: string): Promise<boolean> {
  const { rows } = await query<{ ok: number }>(
    `SELECT 1 AS ok FROM recording_jobs WHERE recording_id = $1 AND status = 'done' LIMIT 1`,
    [recordingId],
  )
  return rows.length > 0
}

/** Read a job's current status (for the `/process` status-poll endpoint). */
export async function getRecordingJob(id: string): Promise<RecordingJob | null> {
  const { rows } = await query<RecordingJob>(
    `SELECT ${RETURNING} FROM recording_jobs WHERE id = $1`,
    [id],
  )
  return rows[0] ?? null
}

/**
 * Count a workspace's recording jobs created at/after `sinceEpochMs` — the
 * rolling-window input for the channel-media-ingest quota (Phase 6).
 */
export async function countRecentRecordingJobs(workspaceId: string, sinceEpochMs: number): Promise<number> {
  const { rows } = await query<{ count: string }>(
    `SELECT count(*)::text AS count FROM recording_jobs WHERE workspace_id = $1 AND created_at >= $2`,
    [workspaceId, new Date(sinceEpochMs).toISOString()],
  )
  return Number(rows[0]?.count ?? '0')
}

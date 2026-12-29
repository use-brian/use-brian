import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../client.js', () => ({
  query: vi.fn(),
}))

const templateMocks = vi.hoisted(() => ({ getById: vi.fn(), list: vi.fn() }))
vi.mock('../page-templates-store.js', () => ({ createDbPageTemplateStore: () => templateMocks }))

import {
  enqueueRecordingJob,
  claimNextRecordingJob,
  markRecordingJobFailed,
  markRecordingJobDone,
  RECORDING_JOB_MAX_ATTEMPTS,
} from '../recording-jobs-store.js'
import { query } from '../client.js'

const mockQuery = vi.mocked(query)

beforeEach(() => {
  vi.clearAllMocks()
  templateMocks.list.mockReset().mockResolvedValue([])
  templateMocks.getById.mockReset().mockResolvedValue(null)
})

describe('[COMP:recordings/recording-jobs-store] recording job queue', () => {
  it('enqueue returns the new job id', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: 'job-1' }] } as never)
    const res = await enqueueRecordingJob({ recordingId: 'rec-1', workspaceId: 'ws-1', actingUserId: 'u-1' })
    expect(res).toEqual({ enqueued: true, jobId: 'job-1' })
  })

  it('enqueue is idempotent — ON CONFLICT DO NOTHING yields enqueued:false', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] } as never)
    const res = await enqueueRecordingJob({ recordingId: 'rec-1', workspaceId: 'ws-1', actingUserId: 'u-1' })
    expect(res).toEqual({ enqueued: false, jobId: null })
  })

  it('queues a staged recording once and never resets a completed or unavailable source', async () => {
    const { PGlite } = await import('@electric-sql/pglite')
    const db = new PGlite()
    const input = {
      recordingId: '00000000-0000-4000-8000-000000000001',
      workspaceId: '00000000-0000-4000-8000-000000000002',
      actingUserId: '00000000-0000-4000-8000-000000000003',
      firstTranscription: true,
    }
    try {
      await db.exec(`
        CREATE TABLE recordings (
          id uuid PRIMARY KEY, workspace_id uuid, status text, duration_ms bigint, gcs_key text,
          transcript_file_id uuid, valid_to timestamptz, retracted_at timestamptz,
          scope_held boolean DEFAULT false, updated_at timestamptz
        );
        CREATE TABLE recording_jobs (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(), recording_id uuid, workspace_id uuid,
          acting_user_id uuid, blueprint_slug text, parent_page_id uuid, status text DEFAULT 'pending'
        );
        CREATE UNIQUE INDEX active_jobs ON recording_jobs(recording_id) WHERE status IN ('pending','processing');
      `)
      await db.query("INSERT INTO recordings (id, workspace_id, status, gcs_key) VALUES ($1,$2,'awaiting_upload','key')",
        [input.recordingId, input.workspaceId])
      mockQuery.mockImplementation(async (sql, values) => await db.query(sql, values) as never)
      expect((await enqueueRecordingJob(input)).enqueued).toBe(false)
      await db.exec('UPDATE recordings SET duration_ms = 300000')
      const results = await Promise.all([enqueueRecordingJob(input), enqueueRecordingJob(input)])
      expect(results.filter(r => r.enqueued)).toHaveLength(1)
      expect((await db.query('SELECT status FROM recordings')).rows).toEqual([{ status: 'queued' }])
      expect((await db.query('SELECT acting_user_id, blueprint_slug FROM recording_jobs')).rows)
        .toEqual([{ acting_user_id: input.actingUserId, blueprint_slug: null }])
      await db.exec("UPDATE recording_jobs SET status='done'; UPDATE recordings SET status='awaiting_upload'")
      expect((await enqueueRecordingJob(input)).enqueued).toBe(false)
      expect((await db.query('SELECT status FROM recordings')).rows).toEqual([{ status: 'awaiting_upload' }])
    } finally {
      mockQuery.mockReset()
      await db.close()
    }
  }, 15000)

  it('resolves a starter name to the installed UUID before persisting a job', async () => {
    const id = '00000000-0000-4000-8000-000000000009'
    templateMocks.list.mockResolvedValue([{ id, workspaceId: 'ws-1', name: 'Meeting notes', extraction: { fields: [], capture: [] } }])
    mockQuery.mockResolvedValueOnce({ rows: [{ id: 'job-1' }] } as never)
    await enqueueRecordingJob({ recordingId: 'rec-1', workspaceId: 'ws-1', actingUserId: 'u-1', blueprintSlug: 'meeting-notes' })
    expect(templateMocks.list).toHaveBeenCalledWith('u-1', 'ws-1')
    expect(templateMocks.getById).not.toHaveBeenCalled()
    expect(mockQuery).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO recording_jobs'), ['rec-1', 'ws-1', 'u-1', id, null])
  })

  it('refuses a missing blueprint before any job insert', async () => {
    await expect(enqueueRecordingJob({ recordingId: 'rec-1', workspaceId: 'ws-1', actingUserId: 'u-1', blueprintSlug: 'meeting-notes' })).rejects.toThrow(/listBlueprints/)
    expect(mockQuery).not.toHaveBeenCalled()
  })

  it('keeps ingest-only independent of blueprint lookups', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: 'job-1' }] } as never)
    await enqueueRecordingJob({ recordingId: 'rec-1', workspaceId: 'ws-1', actingUserId: 'u-1', blueprintSlug: '   ' })
    expect(templateMocks.list).not.toHaveBeenCalled()
    expect(templateMocks.getById).not.toHaveBeenCalled()
    expect(mockQuery).toHaveBeenCalledWith(expect.any(String), ['rec-1', 'ws-1', 'u-1', null, null])
  })

  it('claim returns the mapped job or null when the queue is empty', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [
        { id: 'job-1', recordingId: 'rec-1', workspaceId: 'ws-1', actingUserId: 'u-1', blueprintSlug: null, status: 'processing', attempts: 1, lastError: null },
      ],
    } as never)
    expect(await claimNextRecordingJob()).toMatchObject({ id: 'job-1', status: 'processing', attempts: 1 })

    mockQuery.mockResolvedValueOnce({ rows: [] } as never)
    expect(await claimNextRecordingJob()).toBeNull()
    expect(mockQuery.mock.calls[0]?.[0]).toContain("status = 'processing'")
    expect(mockQuery.mock.calls[0]?.[0]).toContain('worker lease expired after final attempt')
  })

  it('markFailed re-queues while attempts remain, parks at the cap', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ attempts: 1 }] } as never)
    expect(await markRecordingJobFailed('job-1', 'boom')).toEqual({ retrying: true })

    mockQuery.mockResolvedValueOnce({ rows: [{ attempts: RECORDING_JOB_MAX_ATTEMPTS }] } as never)
    expect(await markRecordingJobFailed('job-1', 'boom')).toEqual({ retrying: false })
  })

  it('markDone issues the update', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] } as never)
    await markRecordingJobDone('job-1')
    expect(mockQuery).toHaveBeenCalledWith(expect.stringContaining("status = 'done'"), ['job-1'])
  })
})

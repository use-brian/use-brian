/** [COMP:engine/introspection-tools] Effective member and current room at the model-facing adapter. */
import { randomUUID } from 'node:crypto'
import { afterAll, describe, expect, it } from 'vitest'
import { persistentContextFixture } from '../../application-platform/__tests__/fixtures/persistent-context.js'
import { AuthorityChangedError } from '../../context-scope/authority-lease.js'
import { createDbJobStore } from '../job-store.js'
import { createDbWorkerRunsStore } from '../worker-runs-store.js'
import { getAppPool, getPool } from '../client.js'
import { getSessionTranscriptForWorkspaceSystem, listSessionsForWorkspaceSystem } from '../sessions.js'

const { assertLocalFixture } = await import(new URL('../../../../../scripts/crm/local-fixture.mjs', import.meta.url).href)
await assertLocalFixture()
afterAll(async () => { await getAppPool().end(); await getPool().end() })

describe('[COMP:engine/introspection-tools] workspace session visibility', () => {
  it('admits a readable room and its worker status, then rejects a revoked turn', async () => {
    const f = await persistentContextFixture('confidential')
    try {
      await f.history()
      const authority = await f.modelContext(f.ownerId)
      const list = () => listSessionsForWorkspaceSystem(f.workspaceId, { limit: 20, authority })
      const transcript = () => getSessionTranscriptForWorkspaceSystem(f.session.id, f.workspaceId, { limit: 1, authority })
      expect(await list()).toEqual([expect.objectContaining({ id: f.session.id, assistantId: f.assistantId })])
      expect(await transcript()).toEqual([{ role: 'user', gist: 'Fictional current request' }])
      expect(await getSessionTranscriptForWorkspaceSystem(randomUUID(), f.workspaceId, { limit: 1, authority })).toBeNull()
      const workers = createDbWorkerRunsStore()
      const runId = randomUUID()
      await workers.recordSpawn({
        runId, sessionId: f.session.id, workspaceId: f.workspaceId, workerId: 'worker_test',
        description: 'Synthetic private task', prompt: 'Synthetic private input', researchMode: true, model: 'fixture',
      })
      const runs = () => workers.listRecentForWorkspace(f.workspaceId, 20, authority)
      expect(await runs()).toEqual([{ id: runId, status: 'running', sessionId: f.session.id, createdAt: expect.any(Date), updatedAt: expect.any(Date) }])
      const scheduleId = randomUUID()
      await f.pool.query(`INSERT INTO scheduled_jobs(id,assistant_id,user_id,schedule,timezone,instructions,channel_type,channel_id,next_run_at)
        VALUES($1,$2,$3,'{"type":"once","datetime":"2027-01-01T00:00:00"}','UTC','Synthetic reminder','web',$4,now())`,
        [scheduleId, f.assistantId, f.ownerId, f.session.channelId])
      const schedules = (channelId: string) => createDbJobStore().search({ assistantId: f.assistantId, workspaceId: f.workspaceId,
        userId: f.ownerId, delivery: { channelId, channelType: 'web' }, limit: 5 })
      expect((await schedules(f.session.channelId)).jobs.map(job => job.id)).toEqual([scheduleId])
      expect((await schedules(randomUUID())).jobs).toEqual([])
      await f.pool.query('UPDATE assistants SET blocked_user_ids=ARRAY[$2::uuid] WHERE id=$1',[f.assistantId,f.ownerId])
      await expect(list()).rejects.toBeInstanceOf(AuthorityChangedError)
      await expect(transcript()).rejects.toBeInstanceOf(AuthorityChangedError)
      await expect(runs()).rejects.toBeInstanceOf(AuthorityChangedError)
      expect((await schedules(f.session.channelId)).jobs).toEqual([])
    } finally { await f.cleanup() }
  })
})

import { randomUUID } from 'node:crypto'
import { afterAll, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import type { PoolClient } from 'pg'
import type { ToolContext } from '@use-brian/agent-runtime/tools/types.js'
import { advanceWorkflowRun, type ExecutorDeps } from '@use-brian/core/workflow/executor.js'
import { createSchedulingTools } from '@use-brian/core/scheduling/tools.js'
import { createWorkflowTools, latestWorkflowProposalReceipt } from '@use-brian/core/workflow/tools.js'

// client.ts snapshots this at module initialization. Exercise the real embedded
// configuration, not two independent max:1 pools or a mocked query adapter.
vi.hoisted(() => { process.env.PG_SINGLE_CONNECTION = '1' })
import { getAppPool, getPool } from '../client.js'
import { createDbJobStore } from '../job-store.js'
import { createDbWorkflowStore, createDbWorkflowRunStore } from '../workflow-store.js'
import { createDbSavedViewStore } from '../saved-views-store.js'
import { detectAndResolveNags } from '../../scheduling/nag-resolver.js'
import { workflowsRoutes } from '../../routes/workflows.js'
import { requireAuth } from '../../auth/middleware.js'
import { createTokens } from '../../auth/jwt.js'
import { authSessionStore } from '../auth-session-store.js'
import * as authority from '../../context-scope/workflow-authority.js'

const { assertLocalFixture } = await import(new URL('../../../../../scripts/crm/local-fixture.mjs', import.meta.url).href)
await assertLocalFixture()
const pool = getPool()
afterAll(async () => { await pool.end() })

async function fixture() {
  const workspaceId = randomUUID(), owner = randomUUID(), userId = randomUUID(), assistantId = randomUUID(), teamId = randomUUID()
  const compartment = `team:${teamId}`
  for (const id of [owner, userId]) await pool.query('INSERT INTO users(id,auth_provider_id) VALUES($1::uuid,$1::text)', [id])
  // These cases exercise the classic (pre-v2) authoring paths, which
  // workspaces.department_read_v2=false still serves as the cutover's rollback
  // model (migration 650 made v2 the default); pin the fixture to it.
  await pool.query("INSERT INTO workspaces(id,name,owner_user_id,department_read_v2) VALUES($1,'Single connection workflow',$2,false)", [workspaceId, owner])
  await pool.query("INSERT INTO workspace_members(workspace_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'member')", [workspaceId, owner, userId])
  await pool.query("INSERT INTO workspace_groups(id,workspace_id,name,created_by,kind,key,compartment_key) VALUES($1,$2,'Team',$3,'team',$1::uuid::text,$4)", [teamId, workspaceId, owner, compartment])
  await pool.query("INSERT INTO workspace_compartments(workspace_id,key,label,created_by,managed_by,managed_ref_id) VALUES($1,$2,'Team',$3,'team',$4)", [workspaceId, compartment, owner, teamId])
  await pool.query('INSERT INTO workspace_group_compartment_grants(group_id,compartment_key,granted_by_user_id) VALUES($1,$2,$3)', [teamId, compartment, owner])
  await pool.query('INSERT INTO workspace_group_members(group_id,user_id) VALUES($1,$2)', [teamId, userId])
  await pool.query("INSERT INTO assistants(id,name,owner_user_id,workspace_id,kind,clearance,team_scope_mode) VALUES($1,'Primary',$2,$3,'primary','internal','assigned')", [assistantId, owner, workspaceId])
  await pool.query('INSERT INTO workspace_group_assistants(group_id,assistant_id) VALUES($1,$2)', [teamId, assistantId])
  await pool.query('UPDATE assistants SET default_workspace_group_id=$2 WHERE id=$1', [assistantId, teamId])
  const definition = { startStepId: 'call', steps: [{ id: 'call', type: 'assistant_call' as const, target: { assistantId }, prompt: 'Test' }] }
  return { workspaceId, userId, assistantId, teamId, definition }
}

async function dispatchOnSingleClient(params: Parameters<ReturnType<typeof createDbWorkflowRunStore>['createRun']>[0]) {
  const statements: string[] = []
  let restoreQuery: (() => void) | undefined
  const observe = (client: PoolClient) => {
    const original = client.query.bind(client) as (...args: unknown[]) => unknown
    const spy = vi.spyOn(client, 'query').mockImplementation(((...args: unknown[]) => {
      if (typeof args[0] === 'string') statements.push(args[0])
      return original(...args)
    }) as PoolClient['query'])
    restoreQuery = () => spy.mockRestore()
  }
  pool.once('acquire', observe)
  try {
    const run = await createDbWorkflowRunStore().createRun(params)
    const lock = 'SELECT id FROM workspaces WHERE id=$1 FOR UPDATE'
    const policy = 'SELECT * FROM public.read_workspace_admission_policy($1)'
    const begin = statements.indexOf('BEGIN')
    expect(begin).toBeGreaterThanOrEqual(0)
    expect(statements.slice(begin, begin + 3)).toEqual(['BEGIN', lock, policy])
    expect(statements.filter(sql => sql === lock || sql === policy)).toEqual([lock, policy])
    expect(statements).toContain('COMMIT')
    return run
  } finally {
    pool.off('acquire', observe)
    restoreQuery?.()
  }
}

async function readyChannel(channelType: 'slack' | 'telegram', channelId: string) {
  const f = await fixture()
  await pool.query('UPDATE workspaces SET department_read_v2=true WHERE id=$1', [f.workspaceId])
  await pool.query("UPDATE workspace_access_policies SET access_mode='simple',setup_state='ready',default_department_id=$2 WHERE workspace_id=$1", [f.workspaceId, f.teamId])
  const store = createDbWorkflowStore()
  const jobs = createDbJobStore()
  const ctx: ToolContext = {
    userId: f.userId, workspaceId: f.workspaceId, assistantId: f.assistantId, assistantKind: 'primary',
    sessionId: randomUUID(), appId: 'fixture', channelType, channelId, userTimezone: 'Asia/Singapore', activeGroupId: f.teamId,
    clearance: 'internal', compartments: [`team:${f.teamId}`], mutationCompartments: [`team:${f.teamId}`], projectIds: [], visibilityAssistantIds: [f.assistantId],
    abortSignal: new AbortController().signal,
  }
  return { f, store, jobs, ctx }
}

describe('workflow legacy authoring with the actual single shared connection', () => {
  it.each([
    ['slack', 'C0123456789:thread:1800000000.123456'],
    ['telegram', '-1001234567890:topic:42'],
  ] as const)('[COMP:workflow/tools] creates one approved %s schedule with its exact conversation destination', async (channelType, channelId) => {
    const { f, store, jobs, ctx } = await readyChannel(channelType, channelId)
    const secondWrite = vi.spyOn(jobs, 'create')
    const runStore = createDbWorkflowRunStore()
    const deliverToChannel = vi.fn<NonNullable<ExecutorDeps['deliverToChannel']>>(async target => ({
      status: 'delivered', channelType: target.channelType, channelId: target.channelId,
    }))
    const executorDeps: ExecutorDeps = {
      workflowStore: store, runStore, resolvePrimary: async () => f.assistantId, buildToolRegistry: async () => new Map(),
      resolveRunScope: authority.resolveWorkflowRunScope, deliverToChannel,
      consultTransport: { send: async () => ({ task: {
        taskId: randomUUID(), contextId: randomUUID(), status: { state: 'completed', timestamp: new Date().toISOString() }, artifacts: [],
        history: [{ messageId: randomUUID(), role: 'agent', parts: [{ kind: 'text', text: 'Weekly check complete' }] }],
      } }) },
    }
    const tools = createWorkflowTools({ workflowStore: store, runStore, jobStore: jobs,
      executorDeps, resolvePrimary: executorDeps.resolvePrimary, deliverToChannel })
    const schedule = { type: 'weekly', days: ['sunday'], time: '09:00' } as const
    const proposed = await tools.proposeWorkflow.execute({ name: 'Weekly check', definition: f.definition,
      trigger: { kind: 'schedule', schedule, delivery: { channel: channelType } } }, { ...ctx })
    expect(proposed.isError, JSON.stringify(proposed.data)).toBeFalsy()
    expect((await store.list(f.userId, f.workspaceId))).toHaveLength(0)
    const workflowProposalReceipt = latestWorkflowProposalReceipt([{ content: [{
      type: 'tool_result', name: 'proposeWorkflow', content: JSON.stringify(proposed.data),
    }] }])
    const foreign = await tools.createWorkflow.execute({}, { ...ctx, userId: randomUUID(), workflowProposalReceipt })
    expect(foreign.isError).toBe(true)
    expect(await store.list(f.userId, f.workspaceId)).toHaveLength(0)
    const created = await tools.createWorkflow.execute({}, { ...ctx, workflowProposalReceipt })
    expect(created.isError, JSON.stringify(created.data)).toBeFalsy()
    const id = (created.data as { id: string }).id
    const firing = await jobs.listFiringJobsForWorkflowSystem(id)
    expect(firing).toHaveLength(1)
    expect(firing[0]).toMatchObject({ enabled: true, workflowId: id, schedule, timezone: ctx.userTimezone, contextGroupId: f.teamId })
    expect(created.data).toMatchObject({ id, nextRun: firing[0].nextRunAt.toISOString(), confirmationSent: true })
    expect(deliverToChannel).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ channelType, channelId }))
    expect((await store.getById(f.userId, id))?.definition.steps[0]).toMatchObject({ deliver: { channelType, channelId } })
    expect(secondWrite).not.toHaveBeenCalled()
    const edit = await tools.proposeWorkflow.execute({ name: 'Changed schedule', workflowId: id, definition: f.definition,
      trigger: { kind: 'schedule', schedule: { type: 'daily', time: '10:00' }, delivery: { channel: channelType } } }, ctx)
    expect(edit.isError, JSON.stringify(edit.data)).toBeFalsy()
    await expect(tools.updateWorkflow.execute({}, ctx)).rejects.toMatchObject({ code: 'workflow_schedule_reapproval_required' })
    expect(await jobs.listFiringJobsForWorkflowSystem(id)).toEqual(firing)
    await pool.query('UPDATE scheduled_jobs SET next_run_at=now() WHERE id=$1', [firing[0].id])
    const claim = await jobs.claimDueJob!(firing[0].id)
    const run = await dispatchOnSingleClient({ workflowId: id, workspaceId: f.workspaceId, triggeredBy: null, triggerKind: 'schedule',
      scheduledJob: { id: firing[0].id, claimId: claim!.scheduleClaimId! } })
    expect(run).toMatchObject({ workflowId: id, triggeredBy: f.userId, contextGroupId: f.teamId })
    expect(await advanceWorkflowRun(executorDeps, run.id)).toMatchObject({ kind: 'completed' })
    expect(deliverToChannel).toHaveBeenCalledTimes(2)
    expect(deliverToChannel).toHaveBeenLastCalledWith(expect.objectContaining({ channelType, channelId, text: 'Weekly check complete' }))
  })

  it('[COMP:scheduling/tools] returns the canonical job and its nag policy to legacy reminder clients', async () => {
    const { f, store, jobs, ctx } = await readyChannel('telegram', '-1001234567891:topic:99')
    const secondWrite = vi.spyOn(jobs, 'create')
    const { createScheduledJob } = createSchedulingTools({ workflowStore: store, jobStore: jobs })
    const result = await createScheduledJob.execute({ instructions: 'Check the inventory', schedule: { type: 'daily', time: '11:00' },
      silentUntilFire: true, nagIntervalMins: 15, nagUntilKeyword: 'done' }, ctx)
    expect(result.isError, JSON.stringify(result.data)).toBeFalsy()
    const [workflow] = await store.list(f.userId, f.workspaceId)
    const [job] = await jobs.listFiringJobsForWorkflowSystem(workflow.id)
    expect(secondWrite).not.toHaveBeenCalled()
    expect(result.data).toMatchObject({ id: job.id, nextRun: job.nextRunAt.toISOString(), timezone: ctx.userTimezone,
      silentUntilFire: true, nagIntervalMins: 15, nagUntilKeyword: 'done' })
    expect(workflow.definition.steps[0]).toMatchObject({ deliver: { channelType: ctx.channelType, channelId: ctx.channelId } })
  })

  it('[COMP:scheduling/tools] publishes the validated page badge and execution anchor together', async () => {
    const { f, store, jobs, ctx } = await readyChannel('telegram', 'fixture')
    const page = (await pool.query(`INSERT INTO saved_views(workspace_id,created_by,name,entity,view_type,page,state,clearance)
      VALUES ($1,$2,'Daily ledger','tasks','table','{"blocks":[]}','saved','internal') RETURNING id`, [f.workspaceId, f.userId])).rows[0]
    const pageStore = createDbSavedViewStore()
    const resolveViewWorkspace = async ({ userId, viewId }: { userId: string; viewId: string }) => (await pageStore.getById(userId,viewId))?.workspaceId ?? null
    const { createScheduledJob } = createSchedulingTools({ workflowStore: store, jobStore: jobs, resolveViewWorkspace })
    const web = { ...ctx, channelType: 'web', channelId: 'web' }
    const input = { instructions: 'Maintain the daily ledger', schedule: { type: 'daily', time: '11:00' } }
    const denied = await createScheduledJob.execute({ ...input, targetViewId: randomUUID() }, web)
    expect(denied.isError).toBe(true)
    // The page can disappear between tool validation and the atomic save.
    const stale = createSchedulingTools({ workflowStore: store, jobStore: jobs, resolveViewWorkspace: async () => f.workspaceId })
    await expect(stale.createScheduledJob.execute({ ...input, targetViewId: randomUUID() }, web))
      .rejects.toMatchObject({ code: 'workflow_schedule_page_unavailable' })
    expect(await store.list(f.userId, f.workspaceId)).toHaveLength(0)
    const result = await createScheduledJob.execute(input, { ...web, docViewId: page.id })
    expect(result.isError, JSON.stringify(result.data)).toBeFalsy()
    const [workflow] = await store.list(f.userId, f.workspaceId)
    expect(workflow.definition.steps[0]).toMatchObject({ page: { id: page.id } })
    expect(workflow.definition.steps[0]).not.toHaveProperty('deliver')
    const rows = await jobs.listEnabledByView!(f.userId,page.id)
    expect(rows).toHaveLength(1)
    const [job] = rows
    expect(result.data).toMatchObject({ id: job.id, targetViewId: page.id })
    expect((await jobs.create(job)).id).toBe(job.id)
    await expect(jobs.create({ ...job, viewId: randomUUID() })).rejects.toMatchObject({ code: 'workflow_schedule_binding_conflict' })
    expect(await jobs.listEnabledByView!(randomUUID(), page.id)).toHaveLength(0)
    const editor = createDbWorkflowStore({ resolveAuthoringPrimary: async () => f.assistantId })
    const authSessionId = (await authSessionStore.create(f.userId,{ deviceLabel: 'page schedule fixture', userAgent: null, ipAddress: null }))!.id
    const proof = { kind: 'authenticated-workflow-rest', userId: f.userId, authSessionId } as const
    const fields = { trigger: { kind: 'schedule', schedule: { type: 'daily', time: '12:00' }, timezone: 'UTC' } } as const
    const review = (await editor.prepareScheduleEdit!(f.userId, workflow.id, fields, proof))!
    await editor.update(f.userId, workflow.id, fields, { ...proof, reviewId: review.reviewId, payloadHash: review.payloadHash })
    const editedRows = await jobs.listEnabledByView!(f.userId, page.id)
    expect(editedRows).toHaveLength(1)
    expect(editedRows[0]).toMatchObject({ workflowId: workflow.id, schedule: fields.trigger.schedule, viewId: page.id })
    expect(editedRows[0].id).not.toBe(job.id)

    const { proposeWorkflow, createWorkflow } = createWorkflowTools({ workflowStore: store, runStore: createDbWorkflowRunStore(),
      jobStore: jobs, executorDeps: {} as never, resolvePrimary: async () => f.assistantId, resolveViewWorkspace })
    const approved = await proposeWorkflow.execute({ name: 'Morning ledger', definition: workflow.definition,
      trigger: { kind: 'schedule', schedule: input.schedule } }, web)
    expect(approved.isError, JSON.stringify(approved.data)).toBeFalsy()
    const created = await createWorkflow.execute({}, web)
    expect(created.isError, JSON.stringify(created.data)).toBeFalsy()
    const [firing] = await jobs.listFiringJobsForWorkflowSystem((created.data as { id: string }).id)
    expect(firing.viewId).toBe(page.id)
    expect(created.data).toMatchObject({ targetViewId: page.id, nextRun: firing.nextRunAt.toISOString() })
  })

  it('[COMP:scheduling/tools] preserves the open one-shot nag deadline and stops on the matching owner reply', async () => {
    const { f, store, jobs, ctx } = await readyChannel('telegram', '-1001234567891:topic:99')
    const { createScheduledJob } = createSchedulingTools({ workflowStore: store, jobStore: jobs })
    const result = await createScheduledJob.execute({ instructions: 'Check the inventory', schedule: { type: 'once', datetime: '2099-01-01T10:00:00Z' },
      nagIntervalMins: 15, nagUntilKeyword: 'done' }, ctx)
    expect(result.isError, JSON.stringify(result.data)).toBeFalsy()
    const [workflow] = await store.list(f.userId, f.workspaceId)
    const [job] = await jobs.listFiringJobsForWorkflowSystem(workflow.id)
    await pool.query('UPDATE scheduled_jobs SET next_run_at=now() WHERE id=$1',[job.id])
    const claim = (await jobs.claimDueJob!(job.id))!
    const nag = { openedAt: new Date().toISOString(), cycleDate: '2099-01-01' }
    const deadline = new Date(Date.now() + 15 * 60_000)
    expect(await jobs.advanceScheduleClaimNag!(job.id, claim.scheduleClaimId!, nag, deadline)).toBe(true)
    await dispatchOnSingleClient({ workflowId: workflow.id, workspaceId: f.workspaceId, triggeredBy: null, triggerKind: 'schedule',
      scheduledJob: { id: job.id, claimId: claim.scheduleClaimId! } })
    const completed = await jobs.finishScheduleClaim!(job.id, claim.scheduleClaimId!,
      { success: true, nextRunAt: job.nextRunAt, maxConsecutiveFailures: 3 })
    expect(completed).toMatchObject({ applied: true, disabled: false })
    expect(await jobs.get(job.id)).toMatchObject({ enabled: true, nextRunAt: deadline, state: { activeNag: nag } })
    expect(await detectAndResolveNags({ userId: f.userId, userMessage: 'done', jobStore: jobs })).toEqual({ resolved: 1, jobIds: [job.id] })
    expect(await jobs.get(job.id)).toMatchObject({ enabled: false })
    expect(await jobs.listActiveNagsForUser(f.userId)).toHaveLength(0)
    expect(await jobs.claimDueJob!(job.id)).toBeNull()
  })

  it('REST primary lookup, canonical capture, and insertion stay on the insertion client; explicit General does not inherit defaults', async () => {
    expect(getAppPool()).toBe(pool)
    expect(pool.options.max).toBe(1)
    const f = await fixture()
    const secret = randomUUID()
    const session = await authSessionStore.create(f.userId, { deviceLabel: 'fixture', userAgent: null, ipAddress: null })
    const token = createTokens(f.userId, secret, session!).accessToken
    let capturing = false
    let primaryClient: PoolClient | undefined
    const captureSpy = vi.spyOn(authority, 'captureAuthoringAuthoritySystem')
    const originalQuery = pool.query.bind(pool)
    // Fail deterministically rather than wait for a pool timeout if any read
    // escapes the owned transaction. The pool itself really has only one slot.
    const poolQuerySpy = vi.spyOn(pool, 'query').mockImplementation(((...args: unknown[]) => {
      if (capturing) throw new Error('legacy capture escaped to pool.query')
      return (originalQuery as (...args: unknown[]) => unknown)(...args)
    }) as typeof pool.query)
    const store = createDbWorkflowStore({ resolveAuthoringPrimary: async (workspaceId, client) => {
      primaryClient = client
      return (await client.query("SELECT id FROM assistants WHERE workspace_id=$1 AND kind='primary' LIMIT 1", [workspaceId])).rows[0]?.id ?? null
    } })
    const legacyResolver = vi.fn(async (_params, captureInTransaction?: () => ReturnType<typeof authority.captureAuthoringAuthoritySystem>) => {
      expect(captureInTransaction).toBeTypeOf('function')
      capturing = true
      try { return await captureInTransaction!() } finally { capturing = false }
    })
    const app = express()
    app.use(express.json(), requireAuth(secret))
    app.use('/api', workflowsRoutes({
      workflowStore: store, runStore: createDbWorkflowRunStore(), executorDeps: {} as never,
      workspaceStore: { getRole: async (userId: string, workspaceId: string) =>
        (await pool.query('SELECT role FROM workspace_members WHERE workspace_id=$1 AND user_id=$2', [workspaceId, userId])).rows[0]?.role ?? null } as never,
      resolveAuthoringAuthority: legacyResolver,
    }))
    try {
      for (const binding of [{}, { contextGroupId: null, contextProjectId: null }]) {
        const response = await request(app).post('/api/workflows').set('Authorization', `Bearer ${token}`)
          .send({ workspaceId: f.workspaceId, name: 'Legacy General', definition: f.definition, ...binding })
        expect(response.status, JSON.stringify(response.body)).toBe(201)
        expect(primaryClient).toBeDefined()
        expect(captureSpy).toHaveBeenLastCalledWith({ userId: f.userId, workspaceId: f.workspaceId, assistantId: f.assistantId,
          contextGroupId: null, contextProjectId: null }, primaryClient)
        const row = await store.getById(f.userId, response.body.id)
        expect(row).toMatchObject({ contextGroupId: null, contextProjectId: null })
        expect(row?.authoringAuthority?.assistantId).toBe(f.assistantId)
      }
      expect(legacyResolver).toHaveBeenCalledTimes(2)
      expect(pool.totalCount).toBe(1)
      await expect.poll(() => pool.waitingCount).toBe(0)
    } finally {
      captureSpy.mockRestore()
      poolQuerySpy.mockRestore()
    }
  }, 10_000)

  it('atomically publishes and dispatches a pinned ready schedule on max:1 without pool re-entry', async () => {
    const f = await fixture()
    await pool.query("UPDATE workspace_access_policies SET access_mode='simple',setup_state='ready',default_department_id=$2 WHERE workspace_id=$1", [f.workspaceId,f.teamId])
    const store = createDbWorkflowStore({ resolveAuthoringPrimary: async (workspaceId, client) =>
      (await client.query("SELECT id FROM assistants WHERE workspace_id=$1 AND kind='primary' LIMIT 1", [workspaceId])).rows[0]?.id ?? null })
    const workflow = await store.create({ userId: f.userId, workspaceId: f.workspaceId, name: 'Atomic schedule', definition: f.definition,
      trigger: { kind: 'schedule', schedule: { type: 'once', datetime: '2099-01-01T00:00:00Z' } } }, { authoring: {
      kind: 'authenticated-workflow-rest', userId: f.userId, authSessionId: randomUUID(), captureLegacyAuthority: async () => { throw new Error('must not recapture') },
    } })
    const jobs = createDbJobStore()
    const [job] = await jobs.listFiringJobsForWorkflowSystem(workflow.id)
    await pool.query('UPDATE scheduled_jobs SET next_run_at=now() WHERE id=$1', [job.id])
    expect((await jobs.getDueJobs()).find(row => row.id === job.id)?.requiresScheduleClaim).toBe(true)
    const claim = (await jobs.claimDueJob!(job.id))!
    const run = await dispatchOnSingleClient({ workflowId: workflow.id, workspaceId: f.workspaceId, triggeredBy: null, triggerKind: 'schedule',
      scheduledJob: { id: job.id, claimId: claim.scheduleClaimId! } })
    expect(run).toMatchObject({ triggeredBy: f.userId,contextGroupId: f.teamId })
    expect((await pool.query('SELECT execution_authority FROM workflow_runs WHERE id=$1', [run.id])).rows[0].execution_authority.workflowAuthoringAuthority).toEqual(workflow.authoringAuthority)
    expect(getAppPool()).toBe(pool)
    expect(pool.totalCount).toBe(1)
    await expect.poll(() => pool.waitingCount).toBe(0)
  }, 10_000)

  it('checks and dispatches an unclaimed legacy schedule on the same connection', async () => {
    const f = await fixture()
    const authoringAuthority = await authority.captureAuthoringAuthoritySystem({
      ...f, contextGroupId: null, contextProjectId: null,
    })
    const workflow = await createDbWorkflowStore().create({
      userId: f.userId, workspaceId: f.workspaceId, name: 'Legacy schedule', definition: f.definition,
      authoringAuthority, trigger: { kind: 'schedule', schedule: { type: 'once', datetime: '2099-01-01T00:00:00Z' } },
    })
    const run = await dispatchOnSingleClient({
      workflowId: workflow.id, workspaceId: f.workspaceId, triggeredBy: f.userId, triggerKind: 'schedule',
    })
    expect(run).toMatchObject({ triggeredBy: f.userId, contextGroupId: null })
  })

  it('supplied legacy consent never calls the primary resolver or recaptures authority', async () => {
    const f = await fixture()
    const supplied = await authority.captureAuthoringAuthoritySystem({ ...f, contextGroupId: null, contextProjectId: null })
    const primary = vi.fn(async () => { throw new Error('must not resolve primary again') })
    const legacy = vi.fn(async () => { throw new Error('must not recapture') })
    const store = createDbWorkflowStore({ resolveAuthoringPrimary: primary })
    const row = await store.create({ userId: f.userId, workspaceId: f.workspaceId, name: 'Pinned consent', definition: f.definition,
      authoringAuthority: supplied, contextGroupId: null, contextProjectId: null }, {
      authoring: { kind: 'authenticated-workflow-rest', userId: f.userId, authSessionId: randomUUID(), captureLegacyAuthority: legacy },
    })
    expect(row.authoringAuthority).toEqual(supplied)
    expect(row.contextGroupId).toBeNull()
    expect(primary).not.toHaveBeenCalled()
    expect(legacy).not.toHaveBeenCalled()
    expect(pool.totalCount).toBe(1)
    await expect.poll(() => pool.waitingCount).toBe(0)
  }, 10_000)
})

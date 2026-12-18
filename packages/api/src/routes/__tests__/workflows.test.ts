/**
 * Unit tests for the workflow REST CRUD routes.
 * Component tag: [COMP:api/workflows-route].
 *
 * Mocks the core workflow schemas + advanceWorkflowRun (the schema
 * files are owned by an in-flight migration, so the route is tested
 * against stubbed parsers). Mounts workflowsRoutes() with injected
 * mock stores. Verifies the auth + workspace-membership gates, list /
 * get / create (incl. bad-definition 400) / delete + audit emit, and
 * the manual-run path's outcome → status mapping.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import request from 'supertest'
import { createTestApp } from './helpers.js'

vi.mock('../../workflow/source-service.js',()=>({admitScopedSourceWorkflowStart:vi.fn(async()=>undefined)}))

const mockDefParse = vi.fn()
const mockTriggerParse = vi.fn()
const mockAdvance = vi.fn()

vi.mock('@use-brian/core/workflow/schemas.js', async (io) => {
  const schemas = await io<typeof import('@use-brian/core/workflow/schemas.js')>()
  vi.spyOn(schemas.WorkflowDefinitionSchema, 'safeParse').mockImplementation((...args) => mockDefParse(...args))
  vi.spyOn(schemas.WorkflowTriggerSchema, 'safeParse').mockImplementation((...args) => mockTriggerParse(...args))
  return schemas
})
vi.mock('@use-brian/core/workflow/executor.js', async (io) => ({
  ...(await io<typeof import('@use-brian/core/workflow/executor.js')>()),
  advanceWorkflowRun: (...a: unknown[]) => mockAdvance(...a),
}))

import { workflowsRoutes } from '../workflows.js'
import { contextReadinessFixture } from '../../context-scope/__tests__/readiness-fixture.js'

const WS = '11111111-1111-1111-1111-111111111111'
const workflowStore = { list: vi.fn(), getById: vi.fn(), create: vi.fn(), delete: vi.fn(), update: vi.fn() }
const runStore = {
  createRun: vi.fn(),
  listStepRuns: vi.fn(),
  listRunsForWorkflow: vi.fn(),
  listRunsForPage: vi.fn(),
  getRunById: vi.fn(),
}
const workspaceStore = { getRole: vi.fn() }
const emitAudit = vi.fn()
const jobStore = {
  listFiringJobsForWorkflowSystem: vi.fn().mockResolvedValue([]),
  create: vi.fn().mockResolvedValue({ id: 'job-1' }),
  update: vi.fn().mockResolvedValue({ id: 'job-1' }),
  delete: vi.fn().mockResolvedValue(true),
}
const resolvePrimary = vi.fn().mockResolvedValue('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')

function app(userId?: string, extra?: Record<string, unknown>) {
  return createTestApp(
    '/api',
    workflowsRoutes({
      workflowStore: workflowStore as never,
      runStore: runStore as never,
      workspaceStore: workspaceStore as never,
      executorDeps: {} as never,
      emitAudit,
      resolveAuthoringAuthority: vi.fn().mockResolvedValue({
        version: 1,
        assistantId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        ceiling: {
          workspaceId: WS,
          userId: userId ?? 'u-1',
          clearance: 'confidential',
          compartments: null,
          mutationCompartments: null,
          projectIds: null,
          visibilityAssistantIds: null,
        },
      }),
      ...extra,
    }),
    userId ? { userId } : undefined,
  )
}

function wf(over: Record<string, unknown> = {}) {
  return {
    id: 'wf-1',
    workspaceId: WS,
    createdBy: 'u-1',
    name: 'My Workflow',
    description: null,
    definition: { steps: [] },
    enabled: true,
    trigger: { kind: 'manual' },
    webhookSlug: null,
    webhookSecret: null,
    createdAt: new Date('2026-05-16T00:00:00Z'),
    updatedAt: new Date('2026-05-16T00:00:00Z'),
    ...over,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  runStore.listStepRuns.mockResolvedValue([])
})

describe('[COMP:api/workflows-route] workspace-scoped editing',()=>{
  it('uses the normal RLS read and context-authoring path in the named workspace',async()=>{
    workflowStore.getById.mockResolvedValue(wf())
    const detail=await request(app('u-1')).get(`/api/workspaces/${WS}/workflows/wf-1`)
    expect(detail.status).toBe(200);expect(detail.body.workspaceId).toBe(WS)
    workflowStore.update.mockResolvedValueOnce(wf({contextGroupId:'22222222-2222-4222-8222-222222222222'}))
    const resolveAuthoringAuthority=vi.fn().mockResolvedValue({version:1})
    const changed=await request(app('u-1',{resolveAuthoringAuthority,getContextReadiness:async()=>contextReadinessFixture()}))
      .patch(`/api/workspaces/${WS}/workflows/wf-1`).send({contextGroupId:'22222222-2222-4222-8222-222222222222'})
    expect(changed.status).toBe(200)
    expect(resolveAuthoringAuthority).toHaveBeenCalledWith(expect.objectContaining({workspaceId:WS,contextGroupId:'22222222-2222-4222-8222-222222222222'}))
  })
  it.each(['get','patch','post'] as const)('refuses a mismatched URL workspace before %s side effects',async method=>{
    workflowStore.getById.mockResolvedValue(wf())
    const resolveAuthoringAuthority=vi.fn(),listTriggerJobs=vi.fn(),instance=app('u-1',{resolveAuthoringAuthority,listTriggerJobs})
    const url='/api/workspaces/22222222-2222-4222-8222-222222222222/workflows/wf-1'+(method==='post'?'/schedule-review':'')
    const response=await request(instance)[method](url).send(method==='get'?undefined:{name:'Fictional rename'})
    expect(response.status).toBe(404)
    expect(workflowStore.update).not.toHaveBeenCalled();expect(resolveAuthoringAuthority).not.toHaveBeenCalled();expect(listTriggerJobs).not.toHaveBeenCalled()
  })
})

describe('[COMP:api/workflows-route] GET /workflows', () => {
  it('rejects an unauthenticated request with 401', async () => {
    expect((await request(app()).get('/api/workflows?workspaceId=' + WS)).status).toBe(401)
  })

  it('requires a workspaceId query param', async () => {
    expect((await request(app('u-1')).get('/api/workflows')).status).toBe(400)
  })

  it('rejects a non-member of the workspace with 403', async () => {
    workspaceStore.getRole.mockResolvedValueOnce(null)
    expect((await request(app('u-1')).get('/api/workflows?workspaceId=' + WS)).status).toBe(403)
  })

  it('lists workflow summaries for a member', async () => {
    workspaceStore.getRole.mockResolvedValueOnce('member')
    workflowStore.list.mockResolvedValueOnce([wf()])
    const res = await request(app('u-1')).get('/api/workflows?workspaceId=' + WS)
    expect(res.status).toBe(200)
    expect(res.body.workflows[0]).toMatchObject({ id: 'wf-1', stepCount: 0 })
  })
})

describe('[COMP:api/workflows-route] GET / POST /workflows', () => {
  it('GET /workflows/:id returns 404 for an unknown workflow', async () => {
    workflowStore.getById.mockResolvedValueOnce(null)
    expect((await request(app('u-1')).get('/api/workflows/ghost')).status).toBe(404)
  })

  it('POST /workflows rejects a body that fails the create schema', async () => {
    const res = await request(app('u-1')).post('/api/workflows').send({ name: 'No workspace' })
    expect(res.status).toBe(400)
  })

  it('POST /workflows rejects an invalid workflow definition', async () => {
    workspaceStore.getRole.mockResolvedValueOnce('admin')
    mockDefParse.mockReturnValueOnce({
      success: false,
      error: { issues: [{ path: ['steps'], message: 'required' }] },
    })
    const res = await request(app('u-1'))
      .post('/api/workflows')
      .send({ workspaceId: WS, name: 'WF', definition: {} })
    expect(res.status).toBe(400)
  })

  it('POST /workflows creates a workflow and emits a workflow.created audit event', async () => {
    workspaceStore.getRole.mockResolvedValueOnce('admin')
    mockDefParse.mockReturnValueOnce({ success: true, data: { steps: [] } })
    workflowStore.create.mockResolvedValueOnce(wf())
    const res = await request(app('u-1'))
      .post('/api/workflows')
      .send({ workspaceId: WS, name: 'My Workflow', definition: { steps: [] } })
    expect(res.status).toBe(201)
    expect(emitAudit).toHaveBeenCalledWith(expect.objectContaining({ type: 'workflow.created' }))
  })

  it('POST /workflows rejects guessed CRM event keys with the enumerable catalog', async () => {
    workspaceStore.getRole.mockResolvedValueOnce('admin')
    mockDefParse.mockReturnValueOnce({ success: true, data: { steps: [] } })
    mockTriggerParse.mockReturnValueOnce({
      success: true,
      data: {
        kind: 'event', event: { sources: [{
          source: { type: 'crm' }, match: { tags: ['guessed_stage'] },
        }] },
      },
    })
    const listCrmWorkflowEventFilterKeys = vi.fn().mockResolvedValue(['won'])
    const res = await request(app('u-1', { listCrmWorkflowEventFilterKeys }))
      .post('/api/workflows')
      .send({
        workspaceId: WS, name: 'Won follow-up', definition: { steps: [] },
        trigger: { kind: 'event', event: { sources: [] } },
      })
    expect(res.status).toBe(400)
    expect(res.body.error).toContain('Valid values: won')
    expect(workflowStore.create).not.toHaveBeenCalled()
  })

  it('POST /workflows blocks a scoped binding until the readiness matrix is green', async () => {
    workspaceStore.getRole.mockResolvedValueOnce('admin')
    const getContextReadiness = vi.fn().mockResolvedValue(contextReadinessFixture(['connectors']))
    const res = await request(app('u-1', { getContextReadiness }))
      .post('/api/workflows')
      .send({
        workspaceId: WS,
        name: 'Scoped workflow',
        definition: { steps: [] },
        contextGroupId: '22222222-2222-4222-8222-222222222222',
      })
    expect(res.status).toBe(409)
    expect(res.body).toEqual({
      error: 'context_activation_blocked',
      failedChecks: ['connectors'],
    })
    expect(workflowStore.create).not.toHaveBeenCalled()
    expect(mockDefParse).not.toHaveBeenCalled()
  })

  it('POST /workflows returns a non-blocking research-mode advisory in warnings[] (incident 2026-07-08 run 12abd640)', async () => {
    workspaceStore.getRole.mockResolvedValueOnce('admin')
    mockDefParse.mockReturnValueOnce({
      success: true,
      data: { steps: [{ id: 'find_merchants', type: 'assistant_call', researchMode: true }] },
    })
    workflowStore.create.mockResolvedValueOnce(wf())
    const res = await request(app('u-1'))
      .post('/api/workflows')
      .send({ workspaceId: WS, name: 'Discovery', definition: { steps: [] } })
    // Save still succeeds — the advisory is non-blocking, unlike a hard `issues` reject.
    expect(res.status).toBe(201)
    expect(res.body.warnings).toHaveLength(1)
    expect(res.body.warnings[0].message).toMatch(/research mode/i)
    expect(res.body.warnings[0].path).toEqual(['definition', 'steps', 0])
  })

  it('POST /workflows omits warnings[] when no step is in research mode', async () => {
    workspaceStore.getRole.mockResolvedValueOnce('admin')
    mockDefParse.mockReturnValueOnce({
      success: true,
      data: { steps: [{ id: 's1', type: 'assistant_call', researchMode: false }] },
    })
    workflowStore.create.mockResolvedValueOnce(wf())
    const res = await request(app('u-1'))
      .post('/api/workflows')
      .send({ workspaceId: WS, name: 'Plain', definition: { steps: [] } })
    expect(res.status).toBe(201)
    expect(res.body.warnings).toBeUndefined()
  })
})

describe('[COMP:api/workflows-route] delete / run', () => {
  it('DELETE /workflows/:id removes the workflow and emits an audit event', async () => {
    workflowStore.getById.mockResolvedValueOnce(wf())
    workflowStore.delete.mockResolvedValueOnce(true)
    const res = await request(app('u-1')).delete('/api/workflows/wf-1')
    expect(res.status).toBe(204)
    expect(emitAudit).toHaveBeenCalledWith(expect.objectContaining({ type: 'workflow.deleted' }))
  })

  it('POST /workflows/:id/run refuses to run a disabled workflow', async () => {
    workflowStore.getById.mockResolvedValueOnce(wf({ enabled: false }))
    const res = await request(app('u-1')).post('/api/workflows/wf-1/run').send({})
    expect(res.status).toBe(400)
    expect(res.body.error).toContain('disabled')
  })

  it('POST /workflows/:id/run starts a run and maps the completed outcome', async () => {
    workflowStore.getById.mockResolvedValueOnce(wf())
    runStore.createRun.mockResolvedValueOnce({ id: 'run-1' })
    mockAdvance.mockResolvedValueOnce({ kind: 'completed', runId: 'run-1', finalOutput: { ok: 1 } })
    runStore.getRunById.mockResolvedValueOnce({ id:'run-1',workflowId:'wf-1',workspaceId:WS })
    const res = await request(app('u-1')).post('/api/workflows/wf-1/run').send({})
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ runId: 'run-1', status: 'completed' })
  })
  it('withholds a completed manual result when its history read is unavailable',async()=>{
    workflowStore.getById.mockResolvedValueOnce(wf())
    runStore.createRun.mockResolvedValueOnce({id:'run-1'})
    mockAdvance.mockResolvedValueOnce({kind:'completed',runId:'run-1',finalOutput:{private:'Fictional protected outcome'}})
    runStore.listStepRuns.mockResolvedValueOnce([{id:'step-1',output:{private:'Fictional protected step'}}])
    runStore.getRunById.mockResolvedValueOnce(null)
    const res=await request(app('u-1')).post('/api/workflows/wf-1/run').send({})
    expect(res.status).toBe(409)
    expect(res.body).toEqual({error:'run_result_unavailable',operationMayHaveExecuted:true})
    expect(mockAdvance).toHaveBeenCalledTimes(1)
  })

  it('GET /workflows/:id/runs/:runId 404s when the run is on another workflow', async () => {
    runStore.getRunById.mockResolvedValueOnce({ id: 'run-1', workflowId: 'other-wf' })
    expect((await request(app('u-1')).get('/api/workflows/wf-1/runs/run-1')).status).toBe(404)
  })
})

describe('[COMP:api/workflows-route] DELETE /workflows (bulk)', () => {
  it('requires workspaceId', async () => {
    expect((await request(app('u-1')).delete('/api/workflows')).status).toBe(400)
  })

  it('rejects a plain member with 403 (admin-gated)', async () => {
    workspaceStore.getRole.mockResolvedValueOnce('member')
    const res = await request(app('u-1')).delete('/api/workflows?workspaceId=' + WS)
    expect(res.status).toBe(403)
    expect(workflowStore.delete).not.toHaveBeenCalled()
  })

  it('deletes every workflow (archived included), clears triggers, emits audits', async () => {
    workspaceStore.getRole.mockResolvedValueOnce('admin')
    workflowStore.list.mockResolvedValueOnce([wf(), wf({ id: 'wf-2', name: 'Archived one' })])
    workflowStore.delete.mockResolvedValue(true)
    jobStore.listFiringJobsForWorkflowSystem.mockResolvedValue([{ id: 'job-1' }])

    const res = await request(app('u-1', { jobStore, resolvePrimary })).delete(
      '/api/workflows?workspaceId=' + WS,
    )
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ ok: true, deleted: 2 })
    // Archived rows must be in scope — the list call opts in.
    expect(workflowStore.list).toHaveBeenCalledWith('u-1', WS, { includeArchived: true })
    expect(workflowStore.delete).toHaveBeenCalledTimes(2)
    expect(jobStore.delete).toHaveBeenCalledTimes(2)
    expect(emitAudit).toHaveBeenCalledTimes(2)
    expect(emitAudit).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'workflow.deleted', workflowId: 'wf-2' }),
    )
  })
})

describe('[COMP:api/workflows-route] schedule trigger → backing scheduled_jobs row', () => {
  const scheduleTrigger = {
    kind: 'schedule',
    schedule: { type: 'daily', time: '09:00' },
    timezone: 'UTC',
  }

  it('PATCH with trigger.kind=schedule creates the firing job (closes the never-fires gap)', async () => {
    workspaceStore.getRole.mockResolvedValue('admin')
    workflowStore.getById.mockResolvedValueOnce(wf())
    mockTriggerParse.mockReturnValueOnce({ success: true, data: scheduleTrigger })
    workflowStore.update.mockResolvedValueOnce(wf({ trigger: scheduleTrigger }))
    jobStore.listFiringJobsForWorkflowSystem.mockResolvedValueOnce([])

    const res = await request(app('u-1', { jobStore, resolvePrimary }))
      .patch('/api/workflows/wf-1')
      .send({ trigger: scheduleTrigger })

    expect(res.status).toBe(200)
    expect(jobStore.create).toHaveBeenCalledTimes(1)
    expect(jobStore.create).toHaveBeenCalledWith(
      expect.objectContaining({ workflowId: 'wf-1', channelType: 'workflow', channelId: 'wf-1' }),
    )
  })

  it('PATCH moving the trigger OFF schedule clears the backing job', async () => {
    workspaceStore.getRole.mockResolvedValue('admin')
    workflowStore.getById.mockResolvedValueOnce(wf({ trigger: scheduleTrigger }))
    mockTriggerParse.mockReturnValueOnce({ success: true, data: { kind: 'manual' } })
    workflowStore.update.mockResolvedValueOnce(wf({ trigger: { kind: 'manual' } }))
    jobStore.listFiringJobsForWorkflowSystem.mockResolvedValueOnce([{ id: 'job-1' }])

    const res = await request(app('u-1', { jobStore, resolvePrimary }))
      .patch('/api/workflows/wf-1')
      .send({ trigger: { kind: 'manual' } })

    expect(res.status).toBe(200)
    expect(jobStore.delete).toHaveBeenCalledWith('job-1')
    expect(jobStore.create).not.toHaveBeenCalled()
  })

  it('DELETE clears any backing scheduled-trigger job', async () => {
    workflowStore.getById.mockResolvedValueOnce(wf({ trigger: scheduleTrigger }))
    workflowStore.delete.mockResolvedValueOnce(true)
    jobStore.listFiringJobsForWorkflowSystem.mockResolvedValueOnce([{ id: 'job-1' }])

    const res = await request(app('u-1', { jobStore, resolvePrimary })).delete('/api/workflows/wf-1')
    expect(res.status).toBe(204)
    expect(jobStore.delete).toHaveBeenCalledWith('job-1')
  })

  it('PATCH rejects definition/trigger edits on a system-managed workflow (409)', async () => {
    // Mig 411: a `managed_by` workflow is materialized by its owning feature;
    // hand-edits through the builder would be clobbered on the next
    // re-materialization, so the route refuses them outright.
    workflowStore.getById.mockResolvedValueOnce(wf({ managedBy: 'knowledge' }))

    const res = await request(app('u-1'))
      .patch('/api/workflows/wf-1')
      .send({ definition: { startStepId: 's1', steps: [] } })

    expect(res.status).toBe(409)
    expect(res.body.managedBy).toBe('knowledge')
    expect(workflowStore.update).not.toHaveBeenCalled()
  })

  it('PATCH still allows rename / enable on a managed workflow', async () => {
    workflowStore.getById.mockResolvedValueOnce(wf({ managedBy: 'knowledge' }))
    workflowStore.update.mockResolvedValueOnce(wf({ managedBy: 'knowledge', enabled: false }))

    const res = await request(app('u-1'))
      .patch('/api/workflows/wf-1')
      .send({ enabled: false })

    expect(res.status).toBe(200)
    // Every REST write carries the authenticated authoring proof.
    expect(workflowStore.update).toHaveBeenCalledWith('u-1', 'wf-1', expect.objectContaining({ enabled: false }),
      expect.objectContaining({ kind: 'authenticated-workflow-rest', userId: 'u-1' }))
  })
})

describe('[COMP:api/workflows-route] legacy authority recovery', () => {
  it('reports a definition without captured authority and recaptures it on confirmAuthority without an edit', async () => {
    workflowStore.getById.mockResolvedValueOnce(wf({ authoringAuthority: null } as never))
    workflowStore.update.mockResolvedValueOnce(wf({ authoringAuthority: { version: 1 } } as never))
    const res = await request(app('u-1')).patch('/api/workflows/wf-1').send({ confirmAuthority: true })
    expect(res.status).toBe(200)
    const fields = workflowStore.update.mock.calls.at(-1)![2] as Record<string, unknown>
    expect(fields.authoringAuthority).toMatchObject({ version: 1, ceiling: { userId: 'u-1' } })
    expect(Object.keys(fields).filter((key) => !['authoringAuthority'].includes(key))).toEqual([])
    expect(res.body.authorityReviewRequired).toBe(false)
  })

  it('flags a legacy definition on read', async () => {
    workflowStore.getById.mockResolvedValueOnce(wf({ authoringAuthority: null } as never))
    const res = await request(app('u-1')).get('/api/workflows/wf-1')
    expect(res.body.authorityReviewRequired).toBe(true)
  })
})

describe('[COMP:api/workflows-route] GET /pages/:pageId/workflow-runs', () => {
  const PAGE = '22222222-2222-2222-2222-222222222222'

  it('rejects an unauthenticated request with 401', async () => {
    expect(
      (await request(app()).get(`/api/pages/${PAGE}/workflow-runs`)).status,
    ).toBe(401)
  })

  it('rejects a non-uuid pageId with 400', async () => {
    const res = await request(app('u-1')).get('/api/pages/not-a-uuid/workflow-runs')
    expect(res.status).toBe(400)
    expect(runStore.listRunsForPage).not.toHaveBeenCalled()
  })

  it('returns the lightweight run shape for a member', async () => {
    runStore.listRunsForPage.mockResolvedValueOnce([
      {
        runId: 'run-1',
        workflowId: 'wf-1',
        workflowName: 'Triage inbox',
        status: 'completed',
        startedAt: new Date('2026-06-29T00:00:00Z'),
        finishedAt: new Date('2026-06-29T00:01:00Z'),
        outcomeSummary: 'Filed under Q3.',
      },
    ])

    const res = await request(app('u-1')).get(`/api/pages/${PAGE}/workflow-runs`)
    expect(res.status).toBe(200)
    expect(runStore.listRunsForPage).toHaveBeenCalledWith('u-1', PAGE, { limit: 20 })
    expect(res.body.runs).toEqual([
      {
        runId: 'run-1',
        workflowId: 'wf-1',
        workflowName: 'Triage inbox',
        status: 'completed',
        startedAt: '2026-06-29T00:00:00.000Z',
        finishedAt: '2026-06-29T00:01:00.000Z',
        outcomeSummary: 'Filed under Q3.',
      },
    ])
  })

  it('passes a clamped limit through to the store', async () => {
    runStore.listRunsForPage.mockResolvedValueOnce([])
    await request(app('u-1')).get(`/api/pages/${PAGE}/workflow-runs?limit=999`)
    expect(runStore.listRunsForPage).toHaveBeenCalledWith('u-1', PAGE, { limit: 100 })
  })
})

describe('[COMP:api/workflows-route] deterministic delivery target validation', () => {
  it('validates a tool notification against the primary assistant and refuses unreachable targets', async () => {
    workspaceStore.getRole.mockResolvedValueOnce('admin')
    const definition = { startStepId: 'notify', steps: [{ id: 'notify', type: 'tool_call', toolName: 'getCrmSubmission', arguments: {},
      deliver: { channelType: 'slack', channelId: 'C_APPROVED' }, deliveryText: '{{prev.reference}}' }] }
    mockDefParse.mockReturnValueOnce({ success: true, data: definition })
    const validateDeliveryTarget = vi.fn(async () => ({ ok: false, reason: 'channel_not_found' }))
    const response = await request(app('u-1', { resolvePrimary, validateDeliveryTarget })).post('/api/workflows')
      .send({ workspaceId: WS, name: 'Fixture deterministic delivery', definition })
    expect(response.status).toBe(400)
    expect(validateDeliveryTarget).toHaveBeenCalledWith(expect.objectContaining({ assistantId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', channelId: 'C_APPROVED' }))
  })
})

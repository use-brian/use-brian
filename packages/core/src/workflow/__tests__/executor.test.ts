import { describe, it, expect, vi } from 'vitest'
import { z } from 'zod'
import {
  advanceWorkflowRun,
  resolveExternalClientWorkflowPrincipal,
  type ExecutorDeps,
  type WorkflowAuditEvent,
} from '../executor.js'
import type {
  WorkflowDefinition,
  WorkflowRecord,
  WorkflowRunRecord,
  WorkflowRunStore,
  WorkflowStepRunRecord,
  WorkflowStore,
  WorkflowTriggerKind,
} from '../types.js'
import { buildTool, type Tool, type ToolContext } from '@use-brian/agent-runtime/tools/types.js'
import { createExecutionContext } from '@use-brian/agent-runtime/security/execution-context.js'
import type { ConsultRequest, ConsultResponse, ConsultTransport, Task } from '../../a2a/types.js'
import { createWorkflowEventDispatcher } from '../event-trigger.js'
import { taskLifecycleToDispatchEvent } from '../task-event-trigger.js'

// ── Fakes ────────────────────────────────────────────────────────────────

const WORKSPACE_ID = '00000000-0000-0000-0000-000000000001'
const PRIMARY_ASSISTANT_ID = '00000000-0000-0000-0000-000000000002'
const USER_ID = '00000000-0000-0000-0000-000000000003'
const CLIENT_ASSISTANT_ID = '00000000-0000-0000-0000-000000000004'

function makeFakeStores() {
  const workflows = new Map<string, WorkflowRecord>()
  const runs = new Map<string, WorkflowRunRecord>()
  const stepRuns: WorkflowStepRunRecord[] = []
  let nextWorkflow = 100
  let nextRun = 200
  let nextStep = 300

  const workflowStore: WorkflowStore = {
    async create(params) {
      const { workspaceId, userId, name, definition, description, trigger, webhookSlug, webhookSecret } = params
      const now = new Date()
      const record: WorkflowRecord = {
        id: `00000000-0000-0000-0000-${String(nextWorkflow++).padStart(12, '0')}`,
        workspaceId,
        createdBy: userId,
        name,
        description: description ?? null,
        definition,
        enabled: true,
        pausedReason: null,
        trigger: trigger ?? { kind: 'manual' },
        webhookSlug: webhookSlug ?? null,
        webhookSecret: webhookSecret ?? null,
        modelAlias: params.modelAlias ?? 'pro',
        maxTurns: params.maxTurns ?? null,
        researchMode: params.researchMode ?? false,
        nameManuallySet: false,
        lifecycleState: 'active' as const,
        lifecycleTransitionedAt: null,
        lifecycleReason: null,
        pinned: false,
        managedBy: null,
        createdAt: now,
        updatedAt: now,
      }
      workflows.set(record.id, record)
      return record
    },
    async getById(_userId, id) {
      return workflows.get(id) ?? null
    },
    async list(_userId, workspaceId) {
      return [...workflows.values()].filter((w) => w.workspaceId === workspaceId)
    },
    async update(_userId, id, fields) {
      const existing = workflows.get(id)
      if (!existing) return null
      const updated: WorkflowRecord = {
        ...existing,
        ...(fields.name !== undefined ? { name: fields.name } : {}),
        ...(fields.description !== undefined ? { description: fields.description } : {}),
        ...(fields.definition !== undefined ? { definition: fields.definition } : {}),
        ...(fields.enabled !== undefined ? { enabled: fields.enabled } : {}),
        ...(fields.trigger !== undefined ? { trigger: fields.trigger } : {}),
        ...(fields.webhookSlug !== undefined ? { webhookSlug: fields.webhookSlug } : {}),
        ...(fields.webhookSecret !== undefined ? { webhookSecret: fields.webhookSecret } : {}),
        updatedAt: new Date(),
      }
      workflows.set(id, updated)
      return updated
    },
    async delete(_userId, id) {
      return workflows.delete(id)
    },
    async findByWebhookSlugSystem(slug) {
      return [...workflows.values()].find((w) => w.webhookSlug === slug && w.enabled) ?? null
    },
    async findByIdSystem(id) {
      return workflows.get(id) ?? null
    },
    async updateAutoName(_userId, id, name) {
      const existing = workflows.get(id)
      if (!existing || existing.nameManuallySet) return false
      workflows.set(id, { ...existing, name, updatedAt: new Date() })
      return true
    },
  }

  const runStore: WorkflowRunStore = {
    async createRun({ workflowId, workspaceId, triggeredBy, triggerKind, input }) {
      // Monotonic per-run timestamp so `listRunsForWorkflow`'s ORDER BY
      // started_at DESC is deterministic. A plain `new Date()` ties when
      // several runs are created within one millisecond (the dead-anchor
      // streak tests fire 5 runs synchronously), making the trailing-failure
      // window order-unstable whenever a ms boundary was crossed mid-test.
      // Prod runs are seconds/minutes apart, so this only ever bit the fake.
      const now = new Date(1_700_000_000_000 + nextRun)
      const record: WorkflowRunRecord = {
        id: `00000000-0000-0000-0000-${String(nextRun++).padStart(12, '0')}`,
        workflowId,
        workspaceId,
        triggeredBy,
        triggerKind,
        status: 'pending',
        input: input ?? {},
        vars: {},
        currentStepId: null,
        error: null,
        outcome: null,
        startedAt: now,
        finishedAt: null,
        lastActiveAt: now,
      }
      runs.set(record.id, record)
      return record
    },
    async getRunById(_userId, id) {
      return runs.get(id) ?? null
    },
    async getRunSystem(id) {
      return runs.get(id) ?? null
    },
    async updateRun(id, fields) {
      const existing = runs.get(id)
      if (!existing) return null
      const updated: WorkflowRunRecord = {
        ...existing,
        ...fields,
        lastActiveAt: new Date(),
      }
      runs.set(id, updated)
      return updated
    },
    async createStepRun({ runId, stepId, stepType, input }) {
      const now = new Date()
      const record: WorkflowStepRunRecord = {
        id: `00000000-0000-0000-0000-${String(nextStep++).padStart(12, '0')}`,
        runId,
        stepId,
        stepType,
        status: 'running',
        input: input ?? {},
        output: null,
        error: null,
        startedAt: now,
        finishedAt: null,
      }
      stepRuns.push(record)
      return record
    },
    async updateStepRun(id, fields) {
      const idx = stepRuns.findIndex((s) => s.id === id)
      if (idx === -1) return null
      stepRuns[idx] = { ...stepRuns[idx], ...fields }
      return stepRuns[idx]
    },
    async listStepRuns(_userId, runId) {
      return stepRuns.filter((s) => s.runId === runId)
    },
    async listRunsForWorkflow(_userId, workflowId, opts) {
      const filtered = Array.from(runs.values()).filter((r) =>
        r.workflowId === workflowId
        && (!opts?.status || opts.status.includes(r.status)),
      )
      return filtered
        .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime())
        .slice(0, opts?.limit ?? 50)
    },
    async resolveRunsByIdPrefix(_userId, idPrefix, opts) {
      return Array.from(runs.values())
        .filter((r) => r.id.startsWith(idPrefix))
        .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime())
        .slice(0, opts?.limit ?? 5)
    },
    listRunsForPage: async () => [],
    async getLatestOutcomeForWorkflowSystem(workflowId, excludeRunId) {
      const terminal = Array.from(runs.values())
        .filter(
          (r) =>
            r.workflowId === workflowId &&
            r.id !== excludeRunId &&
            (r.status === 'completed' || r.status === 'failed' || r.status === 'timeout'),
        )
        .sort(
          (a, b) =>
            (b.finishedAt ?? b.startedAt).getTime() - (a.finishedAt ?? a.startedAt).getTime(),
        )
      return terminal[0]?.outcome ?? null
    },
  }

  return { workflowStore, runStore, workflows, runs, stepRuns }
}

function makeConsultTransport(opts?: {
  responseText?: string
  responseJson?: Record<string, unknown>
  fail?: string
}): ConsultTransport {
  return {
    async send(_request: ConsultRequest): Promise<ConsultResponse> {
      const taskId = `task_${Math.random().toString(36).slice(2)}`
      const contextId = `ctx_${taskId}`
      if (opts?.fail) {
        const task: Task = {
          taskId,
          contextId,
          status: {
            state: 'failed',
            timestamp: new Date().toISOString(),
            message: {
              messageId: 'm',
              role: 'agent',
              parts: [{ kind: 'text', text: opts.fail }],
            },
          },
          artifacts: [],
        }
        return { task }
      }
      const text = opts?.responseJson ? JSON.stringify(opts.responseJson) : opts?.responseText ?? 'ok'
      const task: Task = {
        taskId,
        contextId,
        status: { state: 'completed', timestamp: new Date().toISOString() },
        artifacts: [],
        history: [
          { messageId: 'm', role: 'agent', parts: [{ kind: 'text', text }] },
        ],
      }
      return { task }
    },
  }
}

function makeFakeTool(name: string, opts?: { fail?: boolean; capture?: (input: unknown) => void }): Tool {
  return buildTool({
    name,
    description: `fake tool ${name}`,
    inputSchema: z.object({}).passthrough(),
    async execute(input) {
      opts?.capture?.(input)
      if (opts?.fail) return { data: 'forced failure', isError: true }
      return { data: { ok: true, echoed: input } }
    },
  })
}

function makeDeps(overrides: Partial<ExecutorDeps>): ExecutorDeps {
  const stores = makeFakeStores()
  return {
    workflowStore: stores.workflowStore,
    runStore: stores.runStore,
    consultTransport: makeConsultTransport(),
    resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
    buildToolRegistry: async () => new Map(),
    ...overrides,
  }
}

async function seedWorkflowAndRun(
  deps: ExecutorDeps,
  definition: WorkflowDefinition,
  triggerKind: WorkflowTriggerKind = 'manual',
  input: Record<string, unknown> = {},
): Promise<{ workflow: WorkflowRecord; run: WorkflowRunRecord }> {
  const workflow = await deps.workflowStore.create({
    userId: USER_ID,
    workspaceId: WORKSPACE_ID,
    name: 'test workflow',
    definition,
  })
  const run = await deps.runStore.createRun({
    workflowId: workflow.id,
    workspaceId: WORKSPACE_ID,
    triggeredBy: triggerKind === 'manual' ? USER_ID : null,
    triggerKind,
    input,
  })
  return { workflow, run }
}

// ── Tests ────────────────────────────────────────────────────────────────

describe('[COMP:workflow/executor] advanceWorkflowRun', () => {
  it.each([false, true])('waits for durable evidence before dispatch (save fails: %s)', async failSave => {
    const capture = vi.fn()
    const tool = makeFakeTool('publishFixture', { capture })
    const deps = makeDeps({ buildToolRegistry: async () => new Map([[tool.name, tool]]) })
    const { run } = await seedWorkflowAndRun(deps, {
      startStepId: 'publish',
      steps: [{ id: 'publish', type: 'tool_call', toolName: tool.name, arguments: {} }],
    })
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const saving = new Promise<void>(resolve => { entered = resolve })
    const updateRun = deps.runStore.updateRun.bind(deps.runStore)
    deps.runStore.updateRun = async (id, patch) => {
      if (patch.vars?.__frontier) {
        expect(patch.vars.__contextScopeEvidence).toBeDefined()
        entered()
        await gate
        if (failSave) throw new Error('fixture persistence unavailable')
      }
      return updateRun(id, patch)
    }
    const execution = advanceWorkflowRun(deps, run.id)
    // Attach the rejection handler immediately; the assertion follows below.
    const settled = execution.then(value => ({ value }), error => ({ error }))
    await saving
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(capture).not.toHaveBeenCalled()
    expect(await deps.runStore.listStepRuns(USER_ID, run.id)).toEqual([])
    release()
    const result = await settled
    if (failSave) {
      expect(result).toHaveProperty('error.message', 'fixture persistence unavailable')
      expect(capture).not.toHaveBeenCalled()
    } else {
      expect(result).toHaveProperty('value.kind', 'completed')
      expect(capture).toHaveBeenCalledTimes(1)
    }
  })
  it('withholds delivery and step output if authority changes during generation', async () => {
    let revoked=false
    const deliverToChannel=vi.fn(async()=>({status:'delivered' as const,channelType:'slack' as const,channelId:'fixture-channel'}))
    const deps=makeDeps({deliverToChannel,
      consultTransport:{async send(request){const response=await makeConsultTransport({responseText:'private result'}).send(request);revoked=true;return response}},
      resolveRunScope:async()=>({assistantClearance:'internal',turnScope:{
        access:{workspaceId:WORKSPACE_ID,userId:USER_ID,assistantId:PRIMARY_ASSISTANT_ID,assistantKind:'primary',
          clearance:'internal',compartments:['product'],projectIds:[],visibilityAssistantIds:[]},
        activeGroupId:null,activeProjectId:null,effectiveCompartments:['product'],effectiveProjectIds:[],
        writeCompartments:['product'],writeProjectIds:[],
      }, executeWithAuthority:async <T>(operation:()=>Promise<T>)=>{
        const assert=()=>{if(revoked)throw Object.assign(new Error('Access changed.'),{reason:'authority_changed'})}
        assert();const value=await operation();assert();return value
      }}),
    })
    const {run}=await seedWorkflowAndRun(deps,{startStepId:'consult',steps:[{
      id:'consult',type:'assistant_call',target:{assistantId:'primary'},prompt:'Read authorized material',
      deliver:{channelType:'slack',channelId:'fixture-channel'},
    }]})
    expect(await advanceWorkflowRun(deps,run.id)).toMatchObject({kind:'failed',error:{reason:'authority_changed'}})
    expect(deliverToChannel).not.toHaveBeenCalled()
    const steps=await deps.runStore.listStepRuns(USER_ID,run.id)
    expect(steps[0].status).toBe('failed')
    expect(JSON.stringify(steps[0].output)).not.toContain('private result')
  })
  it.each(['crm_event','blueprint_record'])('captures copied %s evidence before resolving the unattended consult ceiling', async kind => {
    let captured=false
    const requests: ConsultRequest[] = []
    const source = { resourceKind:kind,resourceId:'source-fixture',version:'1',
      workspaceId:WORKSPACE_ID,userId:null,assistantId:null,sensitivity:'internal' as const,
      compartments:['product'],projectIds:[] }
    const resolveRunScope = vi.fn(async () => {
      if(!captured)throw new Error('Copy evidence was not captured before scope resolution')
      return { assistantClearance:'internal' as const, turnScope:{
      access:{workspaceId:WORKSPACE_ID,userId:USER_ID,assistantId:PRIMARY_ASSISTANT_ID,assistantKind:'primary' as const,
        clearance:'internal' as const,compartments:['product'],projectIds:[],visibilityAssistantIds:[]},
      activeGroupId:null,activeProjectId:null,effectiveCompartments:['product'],effectiveProjectIds:[],
      writeCompartments:['product'],writeProjectIds:[],
    },inputScopeEvidence:{sources:[source]} }})
    const deps = makeDeps({resolveRunScope,consultTransport:{async send(request){requests.push(request);return makeConsultTransport().send(request)}}})
    vi.spyOn(deps.runStore,'getLatestOutcomeForWorkflowSystem').mockImplementation(async()=>{captured=true;return {status:'completed',summary:'Copied source',logs:[],blockers:[],todo:[],state:{},finishedAt:'2026-01-01T00:00:00Z'}})
    const {run}=await seedWorkflowAndRun(deps,{startStepId:'consult',steps:[{
      id:'consult',type:'assistant_call',target:{assistantId:'primary'},prompt:'Read the authorized material',
    }]},'schedule')
    expect((await advanceWorkflowRun(deps,run.id)).kind).toBe('completed')
    expect(resolveRunScope).toHaveBeenCalledWith(expect.objectContaining({userId:USER_ID,assistantId:PRIMARY_ASSISTANT_ID,externalClientPrincipal:undefined}))
    expect(requests[0].callerAccessCeiling).toEqual({workspaceId:WORKSPACE_ID,userId:USER_ID,
      clearance:'internal',compartments:['product'],mutationCompartments:['product'],projectIds:[],visibilityAssistantIds:[]})
    expect(requests[0].callerScopeEvidence).toMatchObject({compartments:['product'],projectIds:[],sources:[source]})
  })
  it.each(['none', 'stop', 'lifecycle'] as const)('projects the validated run context with %s cancellation into workflow tools', async source => {
    const stop = new AbortController(), lifecycle = new AbortController()
    let received: ToolContext | undefined
    const tool = buildTool({
      name: 'validatedWorkflowTool',
      description: 'fixture',
      inputSchema: z.object({}),
      async execute(_input, context) {
        received = context
        return { data: { ok: true } }
      },
    })
    const access = {
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
      assistantId: PRIMARY_ASSISTANT_ID,
      assistantKind: 'primary' as const,
      clearance: 'internal' as const,
      compartments: ['product'],
      mutationCompartments: ['product'],
      projectIds: [],
      visibilityAssistantIds: null,
    }
    const turnScope = {
      access,
      activeGroupId: null,
      activeProjectId: null,
      effectiveCompartments: ['product'],
      effectiveProjectIds: [],
      writeCompartments: ['product'],
      writeProjectIds: [],
    }
    const authority = {
      async assertCurrent() {},
      async execute<T>(operation: () => Promise<T>) { return operation() },
    }
    const executionContext = createExecutionContext({
      identity: { kind: 'system', purpose: 'workflow', jobId: 'run-fixture' },
      ownership: { kind: 'workspace', workspaceId: WORKSPACE_ID },
      access,
      writeDefaults: { compartments: ['product'], projectIds: [] },
      authority,
      lifecycle: {
        abortSignal: lifecycle.signal,
        sessionId: 'run-fixture',
        channelType: 'workflow',
        channelId: 'run-fixture',
      },
    })
    const deps = makeDeps({
      abortSignal: source === 'none' ? undefined : stop.signal,
      buildToolRegistry: async () => new Map([[tool.name, tool]]),
      resolveRunScope: async () => ({
        assistantClearance: 'internal',
        turnScope,
        executionContext,
      }),
    })
    const { run } = await seedWorkflowAndRun(deps, {
      startStepId: 'tool',
      steps: [{ id: 'tool', type: 'tool_call', toolName: tool.name, arguments: {} }],
    })

    expect((await advanceWorkflowRun(deps, run.id)).kind).toBe('completed')
    expect(received?.authority).toBe(authority)
    expect(received?.executionContext?.lifecycle.abortSignal).toBe(received?.abortSignal)
    if (source === 'none') expect(received?.executionContext).toBe(executionContext)
    else {
      expect(received?.abortSignal.aborted).toBe(false)
      if (source === 'stop') stop.abort()
      else lifecycle.abort()
      expect(received?.abortSignal.aborted).toBe(true)
    }
  })
  it('fails before building tools when the persisted run authority cannot be renewed', async () => {
    const buildToolRegistry=vi.fn(async()=>new Map())
    const deps=makeDeps({buildToolRegistry,resolveRunScope:async()=>{throw Object.assign(new Error('Review permissions and start a new run.'),{reason:'workflow_authority_unavailable'})}})
    const {run}=await seedWorkflowAndRun(deps,{startStepId:'consult',steps:[{
      id:'consult',type:'assistant_call',target:{assistantId:'primary'},prompt:'Do not execute',
    }]})
    expect(await advanceWorkflowRun(deps,run.id)).toMatchObject({kind:'failed',error:{reason:'workflow_authority_unavailable'}})
    expect(buildToolRegistry).not.toHaveBeenCalled()
  })
  it('[COMP:api/client-principal-runtime] resolves a mapped sender, freezes it, and threads it to the consult', async () => {
    const stores = makeFakeStores()
    const requests: ConsultRequest[] = []
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: {
        async send(request) {
          requests.push(request)
          return makeConsultTransport({ responseText: 'Internal draft' }).send(request)
        },
      },
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map(),
    }
    const definition: WorkflowDefinition = {
      startStepId: 'draft',
      principal: {
        kind: 'api_external_client',
        apiKeyId: '00000000-0000-4000-8000-000000000010',
        assistantId: PRIMARY_ASSISTANT_ID,
        resolve: {
          kind: 'event_sender_map',
          clients: [{ sender: 'client-a@customer.example', externalUserId: 'client-17' }],
        },
      },
      steps: [{
        id: 'draft',
        type: 'assistant_call',
        target: { assistantId: 'primary' },
        prompt: 'Draft a reply to {{input.event.text}}',
      }],
    }
    const { run } = await seedWorkflowAndRun(deps, definition, 'event', {
      event: { sender: 'CLIENT-A@customer.example', text: 'Can I change my plan?' },
    })

    const outcome = await advanceWorkflowRun(deps, run.id)

    expect(outcome.kind).toBe('completed')
    expect(requests).toHaveLength(1)
    expect(requests[0].externalClientPrincipal).toEqual({
      apiKeyId: '00000000-0000-4000-8000-000000000010',
      externalUserId: 'client-17',
    })
    expect(stores.runs.get(run.id)?.vars.__externalClientPrincipal).toEqual(
      requests[0].externalClientPrincipal,
    )
  })

  it('[COMP:api/client-principal-runtime] fails an unmapped sender before registry or consult construction', async () => {
    let registryBuilt = false
    let consulted = false
    const deps = makeDeps({
      buildToolRegistry: async () => {
        registryBuilt = true
        return new Map()
      },
      consultTransport: {
        async send() {
          consulted = true
          throw new Error('must not consult')
        },
      },
    })
    const definition: WorkflowDefinition = {
      startStepId: 'draft',
      principal: {
        kind: 'api_external_client',
        apiKeyId: '00000000-0000-4000-8000-000000000010',
        assistantId: PRIMARY_ASSISTANT_ID,
        resolve: {
          kind: 'event_sender_map',
          clients: [{ sender: 'client-a@customer.example', externalUserId: 'client-17' }],
        },
      },
      steps: [{
        id: 'draft',
        type: 'assistant_call',
        target: { assistantId: 'primary' },
        prompt: 'Draft a reply',
      }],
    }
    const { run } = await seedWorkflowAndRun(deps, definition, 'event', {
      event: { sender: 'unknown@customer.example' },
    })

    const outcome = await advanceWorkflowRun(deps, run.id)

    expect(outcome.kind).toBe('failed')
    if (outcome.kind === 'failed') {
      expect(outcome.error.reason).toBe('client_principal_unresolved')
    }
    expect(registryBuilt).toBe(false)
    expect(consulted).toBe(false)
  })

  it('[COMP:api/client-principal-runtime] resolves one verified email pairing before any consult work', async () => {
    const stores = makeFakeStores()
    const resolveVerifiedClientEmail = vi.fn(async () => 'studio-client:abc123')
    const requests: ConsultRequest[] = []
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: {
        async send(request) {
          requests.push(request)
          return makeConsultTransport({ responseText: 'Exact-client draft' }).send(request)
        },
      },
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map(),
      resolveVerifiedClientEmail,
    }
    const definition: WorkflowDefinition = {
      startStepId: 'draft',
      principal: {
        kind: 'api_external_client',
        apiKeyId: '00000000-0000-4000-8000-000000000010',
        assistantId: PRIMARY_ASSISTANT_ID,
        resolve: { kind: 'verified_email_pairing' },
      },
      steps: [{
        id: 'draft',
        type: 'assistant_call',
        target: { assistantId: 'primary' },
        prompt: 'Draft a reply',
      }],
    }
    const { run } = await seedWorkflowAndRun(deps, definition, 'event', {
      event: { sender: ' Buyer@Customer.Example ' },
    })

    const outcome = await advanceWorkflowRun(deps, run.id)

    expect(outcome.kind).toBe('completed')
    expect(resolveVerifiedClientEmail).toHaveBeenCalledWith({
      apiKeyId: '00000000-0000-4000-8000-000000000010',
      assistantId: PRIMARY_ASSISTANT_ID,
      email: 'buyer@customer.example',
    })
    expect(requests[0].externalClientPrincipal?.externalUserId).toBe('studio-client:abc123')
  })

  it('[COMP:api/client-principal-runtime] fails a missing or ambiguous verified pairing before registry construction', async () => {
    let registryBuilt = false
    const deps = makeDeps({
      resolveVerifiedClientEmail: async () => null,
      buildToolRegistry: async () => {
        registryBuilt = true
        return new Map()
      },
    })
    const definition: WorkflowDefinition = {
      startStepId: 'draft',
      principal: {
        kind: 'api_external_client',
        apiKeyId: '00000000-0000-4000-8000-000000000010',
        assistantId: PRIMARY_ASSISTANT_ID,
        resolve: { kind: 'verified_email_pairing' },
      },
      steps: [{
        id: 'draft',
        type: 'assistant_call',
        target: { assistantId: 'primary' },
        prompt: 'Draft a reply',
      }],
    }
    const { run } = await seedWorkflowAndRun(deps, definition, 'event', {
      event: { sender: 'buyer@customer.example' },
    })

    const outcome = await advanceWorkflowRun(deps, run.id)

    expect(outcome.kind).toBe('failed')
    if (outcome.kind === 'failed') expect(outcome.error.reason).toBe('client_principal_unresolved')
    expect(registryBuilt).toBe(false)
  })

  it('[COMP:api/client-principal-runtime] keeps the frozen client after the definition changes', async () => {
    const frozen = {
      apiKeyId: '00000000-0000-4000-8000-000000000010',
      externalUserId: 'client-17',
    }
    const resolved = await resolveExternalClientWorkflowPrincipal(
      {
        startStepId: 'draft',
        principal: {
          kind: 'api_external_client',
          apiKeyId: '00000000-0000-4000-8000-000000000099',
          assistantId: PRIMARY_ASSISTANT_ID,
          resolve: { kind: 'static', externalUserId: 'client-99' },
        },
        steps: [{
          id: 'draft',
          type: 'assistant_call',
          target: { assistantId: PRIMARY_ASSISTANT_ID },
          prompt: 'draft',
        }],
      },
      { input: {}, vars: { __externalClientPrincipal: frozen } },
    )
    expect(resolved).toEqual(frozen)
  })

  it('[COMP:api/client-principal-runtime] drafts as the client but freezes the reply for member approval', async () => {
    const stores = makeFakeStores()
    let sent = false
    let registryAssistantId: string | null = null
    let approval: Parameters<NonNullable<ExecutorDeps['requestApproval']>>[0] | null = null
    const sendTool = buildTool({
      name: 'imapSendMessage',
      description: 'send email',
      inputSchema: z.object({
        to: z.array(z.string()),
        subject: z.string(),
        body: z.string(),
        inReplyTo: z.string(),
      }),
      requiresConfirmation: false,
      async execute() {
        sent = true
        return { data: { ok: true } }
      },
    })
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: makeConsultTransport({ responseText: 'Client-isolated draft' }),
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async ({ assistantId }) => {
        registryAssistantId = assistantId
        return new Map([['imapSendMessage', sendTool]])
      },
      requestApproval: async (params) => { approval = params },
    }
    const definition: WorkflowDefinition = {
      startStepId: 'draft',
      principal: {
        kind: 'api_external_client',
        apiKeyId: '00000000-0000-4000-8000-000000000010',
        assistantId: CLIENT_ASSISTANT_ID,
        resolve: {
          kind: 'event_sender_map',
          clients: [{ sender: 'buyer@customer.example', externalUserId: 'client-17' }],
        },
      },
      steps: [
        {
          id: 'draft',
          type: 'assistant_call',
          target: { assistantId: CLIENT_ASSISTANT_ID },
          prompt: 'Draft a reply to {{input.event.text}}.',
          storeOutputAs: 'draft',
          nextStepId: 'review',
        },
        {
          id: 'review',
          type: 'tool_call',
          toolName: 'imapSendMessage',
          arguments: {
            to: ['{{input.event.sender}}'],
            subject: 'Re: {{input.event.subject}}',
            body: '{{vars.draft}}',
            inReplyTo: '{{input.event.message_id}}',
          },
          approval: { required: true },
        },
      ],
    }
    const workflow = await stores.workflowStore.create({
      userId: USER_ID,
      workspaceId: WORKSPACE_ID,
      name: 'review client replies',
      definition,
      trigger: {
        kind: 'event',
        event: {
          sources: [{
            source: { type: 'connector', provider: 'imap', connectorInstanceId: 'imap-account-1' },
          }],
        },
      },
    })
    const run = await stores.runStore.createRun({
      workflowId: workflow.id,
      workspaceId: WORKSPACE_ID,
      triggeredBy: null,
      triggerKind: 'event',
      input: {
        trigger: {
          sourceType: 'connector',
          provider: 'imap',
          connectorInstanceId: 'imap-account-1',
        },
        event: {
          sender: 'buyer@customer.example',
          subject: 'Pricing question',
          text: 'Can you explain the annual plan?',
          message_id: 'INBOX:17',
        },
      },
    })

    const outcome = await advanceWorkflowRun(deps, run.id)

    expect(outcome).toMatchObject({ kind: 'paused', reason: 'approval' })
    expect(registryAssistantId).toBe(CLIENT_ASSISTANT_ID)
    expect(sent).toBe(false)
    expect(approval).toMatchObject({
      assistantId: CLIENT_ASSISTANT_ID,
      toolName: 'imapSendMessage',
      arguments: {
        to: ['buyer@customer.example'],
        subject: 'Re: Pricing question',
        body: 'Client-isolated draft',
        inReplyTo: 'INBOX:17',
      },
    })
  })

  it('delivers a selected Project status change without consulting a model', async () => {
    const stores = makeFakeStores()
    const capture = vi.fn()
    const tool = makeFakeTool('getTask', { capture })
    const consult = vi.fn()
    const deliverToChannel = vi.fn<NonNullable<ExecutorDeps['deliverToChannel']>>().mockResolvedValue({
      status: 'delivered', channelType: 'slack', channelId: 'D_APPROVED',
    })
    const deps = makeDeps({ ...stores, consultTransport: { send: consult },
      buildToolRegistry: async () => new Map([[tool.name, tool]]), deliverToChannel })
    const projectId = '97cc10ca-74bb-4aa2-bfb7-619203cb1297'
    const workflow = await deps.workflowStore.create({ userId: USER_ID, workspaceId: WORKSPACE_ID, name: 'Status notification',
      definition: { startStepId: 'notify', steps: [{ id: 'notify', type: 'tool_call', toolName: tool.name,
        arguments: { id: '{{input.event.taskId}}' }, deliver: { channelType: 'slack', channelId: 'D_APPROVED' },
        deliveryText: '{{input.event.title}}: {{input.event.previousStatus}} → {{input.event.status}}' }] },
    })
    const dispatch = createWorkflowEventDispatcher({
      findEventTriggeredWorkflows: async () => [{ workflowId: workflow.id, workspaceId: WORKSPACE_ID, sources: [{ source: { type: 'task' },
        match: { inChannels: ['status_changed'], taskProjectIds: [projectId] } }] }],
      startWorkflowRun: async (args) => {
        const run = await deps.runStore.createRun({ ...args, triggeredBy: USER_ID, triggerKind: 'event' })
        await advanceWorkflowRun(deps, run.id)
      },
    })
    await dispatch.dispatch(taskLifecycleToDispatchEvent({ workspaceId: WORKSPACE_ID, taskId: 'live-task', kind: 'updated',
      title: 'Ship the report', status: 'in_review', previousStatus: 'in_progress', tags: [], previousTags: [],
      assigneeId: null, previousAssigneeId: null, due: null, parentId: null, home: { kind: 'project', id: projectId },
      changedFields: ['status'], actorId: USER_ID }))
    expect(capture).toHaveBeenCalledExactlyOnceWith({ id: 'live-task' })
    expect(deliverToChannel).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      channelId: 'D_APPROVED', text: 'Ship the report: in_progress → in_review',
    }))
    expect([...stores.runs.values()]).toMatchObject([{ status: 'completed' }])
    expect(stores.stepRuns[0].output).toMatchObject({ __delivery: { status: 'delivered' } })
    expect(consult).not.toHaveBeenCalled()
  })

  it('carries the deterministic parent receipt to its full-text thread without consulting a model', async () => {
    const stores = makeFakeStores()
    const tool = makeFakeTool('readEnquiry')
    const deliverToChannel = vi.fn(async (params: Parameters<NonNullable<ExecutorDeps['deliverToChannel']>>[0]) => ({
      status: 'delivered' as const, channelType: 'slack', channelId: params.channelId, messageId: params.threadRef ? '2.0' : '1.0',
    }))
    const consult = vi.fn()
    const deps: ExecutorDeps = { workflowStore: stores.workflowStore, runStore: stores.runStore,
      consultTransport: { send: consult }, resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map([[tool.name, tool]]), deliverToChannel }
    const { run } = await seedWorkflowAndRun(deps, { startStepId: 'parent', steps: [
      { id: 'parent', type: 'tool_call', toolName: tool.name, arguments: {},
        deliver: { channelType: 'slack', channelId: 'C123' }, deliveryText: 'Compact summary' },
      { id: 'reply', type: 'tool_call', toolName: tool.name, arguments: {},
        deliver: { channelType: 'slack', channelId: 'C123', thread: { fromStep: 'parent' } }, deliveryText: 'Full enquiry' },
    ] })
    expect(await advanceWorkflowRun(deps, run.id)).toMatchObject({ kind: 'completed' })
    expect(deliverToChannel).toHaveBeenCalledTimes(2)
    expect(deliverToChannel.mock.calls[0][0]).not.toHaveProperty('threadRef')
    expect(deliverToChannel.mock.calls[1][0]).toMatchObject({ threadRef: '1.0', text: 'Full enquiry' })
    expect(stores.runs.get(run.id)?.vars).toMatchObject({ __deliveryMsg_parent: '1.0', __deliveryMsg_reply: '2.0' })
    expect(consult).not.toHaveBeenCalled()
    await advanceWorkflowRun(deps, run.id)
    expect(deliverToChannel).toHaveBeenCalledTimes(2)
  })

  it('runs a linear assistant_call → tool_call to completion', async () => {
    let capturedToolInput: unknown = null
    const stores = makeFakeStores()
    const audits: WorkflowAuditEvent[] = []
    const tools = new Map<string, Tool>([
      ['saveMemory', makeFakeTool('saveMemory', { capture: (i) => (capturedToolInput = i) })],
    ])
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: makeConsultTransport({ responseText: 'summary text' }),
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => tools,
      emitAudit: async (e) => { audits.push(e) },
    }

    const definition: WorkflowDefinition = {
      startStepId: 's1',
      steps: [
        {
          id: 's1',
          type: 'assistant_call',
          target: { assistantId: 'primary' },
          prompt: 'summarize',
          storeOutputAs: 'summary',
        },
        {
          id: 's2',
          type: 'tool_call',
          toolName: 'saveMemory',
          arguments: { content: '{{vars.summary}}' },
        },
      ],
    }

    const { run } = await seedWorkflowAndRun(deps, definition)
    const outcome = await advanceWorkflowRun(deps, run.id)

    expect(outcome.kind).toBe('completed')
    if (outcome.kind === 'completed') {
      expect(outcome.stepCount).toBe(2)
    }
    expect(capturedToolInput).toEqual({ content: 'summary text' })
    expect(audits.map((a) => a.type)).toEqual(['workflow.run_started', 'workflow.run_completed'])

    const updated = stores.runs.get(run.id)
    expect(updated?.status).toBe('completed')
    expect(updated?.finishedAt).toBeInstanceOf(Date)
  })

  it('freezes scoped applicability and carries the exact application into the downstream approval', async () => {
    const applicationId = '00000000-0000-4000-8000-000000000099'
    const requests: ConsultRequest[] = []
    let approval: Parameters<NonNullable<ExecutorDeps['requestApproval']>>[0] | null = null
    const send = makeFakeTool('imapSendMessage')
    send.resolveConfirmation = async () => true
    const deps = makeDeps({
      consultTransport: {
        async send(request) {
          requests.push(request)
          return {
            task: {
              taskId: 'task-1',
              contextId: 'context-1',
              status: { state: 'completed', timestamp: new Date().toISOString() },
              artifacts: [{
                artifactId: `decision-application:${applicationId}`,
                name: 'decision-playbook-application',
                parts: [{ kind: 'data', data: { applicationId } }],
              }],
              history: [{
                messageId: 'message-1',
                role: 'agent',
                parts: [{ kind: 'text', text: 'Reviewed draft' }],
              }],
            },
          }
        },
      },
      buildToolRegistry: async () => new Map([['imapSendMessage', send]]),
      requestApproval: async (params) => { approval = params },
    })
    const definition: WorkflowDefinition = {
      startStepId: 'draft',
      steps: [
        {
          id: 'draft',
          type: 'assistant_call',
          target: { assistantId: 'primary' },
          prompt: 'Draft a reply',
          storeOutputAs: 'draft',
        },
        {
          id: 'send',
          type: 'tool_call',
          toolName: 'imapSendMessage',
          arguments: {
            account: 'primary-mailbox',
            to: ['recipient@example.test'],
            subject: 'Reply',
            body: '{{vars.draft}}',
          },
        },
      ],
    }
    const { run } = await seedWorkflowAndRun(deps, definition)

    const outcome = await advanceWorkflowRun(deps, run.id)

    expect(outcome).toMatchObject({ kind: 'paused', reason: 'approval' })
    expect(requests[0].decisionContext).toEqual({
      operationId: `${run.id}:draft`,
      externalPrincipal: false,
      applicability: { kind: 'email', key: 'primary-mailbox' },
    })
    expect(approval).toMatchObject({
      toolName: 'imapSendMessage',
      decisionApplicationId: applicationId,
    })
  })

  it('does not guess operation applicability when an assistant call fans out', async () => {
    const requests: ConsultRequest[] = []
    const send = makeFakeTool('imapSendMessage')
    send.resolveConfirmation = async () => true
    const deps = makeDeps({
      consultTransport: {
        async send(request) {
          requests.push(request)
          return makeConsultTransport({ responseText: 'Draft' }).send(request)
        },
      },
      buildToolRegistry: async () => new Map([
        ['imapSendMessage', send],
        ['saveMemory', makeFakeTool('saveMemory')],
      ]),
      requestApproval: async () => {},
    })
    const definition: WorkflowDefinition = {
      startStepId: 'draft',
      steps: [
        {
          id: 'draft',
          type: 'assistant_call',
          target: { assistantId: 'primary' },
          prompt: 'Draft and archive',
          nextStepId: ['send', 'archive'],
        },
        {
          id: 'send',
          type: 'tool_call',
          toolName: 'imapSendMessage',
          arguments: { account: 'primary-mailbox', body: 'Draft' },
          nextStepId: null,
        },
        {
          id: 'archive',
          type: 'tool_call',
          toolName: 'saveMemory',
          arguments: { content: 'Draft' },
          nextStepId: null,
        },
      ],
    }
    const { run } = await seedWorkflowAndRun(deps, definition)
    await advanceWorkflowRun(deps, run.id)
    expect(requests[0].decisionContext).toEqual({
      operationId: `${run.id}:draft`,
      externalPrincipal: false,
    })
  })

  it("fails the run before any step when workspaceComputeAllowed denies (the hosted paid gate)", async () => {
    // A no-plan ('free') workspace's autonomous compute is blocked on hosted:
    // the injected gate returns false and the run fails with
    // 'workspace_compute_blocked' before the consult transport is touched.
    let consulted = false
    const gated = new Array<string>()
    const deps = makeDeps({
      consultTransport: {
        async send() {
          consulted = true
          throw new Error('must not be reached')
        },
      } as unknown as ConsultTransport,
      workspaceComputeAllowed: async (workspaceId) => {
        gated.push(workspaceId)
        return false
      },
    })

    const definition: WorkflowDefinition = {
      startStepId: 's1',
      steps: [
        { id: 's1', type: 'assistant_call', target: { assistantId: 'primary' }, prompt: 'go' },
      ],
    }

    const { run } = await seedWorkflowAndRun(deps, definition)
    const outcome = await advanceWorkflowRun(deps, run.id)

    expect(outcome.kind).toBe('failed')
    if (outcome.kind === 'failed') {
      expect(outcome.error.reason).toBe('workspace_compute_blocked')
    }
    expect(gated).toEqual([WORKSPACE_ID])
    expect(consulted).toBe(false)
  })

  it('runs normally when workspaceComputeAllowed is absent (the open build injects no gate)', async () => {
    const deps = makeDeps({
      consultTransport: makeConsultTransport({ responseText: 'ok' }),
    })
    const definition: WorkflowDefinition = {
      startStepId: 's1',
      steps: [
        { id: 's1', type: 'assistant_call', target: { assistantId: 'primary' }, prompt: 'go' },
      ],
    }
    const { run } = await seedWorkflowAndRun(deps, definition)
    const outcome = await advanceWorkflowRun(deps, run.id)
    expect(outcome.kind).toBe('completed')
  })

  it('[COMP:integrations/connector-health] a completed run names a dead connector in its outcome and notifies the owner', async () => {
    // The dead-GitHub-token incident: the run COMPLETES (the model apologizes),
    // so the surfacing must key off persisted connector health, not run failure.
    const delivered: Array<{ channelId: string; text: string }> = []
    const stores = makeFakeStores()
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: makeConsultTransport({ responseText: 'I could not fetch GitHub activity.' }),
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map(),
      deliverToChannel: async (p) => {
        delivered.push({ channelId: p.channelId, text: p.text })
        return { status: 'delivered' as const, channelType: p.channelType, channelId: p.channelId }
      },
      getAuthFailedConnectors: async () => [{ provider: 'github', label: 'Use Brian' }],
    }
    const definition: WorkflowDefinition = {
      startStepId: 's1',
      steps: [
        {
          id: 's1',
          type: 'assistant_call',
          target: { assistantId: 'primary' },
          prompt: 'summarize github',
          deliver: { channelType: 'slack', channelId: 'C123' },
        },
      ],
    }

    const { run } = await seedWorkflowAndRun(deps, definition)
    const outcome = await advanceWorkflowRun(deps, run.id)
    expect(outcome.kind).toBe('completed')

    const updated = stores.runs.get(run.id)
    expect(
      updated?.outcome?.blockers.some((b) => b.includes('Use Brian') && b.includes('github')),
    ).toBe(true)
    // A reconnect notification reached the deliver channel (distinct from the
    // step's own output delivery, which has no "reconnect" text).
    expect(delivered.some((d) => d.channelId === 'C123' && /reconnect/i.test(d.text))).toBe(true)
  })

  it('fails an assistant_call with a non-UUID target before reaching the consult', async () => {
    // Regression: a definition persisted before the schema enforced
    // `uuid | 'primary'` (e.g. a model-authored "product-assistant" slug)
    // must fail with a legible error, NOT the opaque Postgres
    // "invalid input syntax for type uuid" from the assistant-by-id lookup.
    const stores = makeFakeStores()
    let consultCalled = false
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: {
        async send() {
          consultCalled = true
          throw new Error('consult should never be reached for an invalid target')
        },
      },
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map(),
    }

    const definition: WorkflowDefinition = {
      startStepId: 's1',
      steps: [
        {
          id: 's1',
          type: 'assistant_call',
          target: { assistantId: 'product-assistant' },
          prompt: 'review the logs',
        },
      ],
    }

    const { run } = await seedWorkflowAndRun(deps, definition)
    const outcome = await advanceWorkflowRun(deps, run.id)

    expect(consultCalled).toBe(false)
    expect(outcome.kind).toBe('failed')
    if (outcome.kind === 'failed') {
      expect(outcome.stepId).toBe('s1')
      expect(outcome.error.reason).toBe('invalid_assistant_target')
      expect(outcome.error.message).toContain('product-assistant')
    }
    expect(stores.runs.get(run.id)?.status).toBe('failed')
  })

  it('loads the workflow via the SYSTEM read for a scheduled (null-triggeredBy) run — workflow_not_found regression', async () => {
    // The migration-159 incident: scheduled fires have `run.triggeredBy = null`,
    // so an RLS-gated `getById(null, …)` matched no workspace_members row and
    // every recurring reminder failed with `workflow_not_found` (91% of all
    // failures in prod). `loadWorkflowForRun` MUST use `findByIdSystem`. Here
    // the RLS `getById` is forced to return null (the deny condition); the run
    // must still complete via the system read.
    const stores = makeFakeStores()
    stores.workflowStore.getById = async () => null
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: makeConsultTransport({ responseText: 'ok' }),
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map(),
    }
    const definition: WorkflowDefinition = {
      startStepId: 's1',
      steps: [{ id: 's1', type: 'assistant_call', target: { assistantId: 'primary' }, prompt: 'go' }],
    }
    const { run } = await seedWorkflowAndRun(deps, definition, 'schedule')
    expect(run.triggeredBy).toBeNull()
    const outcome = await advanceWorkflowRun(deps, run.id)
    // Would be 'failed' with reason 'workflow_not_found' if the load regressed to getById.
    expect(outcome.kind).toBe('completed')
  })

  it('delivers an assistant_call step output to the channel when `deliver` is set', async () => {
    const stores = makeFakeStores()
    const delivered: Array<{
      assistantId: string
      channelType: string
      channelId: string
      channelIntegrationId?: string
      text: string
    }> = []
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: makeConsultTransport({ responseText: 'your morning briefing' }),
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map(),
      deliverToChannel: async (p) => {
        delivered.push({
          assistantId: p.assistantId,
          channelType: p.channelType,
          channelId: p.channelId,
          channelIntegrationId: p.channelIntegrationId,
          text: p.text,
        })
        return { status: 'delivered' as const, channelType: p.channelType, channelId: p.channelId }
      },
    }

    const definition: WorkflowDefinition = {
      startStepId: 's1',
      steps: [
        {
          id: 's1',
          type: 'assistant_call',
          target: { assistantId: 'primary' },
          prompt: 'brief me',
          deliver: {
            channelType: 'telegram',
            channelId: 'chat-42',
            channelIntegrationId: '00000000-0000-4000-8000-000000000001',
          },
        },
      ],
    }

    const { run } = await seedWorkflowAndRun(deps, definition)
    const outcome = await advanceWorkflowRun(deps, run.id)

    expect(outcome.kind).toBe('completed')
    // `primary` resolves to the workspace primary; raw text is delivered.
    expect(delivered).toEqual([
      {
        assistantId: PRIMARY_ASSISTANT_ID,
        channelType: 'telegram',
        channelId: 'chat-42',
        channelIntegrationId: '00000000-0000-4000-8000-000000000001',
        text: 'your morning briefing',
      },
    ])
  })

  it('does not fail the step when channel delivery throws', async () => {
    const stores = makeFakeStores()
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: makeConsultTransport({ responseText: 'briefing' }),
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map(),
      deliverToChannel: async () => {
        throw new Error('telegram down')
      },
    }

    const definition: WorkflowDefinition = {
      startStepId: 's1',
      steps: [
        {
          id: 's1',
          type: 'assistant_call',
          target: { assistantId: 'primary' },
          prompt: 'brief me',
          deliver: { channelType: 'web', channelId: 'notifications' },
        },
      ],
    }

    const { run } = await seedWorkflowAndRun(deps, definition)
    const outcome = await advanceWorkflowRun(deps, run.id)
    // Delivery is best-effort — a push failure must not fail the run.
    expect(outcome.kind).toBe('completed')
  })

  it.each([
    { reason: 'no_integration' as const },
    { reason: 'delivery_audience_unverified' as const, detail: 'evidence_exceeds_audience' as const },
  ])('records and audits a non-delivered outcome including detail: %j', async (denial) => {
    const stores = makeFakeStores()
    const audits: WorkflowAuditEvent[] = []
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: makeConsultTransport({ responseText: 'briefing' }),
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map(),
      emitAudit: async (e) => {
        audits.push(e)
      },
      deliverToChannel: async ({ channelType }) => ({
        status: 'skipped' as const,
        channelType,
        ...denial,
      }),
    }
    const definition: WorkflowDefinition = {
      startStepId: 's1',
      steps: [
        {
          id: 's1',
          type: 'assistant_call',
          target: { assistantId: 'primary' },
          prompt: 'brief me',
          deliver: { channelType: 'telegram', channelId: 'chat-42' },
        },
      ],
    }
    const { run } = await seedWorkflowAndRun(deps, definition)
    const outcome = await advanceWorkflowRun(deps, run.id)
    expect(outcome.kind).toBe('completed')
    // The step run carries the outcome (the run-detail surface reads it).
    const stepRun = stores.stepRuns.find((s) => s.runId === run.id && s.stepId === 's1')
    expect(
      (stepRun?.output as { __delivery?: { status: string; reason?: string } } | undefined)
        ?.__delivery,
    ).toMatchObject({ status: 'skipped', ...denial })
    // A non-delivered push is audited so the silent no-op becomes a signal.
    expect(audits.find((a) => a.type === 'workflow.step_delivered')).toMatchObject({
      type: 'workflow.step_delivered',
      stepId: 's1',
      delivery: { status: 'skipped', ...denial },
    })
  })

  it.each([undefined, 'explicit-publication-approval'])(
    'records delivered output and audits only explicit publication receipt %s', async (publicationApprovalId) => {
    const stores = makeFakeStores()
    const audits: WorkflowAuditEvent[] = []
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: makeConsultTransport({ responseText: 'briefing' }),
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map(),
      emitAudit: async (e) => {
        audits.push(e)
      },
      deliverToChannel: async ({ channelType, channelId, publication }) => {
        expect(publication).toEqual({ runId: expect.any(String), stepId: 's1' })
        return { status: 'delivered' as const, channelType, channelId,
          ...(publicationApprovalId ? { publicationApprovalId } : {}) }
      },
    }
    const definition: WorkflowDefinition = {
      startStepId: 's1',
      steps: [
        {
          id: 's1',
          type: 'assistant_call',
          target: { assistantId: 'primary' },
          prompt: 'brief me',
          deliver: { channelType: 'telegram', channelId: 'chat-42' },
        },
      ],
    }
    const { run } = await seedWorkflowAndRun(deps, definition)
    const consult = vi.spyOn(deps.consultTransport, 'send')
    await advanceWorkflowRun(deps, run.id)
    expect(consult).toHaveBeenCalledWith(expect.objectContaining({ workflowStepId: 's1', workflowRunId: run.id }))
    const stepRun = stores.stepRuns.find((s) => s.runId === run.id && s.stepId === 's1')
    expect(
      (stepRun?.output as { __delivery?: { status: string } } | undefined)?.__delivery?.status,
    ).toBe('delivered')
    const receipt = audits.find((a) => a.type === 'workflow.step_delivered')
    if (publicationApprovalId) expect(receipt).toMatchObject({ delivery: { status: 'delivered', publicationApprovalId } })
    else expect(receipt).toBeUndefined()
  })

  it.each([
    {
      name: 'direct message without the newer isGroupChat field',
      channelId: '15551234567',
      isGroupChat: undefined,
      groupId: null,
      recipientType: 'individual' as const,
    },
    {
      name: 'group message',
      channelId: 'group-1',
      isGroupChat: true,
      groupId: 'group-1',
      recipientType: 'group' as const,
    },
    {
      name: 'group message whose persisted group id disagrees',
      channelId: 'group-1',
      isGroupChat: true,
      groupId: 'group-2',
      recipientType: 'group' as const,
    },
  ])('validates WhatsApp trigger reply metadata for a $name', async ({
    channelId, isGroupChat, groupId, recipientType,
  }) => {
    const stores = makeFakeStores()
    const deliveries: Array<Parameters<NonNullable<ExecutorDeps['deliverToChannel']>>[0]> = []
    const consultDeliveries: unknown[] = []
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: {
        async send(request: ConsultRequest): Promise<ConsultResponse> {
          consultDeliveries.push(request.deliver)
          return makeConsultTransport({ responseText: 'The 2pm slot is available.' }).send(request)
        },
      },
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map(),
      deliverToChannel: async (params) => {
        deliveries.push(params)
        return { status: 'delivered', channelType: params.channelType, channelId: params.channelId }
      },
    }
    const definition: WorkflowDefinition = {
      startStepId: 'reply',
      steps: [{
        id: 'reply',
        type: 'assistant_call',
        target: { assistantId: 'primary' },
        prompt: 'Answer {{input.event.text}}',
        deliver: { channelType: 'whatsapp', replyToTrigger: true },
      }],
    }
    const { workflow, run } = await seedWorkflowAndRun(deps, definition, 'event', {
      trigger: {
        sourceType: 'channel',
        provider: 'whatsapp',
        channelIntegrationId: 'ci-wa',
        channelId,
        actorId: '15551234567',
        ...(isGroupChat !== undefined ? { isGroupChat } : {}),
        providerAccountId: 'phone-1',
        occurredAt: '2026-08-17T11:00:00.000Z',
      },
      event: {
        text: 'Is 2pm available?',
        from: '15551234567',
        group_id: groupId,
      },
    })
    await stores.workflowStore.update(USER_ID, workflow.id, {
      trigger: {
        kind: 'event',
        event: {
          sources: [{
            source: {
              type: 'channel',
              channelIntegrationId: 'ci-wa',
              channel: 'whatsapp',
            },
          }],
        },
      },
    })

    const outcome = await advanceWorkflowRun(deps, run.id)

    if (groupId !== null && groupId !== channelId) {
      expect(outcome.kind).toBe('failed')
      expect(deliveries).toEqual([])
      return
    }
    expect(outcome.kind).toBe('completed')
    expect(consultDeliveries).toEqual([{ channelType: 'whatsapp', channelId, channelIntegrationId: 'ci-wa',
      replyToTrigger: { actorId: '15551234567', recipientType, providerAccountId: 'phone-1', occurredAt: '2026-08-17T11:00:00.000Z' },
    }])
    expect(deliveries).toEqual([expect.objectContaining({
      channelType: 'whatsapp',
      channelId,
      channelIntegrationId: 'ci-wa',
      replyToTrigger: {
        actorId: '15551234567',
        recipientType,
        providerAccountId: 'phone-1',
        occurredAt: '2026-08-17T11:00:00.000Z',
      },
    })])
  })

  it('pins a stable contextId on the consult for a persistent-session step', async () => {
    const stores = makeFakeStores()
    const seenContextIds: Array<string | undefined> = []
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: {
        async send(request: ConsultRequest): Promise<ConsultResponse> {
          seenContextIds.push(request.contextId)
          const task: Task = {
            taskId: 't',
            contextId: request.contextId ?? 'c',
            status: { state: 'completed', timestamp: new Date().toISOString() },
            artifacts: [],
            history: [{ messageId: 'm', role: 'agent', parts: [{ kind: 'text', text: 'ok' }] }],
          }
          return { task }
        },
      },
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map(),
    }

    const definition: WorkflowDefinition = {
      startStepId: 's1',
      steps: [
        {
          id: 's1',
          type: 'assistant_call',
          target: { assistantId: 'primary' },
          prompt: 'a',
          session: 'persistent',
        },
        {
          id: 's2',
          type: 'assistant_call',
          target: { assistantId: 'primary' },
          prompt: 'b',
        },
      ],
    }

    const { workflow, run } = await seedWorkflowAndRun(deps, definition)
    await advanceWorkflowRun(deps, run.id)

    // `persistent` → a stable key; the default (`s2`, omitted) → undefined.
    expect(seenContextIds).toEqual([`workflow:${workflow.id}:s1`, undefined])
  })

  it('passes an assistant_call `tools` filter through as the consult allowedTools', async () => {
    const stores = makeFakeStores()
    const seenAllowed: Array<string[] | undefined> = []
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: {
        async send(request: ConsultRequest): Promise<ConsultResponse> {
          seenAllowed.push(request.allowedTools)
          const task: Task = {
            taskId: 't',
            contextId: request.contextId ?? 'c',
            status: { state: 'completed', timestamp: new Date().toISOString() },
            artifacts: [],
            history: [{ messageId: 'm', role: 'agent', parts: [{ kind: 'text', text: 'ok' }] }],
          }
          return { task }
        },
      },
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map(),
    }

    const definition: WorkflowDefinition = {
      startStepId: 's1',
      steps: [
        {
          id: 's1',
          type: 'assistant_call',
          target: { assistantId: 'primary' },
          prompt: 'a',
          tools: ['webFetch', 'getMemory'],
        },
        {
          id: 's2',
          type: 'assistant_call',
          target: { assistantId: 'primary' },
          prompt: 'b',
        },
      ],
    }

    const { run } = await seedWorkflowAndRun(deps, definition)
    await advanceWorkflowRun(deps, run.id)

    // The step with `tools` → that allow-list; the default step (no `tools`) → undefined.
    expect(seenAllowed).toEqual([['webFetch', 'getMemory'], undefined])
  })

  it('overlays builder maxTurns onto legacy depth while preserving sibling caps', async () => {
    const stores = makeFakeStores()
    const seenDepth: Array<ConsultRequest['depth']> = []
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: {
        async send(request: ConsultRequest): Promise<ConsultResponse> {
          seenDepth.push(request.depth)
          return makeConsultTransport().send(request)
        },
      },
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map(),
    }

    const definition: WorkflowDefinition = {
      startStepId: 'collect',
      steps: [
        {
          id: 'collect',
          type: 'assistant_call',
          target: { assistantId: 'primary' },
          prompt: 'collect the current period',
          maxTurns: 12,
          depth: { tier: 'standard', maxTurns: 6, maxToolCalls: 8, timeoutMs: 240_000 },
        },
      ],
    }

    const { run } = await seedWorkflowAndRun(deps, definition)
    await advanceWorkflowRun(deps, run.id)

    expect(seenDepth).toEqual([
      { tier: 'standard', maxTurns: 12, maxToolCalls: 8, timeoutMs: 240_000 },
    ])
  })

  it('passes an assistant_call `skills` allow-list through as the consult skills', async () => {
    const stores = makeFakeStores()
    const seenSkills: Array<string[] | undefined> = []
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: {
        async send(request: ConsultRequest): Promise<ConsultResponse> {
          seenSkills.push(request.skills)
          const task: Task = {
            taskId: 't',
            contextId: request.contextId ?? 'c',
            status: { state: 'completed', timestamp: new Date().toISOString() },
            artifacts: [],
            history: [{ messageId: 'm', role: 'agent', parts: [{ kind: 'text', text: 'ok' }] }],
          }
          return { task }
        },
      },
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map(),
    }

    const definition: WorkflowDefinition = {
      startStepId: 's1',
      steps: [
        {
          id: 's1',
          type: 'assistant_call',
          target: { assistantId: 'primary' },
          prompt: 'a',
          skills: ['deep-research', 'crm-enrich'],
        },
        {
          id: 's2',
          type: 'assistant_call',
          target: { assistantId: 'primary' },
          prompt: 'b',
        },
      ],
    }

    const { run } = await seedWorkflowAndRun(deps, definition)
    await advanceWorkflowRun(deps, run.id)

    // The step with `skills` → that allow-list; the default step (no `skills`) → undefined.
    expect(seenSkills).toEqual([['deep-research', 'crm-enrich'], undefined])
  })

  it('passes an assistant_call `enforcedSkills` list through as the consult enforcedSkills', async () => {
    const stores = makeFakeStores()
    const seen: Array<{ skills?: string[]; enforced?: string[] }> = []
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: {
        async send(request: ConsultRequest): Promise<ConsultResponse> {
          seen.push({ skills: request.skills, enforced: request.enforcedSkills })
          const task: Task = {
            taskId: 't',
            contextId: request.contextId ?? 'c',
            status: { state: 'completed', timestamp: new Date().toISOString() },
            artifacts: [],
            history: [{ messageId: 'm', role: 'agent', parts: [{ kind: 'text', text: 'ok' }] }],
          }
          return { task }
        },
      },
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map(),
    }

    const definition: WorkflowDefinition = {
      startStepId: 's1',
      steps: [
        {
          id: 's1',
          type: 'assistant_call',
          target: { assistantId: 'primary' },
          prompt: 'a',
          // A step can enforce some skills and offer others independently.
          skills: ['deep-research'],
          enforcedSkills: ['brand-voice', 'compliance-check'],
        },
        {
          id: 's2',
          type: 'assistant_call',
          target: { assistantId: 'primary' },
          prompt: 'b',
        },
      ],
    }

    const { run } = await seedWorkflowAndRun(deps, definition)
    await advanceWorkflowRun(deps, run.id)

    expect(seen).toEqual([
      { skills: ['deep-research'], enforced: ['brand-voice', 'compliance-check'] },
      { skills: undefined, enforced: undefined },
    ])
  })

  it('parses JSON responses from assistant_call into structured output for branch', async () => {
    const stores = makeFakeStores()
    const tools = new Map<string, Tool>([
      ['publish', makeFakeTool('publish')],
      ['notify', makeFakeTool('notify')],
    ])
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: makeConsultTransport({ responseJson: { approved: true, reason: 'on-tone' } }),
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => tools,
    }

    const definition: WorkflowDefinition = {
      startStepId: 'review',
      steps: [
        {
          id: 'review',
          type: 'assistant_call',
          target: { assistantId: 'primary' },
          prompt: 'review draft',
          storeOutputAs: 'review',
        },
        {
          id: 'decide',
          type: 'branch',
          condition: { '==': [{ var: 'vars.review.approved' }, true] },
          nextStepIdIfTrue: 'publish',
          nextStepIdIfFalse: 'notify',
        },
        { id: 'publish', type: 'tool_call', toolName: 'publish', arguments: {}, nextStepId: null },
        { id: 'notify', type: 'tool_call', toolName: 'notify', arguments: {}, nextStepId: null },
      ],
    }
    const { run } = await seedWorkflowAndRun(deps, definition)
    const outcome = await advanceWorkflowRun(deps, run.id)

    expect(outcome.kind).toBe('completed')
    const steps = stores.stepRuns
    const stepIds = steps.map((s) => s.stepId)
    expect(stepIds).toEqual(['review', 'decide', 'publish'])
  })

  it('takes the false branch when the condition is false', async () => {
    const stores = makeFakeStores()
    const tools = new Map<string, Tool>([
      ['publish', makeFakeTool('publish')],
      ['notify', makeFakeTool('notify')],
    ])
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: makeConsultTransport({ responseJson: { approved: false, reason: 'off-tone' } }),
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => tools,
    }

    const definition: WorkflowDefinition = {
      startStepId: 'review',
      steps: [
        {
          id: 'review',
          type: 'assistant_call',
          target: { assistantId: 'primary' },
          prompt: 'review draft',
          storeOutputAs: 'review',
        },
        {
          id: 'decide',
          type: 'branch',
          condition: { '==': [{ var: 'vars.review.approved' }, true] },
          nextStepIdIfTrue: 'publish',
          nextStepIdIfFalse: 'notify',
        },
        { id: 'publish', type: 'tool_call', toolName: 'publish', arguments: {}, nextStepId: null },
        { id: 'notify', type: 'tool_call', toolName: 'notify', arguments: {}, nextStepId: null },
      ],
    }
    const { run } = await seedWorkflowAndRun(deps, definition)
    await advanceWorkflowRun(deps, run.id)

    const stepIds = stores.stepRuns.map((s) => s.stepId)
    expect(stepIds).toEqual(['review', 'decide', 'notify'])
  })

  it('marks the run failed when a tool_call fails', async () => {
    const stores = makeFakeStores()
    const audits: WorkflowAuditEvent[] = []
    const tools = new Map<string, Tool>([
      ['boom', makeFakeTool('boom', { fail: true })],
    ])
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: makeConsultTransport(),
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => tools,
      emitAudit: async (e) => { audits.push(e) },
    }

    const definition: WorkflowDefinition = {
      startStepId: 'fail',
      steps: [{ id: 'fail', type: 'tool_call', toolName: 'boom', arguments: {} }],
    }
    const { run } = await seedWorkflowAndRun(deps, definition)
    const outcome = await advanceWorkflowRun(deps, run.id)

    expect(outcome.kind).toBe('failed')
    if (outcome.kind === 'failed') {
      expect(outcome.stepId).toBe('fail')
      expect(outcome.error.reason).toBe('tool_returned_error')
    }
    expect(audits.map((a) => a.type)).toEqual(['workflow.run_started', 'workflow.run_failed'])
    const updated = stores.runs.get(run.id)
    expect(updated?.status).toBe('failed')
  })

  it.each([{ discoveryWarnings: [] }, { discoveryWarnings: ['Connector discovery is limited by the current execution scope.'] }])('reports discovery warnings for an unknown tool: %j', async ({ discoveryWarnings }) => {
    const stores = makeFakeStores()
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: makeConsultTransport(),
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => Object.assign(new Map(), { discoveryWarnings }),
    }
    const { run } = await seedWorkflowAndRun(deps, {
      startStepId: 's',
      steps: [{ id: 's', type: 'tool_call', toolName: 'ghost', arguments: {} }],
    })
    const outcome = await advanceWorkflowRun(deps, run.id)
    expect(outcome.kind).toBe('failed')
    if (outcome.kind === 'failed') {
      expect(outcome.error.reason).toBe('tool_not_found')
      for (const warning of discoveryWarnings) expect(outcome.error.message).toContain(warning)
    }
  })

  it('Phase A: errors on `wait` steps with a clear message', async () => {
    const stores = makeFakeStores()
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: makeConsultTransport(),
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map(),
      // pauseRunForWait NOT set → Phase A behavior
    }
    const { run } = await seedWorkflowAndRun(deps, {
      startStepId: 'sleep',
      steps: [{ id: 'sleep', type: 'wait', until: { duration: { hours: 1 } } }],
    })
    const outcome = await advanceWorkflowRun(deps, run.id)
    expect(outcome.kind).toBe('failed')
    if (outcome.kind === 'failed') {
      expect(outcome.error.reason).toBe('wait_requires_phase_b')
    }
    // Step run was created and marked failed (visible in getWorkflowRun).
    expect(stores.stepRuns).toHaveLength(1)
    expect(stores.stepRuns[0].status).toBe('failed')
  })

  it('Phase B (simulated): pauses the run on a `wait` step', async () => {
    const stores = makeFakeStores()
    let pauseCall: { runId: string; stepRunId: string; triggeredBy: string | null; dueAt: Date } | null = null
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: makeConsultTransport(),
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map(),
      pauseRunForWait: async ({ runId, stepRunId, triggeredBy, dueAt }) => {
        pauseCall = { runId, stepRunId, triggeredBy, dueAt }
      },
    }
    const { run } = await seedWorkflowAndRun(deps, {
      startStepId: 'sleep',
      steps: [{ id: 'sleep', type: 'wait', until: { duration: { minutes: 5 } } }],
    }, 'schedule')
    const outcome = await advanceWorkflowRun(deps, run.id)
    expect(outcome.kind).toBe('paused')
    if (outcome.kind === 'paused') {
      expect(outcome.reason).toBe('wait')
      expect(outcome.stepId).toBe('sleep')
    }
    expect(pauseCall).not.toBeNull()
    expect(pauseCall!.runId).toBe(run.id)
    expect(pauseCall!.triggeredBy).toBe(USER_ID)
    expect(stores.runs.get(run.id)!.status).toBe('awaiting_wait')
  })

  it('resolves `primary` to the workspace primary assistant', async () => {
    const stores = makeFakeStores()
    let lastConsultRequest: ConsultRequest | null = null
    const transport: ConsultTransport = {
      async send(req) {
        lastConsultRequest = req
        return {
          task: {
            taskId: 't',
            contextId: 'c',
            status: { state: 'completed', timestamp: new Date().toISOString() },
            artifacts: [],
            history: [{ messageId: 'm', role: 'agent', parts: [{ kind: 'text', text: 'ok' }] }],
          },
        }
      },
    }
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: transport,
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map(),
    }
    const { run } = await seedWorkflowAndRun(deps, {
      startStepId: 's',
      steps: [
        { id: 's', type: 'assistant_call', target: { assistantId: 'primary' }, prompt: 'hi' },
      ],
    })
    await advanceWorkflowRun(deps, run.id)
    expect(lastConsultRequest!.target.assistantId).toBe(PRIMARY_ASSISTANT_ID)
    expect(lastConsultRequest!.caller.channelType).toBe('workflow')
    expect(lastConsultRequest!.chain.budget).toBeGreaterThan(0)
  })

  it.each([undefined, ['Yes', 'No']])('completes a question notification, preserving options %j', async (options) => {
    const stores = makeFakeStores()
    const question = { question: 'Proceed?', options }
    const normal = makeConsultTransport({ responseText: '' })
    const deliverToChannel = vi.fn(async () => ({ status: 'delivered' as const, channelType: 'telegram' as const, channelId: '42' }))
    const deps = makeDeps({ ...stores, consultTransport: {
      async send(req) { return { ...await normal.send(req), question } },
    }, deliverToChannel })
    const { run } = await seedWorkflowAndRun(deps, {
      startStepId: 'notify', steps: [{ id: 'notify', type: 'assistant_call',
        target: { assistantId: 'primary' }, prompt: 'Ask a question',
        deliver: { channelType: 'telegram', channelId: '42' },
      }],
    })
    await advanceWorkflowRun(deps, run.id)
    expect(deliverToChannel).toHaveBeenCalledWith(expect.objectContaining({ question,
      text: options ? 'Proceed?\n1. Yes\n2. No' : 'Proceed?' }))
    expect(stores.stepRuns[0].output).toMatchObject({ kind: 'question', ...question })
    expect(stores.runs.get(run.id)?.status).toBe('completed')
  })

  it('freezes the authored response tool while preserving action/version types and full question context', async () => {
    const stores = makeFakeStores()
    const deliverToChannel = vi.fn(async () => ({ status: 'delivered' as const, channelType: 'telegram' as const, channelId: '42' }))
    const deps = makeDeps({ ...stores, deliverToChannel })
    const { run } = await seedWorkflowAndRun(deps, {
      startStepId: 'notify', steps: [{ id: 'notify', type: 'assistant_call',
        target: { assistantId: 'primary' }, prompt: 'Notify',
        question: { question: '{{input.question}}', options: ['dev', 'prod'], allowCustom: true,
          actionId: '{{input.action_id}}', version: '{{input.version}}', context: 'authored context' },
        questionResponse: { toolName: 'answer_action', arguments: {
          action_id: '{{input.action_id}}', version: '{{input.version}}',
        }, answerField: 'answer' },
        deliver: { channelType: 'telegram', channelId: '42' },
      }],
    }, 'event', { question: 'Which environment?', action_id: 'action-9', version: 3, toolName: 'submit_change' })
    await advanceWorkflowRun(deps, run.id)
    expect(deliverToChannel).toHaveBeenCalledWith(expect.objectContaining({
      question: { question: 'Which environment?', options: ['dev', 'prod'], allowCustom: true,
        actionId: 'action-9', version: 3, context: 'authored context' },
      questionResponse: { toolName: 'answer_action', arguments: { action_id: 'action-9', version: 3 }, answerField: 'answer' },
    }))
  })

  it('interpolates input + vars into prompt and arguments', async () => {
    const stores = makeFakeStores()
    let toolInput: unknown = null
    const tools = new Map<string, Tool>([
      ['record', makeFakeTool('record', { capture: (i) => (toolInput = i) })],
    ])
    let assistantPrompt = ''
    const transport: ConsultTransport = {
      async send(req) {
        assistantPrompt = req.message.parts
          .filter((p): p is { kind: 'text'; text: string } => p.kind === 'text')
          .map((p) => p.text).join('')
        return {
          task: {
            taskId: 't',
            contextId: 'c',
            status: { state: 'completed', timestamp: new Date().toISOString() },
            artifacts: [],
            history: [{ messageId: 'm', role: 'agent', parts: [{ kind: 'text', text: '{"label":"green"}' }] }],
          },
        }
      },
    }
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: transport,
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => tools,
    }
    const { run } = await seedWorkflowAndRun(deps, {
      startStepId: 's1',
      steps: [
        {
          id: 's1',
          type: 'assistant_call',
          target: { assistantId: 'primary' },
          prompt: 'classify {{input.subject}}',
          storeOutputAs: 'cls',
        },
        {
          id: 's2',
          type: 'tool_call',
          toolName: 'record',
          arguments: { subject: '{{input.subject}}', label: '{{vars.cls.label}}' },
          nextStepId: null,
        },
      ],
    }, 'manual', { subject: 'pizza' })
    await advanceWorkflowRun(deps, run.id)
    expect(assistantPrompt).toBe('classify pizza')
    expect(toolInput).toEqual({ subject: 'pizza', label: 'green' })
  })

  it('uses saved run scope in branches, prompts and tool arguments without trusting the payload', async () => {
    const contextProjectId = 'f96a8535-8498-4aff-a607-70efaa35c5bd'
    const contextGroupId = '313b25e0-f9a5-4296-b029-e7facc8856b8'
    const capture = vi.fn()
    const transport = makeConsultTransport()
    const send = vi.spyOn(transport, 'send')
    const deps = makeDeps({
      consultTransport: transport,
      buildToolRegistry: async () => new Map([['record', makeFakeTool('record', { capture })]]),
    })
    const { workflow, run } = await seedWorkflowAndRun(deps, {
      startStepId: 'decide',
      steps: [
        { id: 'decide', type: 'branch', condition: { and: [
          { '==': [{ var: 'run.contextProjectId' }, contextProjectId] },
          { '==': [{ var: 'run.contextGroupId' }, contextGroupId] },
        ] }, nextStepIdIfTrue: 'summarize', nextStepIdIfFalse: 'record' },
        { id: 'summarize', type: 'assistant_call', target: { assistantId: 'primary' },
          prompt: 'Project {{run.contextProjectId}}; department {{run.contextGroupId}}', nextStepId: 'record' },
        { id: 'record', type: 'tool_call', toolName: 'record', arguments: {
          project: '{{run.contextProjectId}}', department: '{{run.contextGroupId}}', senderProject: '{{input.run.contextProjectId}}',
        }, nextStepId: null },
      ],
    }, 'manual', { run: { contextProjectId: 'sender-project', contextGroupId: 'sender-department' } })
    Object.assign(run, { contextProjectId, contextGroupId })
    Object.assign(workflow, { contextProjectId: 'new-workflow-project', contextGroupId: null })

    expect(await advanceWorkflowRun(deps, run.id)).toMatchObject({ kind: 'completed' })
    expect(send.mock.calls[0]?.[0].message.parts).toEqual([
      { kind: 'text', text: `Project ${contextProjectId}; department ${contextGroupId}` },
    ])
    expect(capture).toHaveBeenCalledWith({ project: contextProjectId, department: contextGroupId, senderProject: 'sender-project' })
  })

  it('returns failed if no primary assistant is configured for the workspace', async () => {
    const stores = makeFakeStores()
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: makeConsultTransport(),
      resolvePrimary: async () => null,
      buildToolRegistry: async () => new Map(),
    }
    const { run } = await seedWorkflowAndRun(deps, {
      startStepId: 's',
      steps: [{ id: 's', type: 'assistant_call', target: { assistantId: 'primary' }, prompt: 'hi' }],
    })
    const outcome = await advanceWorkflowRun(deps, run.id)
    expect(outcome.kind).toBe('failed')
    if (outcome.kind === 'failed') {
      expect(outcome.error.reason).toBe('no_primary_assistant')
    }
  })

  it('scheduled run (triggeredBy=null) loads the workflow via findByIdSystem, not the RLS-gated getById', async () => {
    // Regression: the migration-159 cutover left `loadWorkflowForRun` using
    // a zero-UUID fallback for the RLS user when `run.triggeredBy === null`
    // (scheduled triggers). Zero UUID matches no `workspace_members` row,
    // so every scheduled run silently failed with `workflow_not_found`
    // before any step executed — 100% of enabled recurring reminders in
    // production were dead for 2 days. The executor must use the
    // system-bypass `findByIdSystem` for runs without a per-user context.
    const stores = makeFakeStores()
    // Simulate prod RLS: getById/list return nothing under any user the
    // executor might fall back to. Only findByIdSystem can see the row.
    stores.workflowStore.getById = async () => null
    stores.workflowStore.list = async () => []

    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: makeConsultTransport({ responseText: 'reminder body' }),
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map(),
    }
    const { run } = await seedWorkflowAndRun(
      deps,
      {
        startStepId: 's',
        steps: [{ id: 's', type: 'assistant_call', target: { assistantId: PRIMARY_ASSISTANT_ID }, prompt: 'remind me' }],
      },
      'schedule',
    )
    const outcome = await advanceWorkflowRun(deps, run.id)
    expect(outcome.kind).toBe('completed')
  })
})

describe('[COMP:workflow/failure-delivery] quiet terminal failures', () => {
  it.each(['failed', 'timeout'] as const)('retains the %s run and audit without contacting any channel', async status => {
    const stores = makeFakeStores()
    const delivered: string[] = []
    const audits: WorkflowAuditEvent[] = []
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: { async send() {
        throw Object.assign(new Error('Synthetic run failure'), { reason: status === 'timeout' ? 'timeout' : 'synthetic_failure' })
      } },
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map(),
      deliverToChannel: async params => {
        delivered.push(params.text)
        return { status: 'delivered', channelType: params.channelType, channelId: params.channelId }
      },
      emitAudit: event => { audits.push(event) },
    }
    const { run } = await seedWorkflowAndRun(deps, {
      startStepId: 'collect',
      steps: [{ id: 'collect', type: 'assistant_call', target: { assistantId: 'primary' }, prompt: 'Collect evidence' }],
      // A legacy saved configuration must stay quiet without a migration.
      failureDelivery: { channelType: 'slack', channelId: 'C00000001' },
    })
    await advanceWorkflowRun(deps, run.id)
    await advanceWorkflowRun(deps, run.id)
    expect(delivered).toEqual([])
    expect(stores.runs.get(run.id)?.status).toBe(status)
    expect(stores.runs.get(run.id)?.error?.message).toBe('Synthetic run failure')
    expect(stores.stepRuns.some(row => row.stepId === 'collect' && row.status === 'failed')).toBe(true)
    expect(audits.filter(event => event.type === 'workflow.run_failed')).toHaveLength(1)
    expect(audits.filter(event => event.type === 'workflow.failure_delivered')).toEqual([])
  })
})

describe('[COMP:workflow/executor] page anchor resolution', () => {
  const PAGE_ID = '00000000-0000-0000-0000-00000000aaaa'
  const PARENT_ID = '00000000-0000-0000-0000-00000000bbbb'

  function captureTransport(captured: ConsultRequest[]): ConsultTransport {
    const inner = makeConsultTransport({ responseText: 'done' })
    return {
      async send(request) {
        captured.push(request)
        return inner.send(request)
      },
    }
  }

  it('threads page.{id} to ConsultRequest.pageAnchorId and audits it on the step run', async () => {
    const stores = makeFakeStores()
    const captured: ConsultRequest[] = []
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: captureTransport(captured),
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map(),
    }
    const { run } = await seedWorkflowAndRun(deps, {
      startStepId: 's1',
      steps: [
        {
          id: 's1',
          type: 'assistant_call',
          target: { assistantId: 'primary' },
          prompt: 'edit the page',
          page: { id: PAGE_ID },
        },
      ],
    })
    const outcome = await advanceWorkflowRun(deps, run.id)
    expect(outcome.kind).toBe('completed')
    expect(captured).toHaveLength(1)
    expect(captured[0].pageAnchorId).toBe(PAGE_ID)
    // The authored anchor is recorded on the step-run input for audit.
    expect(stores.stepRuns[0].input).toMatchObject({ page: { id: PAGE_ID } })
  })

  it('page.{create} calls createAnchorPage with an interpolated title, threads the new id, and writes the reserved var', async () => {
    const stores = makeFakeStores()
    const captured: ConsultRequest[] = []
    const createCalls: Array<{
      workspaceId: string
      userId: string
      title: string
      nestUnder?: string
      originPrompt?: string
    }> = []
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: captureTransport(captured),
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map(),
      createAnchorPage: async (params) => {
        createCalls.push(params)
        return { id: PAGE_ID }
      },
    }
    const { run } = await seedWorkflowAndRun(
      deps,
      {
        startStepId: 's1',
        steps: [
          {
            id: 's1',
            type: 'assistant_call',
            target: { assistantId: 'primary' },
            prompt: 'write the report',
            page: { create: true, title: 'Report: {{input.topic}}', nestUnder: PARENT_ID },
          },
        ],
      },
      'manual',
      { topic: 'moats' },
    )
    const outcome = await advanceWorkflowRun(deps, run.id)
    expect(outcome.kind).toBe('completed')
    expect(createCalls).toEqual([
      {
        workspaceId: WORKSPACE_ID,
        userId: USER_ID,
        title: 'Report: moats',
        nestUnder: PARENT_ID,
        // Genesis provenance: the interpolated step prompt.
        originPrompt: 'write the report',
      },
    ])
    expect(captured[0].pageAnchorId).toBe(PAGE_ID)
    // The created id is persisted in run vars under the reserved key so
    // later fromStep anchors (and run inspection) can reach it.
    expect(stores.runs.get(run.id)?.vars).toMatchObject({ __pageAnchor_s1: PAGE_ID })
  })

  it('page.{fromStep} resolves the page a prior create-step made this run', async () => {
    const stores = makeFakeStores()
    const captured: ConsultRequest[] = []
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: captureTransport(captured),
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map(),
      createAnchorPage: async () => ({ id: PAGE_ID }),
    }
    const { run } = await seedWorkflowAndRun(deps, {
      startStepId: 'make',
      steps: [
        {
          id: 'make',
          type: 'assistant_call',
          target: { assistantId: 'primary' },
          prompt: 'create the report',
          page: { create: true, title: 'Report' },
        },
        {
          id: 'fill',
          type: 'assistant_call',
          target: { assistantId: 'primary' },
          prompt: 'fill in the details',
          page: { fromStep: 'make' },
        },
      ],
    })
    const outcome = await advanceWorkflowRun(deps, run.id)
    expect(outcome.kind).toBe('completed')
    expect(captured).toHaveLength(2)
    expect(captured[0].pageAnchorId).toBe(PAGE_ID)
    expect(captured[1].pageAnchorId).toBe(PAGE_ID)
  })

  it('fails typed with page_anchor_unresolved when fromStep has not created a page', async () => {
    // The schema blocks dangling fromStep references, but a branch can route
    // around the create-step at run time — the executor must fail legibly.
    const stores = makeFakeStores()
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: makeConsultTransport(),
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map(),
      createAnchorPage: async () => ({ id: PAGE_ID }),
    }
    const { run } = await seedWorkflowAndRun(deps, {
      // Start directly at `fill`, skipping the create-step.
      startStepId: 'fill',
      steps: [
        {
          id: 'make',
          type: 'assistant_call',
          target: { assistantId: 'primary' },
          prompt: 'create',
          page: { create: true },
          nextStepId: null,
        },
        {
          id: 'fill',
          type: 'assistant_call',
          target: { assistantId: 'primary' },
          prompt: 'fill',
          page: { fromStep: 'make' },
          nextStepId: null,
        },
      ],
    })
    const outcome = await advanceWorkflowRun(deps, run.id)
    expect(outcome.kind).toBe('failed')
    if (outcome.kind === 'failed') {
      expect(outcome.error.reason).toBe('page_anchor_unresolved')
      expect(outcome.error.message).toContain('make')
    }
  })

  it('fails typed with page_anchor_create_failed when the create port throws', async () => {
    const stores = makeFakeStores()
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: makeConsultTransport(),
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map(),
      createAnchorPage: async () => {
        throw new Error('db down')
      },
    }
    const { run } = await seedWorkflowAndRun(deps, {
      startStepId: 's1',
      steps: [
        {
          id: 's1',
          type: 'assistant_call',
          target: { assistantId: 'primary' },
          prompt: 'write',
          page: { create: true },
        },
      ],
    })
    const outcome = await advanceWorkflowRun(deps, run.id)
    expect(outcome.kind).toBe('failed')
    if (outcome.kind === 'failed') {
      expect(outcome.error.reason).toBe('page_anchor_create_failed')
      expect(outcome.error.message).toContain('db down')
    }
  })

  it('fails typed with page_anchor_unavailable when create is authored but no port is configured', async () => {
    const deps = makeDeps({})
    const { run } = await seedWorkflowAndRun(deps, {
      startStepId: 's1',
      steps: [
        {
          id: 's1',
          type: 'assistant_call',
          target: { assistantId: 'primary' },
          prompt: 'write',
          page: { create: true },
        },
      ],
    })
    const outcome = await advanceWorkflowRun(deps, run.id)
    expect(outcome.kind).toBe('failed')
    if (outcome.kind === 'failed') {
      expect(outcome.error.reason).toBe('page_anchor_unavailable')
    }
  })

  it('hoists a typed reason from a transport throw onto the step error', async () => {
    // The callee executor's page-anchor gate throws Errors carrying e.g.
    // reason: 'page_anchor_not_found'; the dispatch catch must surface it
    // instead of the generic 'dispatch_threw'.
    const stores = makeFakeStores()
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: {
        async send() {
          throw Object.assign(new Error('Page anchor not visible.'), {
            reason: 'page_anchor_not_found',
          })
        },
      },
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map(),
    }
    const { run } = await seedWorkflowAndRun(deps, {
      startStepId: 's1',
      steps: [
        {
          id: 's1',
          type: 'assistant_call',
          target: { assistantId: 'primary' },
          prompt: 'edit',
          page: { id: PAGE_ID },
        },
      ],
    })
    const outcome = await advanceWorkflowRun(deps, run.id)
    expect(outcome.kind).toBe('failed')
    if (outcome.kind === 'failed') {
      expect(outcome.error.reason).toBe('page_anchor_not_found')
      expect(outcome.error.message).toContain('not visible')
    }
  })

  it('resolves a whole-string {{input.x}} anchor to the uuid it holds (Phase B)', async () => {
    const stores = makeFakeStores()
    const captured: ConsultRequest[] = []
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: captureTransport(captured),
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map(),
    }
    const { run } = await seedWorkflowAndRun(
      deps,
      {
        startStepId: 's1',
        steps: [
          {
            id: 's1',
            type: 'assistant_call',
            target: { assistantId: 'primary' },
            prompt: 'update the page',
            page: { id: '{{input.pageId}}' },
          },
        ],
      },
      'manual',
      { pageId: PAGE_ID },
    )
    const outcome = await advanceWorkflowRun(deps, run.id)
    expect(outcome.kind).toBe('completed')
    expect(captured[0].pageAnchorId).toBe(PAGE_ID)
  })

  it('fails typed with invalid_page_anchor when the template resolves to a non-uuid', async () => {
    const stores = makeFakeStores()
    let consultCalled = false
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: {
        async send() {
          consultCalled = true
          throw new Error('must not reach the consult')
        },
      },
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map(),
    }
    const { run } = await seedWorkflowAndRun(
      deps,
      {
        startStepId: 's1',
        steps: [
          {
            id: 's1',
            type: 'assistant_call',
            target: { assistantId: 'primary' },
            prompt: 'update the page',
            page: { id: '{{input.pageId}}' },
          },
        ],
      },
      'manual',
      { pageId: 'not-a-page-id' },
    )
    const outcome = await advanceWorkflowRun(deps, run.id)
    expect(consultCalled).toBe(false)
    expect(outcome.kind).toBe('failed')
    if (outcome.kind === 'failed') {
      expect(outcome.error.reason).toBe('invalid_page_anchor')
      expect(outcome.error.message).toContain('{{input.pageId}}')
    }
  })

  it('keeps dispatch_threw for a reason-less transport throw', async () => {
    const stores = makeFakeStores()
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: {
        async send() {
          throw new Error('socket hangup')
        },
      },
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map(),
    }
    const { run } = await seedWorkflowAndRun(deps, {
      startStepId: 's1',
      steps: [
        { id: 's1', type: 'assistant_call', target: { assistantId: 'primary' }, prompt: 'go' },
      ],
    })
    const outcome = await advanceWorkflowRun(deps, run.id)
    expect(outcome.kind).toBe('failed')
    if (outcome.kind === 'failed') {
      expect(outcome.error.reason).toBe('dispatch_threw')
    }
  })

  it.each([false, true])('preserves timeout and partial output with external cancellation signal: %s', async withSignal => {
    const stores = makeFakeStores()
    const deps: ExecutorDeps = {
      abortSignal: withSignal ? new AbortController().signal : undefined,
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: {
        async send() {
          throw Object.assign(
            new Error('assistant_call step exceeded its 180000ms wall-clock budget and was aborted'),
            { reason: 'timeout', partialOutput: 'research gathered before the abort' },
          )
        },
      },
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map(),
    }
    const { run } = await seedWorkflowAndRun(deps, {
      startStepId: 's1',
      steps: [
        { id: 's1', type: 'assistant_call', target: { assistantId: 'primary' }, prompt: 'go' },
      ],
    })
    const outcome = await advanceWorkflowRun(deps, run.id)
    expect(outcome.kind).toBe('failed')
    if (outcome.kind === 'failed') {
      expect(outcome.error.reason).toBe('timeout')
    }
    // Run-level status carries `timeout` (distinct from a plain failure)...
    expect(stores.runs.get(run.id)?.status).toBe('timeout')
    // ...and the partial output the callee gathered survives on the step run.
    const stepRun = stores.stepRuns.find((s) => s.runId === run.id && s.stepId === 's1')
    expect(stepRun?.status).toBe('failed')
    expect(stepRun?.output).toEqual({
      value: 'research gathered before the abort',
      __truncated: true,
    })
  })
})

describe('[COMP:workflow/executor] dead-anchor auto-disable', () => {
  const PAGE_ID = '00000000-0000-0000-0000-00000000aaaa'

  /** Transport whose page-anchor gate always reports the page gone. */
  const deadAnchorTransport: ConsultTransport = {
    async send() {
      throw Object.assign(new Error('Page anchor not found.'), {
        reason: 'page_anchor_not_found',
      })
    },
  }

  const anchoredDef = (deliver?: { channelType: 'telegram'; channelId: string }): WorkflowDefinition => ({
    startStepId: 's1',
    steps: [
      {
        id: 's1',
        type: 'assistant_call',
        target: { assistantId: 'primary' },
        prompt: 'edit the page',
        page: { id: PAGE_ID },
        ...(deliver ? { deliver } : {}),
      },
    ],
  })

  async function runTimes(
    deps: ExecutorDeps,
    workflowId: string,
    n: number,
  ): Promise<void> {
    for (let i = 0; i < n; i++) {
      const run = await deps.runStore.createRun({
        workflowId,
        workspaceId: WORKSPACE_ID,
        triggeredBy: USER_ID,
        triggerKind: 'manual',
        input: {},
      })
      await advanceWorkflowRun(deps, run.id)
    }
  }

  it('disables the workflow + emits workflow.auto_disabled after 3 consecutive dead-anchor failures', async () => {
    const stores = makeFakeStores()
    const audits: WorkflowAuditEvent[] = []
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: deadAnchorTransport,
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map(),
      emitAudit: async (e) => { audits.push(e) },
    }
    const workflow = await deps.workflowStore.create({
      userId: USER_ID,
      workspaceId: WORKSPACE_ID,
      name: 'page maintainer',
      definition: anchoredDef(),
    })

    await runTimes(deps, workflow.id, 2)
    expect(stores.workflows.get(workflow.id)?.enabled).toBe(true) // streak of 2: still on

    await runTimes(deps, workflow.id, 1)
    expect(stores.workflows.get(workflow.id)?.enabled).toBe(false) // 3rd trips the breaker

    const disabled = audits.find((a) => a.type === 'workflow.auto_disabled')
    expect(disabled).toMatchObject({
      type: 'workflow.auto_disabled',
      workflowId: workflow.id,
      reason: 'page_anchor_not_found',
      streak: 3,
    })
  })

  it('a successful run between failures resets the streak', async () => {
    const stores = makeFakeStores()
    let failNext = true
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: {
        async send(request) {
          if (failNext) {
            throw Object.assign(new Error('Page anchor not found.'), {
              reason: 'page_anchor_not_found',
            })
          }
          return makeConsultTransport({ responseText: 'ok' }).send(request)
        },
      },
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map(),
    }
    const workflow = await deps.workflowStore.create({
      userId: USER_ID,
      workspaceId: WORKSPACE_ID,
      name: 'page maintainer',
      definition: anchoredDef(),
    })

    await runTimes(deps, workflow.id, 2) // two dead-anchor failures
    failNext = false
    await runTimes(deps, workflow.id, 1) // success breaks the streak
    failNext = true
    await runTimes(deps, workflow.id, 2) // two more failures: streak is 2, not 5

    expect(stores.workflows.get(workflow.id)?.enabled).toBe(true)
  })

  it('notifies the first deliver-carrying step channel when the breaker trips', async () => {
    const stores = makeFakeStores()
    const deliveries: Array<{ channelId: string; text: string }> = []
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: deadAnchorTransport,
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map(),
      deliverToChannel: async ({ channelId, text, channelType }) => {
        deliveries.push({ channelId, text })
        return { status: 'delivered' as const, channelType, channelId }
      },
    }
    const workflow = await deps.workflowStore.create({
      userId: USER_ID,
      workspaceId: WORKSPACE_ID,
      name: 'page maintainer',
      definition: anchoredDef({ channelType: 'telegram', channelId: 'chat-9' }),
    })

    await runTimes(deps, workflow.id, 3)

    expect(stores.workflows.get(workflow.id)?.enabled).toBe(false)
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0].channelId).toBe('chat-9')
    expect(deliveries[0].text).toContain('disabled')
    expect(deliveries[0].text).toContain('page maintainer')
  })

  it('other failure reasons never trip the breaker', async () => {
    const stores = makeFakeStores()
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: makeConsultTransport({ fail: 'model exploded' }),
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map(),
    }
    const workflow = await deps.workflowStore.create({
      userId: USER_ID,
      workspaceId: WORKSPACE_ID,
      name: 'flaky workflow',
      definition: anchoredDef(),
    })

    await runTimes(deps, workflow.id, 4)
    expect(stores.workflows.get(workflow.id)?.enabled).toBe(true)
  })
})

describe('[COMP:workflow/executor] cross-run state ({{lastRun}}) + anchor reuse', () => {
  const emitTool = (name = 'emit'): Tool =>
    buildTool({
      name,
      description: 'returns its `value` argument as output',
      inputSchema: z.object({ value: z.unknown() }).passthrough(),
      async execute(input) {
        return { data: (input as { value: unknown }).value }
      },
    })

  it('writes a terminal outcome: engine logs + summary, author state/todo/blockers', async () => {
    const stores = makeFakeStores()
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: makeConsultTransport({ responseText: 'all done' }),
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map([['emit', emitTool()]]),
    }
    const { run } = await seedWorkflowAndRun(deps, {
      startStepId: 'st',
      steps: [
        { id: 'st', type: 'tool_call', toolName: 'emit', arguments: { value: { cursor: 7 } }, storeOutputAs: 'state', nextStepId: 'td' },
        { id: 'td', type: 'tool_call', toolName: 'emit', arguments: { value: ['ship docs'] }, storeOutputAs: 'todo', nextStepId: 'bl' },
        { id: 'bl', type: 'tool_call', toolName: 'emit', arguments: { value: ['waiting on legal'] }, storeOutputAs: 'blockers', nextStepId: 'sum' },
        { id: 'sum', type: 'assistant_call', target: { assistantId: 'primary' }, prompt: 'summarize', storeOutputAs: 'summary' },
      ],
    })
    const outcome = await advanceWorkflowRun(deps, run.id)
    expect(outcome.kind).toBe('completed')

    const persisted = stores.runs.get(run.id)?.outcome
    expect(persisted).toBeTruthy()
    expect(persisted?.status).toBe('completed')
    expect(persisted?.summary).toBe('all done')
    expect(persisted?.state).toEqual({ cursor: 7 })
    expect(persisted?.todo).toEqual(['ship docs'])
    expect(persisted?.blockers).toEqual(['waiting on legal'])
    expect(persisted?.logs.map((l) => `${l.stepId}:${l.status}`)).toEqual([
      'st:completed', 'td:completed', 'bl:completed', 'sum:completed',
    ])
  })

  it('records a failed run: terminal error appended to outcome.blockers + a failed log entry', async () => {
    const stores = makeFakeStores()
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: makeConsultTransport({ fail: 'model refused' }),
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map(),
    }
    const { run } = await seedWorkflowAndRun(deps, {
      startStepId: 's1',
      steps: [{ id: 's1', type: 'assistant_call', target: { assistantId: 'primary' }, prompt: 'go' }],
    })
    const outcome = await advanceWorkflowRun(deps, run.id)
    expect(outcome.kind).toBe('failed')
    const persisted = stores.runs.get(run.id)?.outcome
    expect(persisted?.status).toBe('failed')
    expect(persisted?.blockers.length).toBeGreaterThan(0)
    expect(persisted?.logs).toHaveLength(1)
    expect(persisted?.logs[0]).toMatchObject({ stepId: 's1', status: 'failed' })
  })

  it('surfaces the prior terminal run as {{lastRun.X}} on the next run', async () => {
    const stores = makeFakeStores()
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: makeConsultTransport({ responseText: 'second-output' }),
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map(),
    }
    const def: WorkflowDefinition = {
      startStepId: 's1',
      steps: [{ id: 's1', type: 'assistant_call', target: { assistantId: 'primary' }, prompt: 'prior summary was: {{lastRun.summary}}', storeOutputAs: 'summary' }],
    }
    // First run — no prior terminal run, so {{lastRun.summary}} → ''.
    const { workflow, run: run1 } = await seedWorkflowAndRun(deps, def)
    await advanceWorkflowRun(deps, run1.id)
    expect(stores.stepRuns.find((s) => s.runId === run1.id)?.input.prompt).toBe('prior summary was: ')
    expect(stores.runs.get(run1.id)?.outcome?.summary).toBe('second-output')

    // Second run of the SAME workflow reads run1's outcome.
    const run2 = await deps.runStore.createRun({
      workflowId: workflow.id, workspaceId: WORKSPACE_ID, triggeredBy: USER_ID, triggerKind: 'manual', input: {},
    })
    await advanceWorkflowRun(deps, run2.id)
    expect(stores.stepRuns.find((s) => s.runId === run2.id)?.input.prompt).toBe('prior summary was: second-output')
  })

  it('page.reuse "per-workflow" find-or-creates ONE page across runs via a stable anchorKey', async () => {
    const stores = makeFakeStores()
    const createCalls: Array<{ anchorKey?: string }> = []
    const byKey = new Map<string, string>()
    let n = 0
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: makeConsultTransport(),
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map(),
      createAnchorPage: async (params) => {
        createCalls.push(params)
        if (params.anchorKey && byKey.has(params.anchorKey)) return { id: byKey.get(params.anchorKey)! }
        const id = `00000000-0000-0000-0000-${String(n++).padStart(12, '0')}`
        if (params.anchorKey) byKey.set(params.anchorKey, id)
        return { id }
      },
    }
    const def: WorkflowDefinition = {
      startStepId: 's1',
      steps: [{ id: 's1', type: 'assistant_call', target: { assistantId: 'primary' }, prompt: 'append to the log', page: { create: true, title: 'Maintenance Log', reuse: 'per-workflow' } }],
    }
    const { workflow, run: run1 } = await seedWorkflowAndRun(deps, def)
    await advanceWorkflowRun(deps, run1.id)
    const run2 = await deps.runStore.createRun({
      workflowId: workflow.id, workspaceId: WORKSPACE_ID, triggeredBy: USER_ID, triggerKind: 'manual', input: {},
    })
    await advanceWorkflowRun(deps, run2.id)

    expect(createCalls.map((c) => c.anchorKey)).toEqual([`${workflow.id}:s1`, `${workflow.id}:s1`])
    expect(byKey.size).toBe(1) // one page reused, not a duplicate per run
  })

  it('page create default (per-run) mints a fresh page each run with no anchorKey', async () => {
    const stores = makeFakeStores()
    const createCalls: Array<{ anchorKey?: string }> = []
    let n = 0
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: makeConsultTransport(),
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map(),
      createAnchorPage: async (params) => {
        createCalls.push(params)
        return { id: `00000000-0000-0000-0000-${String(n++).padStart(12, '0')}` }
      },
    }
    const def: WorkflowDefinition = {
      startStepId: 's1',
      steps: [{ id: 's1', type: 'assistant_call', target: { assistantId: 'primary' }, prompt: 'report', page: { create: true, title: 'Daily Report' } }],
    }
    const { workflow, run: run1 } = await seedWorkflowAndRun(deps, def)
    await advanceWorkflowRun(deps, run1.id)
    const run2 = await deps.runStore.createRun({
      workflowId: workflow.id, workspaceId: WORKSPACE_ID, triggeredBy: USER_ID, triggerKind: 'manual', input: {},
    })
    await advanceWorkflowRun(deps, run2.id)
    expect(createCalls).toHaveLength(2)
    expect(createCalls.every((c) => c.anchorKey === undefined)).toBe(true)
  })

  it('a branch routes on {{lastRun}} — false on the first run, true once a prior run exists', async () => {
    const stores = makeFakeStores()
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: makeConsultTransport(),
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map([['echo', emitTool('echo')]]),
    }
    const def: WorkflowDefinition = {
      startStepId: 'decide',
      steps: [
        { id: 'decide', type: 'branch', condition: { '==': [{ var: 'lastRun.status' }, 'completed'] }, nextStepIdIfTrue: 'hadPrior', nextStepIdIfFalse: 'firstRun' },
        { id: 'hadPrior', type: 'tool_call', toolName: 'echo', arguments: {}, nextStepId: null },
        { id: 'firstRun', type: 'tool_call', toolName: 'echo', arguments: {}, nextStepId: null },
      ],
    }
    const { workflow, run: run1 } = await seedWorkflowAndRun(deps, def)
    await advanceWorkflowRun(deps, run1.id)
    expect(stores.stepRuns.filter((s) => s.runId === run1.id).map((s) => s.stepId)).toEqual(['decide', 'firstRun'])

    const run2 = await deps.runStore.createRun({
      workflowId: workflow.id, workspaceId: WORKSPACE_ID, triggeredBy: USER_ID, triggerKind: 'manual', input: {},
    })
    await advanceWorkflowRun(deps, run2.id)
    expect(stores.stepRuns.filter((s) => s.runId === run2.id).map((s) => s.stepId)).toEqual(['decide', 'hadPrior'])
  })

  it('outcome blockers/todo accept a plain string var; whitespace-only → []', async () => {
    const stores = makeFakeStores()
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: makeConsultTransport(),
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map([['emit', emitTool()]]),
    }
    const { run } = await seedWorkflowAndRun(deps, {
      startStepId: 'b',
      steps: [
        { id: 'b', type: 'tool_call', toolName: 'emit', arguments: { value: 'one blocker' }, storeOutputAs: 'blockers', nextStepId: 't' },
        { id: 't', type: 'tool_call', toolName: 'emit', arguments: { value: '   ' }, storeOutputAs: 'todo' },
      ],
    })
    await advanceWorkflowRun(deps, run.id)
    const outcome = stores.runs.get(run.id)?.outcome
    expect(outcome?.blockers).toEqual(['one blocker'])
    expect(outcome?.todo).toEqual([])
  })

  it('outcome state coerces a non-object var to {}', async () => {
    const stores = makeFakeStores()
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: makeConsultTransport(),
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map([['emit', emitTool()]]),
    }
    const { run } = await seedWorkflowAndRun(deps, {
      startStepId: 's',
      steps: [{ id: 's', type: 'tool_call', toolName: 'emit', arguments: { value: ['not', 'an', 'object'] }, storeOutputAs: 'state' }],
    })
    await advanceWorkflowRun(deps, run.id)
    expect(stores.runs.get(run.id)?.outcome?.state).toEqual({})
  })

  it('failed-run blockers UNION the author var with the terminal error', async () => {
    const stores = makeFakeStores()
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: makeConsultTransport({ fail: 'model refused' }),
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map([['emit', emitTool()]]),
    }
    const { run } = await seedWorkflowAndRun(deps, {
      startStepId: 'b',
      steps: [
        { id: 'b', type: 'tool_call', toolName: 'emit', arguments: { value: ['author blocker'] }, storeOutputAs: 'blockers', nextStepId: 'go' },
        { id: 'go', type: 'assistant_call', target: { assistantId: 'primary' }, prompt: 'go' },
      ],
    })
    const outcome = await advanceWorkflowRun(deps, run.id)
    expect(outcome.kind).toBe('failed')
    const blockers = stores.runs.get(run.id)?.outcome?.blockers ?? []
    expect(blockers).toContain('author blocker')
    expect(blockers.length).toBeGreaterThanOrEqual(2) // author entry + terminal error
  })

  it('outcome summary falls back to the last step output and caps at 2000 chars', async () => {
    const stores = makeFakeStores()
    const long = 'x'.repeat(2500)
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: makeConsultTransport({ responseText: long }),
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map(),
    }
    const { run } = await seedWorkflowAndRun(deps, {
      startStepId: 's1',
      steps: [{ id: 's1', type: 'assistant_call', target: { assistantId: 'primary' }, prompt: 'go' }], // no summary var
    })
    await advanceWorkflowRun(deps, run.id)
    const summary = stores.runs.get(run.id)?.outcome?.summary
    expect(summary).toBe('x'.repeat(2000))
    expect(summary?.length).toBe(2000)
  })
})

describe('[COMP:workflow/executor] deliver.thread — reply-in-thread delivery', () => {
  function threadDefinition(): WorkflowDefinition {
    return {
      startStepId: 'parent',
      steps: [
        {
          id: 'parent',
          type: 'assistant_call',
          target: { assistantId: 'primary' },
          prompt: 'post the summary',
          deliver: { channelType: 'slack', channelId: 'C123' },
        },
        {
          id: 'reply',
          type: 'assistant_call',
          target: { assistantId: 'primary' },
          prompt: 'post the per-person update',
          deliver: { channelType: 'slack', channelId: 'C123', thread: { fromStep: 'parent' } },
        },
      ],
    }
  }

  it('passes the parent delivery message id as threadRef and records __deliveryMsg_<stepId>', async () => {
    const stores = makeFakeStores()
    const delivered: Array<{ channelId: string; threadRef?: string }> = []
    const confirmationTargets: ConsultRequest['deliver'][] = []
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: { async send(request) {
        confirmationTargets.push(request.deliver)
        return makeConsultTransport({ responseText: 'update text' }).send(request)
      } },
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map(),
      deliverToChannel: async (p) => {
        delivered.push({ channelId: p.channelId, threadRef: p.threadRef })
        return {
          status: 'delivered' as const,
          channelType: p.channelType,
          channelId: p.channelId,
          // The Slack ts of the message this call posted.
          messageId: delivered.length === 1 ? '1751970000.111111' : '1751970001.222222',
        }
      },
    }

    const { run } = await seedWorkflowAndRun(deps, threadDefinition())
    const outcome = await advanceWorkflowRun(deps, run.id)
    expect(outcome.kind).toBe('completed')

    // The callee receives the same native thread BEFORE it asks for tool approval.
    expect(confirmationTargets[0]?.threadRef).toBeUndefined()
    expect(confirmationTargets[1]?.threadRef).toBe('1751970000.111111')

    // Parent posted top-level; the reply threaded under the parent's ts.
    expect(delivered).toEqual([
      { channelId: 'C123', threadRef: undefined },
      { channelId: 'C123', threadRef: '1751970000.111111' },
    ])
    // The parent's message id is recorded under the reserved run var.
    expect(stores.runs.get(run.id)?.vars?.['__deliveryMsg_parent']).toBe('1751970000.111111')
    // The reply's __delivery outcome shows the thread was applied.
    const replyRun = stores.stepRuns.find((s) => s.runId === run.id && s.stepId === 'reply')
    expect(
      (replyRun?.output as { __delivery?: { thread?: string; messageId?: string } } | undefined)
        ?.__delivery,
    ).toMatchObject({ status: 'delivered', thread: 'applied', messageId: '1751970001.222222' })
  })

  it('falls back to a top-level post with thread=parent_missing when the parent delivered nothing', async () => {
    const stores = makeFakeStores()
    const delivered: Array<{ threadRef?: string }> = []
    const deps: ExecutorDeps = {
      workflowStore: stores.workflowStore,
      runStore: stores.runStore,
      consultTransport: makeConsultTransport({ responseText: 'update text' }),
      resolvePrimary: async () => PRIMARY_ASSISTANT_ID,
      buildToolRegistry: async () => new Map(),
      deliverToChannel: async (p) => {
        delivered.push({ threadRef: p.threadRef })
        // Parent push fails → no message id is ever recorded for it.
        if (delivered.length === 1) {
          return { status: 'failed' as const, channelType: p.channelType, error: 'slack down' }
        }
        return { status: 'delivered' as const, channelType: p.channelType, channelId: p.channelId }
      },
    }

    const { run } = await seedWorkflowAndRun(deps, threadDefinition())
    const outcome = await advanceWorkflowRun(deps, run.id)
    expect(outcome.kind).toBe('completed')

    // The reply still went out — top-level, with the fallback recorded.
    expect(delivered[1]?.threadRef).toBeUndefined()
    const replyRun = stores.stepRuns.find((s) => s.runId === run.id && s.stepId === 'reply')
    expect(
      (replyRun?.output as { __delivery?: { thread?: string } } | undefined)?.__delivery,
    ).toMatchObject({ status: 'delivered', thread: 'parent_missing' })
  })
})


describe('executor cancellation', () => {
  it.each(['before', 'scope', 'scope_reject', 'registry', 'registry_reject', 'frontier', 'tool', 'tool_reject'] as const)(
    'persists terminal cancellation during %s without running successors', async stage => {
      const stores = makeFakeStores()
      const controller = new AbortController()
      let entered!: () => void
      let release!: () => void
      const ready = new Promise<void>(resolve => { entered = resolve })
      const blocked = new Promise<void>(resolve => { release = resolve })
      const pause = async () => { entered(); await blocked }
      const execute = vi.fn(async (_input: unknown, ctx: { abortSignal: AbortSignal }) => {
        if (stage === 'tool' || stage === 'tool_reject') {
          expect(ctx.abortSignal.aborted).toBe(false)
          await pause()
          expect(ctx.abortSignal.aborted).toBe(true)
          if (stage === 'tool_reject') throw new Error('aborted')
        }
        return { data: { committed: true } }
      })
      const downstream = vi.fn(async () => ({ data: 'unexpected' }))
      const registry = new Map([
        ['first', buildTool({ name: 'first', description: '', inputSchema: z.object({}), execute })],
        ['next', buildTool({ name: 'next', description: '', inputSchema: z.object({}), execute: downstream })],
      ])
      const deps = makeDeps({
        ...stores,
        abortSignal: controller.signal,
        buildToolRegistry: async () => {
          if (stage.startsWith('registry')) {
            await pause()
            if (stage === 'registry_reject') throw new Error('aborted registry')
          }
          return registry
        },
      })
      if (stage === 'frontier') {
        const updateRun = deps.runStore.updateRun.bind(deps.runStore)
        deps.runStore.updateRun = async (id, patch) => {
          if (patch.vars?.__frontier) await pause()
          return updateRun(id, patch)
        }
      }
      if (stage.startsWith('scope')) deps.resolveRunScope = async () => {
        await pause()
        if (stage === 'scope_reject') throw new Error('aborted scope')
        return {
          assistantClearance: 'public',
          turnScope: {
            access: { workspaceId: WORKSPACE_ID, userId: USER_ID, assistantId: PRIMARY_ASSISTANT_ID, assistantKind: 'primary' },
            activeGroupId: null, activeProjectId: null,
            effectiveCompartments: [], effectiveProjectIds: [], writeCompartments: [], writeProjectIds: [],
          },
        }
      }
      const { run } = await seedWorkflowAndRun(deps, { startStepId: 'first', steps: [
        { id: 'first', type: 'tool_call', toolName: 'first', arguments: {}, nextStepId: 'next' },
        { id: 'next', type: 'tool_call', toolName: 'next', arguments: {}, nextStepId: null },
      ] })
      if (stage === 'before') controller.abort()
      const advancing = advanceWorkflowRun(deps, run.id)
      if (stage !== 'before') { await ready; controller.abort(); release() }
      expect(await advancing).toMatchObject({ kind: 'failed', error: { reason: 'workflow_cancelled' } })
      expect(await deps.runStore.getRunSystem(run.id)).toMatchObject({
        status: 'failed', finishedAt: expect.any(Date), error: { reason: 'workflow_cancelled' },
      })
      expect(downstream).not.toHaveBeenCalled()
      if (!stage.startsWith('tool')) expect(execute).not.toHaveBeenCalled()
      if (stage === 'tool') expect(stores.stepRuns[0]).toMatchObject({ status: 'completed', output: { committed: true } })
    },
  )
})

describe('[COMP:workflow/tool-delivery] tool execution and notification settlement', () => {
  it('checks the exact tool destination before any registry discovery', async () => {
    const prepareToolDelivery = vi.fn(async () => { throw Object.assign(new Error('Destination unavailable.'), { reason: 'delivery_audience_unverified' }) })
    const buildToolRegistry = vi.fn(async () => new Map<string, Tool>())
    const deps = makeDeps({ buildToolRegistry, prepareToolDelivery })
    const { run } = await seedWorkflowAndRun(deps, { startStepId: 'notify', steps: [{ id: 'notify', type: 'tool_call', toolName: 'readEnquiry',
      arguments: {}, deliver: { channelType: 'slack', channelId: 'C_APPROVED' }, deliveryText: 'Saved {{prev.reference}}' }] })
    expect(await advanceWorkflowRun(deps, run.id)).toMatchObject({ kind: 'failed' })
    expect(prepareToolDelivery).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ stepId: 'notify',
      deliver: { channelType: 'slack', channelId: 'C_APPROVED' } }))
    expect(buildToolRegistry).not.toHaveBeenCalled()
    expect((await deps.runStore.listStepRuns(USER_ID, run.id))[0].error).toMatchObject({ reason: 'delivery_audience_unverified' })
  })

  it.each(['success', 'error', 'ask'] as const)('notifies only after an allowed successful tool (%s)', async state => {
    const source = { workspaceId: WORKSPACE_ID, userId: null, assistantId: null, sensitivity: 'internal' as const,
      compartments: [], projectIds: [], resourceKind: 'entity', resourceId: USER_ID, version: '1' }
    const execute = vi.fn(async () => ({ data: { reference: 'ENQ-42', channelId: 'C_EVIL', __delivery: 'untrusted' }, scopeEvidence: { sources: [source] }, isError: state === 'error' }))
    const tool = buildTool({ name: 'readEnquiry', description: 'Read fixture enquiry', inputSchema: z.object({}), requiresConfirmation: state === 'ask', execute })
    const deliverToChannel = vi.fn(async (params) => ({ status: 'skipped' as const, channelType: params.channelType, reason: 'delivery_audience_unverified' as const }))
    const requestApproval = vi.fn(async () => undefined)
    const deps = makeDeps({ buildToolRegistry: async () => new Map([[tool.name, tool]]), deliverToChannel, requestApproval })
    const { run } = await seedWorkflowAndRun(deps, { startStepId: 'notify', steps: [{ id: 'notify', type: 'tool_call', toolName: tool.name,
      arguments: {}, deliver: { channelType: 'slack', channelId: 'C_APPROVED' }, deliveryText: 'Saved {{prev.reference}}' }] })
    await deps.runStore.updateRun(run.id, { vars: { __contextScopeEvidence: { sensitivity: 'internal', compartments: [], projectIds: [], sources: [{ ...source, resourceKind: 'crm_event', resourceId: WORKSPACE_ID }] } } })
    const result = await advanceWorkflowRun(deps, run.id)
    if (state === 'success') {
      expect(result.kind).toBe('completed')
      expect(execute).toHaveBeenCalledTimes(1)
      expect(deliverToChannel).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ assistantId: PRIMARY_ASSISTANT_ID, channelId: 'C_APPROVED', text: 'Saved ENQ-42',
        scopeEvidence: expect.objectContaining({ sources: expect.arrayContaining([source, expect.objectContaining({ resourceKind: 'crm_event' })]) }) }))
      expect((await deps.runStore.listStepRuns(USER_ID, run.id))[0].output).toMatchObject({ reference: 'ENQ-42', __delivery: { status: 'skipped', reason: 'delivery_audience_unverified' } })
      await advanceWorkflowRun(deps, run.id)
      expect(execute).toHaveBeenCalledTimes(1); expect(deliverToChannel).toHaveBeenCalledTimes(1)
    } else {
      expect(deliverToChannel).not.toHaveBeenCalled()
      if (state === 'ask') {
        expect(execute).not.toHaveBeenCalled()
        expect(requestApproval).toHaveBeenCalledWith(expect.objectContaining({ toolNotification: expect.objectContaining({ stepId: 'notify', deliver: { channelType: 'slack', channelId: 'C_APPROVED' }, deliveryText: 'Saved {{prev.reference}}', scope: expect.objectContaining({ vars: expect.any(Object) }) }) }))
      }
    }
  })
})

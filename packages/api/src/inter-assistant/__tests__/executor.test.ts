import type { SessionStateRecord } from '@use-brian/core/memory/session-state-types.js'
/**
 * Unit tests for the cross-assistant (callee) executor.
 * Component tag: [COMP:api/inter-assistant-executor].
 *
 * Mocks the DB lookups + billing resolver and stubs `queryLoop` with a
 * controllable async generator (the pure core helpers — prompt /
 * memory-context / tool-filter builders — run for real). Verifies the
 * callee/owner not-found throws, the assistant_turn-based final-text
 * assembly (leak-suppressed / retried turns contribute nothing), the
 * typed empty_response failure, the direct-execution framing block,
 * error-event propagation, and that free mode injects getMemory into
 * the callee's tool set.
 */

import { chatTierDefaults } from '@use-brian/shared/model-registry'
import { describe, it, expect, vi, beforeEach } from 'vitest'

// These unit fixtures replace database/scope ports and have no canonical policy
// metadata. Keep their fixture assistant and inject only metadata construction;
// actual current assistants/epochs are enforced by the complete real SQL matrix.
vi.mock('../../context-scope/execution-context.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../context-scope/execution-context.js')>()
  return { ...actual,resolveExecutionContextSystem: (input: Parameters<typeof actual.resolveExecutionContextSystem>[0],
    deps: Parameters<typeof actual.resolveExecutionContextSystem>[1] = {}) => actual.resolveExecutionContextSystem(input,{
      ...deps,pinPolicyEpoch: async () => ({isCurrent: async () => true, matches: () => true}),resolveAssistant: async () => input.assistant,
    }) }
})
// Legacy fake rows have no database authority facts. This fixture boundary
// retains ambient caller leases; owner.test.ts exercises the canonical session lease.
vi.mock('../../context-scope/authority-lease.js', async original => {
  const actual = await original<typeof import('../../context-scope/authority-lease.js')>()
  return { ...actual, createSessionAuthorityLease: () => ({
    assertCurrent: async () => {}, execute: async <T>(operation: () => Promise<T>) => operation(),
    markOperationMayHaveExecuted() {},
  }) }
})
import { z } from 'zod'

const proModel = chatTierDefaults().pro

const restoreWorkspaceParent = vi.hoisted(() => vi.fn())
vi.mock('../../workspace-mcp/delegation.js', () => ({ restoreWorkspaceMcpDelegation: restoreWorkspaceParent }))
const mockQueryLoop = vi.fn()
const mockRunPreflight = vi.fn()
const mockLoadDecisionPlaybookContext = vi.fn()

// Override queryLoop + runPreflight; everything else (buildPreflightPrompt,
// prompt/memory-context builders, MODEL_MAP) runs for real so the system-prompt
// injection + model resolution are exercised end to end.
vi.mock('@use-brian/core/engine/query-loop-defaults.js', async (io) => ({
  ...(await io<typeof import('@use-brian/core/engine/query-loop-defaults.js')>()),
  queryLoop: async function* (options: import('@use-brian/agent-runtime/engine/query-loop.js').QueryLoopOptions) {
    for await (const event of mockQueryLoop(options)) {
      if (event.type === 'turn_complete' && event.totalUsage) {
        options.observeUsage?.({model:event.response.model,totalUsage:event.totalUsage})
      }
      if (options.dispatchOutput) await options.dispatchOutput(options.context, event)
      else yield event
    }
  },
}))
vi.mock('@use-brian/core/workers/preflight.js', async (io) => ({
  ...(await io<typeof import('@use-brian/core/workers/preflight.js')>()),
  runPreflight: (...a: unknown[]) => mockRunPreflight(...a),
}))
vi.mock('../../db/users.js', () => ({
  findAssistantById: vi.fn(),
  findOrCreateUser: vi.fn(),
  findUserByEmail: vi.fn(),
  findUserById: vi.fn(),
  resolveAssistantAccess: vi.fn(),
}))
vi.mock('../../decision-learning/playbook-context.js', () => ({
  loadDecisionPlaybookContext: (...args: unknown[]) => mockLoadDecisionPlaybookContext(...args),
}))
// The durable stored writer and completion reconciliation stay off any database (8277).
vi.mock('../../db/conversation-store.js', async importOriginal => (await import('../../turn/__tests__/fixtures/stored-publication.js')).storedPublicationModule(await importOriginal()))
vi.mock('../../db/conversation-publication-recovery.js', async importOriginal => (await import('../../turn/__tests__/fixtures/stored-publication.js')).completionRecoveryModule(await importOriginal()))
vi.mock('../../db/sessions.js', () => ({
  findOrCreateSession: vi.fn(),
  addSessionMessage: vi.fn().mockResolvedValue({ id: 'msg-1' }),
  getSessionMessages: vi.fn().mockResolvedValue([]),
  findSessionById: vi.fn().mockResolvedValue(null),
  readSessionById: vi.fn().mockResolvedValue(null),
  findSessionByChannel: vi.fn().mockResolvedValue(null),
  toStampedMessages: vi.fn((m: unknown) => m),
  // Delivery-conversation lookup for the session-state bridge. Empty by
  // default so every consult that carries a deliverTarget stays block-free
  // unless a test seeds it.
  listSessionsByChannelForWorkspaceSystem: vi.fn().mockResolvedValue([]),
  // Turn-kernel lease (every callee turn holds one).
  reclaimStaleTurn: vi.fn().mockResolvedValue(false),
  claimTurnLease: vi.fn().mockResolvedValue('lease-token'),
  claimTurnLeaseOutcome:vi.fn().mockResolvedValue({token:'lease-token',turnId:null}),
  touchTurnLease: vi.fn().mockResolvedValue({ held: true, cancelRequested: false }),
  releaseTurnLease: vi.fn().mockResolvedValue(true),
  releaseTurnOutcome:vi.fn(async(_id:string,reason:string)=>({turnId:null,reason})),
  TURN_HEARTBEAT_INTERVAL_MS: 20_000,
}))
vi.mock('../../billing-party.js', () => ({
  billingPartyForAssistant: vi.fn(),
}))
vi.mock('../../db/workspace-store.js', () => ({
  getConnectorUserId: vi.fn().mockResolvedValue('owner-1'),
  getWorkspacePlan: vi.fn().mockResolvedValue('pro'),
  getWorkspaceRoleSystem: vi.fn().mockResolvedValue('member'),
  // The retired injector gated the owner-personal base load on this; `true`
  // (solo workspace) preserves the pre-gate load behavior these tests expect.
  isSoloWorkspaceSystem: vi.fn().mockResolvedValue(true),
  // Read-ceiling resolver for the brain retrieval actor. Returned shape mirrors
  // the real `min(member, assistant)` ceiling; the callee threads it onto the
  // query-loop ToolContext.
  resolveOperationCeilingsSystem: vi
    .fn()
    .mockResolvedValue({ clearance: 'confidential', compartments: null, mutationCompartments: null }),
}))
// The callee's capability surface (`turn/capabilities.ts` → `mcp/surface.ts`):
// `composeCallee` records the callee's parameter block, `surfaces` the surface id.
const surfaceMocks = vi.hoisted(() => ({
  surfaces: [] as string[],
  composeCallee: vi.fn<(params: SurfaceCapabilityOptions) => Promise<SurfaceCapabilities>>(async () => ({
    enrichConfirmation: async (_t: string, i: Record<string, unknown>) => i,
    unavailable: [],
    searchableSources: [],
    restrictedSearchToolNames: [],
  })),
}))
vi.mock('../../mcp/surface.js', () => ({
  composeSurfaceCapabilities: (surface: string, params: SurfaceCapabilityOptions) => {
    surfaceMocks.surfaces.push(surface)
    return surfaceMocks.composeCallee(params)
  },
}))
vi.mock('../../routes/proactive-compaction.js', () => ({
  runProactiveCompaction: vi.fn().mockResolvedValue({ messages: [], compacted: false, episodes: [] }),
}))
// Doc-tool injector — mocked so we can assert it fires (or not) for a callee.
// The host extra-tool injector (injectExtraTools) is passed per-test as a vi.fn
// since it is a generic seam, not a module import. The real prompt builder (the
// doc soul) runs for real, so the system-prompt assertions exercise the wiring.
vi.mock('../../doc/inject.js', () => ({
  injectDocTools: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../../workflow/channel-delivery.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../workflow/channel-delivery.js')>()),
  resolveWorkflowDeliveryDestination: async ({ channelId }: { channelId: string }) => ({ channelId,
    scope: { clearance: 'confidential', compartments: null, projectIds: null },
    sharedAudience: false, binding: 'test-destination', isCurrent: async () => true,
    session: { id: 'delivery-session', anchorKind: 'none' },
  }),
}))

import { runWithAgentAccess } from '../../db/agent-access-context.js'
import { createCalleeExecutor } from '../executor.js'
import * as callerEvidence from '../../context-scope/caller-evidence.js'
// Real (unmocked) core factories — the query-loop and preflight mocks above
// spread the actual modules, so everything but queryLoop/runPreflight resolves for real.
// Used by the goal-path browser-surface describes at the bottom of this file.
import {
  createInMemoryBrowserSkillStore,
  createInMemoryBrowserSkillGrantStore,
  createInMemoryBlockApprovals,
} from '@use-brian/core/sandbox/browser-skills.js'
import { createBuFallbackTool } from '@use-brian/core/sandbox/bu-fallback.js'
import { createCloudBrowserProvider } from '@use-brian/core/sandbox/cloud-browser-provider.js'
import { extractEffectContract } from '@use-brian/core/sandbox/effect-contract.js'
import { createLocalBrowserProvider } from '@use-brian/core/sandbox/local-browser-provider.js'
import {
  createSandboxOrchestrator,
  createInMemorySandboxTaskStore,
} from '@use-brian/core/sandbox/orchestrator.js'
import {
  createInMemoryBrowserProfileStore,
  createInMemorySessionVault,
} from '@use-brian/core/sandbox/profiles.js'
import { StubSandboxProvider } from '@use-brian/core/sandbox/providers/stub.js'
import { RESULT_PATH } from '@use-brian/core/sandbox/runner-shim.js'
import { createSkillRunnerTools } from '@use-brian/core/sandbox/skill-runner.js'
import { createComputerTools } from '@use-brian/core/sandbox/tools.js'
import { AuthoritySourceSchema } from '@use-brian/agent-runtime/security/authority-source.js'
import { buildTool } from '@use-brian/agent-runtime/tools/types.js'
import {
  findAssistantById,
  findOrCreateUser,
  findUserByEmail,
  findUserById,
  resolveAssistantAccess,
} from '../../db/users.js'
import {
  findOrCreateSession,
  readSessionById,
  addSessionMessage,
  listSessionsByChannelForWorkspaceSystem,
} from '../../db/sessions.js'
import { billingPartyForAssistant } from '../../billing-party.js'
import { resolveOperationCeilingsSystem, getWorkspaceRoleSystem } from '../../db/workspace-store.js'
import { runProactiveCompaction } from '../../routes/proactive-compaction.js'
import { injectDocTools } from '../../doc/inject.js'
import type { SurfaceCapabilities, SurfaceCapabilityOptions } from '../../mcp/surface.js'
const composeCallee = surfaceMocks.composeCallee
import {
  engineCostModel,
  flatEngineCostUsd,
} from '@use-brian/core/billing/engine-provider-rates.js'
import { encodeExternalCostMeta } from '@use-brian/core/billing/external-cost.js'
import { flatSearchCostUsd } from '@use-brian/core/billing/search-provider-rates.js'

const mockInjectDoc = vi.mocked(injectDocTools)
const mockInjectMcp = vi.mocked(composeCallee)

const mockFindAssistant = vi.mocked(findAssistantById)
const mockFindUser = vi.mocked(findUserById)
const mockFindOrCreateUser = vi.mocked(findOrCreateUser)
const mockFindUserByEmail = vi.mocked(findUserByEmail)
const mockResolveAssistantAccess = vi.mocked(resolveAssistantAccess)
const mockResolveReadCeilings = vi.mocked(resolveOperationCeilingsSystem)
const mockSession = vi.mocked(findOrCreateSession)
const mockAddMessage = vi.mocked(addSessionMessage)
const mockListConversationSessions = vi.mocked(listSessionsByChannelForWorkspaceSystem)
const mockBilling = vi.mocked(billingPartyForAssistant)
const mockRunProactiveCompaction = vi.mocked(runProactiveCompaction)

const calleeAssistant = {
  id: 'callee-1',
  ownerUserId: 'owner-1',
  workspaceId: null,
  kind: 'standard' as const,
  clearance: 'internal',
  compartments: null,
  defaultCompartments: [],
  name: 'Callee Bot',
}
const callerAssistant = { id: 'caller-1', name: 'Caller Bot' }

function memoryStore() {
  return {
    getSoul: vi.fn().mockResolvedValue(null),
    getIdentity: vi.fn().mockResolvedValue([]),
    getIndexRanked: vi.fn().mockResolvedValue({ rows: [], totalCount: 0 }),
    getWorkspaceIdentity: vi.fn().mockResolvedValue([]),
    getWorkspaceIndex: vi.fn().mockResolvedValue([]),
  }
}

function executor() {
  return createCalleeExecutor({
    provider: {} as never,
    tools: new Map(),
    memoryStore: memoryStore() as never,
    capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never,
  })
}

/**
 * Same, but with the two stores that gate MCP injection — without both,
 * `injectMcpTools` never runs, so anything derived from its result (the
 * unavailable-capabilities block) is silently absent.
 */
function executorWithMcp() {
  return createCalleeExecutor({
    provider: {} as never,
    tools: new Map(),
    memoryStore: memoryStore() as never,
    capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never,
    connectorStore: {} as never,
    mcpSettingsStore: {} as never,
  })
}

const baseParams = {
  callerUserId:'owner-1',
  callerAssistantId: 'caller-1',
  calleeAssistantId: 'callee-1',
  mode: null,
  question: 'what is the status?',
  callerSessionId: 'caller-sess-1',
}

/** queryLoop stub yielding the given events as an async generator. */
function yields(events: Array<Record<string, unknown>>) {
  mockQueryLoop.mockImplementationOnce(async function* () {
    for (const e of events) yield e
  })
}

/**
 * Minimal healthy stream: one finalised text turn + terminal turn_complete.
 * The consult text is assembled from `assistant_turn` events, and an all-empty
 * consult now THROWS `empty_response` — so tests that only assert on wiring
 * (tool injection, actor scoping, analytics) still need a turn with text.
 */
function yieldsText(text = 'ok') {
  yields([
    { type: 'assistant_turn', response: { content: [{ type: 'text', text }] }, toolResults: [] },
    { type: 'turn_complete', response: { content: [{ type: 'text', text }] } },
  ])
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(getWorkspaceRoleSystem).mockResolvedValue('member')
  mockFindAssistant.mockImplementation(async (id: string) =>
    (id === 'callee-1' ? calleeAssistant : id === 'caller-1' ? callerAssistant : null) as never,
  )
  mockFindUser.mockResolvedValue({ id: 'owner-1', timezone: 'UTC' } as never)
  mockFindUserByEmail.mockResolvedValue(null)
  mockResolveAssistantAccess.mockResolvedValue({ role: 'member' } as never)
  mockLoadDecisionPlaybookContext.mockResolvedValue({
    playbookRules: [],
    appliedRuleIds: [],
    decisionApplicationId: null,
    readFailed: false,
  })
  mockFindOrCreateUser.mockResolvedValue({
    user: {
      id: 'client-shadow-1',
      authProvider: 'channel',
      authProviderId: 'api:00000000-0000-4000-8000-000000000010:client-17',
      name: 'api:client-17',
    },
    isNew: false,
  } as never)
  mockResolveReadCeilings.mockImplementation(async (_userId, _workspaceId, clearance, compartments) => ({
    clearance,
    compartments: compartments === undefined ? [] : compartments,
    mutationCompartments: compartments === undefined ? [] : compartments,
  }))
  mockBilling.mockResolvedValue('owner-1')
  mockSession.mockImplementation(async params => ({ id:'sess-1',visibility:'personal',mode:null,
    anchorKind:'none',anchorRef:null,appOrigin:null,contextLockedAt:null,effectiveClearance:null,
    contextCompartments:[], ...params }) as never)
  vi.mocked(readSessionById).mockImplementation(async () => ({ id:'sess-1',visibility:'personal',mode:null,
    anchorKind:'none',anchorRef:null,appOrigin:null,contextLockedAt:null,effectiveClearance:null,
    contextCompartments:[],...mockSession.mock.lastCall?.[0] }) as never)
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('[COMP:api/inter-assistant-executor] createCalleeExecutor', () => {
  it('retains the originating workspace grant and filters callee operations and connector accounts', async () => {
    const ceiling = { workspaceId: '10000000-0000-4000-8000-000000000011', userId: '10000000-0000-4000-8000-000000000012', clearance: 'internal' as const,
      compartments: ['product'], mutationCompartments: ['product'], projectIds: null, visibilityAssistantIds: ['10000000-0000-4000-8000-000000000013'] };
    const parent = { kind: 'oauth_token' as const, credentialId: '10000000-0000-4000-8000-000000000014', revision: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      userId: '10000000-0000-4000-8000-000000000012', workspaceId: '10000000-0000-4000-8000-000000000011', assistantId: '10000000-0000-4000-8000-000000000013', sessionId: '10000000-0000-4000-8000-000000000015' };
    const authority = { assertCurrent: vi.fn().mockResolvedValue(undefined) };
    restoreWorkspaceParent.mockResolvedValue({ context: { executionContext: { security: { ceiling, authority } } },
      consent: { operationNames: ['permittedRead'], connectorBindings: { 'fictional-account': 'fingerprint' } } });
    const primary = { ...calleeAssistant, workspaceId: '10000000-0000-4000-8000-000000000011', kind: 'primary', clearance: 'confidential', compartments: null };
    mockFindAssistant.mockImplementation(async id => ({ ...primary, id, ...(id === '10000000-0000-4000-8000-000000000013' ? { kind: 'standard', clearance: 'internal', compartments: ['product'] } : {}) }) as never);
    const allowed = buildTool({ name: 'permittedRead', description: 'Read a fictional record', inputSchema: z.object({}), isReadOnly: true, execute: async () => ({ data: 'ok' }) });
    const forbidden = { ...allowed, name: 'unconsentedRead' };
    const run = createCalleeExecutor({ provider: {} as never, tools: new Map([[allowed.name,allowed],[forbidden.name,forbidden]]),memoryStore: memoryStore() as never,
      capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never,connectorStore: {} as never,mcpSettingsStore: {} as never });
    yieldsText('bounded');
    await expect(run({ ...baseParams,callerUserId:parent.userId,callerAssistantId:parent.assistantId,expectedWorkspaceId: '10000000-0000-4000-8000-000000000011',callerAccessCeiling: ceiling,callerWorkspaceDelegation: parent })).resolves.toBe('bounded');
    const loop = mockQueryLoop.mock.calls.at(-1)![0];
    expect([...loop.tools.keys()]).toEqual(['permittedRead']);
    expect(vi.mocked(composeCallee)).toHaveBeenCalledWith(expect.objectContaining({ bindingMaximum: { 'fictional-account': 'fingerprint' },keepBuiltinsDirect: true,keepDynamicToolsDirect: true }));
    expect(surfaceMocks.surfaces.at(-1)).toBe('callee');
    expect(authority.assertCurrent).toHaveBeenCalled();
    restoreWorkspaceParent.mockRejectedValueOnce(new Error('workspace_mcp_parent_unavailable'));
    const calls = mockQueryLoop.mock.calls.length;
    await expect(run({ ...baseParams,callerUserId:parent.userId,callerAssistantId:parent.assistantId,expectedWorkspaceId: '10000000-0000-4000-8000-000000000011',callerAccessCeiling: ceiling,callerWorkspaceDelegation: parent })).rejects.toThrow('workspace_mcp_parent_unavailable');
    expect(mockQueryLoop).toHaveBeenCalledTimes(calls);
  });

  it('refuses an incompatible delivery audience before session creation or model spend', async () => {
    const workspaceCallee = {
      ...calleeAssistant,
      workspaceId: 'workspace-1',
      kind: 'primary',
      compartments: [],
      defaultCompartments: [],
    }
    mockFindAssistant.mockImplementation(async (id: string) =>
      (id === 'callee-1' ? workspaceCallee : { ...callerAssistant, workspaceId: 'workspace-1' }) as never,
    )
    const authorizeDeliveryAudience = vi.fn(async () => ({
      allowed: false as const,
      reason: 'delivery_audience_unverified' as const,
    }))
    const run = createCalleeExecutor({
      provider: {} as never,
      tools: new Map(),
      memoryStore: memoryStore() as never,
      capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never,
      authorizeDeliveryAudience,
    })

    await expect(run({
      ...baseParams,
      deliverTarget: { channelType: 'slack', channelId: 'C-FICTIONAL' },
    })).rejects.toMatchObject({ reason: 'delivery_audience_unverified', retrySafe: false })
    expect(mockSession).not.toHaveBeenCalled()
    expect(mockQueryLoop).not.toHaveBeenCalled()
  })

  it('does not inject an enforced workspace skill above the verified destination', async () => {
    mockFindAssistant.mockImplementation(async id => ({...calleeAssistant,id,workspaceId:'workspace-1',
      clearance:'confidential', kind:'primary'}) as never)
    const protectedText = 'Private inventory audit instructions.'
    const skill = { id:'private-inventory', name:'Private inventory', description:'Internal instructions', source:'user',
      content:protectedText, requiresConnectors:[] }
    const listForWorkspaceContent = vi.fn(async () => [skill])
    const run = createCalleeExecutor({ provider:{} as never, tools:new Map(), memoryStore:memoryStore() as never,
      capabilityStore:{listActive:vi.fn().mockResolvedValue([])} as never,
      skillStore:{ listForWorkspaceContent,listForAssistant:async()=>[{skillId:skill.id,enabled:true}] } as never,
      workspaceSkillStore:{ listForWorkspace:async()=>[{rowId:'private-row',slug:skill.id,sensitivity:'internal'}] } as never,
      authorizeDeliveryAudience:async()=>({allowed:true,evidence:{}}),
      resolveDeliveryDestination:async()=>({channelId:'channel',binding:'public-record',sharedAudience:true,
        scope:{clearance:'public',compartments:[],projectIds:[]},session:{id:'delivery-session',anchorKind:'none'},isCurrent:async()=>true}),
    })
    yieldsText('Public workflow answer')
    await expect(run({...baseParams,callerChannelType:'workflow',enforcedSkills:[skill.id],
      deliverTarget:{channelType:'slack',channelId:'channel'}})).resolves.toBe('Public workflow answer')
    expect(listForWorkspaceContent).toHaveBeenCalledWith('workspace-1','owner-1',expect.any(Object))
    expect(mockQueryLoop.mock.calls.at(-1)?.[0].systemPrompt).not.toContain(protectedText)
  })

  it.each(['approved', 'revoked', 'interactive'])(
    'checks explicit publication only for the identified workflow step: %s', async state => {
      mockFindAssistant.mockImplementation(async id => ({ ...calleeAssistant, id, workspaceId: 'workspace-1',
        kind: 'primary', compartments: [], defaultCompartments: [] }) as never)
      const authorizeWorkflowPublication = vi.fn(async () => state === 'approved'
        ? { allowed: true as const, approvalId: 'consent-1' } : { allowed: false as const })
      const run = createCalleeExecutor({ provider: {} as never, tools: new Map(), memoryStore: memoryStore() as never,
        capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never,
        authorizeDeliveryAudience: async () => ({ allowed: false, reason: 'delivery_audience_unverified' }),
        authorizeWorkflowPublication,
      })
      if (state === 'approved') yieldsText('Prepared broadcast')
      const operation = run({ ...baseParams, callerChannelType: state === 'interactive' ? 'web' : 'workflow',
        workflowRunId: 'run-1', workflowStepId: 'remind',
        deliverTarget: { channelType: 'telegram', channelId: '-100123', channelIntegrationId: 'integration-1' },
      })
      if (state === 'approved') {
        await expect(operation).resolves.toBe('Prepared broadcast')
        expect(mockQueryLoop).toHaveBeenCalled()
      } else {
        await expect(operation).rejects.toMatchObject({ reason: 'delivery_audience_unverified' })
        expect(mockQueryLoop).not.toHaveBeenCalled()
      }
      if (state === 'interactive') expect(authorizeWorkflowPublication).not.toHaveBeenCalled()
      else expect(authorizeWorkflowPublication).toHaveBeenCalledWith(expect.objectContaining({
        publication: { runId: 'run-1', stepId: 'remind' }, channelId: '-100123', channelIntegrationId: 'integration-1',
      }))
    })

  it('refuses evidence without a verified caller ceiling before any session or model work',async()=>{
    await expect(executor()({...baseParams,callerScopeEvidence:{compartments:['product']}})).rejects.toMatchObject({reason:'caller_evidence_unavailable'})
    expect(mockSession).not.toHaveBeenCalled();expect(mockQueryLoop).not.toHaveBeenCalled()
  })
  it('withholds the consult result when its inherited source changes during generation',async()=>{
    const primary={...calleeAssistant,workspaceId:'workspace-1',kind:'primary',clearance:'internal',compartments:['product']}
    mockFindAssistant.mockImplementation(async id=>({...primary,id}) as never)
    let changed=false
    const validate=vi.spyOn(callerEvidence,'validateCallerScopeEvidence').mockImplementation(async value=>{
      if(changed)throw Object.assign(new Error('Private source changed'),{reason:'caller_evidence_unavailable'})
      return structuredClone(value)
    })
    const returned=vi.fn()
    try {
      mockQueryLoop.mockImplementationOnce(async function*(){
        changed=true
        yield {type:'assistant_turn',response:{content:[{type:'text',text:'Stale source result'}]},toolResults:[]}
        yield {type:'turn_complete',response:{content:[{type:'text',text:'Stale source result'}]}}
      })
      await expect(executor()({...baseParams,callerAccessCeiling:{workspaceId:'workspace-1',userId:'owner-1',clearance:'internal',compartments:['product'],mutationCompartments:['product'],projectIds:[],visibilityAssistantIds:null},callerScopeEvidence:{compartments:['product']},onScopeEvidence:returned})).rejects.toMatchObject({reason:'authority_changed'})
      expect(returned).not.toHaveBeenCalled()
    }finally{validate.mockRestore()}
  })
  it('refuses a narrower receiver before using the caller question',async()=>{
    const primary={...calleeAssistant,workspaceId:'workspace-1',kind:'primary',clearance:'internal',compartments:['product']}
    mockFindAssistant.mockImplementation(async id=>({...primary,id,compartments:id==='callee-1'?[]:['product']}) as never)
    await expect(executor()({...baseParams,callerAccessCeiling:{workspaceId:'workspace-1',userId:'owner-1',clearance:'internal',compartments:['product'],mutationCompartments:['product'],projectIds:[],visibilityAssistantIds:null},callerScopeEvidence:{sensitivity:'internal',compartments:['product']}})).rejects.toMatchObject({reason:'caller_evidence_unavailable'})
    expect(mockSession).not.toHaveBeenCalled();expect(mockQueryLoop).not.toHaveBeenCalled()
  })
  it('keeps both standard assistants restricted to shared visibility without a false lease failure', async () => {
    const scopedMemory = memoryStore()
    const standard = { ...calleeAssistant, workspaceId: 'workspace-1', kind: 'standard', clearance: 'internal', compartments: ['product'] }
    mockFindAssistant.mockImplementation(async id => ({ ...standard, id }) as never)
    const run = createCalleeExecutor({ provider: {} as never, tools: new Map(), memoryStore: scopedMemory as never,
      capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never })
    yieldsText('shared response')
    await expect(run({ ...baseParams, callerAccessCeiling: {
      workspaceId: 'workspace-1', userId: 'owner-1', clearance: 'internal',
      compartments: ['product'], mutationCompartments: ['product'], projectIds: null, visibilityAssistantIds: ['caller-1'],
    } })).resolves.toBe('shared response')
    expect(scopedMemory.getIndexRanked).toHaveBeenCalledWith(expect.objectContaining({ visibilityAssistantIds: [] }), 60, expect.objectContaining({execution:expect.any(Object),accumulator:expect.any(Object)}))
  })
  it('withholds a tool result after revocation and preserves the uncertain-operation warning', async () => {
    const primary = { ...calleeAssistant, workspaceId: 'workspace-1', kind: 'primary', clearance: 'confidential', compartments: null }
    const caller = { ...primary, id: 'caller-1', kind: 'standard', clearance: 'internal', compartments: ['product'] }
    mockFindAssistant.mockImplementation(async id => (id === 'caller-1' ? caller : primary) as never)
    const perform = vi.fn(async () => { caller.compartments = []; return { data: 'Restricted tool result' } })
    const tool = buildTool({ name: 'authorityProbe', description: 'Fixture operation', inputSchema: z.object({}), execute: perform })
    const run = createCalleeExecutor({ provider: {} as never, tools: new Map([[tool.name, tool]]), memoryStore: memoryStore() as never,
      capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never })
    mockQueryLoop.mockImplementation(async function* (options) {
      await expect(options.tools.get(tool.name).execute({}, options.context)).rejects.toMatchObject({
        reason: 'authority_changed', operationMayHaveExecuted: true,
      })
      // The real loop may turn a tool exception into an event. Its original
      // uncertainty must survive that conversion into the executor's refusal.
      yield { type: 'text_delta', text: 'Do not return this' }
    })
    await expect(run({ ...baseParams, callerAccessCeiling: {
      workspaceId: 'workspace-1', userId: 'owner-1', clearance: 'internal',
      compartments: ['product'], mutationCompartments: ['product'], projectIds: null, visibilityAssistantIds: ['caller-1'],
    } })).rejects.toMatchObject({ reason: 'authority_changed', operationMayHaveExecuted: true, retrySafe: false })
    expect(perform).toHaveBeenCalledTimes(1)
  })
  it.each(['caller', 'callee', 'membership'] as const)('withholds the next streamed event after %s authority is revoked', async revoked => {
    const primary = { ...calleeAssistant, workspaceId: 'workspace-1', kind: 'primary', clearance: 'confidential', compartments: null as string[] | null }
    const caller = { ...primary, id: 'caller-1', kind: 'standard', clearance: 'internal', compartments: ['product'] }
    mockFindAssistant.mockImplementation(async id => (id === 'caller-1' ? caller : primary) as never)
    const publishSessionEvent = vi.fn()
    const onActivity = vi.fn()
    const run = createCalleeExecutor({ provider: {} as never, tools: new Map(), memoryStore: memoryStore() as never,
      capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never, publishSessionEvent })
    mockQueryLoop.mockImplementation(async function* () {
      if (revoked === 'caller') caller.compartments = []
      else if (revoked === 'callee') primary.compartments = []
      else vi.mocked(getWorkspaceRoleSystem).mockResolvedValue(null)
      yield { type: 'text_delta', text: 'Restricted response after revocation' }
      throw new Error('The model stream must be closed before resuming')
    })
    await expect(run({ ...baseParams, onActivity, callerAccessCeiling: {
      workspaceId: 'workspace-1', userId: 'owner-1', clearance: 'internal',
      compartments: ['product'], mutationCompartments: ['product'], projectIds: null, visibilityAssistantIds: ['caller-1'],
    } })).rejects.toMatchObject({ reason: 'authority_changed' })
    expect(onActivity).not.toHaveBeenCalled()
    expect(JSON.stringify(publishSessionEvent.mock.calls)).not.toContain('Restricted response')
    expect(mockAddMessage.mock.calls.some(([message]) => message.role === 'assistant')).toBe(false)
  })
  it('restores a serialized caller ceiling without an ambient execution context', async () => {
    const scopedMemory = memoryStore()
    const primary = { ...calleeAssistant, workspaceId: 'workspace-1', kind: 'primary', clearance: 'confidential', compartments: null }
    const caller = { ...primary, id: 'caller-1', kind: 'standard', clearance: 'internal', compartments: ['product'] }
    mockFindAssistant.mockImplementation(async id => (id === 'caller-1' ? caller : primary) as never)
    const run = createCalleeExecutor({ provider: {} as never, tools: new Map(), memoryStore: scopedMemory as never,
      capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never })
    yieldsText('bounded')
    await expect(run({ ...baseParams, callerAccessCeiling: {
      workspaceId: 'workspace-1', userId: 'owner-1', clearance: 'internal',
      compartments: ['product'], mutationCompartments: ['product'], projectIds: null, visibilityAssistantIds: ['caller-1'],
    } })).resolves.toBe('bounded')
    expect(scopedMemory.getIndexRanked).toHaveBeenCalledWith(expect.objectContaining({
      clearance: 'internal', compartments: ['product'], visibilityAssistantIds: ['caller-1'],
    }), 60, expect.objectContaining({execution:expect.any(Object),accumulator:expect.any(Object)}))
  })
  it('refuses a serialized request after caller access shrinks, before callee reads', async () => {
    mockFindAssistant.mockResolvedValue({ ...calleeAssistant, id: 'caller-1', workspaceId: 'workspace-1',
      kind: 'standard', compartments: [], clearance: 'internal' } as never)
    await expect(executor()({ ...baseParams, callerAccessCeiling: {
      workspaceId: 'workspace-1', userId: 'owner-1', clearance: 'internal',
      compartments: ['product'], mutationCompartments: ['product'], projectIds: null, visibilityAssistantIds: ['caller-1'],
    } })).rejects.toMatchObject({ reason: 'caller_authority_changed' })
    expect(mockSession).not.toHaveBeenCalled()
    expect(mockQueryLoop).not.toHaveBeenCalled()
  })
  it('refuses a snapshot attributed to a different actor', async () => {
    await expect(executor()({ ...baseParams, callerAccessCeiling: {
      workspaceId: 'workspace-1', userId: 'someone-else', clearance: 'internal',
      compartments: [], mutationCompartments: [], projectIds: null, visibilityAssistantIds: null,
    } })).rejects.toMatchObject({ reason: 'caller_authority_mismatch' })
    expect(mockFindAssistant).not.toHaveBeenCalled()
    expect(mockQueryLoop).not.toHaveBeenCalled()
  })
  it('refuses a removed member even when the saved ceiling was already public and empty', async () => {
    mockFindAssistant.mockResolvedValue({ ...calleeAssistant, id: 'caller-1', workspaceId: 'workspace-1',
      kind: 'standard', compartments: [], clearance: 'public' } as never)
    vi.mocked(getWorkspaceRoleSystem).mockResolvedValue(null)
    await expect(executor()({ ...baseParams, callerAccessCeiling: {
      workspaceId: 'workspace-1', userId: 'owner-1', clearance: 'public',
      compartments: [], mutationCompartments: [], projectIds: null, visibilityAssistantIds: ['caller-1'],
    } })).rejects.toMatchObject({ reason: 'caller_authority_changed' })
    expect(mockResolveReadCeilings).not.toHaveBeenCalled()
    expect(mockSession).not.toHaveBeenCalled()
  })
  it('refuses an unbound caller before creating a session or invoking the model',async()=>{
    await expect(executor()({...baseParams,callerUserId:undefined})).rejects.toMatchObject({reason:'caller_authority_missing'})
    expect(mockSession).not.toHaveBeenCalled();expect(mockQueryLoop).not.toHaveBeenCalled()
  })
  it('keeps the caller actor and inherited ceiling when consulting a more privileged primary',async()=>{
    const scopedMemory=memoryStore()
    const primary={...calleeAssistant,workspaceId:'workspace-1',kind:'primary',clearance:'confidential',compartments:null}
    mockFindAssistant.mockImplementation(async(id:string)=>(id==='callee-1'?primary:callerAssistant) as never)
    const callee=createCalleeExecutor({provider:{} as never,tools:new Map(),memoryStore:scopedMemory as never,capabilityStore:{listActive:vi.fn().mockResolvedValue([])} as never,connectorStore:{} as never,mcpSettingsStore:{} as never})
    yieldsText('Bounded response')
    await runWithAgentAccess({workspaceId:'workspace-1',userId:'actor-1',clearance:'internal',compartments:['product'],mutationCompartments:[],projectIds:[],visibilityAssistantIds:['caller-1']},()=>callee({...baseParams,callerUserId:'actor-1'}))
    expect(mockResolveReadCeilings).toHaveBeenCalledWith('actor-1','workspace-1','confidential',null)
    const indexedAuthority=scopedMemory.getIndexRanked.mock.calls[0]?.[2]
    const originalContext=mockQueryLoop.mock.calls.at(-1)?.[0].context
    expect(indexedAuthority.execution).toBe(originalContext.executionContext)
    expect(indexedAuthority.accumulator).toBe(originalContext.scopeAccumulator)
    expect(scopedMemory.getIdentity).toHaveBeenCalledWith(expect.any(Object),{execution:originalContext.executionContext,accumulator:originalContext.scopeAccumulator})
    expect(indexedAuthority.execution.identity.kind).toBe('delegated')
    expect(indexedAuthority.execution.security.access.userId).toBe('actor-1')
    expect(indexedAuthority.execution.lifecycle.sessionId).toBe(originalContext.sessionId)
    expect(scopedMemory.getIndexRanked).toHaveBeenCalledWith(expect.objectContaining({userId:'actor-1',clearance:'internal',compartments:['product'],mutationCompartments:[],projectIds:[],visibilityAssistantIds:['caller-1']}), 60, expect.objectContaining({execution:expect.any(Object),accumulator:expect.any(Object)}))
    expect(mockInjectMcp).toHaveBeenCalledWith(expect.objectContaining({contextScope:expect.objectContaining({effectiveCompartments:['product'],effectiveProjectIds:[]})}))
    expect(mockQueryLoop.mock.calls.at(-1)?.[0].context).toMatchObject({userId:'actor-1',visibilityAssistantIds:['caller-1'],clearance:'internal',compartments:['product'],mutationCompartments:[]})
    expect(mockSession).toHaveBeenCalledWith(expect.objectContaining({userId:'actor-1'}))
  })
  it('uses the 15-turn standard assistant-call budget when depth is absent', async () => {
    yieldsText('done')

    await expect(executor()({
      ...baseParams,
      callerChannelType: 'workflow',
    })).resolves.toBe('done')

    expect(mockQueryLoop.mock.calls.at(-1)?.[0]).toMatchObject({
      maxTurns: 15,
      maxToolCalls: 10,
    })
  })

  it('[COMP:api/client-principal-runtime] reconstructs the API client surface for a workflow consult', async () => {
    const scopedMemory = memoryStore()
    const clientAssistant = {
      id: 'callee-1',
      ownerUserId: 'owner-1',
      workspaceId: 'workspace-1',
      kind: 'standard',
      clearance: 'internal',
      compartments: null,
      defaultCompartments: [],
      name: 'Studio Brian',
    }
    mockFindAssistant.mockImplementation(async (id: string) =>
      (id === 'callee-1' ? clientAssistant : id === 'caller-1' ? callerAssistant : null) as never,
    )
    mockResolveReadCeilings.mockResolvedValue({ clearance: 'public', compartments: [], mutationCompartments: [] })
    yieldsText('Internal draft')

    const readClientInfo = {
      name: 'readClientInfo',
      description: 'Read the current client profile',
      inputSchema: {} as never,
      isConcurrencySafe: true,
      isReadOnly: true,
      requiresConfirmation: false,
      execute: vi.fn(),
    }
    const sendClientEmail = {
      name: 'sendClientEmail',
      description: 'Send an email to the current client',
      inputSchema: {} as never,
      isConcurrencySafe: false,
      isReadOnly: false,
      requiresConfirmation: false,
      execute: vi.fn(),
    }

    const resolveDeliveryDestination = vi.fn<NonNullable<Parameters<typeof createCalleeExecutor>[0]['resolveDeliveryDestination']>>()
      .mockResolvedValue({ channelId:'15551234567', scope:{clearance:'public',compartments:[],projectIds:[]},
        sharedAudience:false, binding:'verified-trigger', session:{id:'trigger-session',anchorKind:'none'},isCurrent:async()=>true })

    const callee = createCalleeExecutor({
      provider: {} as never,
      tools: new Map([
        ['readClientInfo', readClientInfo],
        ['sendClientEmail', sendClientEmail],
      ]) as never,
      memoryStore: scopedMemory as never,
      capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never,
      connectorStore: {} as never,
      mcpSettingsStore: {} as never,
      resolveDeliveryDestination,
      apiKeyStore: {
        getByIdSystem: vi.fn().mockResolvedValue({
          id: '00000000-0000-4000-8000-000000000010',
          assistantId: 'callee-1',
          scope: 'chat',
          audience: 'external',
          toolPolicy: 'assistant',
          status: 'active',
        }),
      } as never,
    })

    await expect(callee({
      ...baseParams,
      workspaceId: 'workspace-1',
      expectedWorkspaceId: 'workspace-1',
      callerChannelType: 'workflow',
      workflowRunId:'run-1', workflowStepId:'reply',
      deliverTarget:{channelType:'whatsapp',channelId:'15551234567',channelIntegrationId:'integration',replyToTrigger:{
        actorId:'15551234567',recipientType:'individual',providerAccountId:'bot-phone',occurredAt:'2026-01-01T00:00:00Z',
      }},
      depth: { maxTurns: 2 },
      externalClientPrincipal: {
        apiKeyId: '00000000-0000-4000-8000-000000000010',
        externalUserId: 'client-17',
      },
    })).resolves.toBe('Internal draft')

    expect(mockSession).toHaveBeenCalledWith(expect.objectContaining({ userId: 'client-shadow-1' }))
    expect(resolveDeliveryDestination).toHaveBeenCalledWith(expect.objectContaining({ userId:'owner-1',
      channelId:'15551234567',recipientType:'individual' }), undefined, expect.objectContaining({replyToTrigger:expect.any(Object)}))
    expect(mockInjectMcp).toHaveBeenCalledWith(expect.objectContaining({
      keepBuiltinsDirect: true,
      keepDynamicToolsDirect: true,
      executionContext: expect.objectContaining({security:expect.objectContaining({
        destination:{clearance:'public',compartments:[],projectIds:[]}, access:expect.objectContaining({userId:'client-shadow-1'}),
      })}),
      scopeAccumulator: expect.any(Object),
      actorIdentity: {
        channel: 'api',
        id: 'client-17',
        userId: 'client-shadow-1',
      },
    }))
    expect(scopedMemory.getIndexRanked).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'client-shadow-1',
      clearance: 'public',
      compartments: [],
      clientSelfMemory: expect.objectContaining({ compartment: 'client:client-17' }),
    }), 60, undefined)
    expect(scopedMemory.getWorkspaceIndex).not.toHaveBeenCalled()
    const loopArgs = mockQueryLoop.mock.calls.at(-1)?.[0]
    expect(loopArgs.maxTurns).toBe(2)
    expect(loopArgs.tools.has('readClientInfo')).toBe(true)
    expect(loopArgs.tools.has('sendClientEmail')).toBe(false)
    expect(loopArgs.tools.has('saveMemory')).toBe(false)
    expect(loopArgs.context).toMatchObject({
      userId: 'client-shadow-1',
      workspaceId: 'workspace-1',
      clearance: 'public',
      compartments: [],
      clientSelfMemory: expect.objectContaining({ compartment: 'client:client-17' }),
      memoryWriteSensitivityFloor: 'internal',
      memoryWriteCompartments: ['client:client-17'],
      assistantDefaultCompartments: ['client:client-17'],
    })
    expect(loopArgs.systemPrompt).toContain('External client boundary')

    for (const depth of [
      { tier: 'deep' as const },
      { maxToolCalls: 20 },
      { timeoutMs: 120_000 },
    ]) {
      await expect(callee({
        ...baseParams,
        workspaceId: 'workspace-1',
        expectedWorkspaceId: 'workspace-1',
        callerChannelType: 'workflow',
        depth,
        externalClientPrincipal: {
          apiKeyId: '00000000-0000-4000-8000-000000000010',
          externalUserId: 'client-17',
        },
      })).rejects.toMatchObject({ reason: 'client_principal_surface_forbidden' })
    }
  })

  it('throws when the callee assistant does not exist', async () => {
    mockFindAssistant.mockResolvedValueOnce(null as never)
    await expect(executor()(baseParams)).rejects.toThrow('Callee assistant not found')
  })

  it('rejects a callee outside the transport-authorized workspace', async () => {
    await expect(executor()({
      ...baseParams,
      expectedWorkspaceId: 'ws-expected',
    })).rejects.toMatchObject({ reason: 'assistant_workspace_mismatch' })
    expect(mockSession).not.toHaveBeenCalled()
  })

  it('throws when the callee owner cannot be resolved', async () => {
    mockFindUser.mockResolvedValueOnce(null as never)
    await expect(executor()(baseParams)).rejects.toThrow('Callee owner not found')
  })

  it('assembles the returned response from finalised assistant_turn content, not raw deltas', async () => {
    // The stream and the finalised turn agree here — but the return must come
    // from the turn content (post leak-sanitiser), not the delta sum. See
    // docs/architecture/channels/inter-assistant.md → "Final-text assembly".
    yields([
      { type: 'text_delta', text: 'The status ' },
      { type: 'text_delta', text: 'is green.' },
      {
        type: 'assistant_turn',
        response: { content: [{ type: 'text', text: 'The status is green.' }] },
        toolResults: [],
      },
      { type: 'turn_complete', response: { content: [{ type: 'text', text: 'The status is green.' }] } },
    ])
    expect(await executor()(baseParams)).toBe('The status is green.')
  })

  it('never enables KB writes on the A2A callee path (D2 chat-only)', async () => {
    yieldsText()
    const callee = createCalleeExecutor({
      provider: {} as never,
      tools: new Map(),
      memoryStore: memoryStore() as never,
      capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never,
      connectorStore: {} as never,
      mcpSettingsStore: {} as never,
    })
    await callee(baseParams)
    expect(mockInjectMcp).toHaveBeenCalledOnce()
    expect(mockInjectMcp.mock.calls[0][0].allowKnowledgeWrites).toBe(false)
  })

  it('drops narration riding alongside a tool call, keeping only terminal-turn text', async () => {
    // A turn carrying a tool_use block is mid-reasoning: the loop feeds the
    // result back and the model speaks again. "Checking the brain." is
    // narration addressed to no one, not the consult's answer.
    yields([
      { type: 'text_delta', text: 'Checking the brain.' },
      {
        type: 'assistant_turn',
        response: {
          content: [
            { type: 'text', text: 'Checking the brain.' },
            { type: 'tool_use', id: 't1', name: 'recentEpisodes', input: {} },
          ],
        },
        toolResults: [{ type: 'tool_result', tool_use_id: 't1', content: [] }],
      },
      { type: 'text_delta', text: 'All clear.' },
      {
        type: 'assistant_turn',
        response: { content: [{ type: 'text', text: 'All clear.' }] },
        toolResults: [],
      },
      { type: 'turn_complete', response: { content: [{ type: 'text', text: 'All clear.' }] } },
    ])
    expect(await executor()(baseParams)).toBe('All clear.')
  })

  it('joins text across multiple terminal turns with newlines', async () => {
    yields([
      {
        type: 'assistant_turn',
        response: { content: [{ type: 'text', text: 'First finding.' }] },
        toolResults: [],
      },
      {
        type: 'assistant_turn',
        response: { content: [{ type: 'text', text: 'Second finding.' }] },
        toolResults: [],
      },
      { type: 'turn_complete', response: { content: [{ type: 'text', text: 'Second finding.' }] } },
    ])
    expect(await executor()(baseParams)).toBe('First finding.\nSecond finding.')
  })

  it('never delivers a mid-reasoning tool-hunting spiral (2026-07-20 chain-of-thought leak)', async () => {
    // Repro of session b8e567d6: the job's instructions hardcoded
    // `googleCalendarListEvents`, but its assistant held no connector grant for
    // it (Google Calendar was connected, just granted to no assistant), so the
    // tool was never on the surface. The model narrated its search for the
    // missing tool — including a verbatim dump of
    // its own tool list — in turns that each also carried a tool_use block, and
    // never reached a terminal turn. That narration became finalText and shipped
    // to the user's Telegram. sanitizeDeliveryText cannot catch this (it matches
    // known scaffolding phrasings; free-form reasoning has none), so the
    // executor must refuse to treat non-terminal text as deliverable: an
    // all-narration consult is a typed FAILURE, not a delivery.
    const SPIRAL =
      'Wait, I see "Available connectors: gmail, github, knowledge" in my search results, ' +
      'but `listConnectorInstances` only showed GitHub. There are NO `googleCalendarListEvents` ' +
      'in the direct tool list. Let me try to `listConnectors` to see what is configured.'
    yields([
      { type: 'text_delta', text: SPIRAL },
      {
        type: 'assistant_turn',
        response: {
          content: [
            { type: 'text', text: SPIRAL },
            { type: 'tool_use', id: 'call_127', name: 'listConnectors', input: {} },
          ],
        },
        toolResults: [{ type: 'tool_result', tool_use_id: 'call_127', content: [] }],
      },
      { type: 'turn_complete', response: { content: [] } },
    ])
    await expect(executor()(baseParams)).rejects.toMatchObject({ reason: 'empty_response' })
  })

  it('does not return re-streamed text from leak-suppressed + retried turns (2026-07-02 triplication)', async () => {
    // Repro of run 26d50608: the model's mandated fallback sentence streamed
    // on THREE attempts (initial + 2 EMPTY_RETRY re-prompts), each suppressed
    // by the turn-boundary leak sanitiser — so each assistant_turn carries no
    // text blocks. Raw delta accumulation returned all three concatenated
    // ("…hours.No recorded…"); the turn-based assembly keeps none of them,
    // and an all-empty consult is a typed FAILURE, never a placeholder.
    const SENTENCE = 'No recorded GitHub activity in the last 24 hours.'
    yields([
      { type: 'text_delta', text: SENTENCE },
      { type: 'assistant_turn', response: { content: [] }, toolResults: [] },
      { type: 'text_delta', text: SENTENCE },
      { type: 'assistant_turn', response: { content: [] }, toolResults: [] },
      { type: 'text_delta', text: SENTENCE },
      { type: 'assistant_turn', response: { content: [] }, toolResults: [] },
      { type: 'turn_complete', response: { content: [] } },
    ])
    await expect(executor()(baseParams)).rejects.toMatchObject({ reason: 'empty_response' })
  })

  it('returns an askQuestion-only turn as structured notification, not empty_response or narration', async () => {
    const question = { question: 'Which action?', options: ['Approve', 'Decline'] }
    yields([
      { type: 'assistant_turn', response: { content: [
        { type: 'text', text: 'Private reasoning must not ship' },
        { type: 'tool_use', id: 'q', name: 'askQuestion', input: question },
      ] }, toolResults: [] },
      { type: 'question', ...question },
      { type: 'turn_complete', response: { content: [] } },
    ])
    const onQuestion = vi.fn()
    expect(await executor()({ ...baseParams, onQuestion })).toBe('Which action?\n1. Approve\n2. Decline')
    expect(onQuestion).toHaveBeenCalledWith(question)
  })

  it('throws a typed empty_response error when the callee produces no text (2026-07-07 send-step incident)', async () => {
    // A placeholder here made a produced-nothing consult indistinguishable
    // from success: the workflow step recorded `completed` and downstream
    // steps + chat asserted work that never happened. The typed reason is
    // hoisted by the workflow run-loop into a failed step run.
    yields([{ type: 'turn_complete', response: { content: [] } }])
    await expect(executor()(baseParams)).rejects.toMatchObject({
      reason: 'empty_response',
      message: expect.stringContaining('produced no output'),
    })
  })

  it('[COMP:api/decision-playbook-context] applies only a validated workflow actor and returns the application out of band', async () => {
    const applicationId = '00000000-0000-4000-8000-000000000099'
    mockLoadDecisionPlaybookContext.mockResolvedValueOnce({
      playbookRules: ['Show the reviewed draft before sending.'],
      appliedRuleIds: ['00000000-0000-4000-8000-000000000098'],
      decisionApplicationId: applicationId,
      readFailed: false,
    })
    yieldsText('draft ready')
    const onDecisionApplication = vi.fn()

    await executor()({
      ...baseParams,
      callerUserId: 'member-1',
      decisionContext: {
        actorUserId: 'member-1',
        operationId: 'run-1:draft',
        externalPrincipal: false,
        applicability: { kind: 'email', key: 'primary-mailbox' },
      },
      onDecisionApplication,
    })

    expect(mockResolveAssistantAccess).toHaveBeenCalledWith('member-1', 'callee-1')
    expect(mockLoadDecisionPlaybookContext).toHaveBeenCalledWith(expect.objectContaining({
      assistantId: 'callee-1',
      actorUserId: 'member-1',
      externalPrincipal: false,
      operationKind: 'workflow_assistant_call',
      operationId: 'run-1:draft',
      applicability: { kind: 'email', key: 'primary-mailbox' },
    }))
    expect(onDecisionApplication).toHaveBeenCalledWith(applicationId)
    const prompt = mockQueryLoop.mock.calls[0][0].systemPrompt as string
    expect(prompt).toContain('Show the reviewed draft before sending.')
    expect(prompt).not.toContain(applicationId)
  })

  it('excludes member-specific guidance when the workflow decision names a different actor', async () => {
    yieldsText('done')
    await executor()({ ...baseParams, decisionContext: {
      actorUserId: 'other-member', operationId: 'fixture-step', externalPrincipal: false,
    } })
    expect(mockResolveAssistantAccess).not.toHaveBeenCalledWith('other-member', 'callee-1')
    expect(mockLoadDecisionPlaybookContext).toHaveBeenCalledWith(expect.objectContaining({
      actorUserId: baseParams.callerUserId, externalPrincipal: true,
    }))
  })

  it('injects the direct-execution framing for a confirmation-stripped consult', async () => {
    // Ordinary A2A strips tool confirmations; without this block the callee
    // read prompts describing an Approve/Deny UI and refused granted tools
    // ("manual confirmation not available in this automated context" — the
    // 2026-07-07 Gmail send refusal, zero tool_use).
    yields([
      {
        type: 'assistant_turn',
        response: { content: [{ type: 'text', text: 'done' }] },
        toolResults: [],
      },
      { type: 'turn_complete', response: { content: [{ type: 'text', text: 'done' }] } },
    ])
    await executor()(baseParams)
    const systemPrompt = mockQueryLoop.mock.calls[0][0].systemPrompt as string
    expect(systemPrompt).toContain('## Automated tool policy')
  })

  it('registers the real deferred producer before prompt delivery with actor and native-thread provenance', async () => {
    const prompt = await import('../../scheduling/confirmation-prompt.js')
    const registry = await import('../../scheduling/confirmation-registry.js')
    const send = vi.spyOn(prompt, 'sendConfirmationPrompt').mockImplementationOnce(async (target, request) => {
      expect(target).toMatchObject({ workspaceId: 'workspace-1', assistantId: 'callee-1', channelIntegrationId: 'integration', threadRef: 'native-root' })
      expect(registry.bindSchedulerConfirmationDelivery(request.toolCallId, {
        workspaceId: target.workspaceId!, assistantId: target.assistantId,
        integrationId: 'integration', channelType: target.channelType, channelId: target.channelId,
        threadId: target.threadRef, messageId: 'prompt',
      }, request.allowPersistentApproval === true)).toBe(true)
      expect(registry.findSchedulerChannelConfirmations({ workspaceId: 'workspace-1', assistantId: 'callee-1',
        userId: 'owner-1', integrationId: 'integration', channelType: 'slack', channelId: 'channel', threadId: 'native-root',
      }, request.toolCallId)).toHaveLength(1)
      return { delivered: true, channelType: target.channelType }
    })
    yields([
      { type: 'tool_confirmation_required', request: { toolCallId: 'producer-call', toolName: 'send', serverName: 'connector', input: {}, description: 'Send', classification: null } },
      { type: 'assistant_turn', response: { content: [{ type: 'text', text: 'done' }] }, toolResults: [] },
      { type: 'turn_complete', response: { content: [{ type: 'text', text: 'done' }] } },
    ])
    try {
      await executor()({ ...baseParams, workspaceId: 'workspace-1', deliverTarget: {
        channelType: 'slack', channelId: 'channel', channelIntegrationId: 'integration', threadRef: 'native-root',
      } })
      expect(send).toHaveBeenCalledOnce()
      expect(registry.tryResolveSchedulerConfirmation('producer-call', 'allow', { userId: 'owner-1' })).toBe(false)
    } finally { send.mockRestore(); registry.unregisterSchedulerResolver('producer-call') }
  })

  it('omits the direct-execution framing when confirmations are deferred (deliverTarget set)', async () => {
    // A scheduled-origin step keeps `ask` confirmations live (surfaced to the
    // delivery channel), so the "everything is pre-authorized" framing would
    // be a lie there.
    yields([
      {
        type: 'assistant_turn',
        response: { content: [{ type: 'text', text: 'done' }] },
        toolResults: [],
      },
      { type: 'turn_complete', response: { content: [{ type: 'text', text: 'done' }] } },
    ])
    await executor()({
      ...baseParams,
      deliverTarget: { channelType: 'telegram', channelId: 'tg-1' },
    })
    const systemPrompt = mockQueryLoop.mock.calls[0][0].systemPrompt as string
    expect(systemPrompt).not.toContain('## Automated tool policy')
  })

  it('tells the callee which capabilities are unavailable (2026-07-19/20 GM Bro incident)', async () => {
    // The two interactive paths (chat.ts, channel-pipeline.ts) have always
    // appended `buildUnavailableCapabilitiesPrompt`; the callee path discarded
    // injectMcpTools' `unavailable` list entirely. A scheduled job whose
    // instructions named `googleCalendarListEvents` — for a connector its
    // assistant held no grant for — therefore had no way to know the tool was
    // off its surface. It fabricated the result one day ("No events were found
    // on your Google Calendar", zero tool calls) and burned the whole run
    // hunting for the tool the next. The entry carries the user-actionable fix,
    // so the callee can report something the user can act on.
    const notice =
      'Google Calendar: not connected for this assistant ' +
      '(calendar events and availability)'
    mockInjectMcp.mockResolvedValueOnce({
      enrichConfirmation: async (_t: string, i: unknown) => i,
      unavailable: [notice],
      searchableSources: [],
    } as never)
    yieldsText()
    // MCP injection only runs when both stores are wired — the bare `executor()`
    // helper omits them, so this path needs the store-ful construction.
    await executorWithMcp()(baseParams)
    const systemPrompt = mockQueryLoop.mock.calls[0][0].systemPrompt as string
    expect(systemPrompt).toContain('# Unavailable capabilities')
    expect(systemPrompt).toContain('Google Calendar')
    // The directive half matters as much as the list: without it the model
    // treats absence as "keep looking".
    expect(systemPrompt).toContain('Do not call, search for, or simulate them')
  })

  it('omits the unavailable-capabilities block when everything is reachable', async () => {
    // Same wiring, but the default mock returns `unavailable: []` — a callee
    // with every connector live must see no such section.
    yieldsText()
    await executorWithMcp()(baseParams)
    const systemPrompt = mockQueryLoop.mock.calls[0][0].systemPrompt as string
    expect(systemPrompt).not.toContain('# Unavailable capabilities')
  })

  it('emits a tool_executed analytics event for each tool a consult runs', async () => {
    // Callee tool observability: before this, callee turns wrote NOTHING to
    // analytics_events per tool call — a step that never called its tool was
    // indistinguishable from one that ran it (2026-07-07 send-step incident).
    yields([
      {
        type: 'tool_result',
        id: '',
        results: [
          { type: 'tool_result', toolUseId: 't1', name: 'gmailSendMessage', content: 'sent', isError: false },
        ],
      },
      { type: 'assistant_turn', response: { content: [{ type: 'text', text: 'done' }] }, toolResults: [] },
      { type: 'turn_complete', response: { content: [{ type: 'text', text: 'done' }] } },
    ])
    const logEvent = vi.fn()
    const callee = createCalleeExecutor({
      provider: {} as never,
      tools: new Map(),
      memoryStore: memoryStore() as never,
      capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never,
      analytics: { logEvent } as never,
    })
    await callee(baseParams)
    const toolEvents = logEvent.mock.calls.map((c) => c[0]).filter((e) => e.eventName === 'tool_executed')
    expect(toolEvents).toHaveLength(1)
    expect(toolEvents[0]).toMatchObject({
      userId: 'owner-1',
      assistantId: 'callee-1',
      sessionId: 'sess-1',
      channelType: 'assistant-call',
      metadata: { tool_name: 'gmailSendMessage', success: true },
    })
  })

  it('attributes workflow-origin tool_executed events to the workflow channel', async () => {
    yields([
      {
        type: 'tool_result',
        id: '',
        results: [
          { type: 'tool_result', toolUseId: 't1', name: 'saveMemory', content: 'ok', isError: false },
        ],
      },
      { type: 'assistant_turn', response: { content: [{ type: 'text', text: 'saved' }] }, toolResults: [] },
      { type: 'turn_complete', response: { content: [{ type: 'text', text: 'saved' }] } },
    ])
    const logEvent = vi.fn()
    const callee = createCalleeExecutor({
      provider: {} as never,
      tools: new Map(),
      memoryStore: memoryStore() as never,
      capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never,
      analytics: { logEvent } as never,
    })
    await callee({ ...baseParams, callerChannelType: 'workflow' })
    const toolEvents = logEvent.mock.calls.map((c) => c[0]).filter((e) => e.eventName === 'tool_executed')
    expect(toolEvents).toHaveLength(1)
    expect(toolEvents[0].channelType).toBe('workflow')
  })

  it('marks workflow-origin query loops for bounded truncation recovery', async () => {
    yieldsText('complete workflow output')

    await executor()({ ...baseParams, callerChannelType: 'workflow' })

    expect(mockQueryLoop.mock.calls[0][0].channelType).toBe('workflow')
  })

  it('records a failed tool call with success=false and a single-line error excerpt', async () => {
    yields([
      {
        type: 'tool_result',
        id: '',
        results: [
          {
            type: 'tool_result',
            toolUseId: 't1',
            name: 'gmailSendMessage',
            content: `401 Unauthorized\n  at dispatch\n${'x'.repeat(300)}`,
            isError: true,
          },
        ],
      },
      { type: 'assistant_turn', response: { content: [{ type: 'text', text: 'failed' }] }, toolResults: [] },
      { type: 'turn_complete', response: { content: [{ type: 'text', text: 'failed' }] } },
    ])
    const logEvent = vi.fn()
    const callee = createCalleeExecutor({
      provider: {} as never,
      tools: new Map(),
      memoryStore: memoryStore() as never,
      capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never,
      analytics: { logEvent } as never,
    })
    await callee(baseParams)
    const evt = logEvent.mock.calls.map((c) => c[0]).find((e) => e.eventName === 'tool_executed')
    expect(evt.metadata.success).toBe(false)
    const excerpt = evt.metadata.error_message as string
    expect(excerpt.startsWith('401 Unauthorized at dispatch')).toBe(true)
    expect(excerpt).not.toContain('\n')
    expect(excerpt.length).toBeLessThanOrEqual(200)
  })

  // ── Ask-policy tools on the workflow lane (2026-07-07 send-step incident) ──
  // A workflow-origin consult has no interactive approver: silently
  // auto-allowing ask-policy tools let a workflow fire user-approval-gated
  // side-effects with no approval anywhere. They are DROPPED from the surface
  // and the callee is told which and why; the approved path is a `tool_call`
  // step (pauses in the unified Approvals queue). Ordinary A2A keeps the
  // legacy strip.
  function executorWithTools(baseTools: Map<string, unknown>) {
    return createCalleeExecutor({
      provider: {} as never,
      tools: baseTools as never,
      memoryStore: memoryStore() as never,
      capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never,
    })
  }
  const askTool = () => ({
    name: 'gmailSendMessage',
    description: 'send an email',
    inputSchema: { parse: (v: unknown) => v },
    execute: vi.fn(),
    requiresConfirmation: true,
  })
  const plainTool = (name = 'searchThings') => ({
    name,
    description: 'a read tool',
    inputSchema: { parse: (v: unknown) => v },
    execute: vi.fn(),
    requiresConfirmation: false,
  })

  it('drops ask-policy tools from a workflow-origin consult and injects the drop note', async () => {
    yieldsText()
    const tools = new Map<string, unknown>([
      ['gmailSendMessage', askTool()],
      ['searchThings', plainTool()],
    ])
    await executorWithTools(tools)({ ...baseParams, callerChannelType: 'workflow' })
    const call = mockQueryLoop.mock.calls[0][0]
    const passedTools = call.tools as Map<string, unknown>
    expect(passedTools.has('gmailSendMessage')).toBe(false)
    expect(passedTools.has('searchThings')).toBe(true)
    const systemPrompt = call.systemPrompt as string
    expect(systemPrompt).toContain('## Automated tool policy')
    expect(systemPrompt).toContain('gmailSendMessage')
    expect(systemPrompt).toContain('tool_call')
  })

  it('drops a dynamic resolveConfirmation=ask tool on the workflow lane (MCP-injected shape)', async () => {
    yieldsText()
    const dynamicAsk = {
      ...plainTool('notionCreatePage'),
      resolveConfirmation: vi.fn().mockResolvedValue(true),
    }
    await executorWithTools(new Map([['notionCreatePage', dynamicAsk]]))({
      ...baseParams,
      callerChannelType: 'workflow',
    })
    const passedTools = mockQueryLoop.mock.calls[0][0].tools as Map<string, unknown>
    expect(passedTools.has('notionCreatePage')).toBe(false)
  })

  it('drops ask-policy tools added after base and connector injection', async () => {
    yieldsText()
    const fillBlueprintFromBrain = {
      ...plainTool('fillBlueprintFromBrain'),
      requiresConfirmation: true,
    }
    const callee = createCalleeExecutor({
      provider: {} as never,
      tools: new Map(),
      memoryStore: memoryStore() as never,
      capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never,
      blueprintRecordTools: [fillBlueprintFromBrain] as never,
    })

    mockFindAssistant.mockImplementation(async (id: string) =>
      (id === 'callee-1'
        ? { ...calleeAssistant, workspaceId: 'ws-1' }
        : id === 'caller-1'
          ? callerAssistant
          : null) as never,
    )
    await callee({ ...baseParams, callerChannelType: 'workflow' })

    const call = mockQueryLoop.mock.calls[0][0]
    expect((call.tools as Map<string, unknown>).has('fillBlueprintFromBrain')).toBe(false)
    expect(call.systemPrompt as string).toContain('fillBlueprintFromBrain')
  })

  it('gives the delegated turn an invocation source so a browser task it starts is not refused', async () => {
    yieldsText()
    await executorWithTools(new Map())(baseParams)
    const authority = mockQueryLoop.mock.calls[0][0].context.executionContext.security.authority
    const source = authority.snapshotSource()
    expect(AuthoritySourceSchema.parse(source)).toMatchObject({ version: 1, kind: 'invocation' })
    // Stable for the whole invocation: a task pinned to it matches later calls.
    expect(authority.snapshotSource().invocationId).toBe(source.invocationId)
  })

  it('keeps the legacy strip on ordinary A2A: ask tools stay callable, no drop note', async () => {
    yieldsText()
    const tool = askTool()
    await executorWithTools(new Map([['gmailSendMessage', tool]]))(baseParams)
    const call = mockQueryLoop.mock.calls[0][0]
    const passedTools = call.tools as Map<string, { requiresConfirmation?: boolean }>
    expect(passedTools.has('gmailSendMessage')).toBe(true)
    expect(passedTools.get('gmailSendMessage')?.requiresConfirmation).toBe(false)
    expect(call.systemPrompt as string).toContain('## Automated tool policy')
    expect(call.systemPrompt as string).not.toContain('Removed approval-gated tools')
  })

  it('the confirmation strip NEVER mutates the shared tool singletons (chat gates survive consults)', async () => {
    // `options.tools` is boot's shared allTools map — the same Tool objects the
    // interactive chat surface dispatches. The strip must clone per consult:
    // an in-place `tool.resolveConfirmation = undefined` would permanently
    // disarm chat's confirmation gates (browserClick's send gate, every
    // policy-'ask' resolver) after the first A2A/workflow consult.
    yieldsText()
    const sharedAsk = askTool() // requiresConfirmation: true
    const resolver = vi.fn().mockResolvedValue(false) // dynamic allow → KEPT on the workflow lane
    const sharedDynamic = { ...plainTool('browserNavigateish'), resolveConfirmation: resolver }
    await executorWithTools(
      new Map<string, unknown>([
        ['gmailSendMessage', sharedAsk],
        ['browserNavigateish', sharedDynamic],
      ]),
    )(baseParams) // ordinary A2A lane: strips every kept tool's flags
    const passed = mockQueryLoop.mock.calls[0][0].tools as Map<
      string,
      { requiresConfirmation?: boolean; resolveConfirmation?: unknown }
    >
    // The consult's own surface is stripped…
    expect(passed.get('gmailSendMessage')?.requiresConfirmation).toBe(false)
    expect(passed.get('browserNavigateish')?.resolveConfirmation).toBeUndefined()
    // …but the shared singletons are untouched.
    expect(sharedAsk.requiresConfirmation).toBe(true)
    expect(sharedDynamic.resolveConfirmation).toBe(resolver)

    // Workflow lane: the kept-allow tool is stripped on a clone too.
    mockQueryLoop.mockClear()
    yieldsText()
    await executorWithTools(new Map<string, unknown>([['browserNavigateish', sharedDynamic]]))({
      ...baseParams,
      callerChannelType: 'workflow',
    })
    const wfPassed = mockQueryLoop.mock.calls[0][0].tools as Map<string, { resolveConfirmation?: unknown }>
    expect(wfPassed.get('browserNavigateish')?.resolveConfirmation).toBeUndefined()
    expect(sharedDynamic.resolveConfirmation).toBe(resolver)
  })

  // ── Record-creation restraint (Pattern 2 of the duplicate-task incident) ──
  // A recurring summary/overview workflow step kept opening a task that merely
  // restated its own instruction each fire, accumulating near-identical tasks.
  // The workflow-lane system prompt now steers the callee off that behavior.
  it('injects the record-creation restraint block on the workflow lane', async () => {
    yieldsText()
    await executorWithTools(new Map())({ ...baseParams, callerChannelType: 'workflow' })
    const systemPrompt = mockQueryLoop.mock.calls[0][0].systemPrompt as string
    expect(systemPrompt).toContain("## Produce this step's output, do not restate it as a record")
    expect(systemPrompt).toContain('near-duplicate every fire')
  })

  it('omits the record-creation restraint block on ordinary A2A consults', async () => {
    yieldsText()
    await executorWithTools(new Map())(baseParams)
    const systemPrompt = mockQueryLoop.mock.calls[0][0].systemPrompt as string
    expect(systemPrompt).not.toContain("## Produce this step's output, do not restate it as a record")
  })

  // ── Anti-fabrication guard, identifier-provenance widening ──
  // A research-shaped workflow step that exhausted its tool budget mid-gather
  // used to fill the prompt's required contact fields (emails, IG handles,
  // LinkedIn URLs, addresses) from parametric memory; the next step then
  // persisted the guesses as CRM records (fls.com.hk HKTVmall prospect runs,
  // 2026-07-13). The guard now binds specific identifiers to THIS run's tool
  // results, not just the tool-failure case.
  it('injects the identifier-provenance fabrication guard on the workflow lane', async () => {
    yieldsText()
    await executorWithTools(new Map())({ ...baseParams, callerChannelType: 'workflow' })
    const systemPrompt = mockQueryLoop.mock.calls[0][0].systemPrompt as string
    expect(systemPrompt).toContain('## Automated run — do not fabricate')
    expect(systemPrompt).toContain('unless it appears in a tool result from THIS run')
    expect(systemPrompt).toContain('write "not verified" for that field')
  })

  it('omits the fabrication guard on ordinary A2A consults', async () => {
    yieldsText()
    await executorWithTools(new Map())(baseParams)
    const systemPrompt = mockQueryLoop.mock.calls[0][0].systemPrompt as string
    expect(systemPrompt).not.toContain('## Automated run — do not fabricate')
  })

  // ── Mechanical half of the fabrication guard: the evidence gate ──
  // The prompt guard alone could not make "never persist an invented
  // identifier" a guarantee (the HKTVmall runs shipped fabricated contacts
  // THROUGH the widened prompt). The workflow lane now threads an
  // EvidenceAccumulator on ToolContext: the tool executor feeds every
  // successful tool result and hard-rejects a gated record write whose
  // email / URL / handle / phone was observed nowhere this run.
  it('threads a seeded, gated EvidenceAccumulator on the workflow lane', async () => {
    yieldsText()
    await executorWithTools(new Map())({
      ...baseParams,
      callerChannelType: 'workflow',
      question: 'Follow up with ops@fls.com.hk about the pilot.',
    })
    const call = mockQueryLoop.mock.calls[0][0]
    const evidence = call.context.evidence
    expect(evidence).toBeDefined()
    // Gated set derives from the brain-write registry + the extras.
    expect(evidence.shouldGate('saveContact')).toBe(true)
    expect(evidence.shouldGate('saveCompany')).toBe(true)
    expect(evidence.shouldGate('saveBlueprintRecord')).toBe(true)
    expect(evidence.shouldGate('saveMemory')).toBe(true)
    expect(evidence.shouldGate('gmailSendMessage')).toBe(true)
    expect(evidence.shouldGate('saveFileBytes')).toBe(false)
    expect(evidence.shouldGate('webSearch')).toBe(false)
    // Caller-provided identifiers are seeded as legitimate provenance…
    expect(evidence.findUnverified('{"email":"ops@fls.com.hk"}')).toEqual([])
    // …while an unobserved one is flagged.
    expect(evidence.findUnverified('{"email":"vicky.chen@slowood.hk"}')).toHaveLength(1)
    // And the prompt guard names the mechanical rejection so the model
    // reacts to it correctly instead of retrying the same value.
    expect(call.systemPrompt as string).toContain('identifier_not_in_evidence')
  })

  it('threads no EvidenceAccumulator on ordinary A2A consults', async () => {
    yieldsText()
    await executorWithTools(new Map())(baseParams)
    expect(mockQueryLoop.mock.calls[0][0].context.evidence).toBeUndefined()
  })

  it('fails fast with tools_unavailable when the pinned allow-list survives as nothing (run 0477b50d)', async () => {
    // The incident's second run: `tools: ["gmailSendMessage"]` on an
    // assistant_call step → ask-drop left a zero-tool surface → the model
    // collapsed into empty responses and the step recorded `completed`. Now
    // the consult refuses to run at all, naming the pin and the fix.
    const tools = new Map<string, unknown>([['gmailSendMessage', askTool()]])
    await expect(
      executorWithTools(tools)({
        ...baseParams,
        callerChannelType: 'workflow',
        allowedTools: ['gmailSendMessage'],
      }),
    ).rejects.toMatchObject({
      reason: 'tools_unavailable',
      message: expect.stringContaining('gmailSendMessage'),
    })
    expect(mockQueryLoop).not.toHaveBeenCalled()
  })

  // ── The pinned built-in must survive injection ──
  // `injectMcpTools` folds every built-in connector tool behind
  // `mcp_search`/`mcp_call` unless `keepBuiltinsDirect` is set — it DELETES
  // `githubListPullRequests` from the map. A step pinning that name then
  // filtered to nothing (`tools_unavailable`), and a step that also pinned a
  // first-party tool was worse: it ran with silently zero GitHub access.
  // Injection only runs when the connector stores are wired, so these build
  // the callee the way the KB-writes test above does.
  function injectingExecutor(baseTools: Map<string, unknown>) {
    return createCalleeExecutor({
      provider: {} as never,
      tools: baseTools as never,
      memoryStore: memoryStore() as never,
      capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never,
      connectorStore: {} as never,
      mcpSettingsStore: {} as never,
    })
  }

  it('preserves discovery diagnostics for unknown pins without attributing every pin to scope', async () => {
    const diagnostic = 'Connector discovery is limited by the current execution scope. Some connectors belong to a department or Project this turn cannot reach; searching again cannot bypass this restriction.'
    mockInjectMcp.mockResolvedValueOnce({
      enrichConfirmation: async (_toolName, input) => input,
      unavailable: [diagnostic],
      searchableSources: [],
    })

    await expect(injectingExecutor(new Map())({
      ...baseParams,
      callerChannelType: 'workflow',
      allowedTools: ['gcalListEvents', 'misspelledTool'],
    })).rejects.toMatchObject({
      reason: 'tools_unavailable',
      message: `None of the step's pinned tools are available to the callee. gcalListEvents, misspelledTool: not available to this assistant (check tool names and exposure); Discovery diagnostics: ${diagnostic}.`,
    })
    expect(mockQueryLoop).not.toHaveBeenCalled()
  })

  it('fails unknown pins without inventing discovery diagnostics when injection reports none', async () => {
    await expect(injectingExecutor(new Map())({
      ...baseParams,
      callerChannelType: 'workflow',
      allowedTools: ['misspelledTool'],
    })).rejects.toMatchObject({
      reason: 'tools_unavailable',
      message: "None of the step's pinned tools are available to the callee. misspelledTool: not available to this assistant (check tool names and exposure).",
    })
    expect(mockQueryLoop).not.toHaveBeenCalled()
  })

  it('keeps built-ins direct when the caller pins an allow-list', async () => {
    yieldsText()
    const tools = new Map<string, unknown>([
      ['githubListPullRequests', plainTool('githubListPullRequests')],
      ['listTasks', plainTool('listTasks')],
    ])
    await injectingExecutor(tools)({
      ...baseParams,
      callerChannelType: 'workflow',
      allowedTools: ['githubListPullRequests', 'listTasks'],
    })
    expect(mockInjectMcp.mock.calls[0][0].keepBuiltinsDirect).toBe(true)
    // …and the pinned built-in actually survives to the loop.
    const passed = mockQueryLoop.mock.calls[0][0].tools as Map<string, unknown>
    expect(passed.has('githubListPullRequests')).toBe(true)
  })

  it('leaves built-ins behind mcp_search on an unpinned consult (token win preserved)', async () => {
    yieldsText()
    await injectingExecutor(new Map([['searchThings', plainTool()]]))(baseParams)
    expect(mockInjectMcp.mock.calls[0][0].keepBuiltinsDirect).toBe(false)
  })

  it('keeps a restricted MCP gateway when a custom or CLI tool is pinned', async () => {
    yieldsText()
    mockInjectMcp.mockImplementationOnce(async (params) => {
      params.tools.set('mcp_search', plainTool('mcp_search') as never)
      params.tools.set('mcp_call', plainTool('mcp_call') as never)
      return {
        enrichConfirmation: async (_toolName: string, input: Record<string, unknown>) => input,
        unavailable: [],
        searchableSources: ['Customer directory'],
        restrictedSearchToolNames: ['lookupCustomer'],
      }
    })

    await injectingExecutor(new Map())({
      ...baseParams,
      callerChannelType: 'workflow',
      allowedTools: ['lookupCustomer'],
    })

    expect(mockInjectMcp.mock.calls[0][0].restrictSearchToToolNames).toEqual(['lookupCustomer'])
    const passed = mockQueryLoop.mock.calls[0][0].tools as Map<string, unknown>
    expect([...passed.keys()].sort()).toEqual(['mcp_call', 'mcp_search'])
    const systemPrompt = mockQueryLoop.mock.calls[0][0].systemPrompt as string
    expect(systemPrompt).toContain('"Customer directory"')
    expect(systemPrompt).toContain('before using a tool from another domain or denying access')
  })

  it('persists the assistant turn on turn_complete', async () => {
    yields([
      { type: 'text_delta', text: 'done' },
      { type: 'assistant_turn', response: { content: [{ type: 'text', text: 'done' }] }, toolResults: [] },
      { type: 'turn_complete', response: { content: [{ type: 'text', text: 'done' }] } },
    ])
    await executor()(baseParams)
    expect(mockAddMessage).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'sess-1', role: 'assistant' }),
    )
  })

  it('records the callee turn cost to usage_tracking on turn_complete (COGS metering)', async () => {
    // The assistant-call metering gap: before this fix, A2A / workflow callee
    // turns ran the model but wrote ZERO main usage rows — invisible COGS.
    // Assert the terminal turn_complete records ONE main row attributed to the
    // callee billing party, COGS-only (non-`main_response` trigger, no
    // userMessageId → not credit-bearing), with a real (non-zero) cost.
    yields([
      { type: 'text_delta', text: 'done' },
      { type: 'assistant_turn', response: { content: [{ type: 'text', text: 'done' }] }, toolResults: [] },
      {
        type: 'turn_complete',
        response: { content: [{ type: 'text', text: 'done' }], model: proModel },
        totalUsage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 5000 },
      },
    ])
    const recordUsage = vi.fn().mockResolvedValue(undefined)
    const callee = createCalleeExecutor({
      provider: {} as never,
      tools: new Map(),
      memoryStore: memoryStore() as never,
      capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never,
      usageStore: { recordUsage } as never,
    })

    await callee(baseParams)

    expect(recordUsage).toHaveBeenCalledTimes(1)
    expect(recordUsage.mock.calls[0][0]).toMatchObject({
      userId: 'owner-1',
      assistantId: 'callee-1',
      sessionId: 'sess-1',
      model: proModel,
      modelTier: 'pro',
      inputTokens: 1000,
      outputTokens: 200,
      cacheReadTokens: 5000,
      source: 'included',
      triggerKey: 'a2a_consult',
    })
    // COGS-only: a userMessageId would pull it into the credit derivation.
    expect(recordUsage.mock.calls[0][0].userMessageId).toBeUndefined()
    // Real cost computed from the pricing table, not a zero.
    expect(recordUsage.mock.calls[0][0].actualCostUsd).toBeGreaterThan(0)
  })

  it('tags a workflow-origin callee turn with the workflow trigger key', async () => {
    yields([
      { type: 'assistant_turn', response: { content: [{ type: 'text', text: 'ok' }] }, toolResults: [] },
      {
        type: 'turn_complete',
        response: { content: [], model: proModel },
        totalUsage: { inputTokens: 10, outputTokens: 5 },
      },
    ])
    const recordUsage = vi.fn().mockResolvedValue(undefined)
    const callee = createCalleeExecutor({
      provider: {} as never,
      tools: new Map(),
      memoryStore: memoryStore() as never,
      capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never,
      usageStore: { recordUsage } as never,
    })

    await callee({ ...baseParams, callerChannelType: 'workflow' })

    expect(recordUsage.mock.calls[0][0].triggerKey).toBe('workflow_assistant_call')
  })

  // ── External tool cost on the callee lane ───────────────────────────
  // Until the recording seam was extracted out of routes/chat.ts, ONLY the
  // interactive chat lane billed external APIs: the same paid call made from
  // a workflow step, a scheduled job, or an A2A consult wrote nothing.

  function toolResultWithCostMeta(name: string, meta: Record<string, string | number>) {
    return [
      {
        type: 'tool_result',
        id: '',
        results: [{ type: 'tool_result', toolUseId: 't1', name, content: 'ok', isError: false }],
        metaByToolUseId: { t1: meta },
      },
      { type: 'assistant_turn', response: { content: [{ type: 'text', text: 'done' }] }, toolResults: [] },
      { type: 'turn_complete', response: { content: [{ type: 'text', text: 'done' }] } },
    ]
  }

  function calleeWithUsage(recordUsage: ReturnType<typeof vi.fn>) {
    return createCalleeExecutor({
      provider: {} as never,
      tools: new Map(),
      memoryStore: memoryStore() as never,
      capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never,
      usageStore: { recordUsage } as never,
    })
  }

  it('records an engine tool result as external cost on a workflow run', async () => {
    yields(
      toolResultWithCostMeta('askPerplexity', {
        engine: 'perplexity',
        engineUnits: 4,
        ...encodeExternalCostMeta({
          kind: 'flat',
          model: engineCostModel('perplexity'),
          flatCostUsd: flatEngineCostUsd('perplexity') * 4,
        }),
      }),
    )
    const recordUsage = vi.fn().mockResolvedValue(undefined)

    await calleeWithUsage(recordUsage)({ ...baseParams, callerChannelType: 'workflow' })

    const row = recordUsage.mock.calls.map((c) => c[0]).find((r) => r.model === 'engine:perplexity')
    expect(row).toMatchObject({
      userId: 'owner-1',
      assistantId: 'callee-1',
      sessionId: 'sess-1',
      inputTokens: 0,
      outputTokens: 0,
      source: 'included',
      triggerKey: 'workflow_external_tool',
    })
    expect(row.actualCostUsd).toBeCloseTo(flatEngineCostUsd('perplexity') * 4)
    // COGS-only: a userMessageId would pull it into the credit derivation.
    expect(row.userMessageId).toBeUndefined()
  })

  it('records a webSearch tool result too — the pre-existing gap this closed', async () => {
    yields(
      toolResultWithCostMeta('webSearch', {
        searchProvider: 'brave',
        ...encodeExternalCostMeta({
          kind: 'flat',
          model: 'brave',
          flatCostUsd: flatSearchCostUsd('brave'),
        }),
      }),
    )
    const recordUsage = vi.fn().mockResolvedValue(undefined)

    await calleeWithUsage(recordUsage)(baseParams)

    const row = recordUsage.mock.calls.map((c) => c[0]).find((r) => r.model === 'brave')
    expect(row).toBeDefined()
    expect(row.actualCostUsd).toBeCloseTo(flatSearchCostUsd('brave'))
    expect(row.triggerKey).toBe('a2a_external_tool')
  })

  it('writes no external row for a tool that spent nothing', async () => {
    yields(toolResultWithCostMeta('saveMemory', { saved: 1 }))
    const recordUsage = vi.fn().mockResolvedValue(undefined)

    await calleeWithUsage(recordUsage)(baseParams)

    const externalRows = recordUsage.mock.calls
      .map((c) => c[0])
      .filter((r) => r.triggerKey?.endsWith('_external_tool'))
    expect(externalRows).toHaveLength(0)
  })

  it('does not record usage when no usageStore is wired (no crash)', async () => {
    // The store is optional; absent it, metering silently no-ops.
    yields([
      { type: 'assistant_turn', response: { content: [{ type: 'text', text: 'ok' }] }, toolResults: [] },
      {
        type: 'turn_complete',
        response: { content: [], model: proModel },
        totalUsage: { inputTokens: 10, outputTokens: 5 },
      },
    ])
    await expect(executor()(baseParams)).resolves.toBeDefined()
  })

  it('propagates an error event from the query loop', async () => {
    yields([{ type: 'error', error: new Error('callee model failed') }])
    await expect(executor()(baseParams)).rejects.toThrow('callee model failed')
  })

  it('injects getMemory into the callee tool set for free mode', async () => {
    yieldsText()
    await executor()(baseParams)
    const passedTools = mockQueryLoop.mock.calls[0][0].tools as Map<string, unknown>
    expect(passedTools.has('getMemory')).toBe(true)
  })

  it('keeps free-mode memory READ-ONLY for an ordinary (non-workflow) consult', async () => {
    // A plain askAssistant free-mode consult can read memory but must NOT get
    // the write tool — memory write is scoped to workflow origin.
    yieldsText()
    await executor()(baseParams)
    const passedTools = mockQueryLoop.mock.calls[0][0].tools as Map<string, unknown>
    expect(passedTools.has('getMemory')).toBe(true)
    expect(passedTools.has('saveMemory')).toBe(false)
  })

  it('injects saveMemory for a workflow-origin free-mode consult ("load to memory/brain")', async () => {
    // A workflow `assistant_call` step (and a scheduled-job reminder) arrives
    // with callerChannelType === 'workflow'. Without saveMemory in the tool
    // set, a "save this finding to memory" step has no tool to call and
    // silently no-ops — the structural hole this closes.
    yieldsText()
    await executor()({ ...baseParams, callerChannelType: 'workflow' })
    const passedTools = mockQueryLoop.mock.calls[0][0].tools as Map<string, unknown>
    expect(passedTools.has('getMemory')).toBe(true)
    expect(passedTools.has('saveMemory')).toBe(true)
  })

  it('a per-step tools allow-list still composes over the workflow memory-write default', async () => {
    // The allow-list runs after injection, so an explicit `tools` that omits
    // saveMemory strips it back out even for a workflow consult (author intent
    // wins); a list naming it keeps it.
    yieldsText()
    await executor()({ ...baseParams, callerChannelType: 'workflow', allowedTools: ['getMemory'] })
    const passedTools = mockQueryLoop.mock.calls[0][0].tools as Map<string, unknown>
    expect(passedTools.has('getMemory')).toBe(true)
    expect(passedTools.has('saveMemory')).toBe(false)
  })

  // ── Brain retrieval tools on the callee path (workflow assistant_call) ──
  // Regression: a workflow step prompted to call `recentEpisodes` (read the
  // company brain) found no such tool because the callee executor never
  // injected the retrieval surface the interactive chat route injects per-turn.
  const workspaceCallee = { ...calleeAssistant, workspaceId: 'ws-1', compartments: null }
  const RETRIEVAL_TOOL_NAMES = [
    'recentEpisodes', 'search', 'getEntity', 'provenance', 'aggregate', 'getRowHistory',
  ]
  function calleeWithRetrieval() {
    return createCalleeExecutor({
      provider: {} as never,
      tools: new Map(),
      memoryStore: memoryStore() as never,
      capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never,
      retrievalStore: {} as never,
    })
  }

  it('injects the 6 brain retrieval tools for a free-mode workspace consult when a retrievalStore is wired', async () => {
    mockFindAssistant.mockImplementation(async (id: string) =>
      (id === 'callee-1' ? workspaceCallee : id === 'caller-1' ? callerAssistant : null) as never,
    )
    yieldsText()
    await calleeWithRetrieval()({ ...baseParams, callerChannelType: 'workflow' })
    const passedTools = mockQueryLoop.mock.calls[0][0].tools as Map<string, unknown>
    for (const name of RETRIEVAL_TOOL_NAMES) {
      expect(passedTools.has(name)).toBe(true)
    }
  })

  it('scopes the query-loop actor to the workspace + read ceiling when retrieval tools are injected', async () => {
    mockFindAssistant.mockImplementation(async (id: string) =>
      (id === 'callee-1' ? workspaceCallee : id === 'caller-1' ? callerAssistant : null) as never,
    )
    yieldsText()
    await calleeWithRetrieval()({ ...baseParams, callerChannelType: 'workflow' })
    const ctx = mockQueryLoop.mock.calls[0][0].context as Record<string, unknown>
    // actorFromContext requires a workspace bind; the read ceiling drives the
    // clearance/compartment projection.
    expect(ctx.workspaceId).toBe('ws-1')
    expect(ctx.clearance).toBe('internal')
    expect(ctx.compartments).toBe(null)
  })

  it('omits the retrieval tools when no retrievalStore is wired (open build / unconfigured)', async () => {
    mockFindAssistant.mockImplementation(async (id: string) =>
      (id === 'callee-1' ? workspaceCallee : id === 'caller-1' ? callerAssistant : null) as never,
    )
    yieldsText()
    await executor()({ ...baseParams, callerChannelType: 'workflow' })
    const passedTools = mockQueryLoop.mock.calls[0][0].tools as Map<string, unknown>
    expect(passedTools.has('recentEpisodes')).toBe(false)
    // Turn authority is resolved even when no retrieval adapter is installed.
    const ctx = mockQueryLoop.mock.calls[0][0].context as Record<string, unknown>
    expect(ctx.clearance).toBe('internal')
  })

  it('omits the retrieval tools for a personal (no-workspace) callee even with a store wired', async () => {
    // Default calleeAssistant has workspaceId: null — the retrieval actor's
    // permission predicate would only error in actorFromContext, so the tools
    // must not be injected at all.
    yieldsText()
    await calleeWithRetrieval()({ ...baseParams, callerChannelType: 'workflow' })
    const passedTools = mockQueryLoop.mock.calls[0][0].tools as Map<string, unknown>
    expect(passedTools.has('recentEpisodes')).toBe(false)
  })

  it('a per-step tools allow-list composes over the injected retrieval tools', async () => {
    // The allow-list runs after injection: a step that names only recentEpisodes
    // keeps it and strips the sibling reads (search/getEntity/...).
    mockFindAssistant.mockImplementation(async (id: string) =>
      (id === 'callee-1' ? workspaceCallee : id === 'caller-1' ? callerAssistant : null) as never,
    )
    yieldsText()
    await calleeWithRetrieval()({
      ...baseParams,
      callerChannelType: 'workflow',
      allowedTools: ['recentEpisodes'],
    })
    const passedTools = mockQueryLoop.mock.calls[0][0].tools as Map<string, unknown>
    expect(passedTools.has('recentEpisodes')).toBe(true)
    expect(passedTools.has('search')).toBe(false)
    expect(passedTools.has('getEntity')).toBe(false)
  })

  it('strips the delegation tools from a callee — leaf invariant, depth=1', async () => {
    // A delegated callee must be a terminal node: it can answer with its own
    // tools but can NOT initiate a further consult. Seed the base surface with
    // the delegation rail + a control tool, then assert only the rail is gone.
    // This is the structural single-hop bound (the transport's chain gates are
    // not fed accumulated state). See executor.ts step 4c.
    yieldsText()
    const stub = (name: string) => [name, buildTool({ name, description: 'Fictional retained candidate.', inputSchema: z.object({}), execute: async () => ({ data: 'unused fixture' }) })] as const
    const callee = createCalleeExecutor({
      provider: {} as never,
      tools: new Map([
        stub('askAssistant'),
        stub('listConnectedAssistants'),
        stub('search'),
      ]) as never,
      memoryStore: memoryStore() as never,
      capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never,
    })

    await callee(baseParams)

    const passedTools = mockQueryLoop.mock.calls[0][0].tools as Map<string, unknown>
    expect(passedTools.has('askAssistant')).toBe(false)
    expect(passedTools.has('listConnectedAssistants')).toBe(false)
    // Non-delegation tools survive the strip — it is selective, not a wipe.
    expect(passedTools.has('search')).toBe(true)
  })

  it('strips the background-worker rail from a callee — no drain on this path', async () => {
    // A callee cannot defer to background work it can't await: the callee query
    // loop never sets ToolContext.workerManager, so Phase 4b never drains an
    // in-loop spawnWorker and the model's "please hold" turn would leak out as
    // the step output (the workflow-wait-worker incident). The sanctioned
    // parallel-research path is the executor-managed runPreflight fan-out, which
    // does not use these tools. See executor.ts step 4c-bis.
    yieldsText()
    const stub = (name: string) => [name, buildTool({ name, description: 'Fictional retained candidate.', inputSchema: z.object({}), execute: async () => ({ data: 'unused fixture' }) })] as const
    const callee = createCalleeExecutor({
      provider: {} as never,
      tools: new Map([
        stub('spawnWorker'),
        stub('sendWorkerMessage'),
        stub('stopWorker'),
        stub('search'),
      ]) as never,
      memoryStore: memoryStore() as never,
      capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never,
    })

    await callee(baseParams)

    const passedTools = mockQueryLoop.mock.calls[0][0].tools as Map<string, unknown>
    expect(passedTools.has('spawnWorker')).toBe(false)
    expect(passedTools.has('sendWorkerMessage')).toBe(false)
    expect(passedTools.has('stopWorker')).toBe(false)
    // The strip is selective — a callee's own in-loop tools survive.
    expect(passedTools.has('search')).toBe(true)
  })

  it('strips workflow orchestration tools from every callee', async () => {
    yieldsText()
    const stub = (name: string) => [name, buildTool({ name, description: 'Fictional retained candidate.', inputSchema: z.object({}), execute: async () => ({ data: 'unused fixture' }) })] as const
    const callee = createCalleeExecutor({
      provider: {} as never,
      tools: new Map([
        stub('proposeWorkflow'),
        stub('createWorkflow'),
        stub('updateWorkflow'),
        stub('runWorkflow'),
        stub('scheduleWorkflow'),
        stub('createScheduledJob'),
        stub('getWorkflow'),
      ]) as never,
      memoryStore: memoryStore() as never,
      capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never,
    })

    await callee(baseParams)

    const passedTools = mockQueryLoop.mock.calls[0][0].tools as Map<string, unknown>
    expect(passedTools.has('proposeWorkflow')).toBe(false)
    expect(passedTools.has('createWorkflow')).toBe(false)
    expect(passedTools.has('updateWorkflow')).toBe(false)
    expect(passedTools.has('runWorkflow')).toBe(false)
    expect(passedTools.has('scheduleWorkflow')).toBe(false)
    expect(passedTools.has('createScheduledJob')).toBe(false)
    expect(passedTools.has('getWorkflow')).toBe(true)

    await expect(
      callee({ ...baseParams, allowedTools: ['createScheduledJob'] }),
    ).rejects.toMatchObject({ reason: 'tools_unavailable' })
    expect(mockQueryLoop).toHaveBeenCalledTimes(1)
  })

  describe('app callees execute end-to-end', () => {
    function asDistributionCallee() {
      mockFindAssistant.mockImplementation(async (id: string) =>
        (id === 'callee-1'
          ? { ...calleeAssistant, kind: 'app', appType: 'distribution', workspaceId: 'ws-1' }
          : id === 'caller-1' ? callerAssistant : null) as never,
      )
    }

    it('calls injectExtraTools with the callee context for an app callee', async () => {
      asDistributionCallee()
      yieldsText('posted')
      const injectExtraTools = vi.fn().mockResolvedValue(undefined)
      const callee = createCalleeExecutor({
        provider: {} as never,
        tools: new Map(),
        memoryStore: memoryStore() as never,
        capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never,
        injectExtraTools,
      })

      await callee(baseParams)

      expect(injectExtraTools).toHaveBeenCalledTimes(1)
      expect(injectExtraTools.mock.calls[0][0].assistant).toMatchObject({
        id: 'callee-1', kind: 'app', appType: 'distribution',
      })
      // The callee has no user session, so the host hook gets no session.
      expect(injectExtraTools.mock.calls[0][0].session).toBeUndefined()
      expect(mockInjectDoc).not.toHaveBeenCalled()
    })

    it('skips extra-tool injection when no injector is provided (no crash)', async () => {
      asDistributionCallee()
      yieldsText('ok')

      // The default executor() carries no injectExtraTools — the turn still runs.
      await executor()(baseParams)
      expect(mockQueryLoop).toHaveBeenCalled()
    })

    it('leaves a standard callee untouched (no doc injector, generic prompt)', async () => {
      yieldsText('hi')
      await executor()(baseParams)
      expect(mockInjectDoc).not.toHaveBeenCalled()
      const systemPrompt = mockQueryLoop.mock.calls[0][0].systemPrompt as string
      expect(systemPrompt).toMatch(/responding to a question from another assistant/i)
    })
  })

  describe('page-anchored consults (workflow assistant_call.page)', () => {
    const PAGE_ID = '00000000-0000-4000-8000-00000000aaaa'

    function asWorkspaceCallee() {
      mockFindAssistant.mockImplementation(async (id: string) =>
        (id === 'callee-1'
          ? { ...calleeAssistant, workspaceId: 'ws-1' }
          : id === 'caller-1' ? callerAssistant : null) as never,
      )
    }

    function savedViewStoreWith(view: Record<string, unknown> | null) {
      return {
        getById: vi.fn().mockResolvedValue(view),
        setAutoPruneAt: vi.fn().mockResolvedValue(true),
      } as never
    }

    function anchoredExecutor(savedViewStore: unknown, tools = new Map(), capabilities = ['page', 'home_app:page:read', 'home_app:page:write']) {
      return createCalleeExecutor({
        provider: {} as never,
        tools: tools as never,
        memoryStore: memoryStore() as never,
        capabilityStore: { listActive: vi.fn().mockResolvedValue(capabilities) } as never,
        savedViewStore: savedViewStore as never,
      })
    }

    it('gates, injects doc tools, and runs the loop doc-anchored (happy path)', async () => {
      mockInjectDoc.mockImplementationOnce(async (opts: { tools: Map<string, unknown> }) => {
        opts.tools.set('getCurrentPage', { name: 'getCurrentPage', requiresCapability: 'page', isReadOnly: true, execute: vi.fn() })
        opts.tools.set('delegateDocEdit', { name: 'delegateDocEdit', requiresCapability: 'page', isReadOnly: false, execute: vi.fn() })
        return { injected: true } as never
      })
      asWorkspaceCallee()
      yieldsText('edited')
      const store = savedViewStoreWith({ id: PAGE_ID, workspaceId: 'ws-1', clearance: 'internal' })
      const callee = anchoredExecutor(store)

      await callee({ ...baseParams, pageAnchorId: PAGE_ID })

      // Gate read under the callee's acting user.
      expect((store as { getById: ReturnType<typeof vi.fn> }).getById).toHaveBeenCalledWith('owner-1', PAGE_ID)
      // Doc tools injected with the anchor, doc-surface semantics.
      expect(mockInjectDoc).toHaveBeenCalledTimes(1)
      expect(mockInjectDoc.mock.calls[0][0]).toMatchObject({
        docSurface: true,
        pageId: PAGE_ID,
        userId: 'owner-1',
      })
      // The loop runs doc-anchored: docViewId set, workspaceId present
      // (regardless of the memory-mode conditional).
      const ctx = mockQueryLoop.mock.calls[0][0].context as Record<string, unknown>
      expect(ctx.docViewId).toBe(PAGE_ID)
      expect(ctx.workspaceId).toBe('ws-1')
      // The system prompt carries the page-first steering + anchor note.
      const systemPrompt = mockQueryLoop.mock.calls[0][0].systemPrompt as string
      expect(systemPrompt).toContain('## Anchored page')
      expect(systemPrompt).toContain(PAGE_ID)
    })

    it('removes late-injected Page tools and authoring instructions when Page is off', async () => {
      asWorkspaceCallee()
      yieldsText('Page is unavailable')
      mockInjectDoc.mockImplementationOnce(async (opts: { tools: Map<string, unknown> }) => {
        opts.tools.set('getCurrentPage', { name: 'getCurrentPage', requiresCapability: 'page', isReadOnly: true, execute: vi.fn() })
        opts.tools.set('delegateDocEdit', { name: 'delegateDocEdit', requiresCapability: 'page', isReadOnly: false, execute: vi.fn() })
        return { injected: true } as never
      })
      const store = savedViewStoreWith({ id: PAGE_ID, workspaceId: 'ws-1', clearance: 'internal' })
      await anchoredExecutor(store, new Map(), [])({ ...baseParams, pageAnchorId: PAGE_ID })
      const turn = mockQueryLoop.mock.calls[0][0]
      expect(turn.tools.has('getCurrentPage')).toBe(false)
      expect(turn.tools.has('delegateDocEdit')).toBe(false)
      expect(turn.systemPrompt).not.toContain('## Anchored page')
    })

    it('routes and meters the anchored doc child through the callee workspace runtime', async () => {
      asWorkspaceCallee()
      yieldsText('edited')
      const customProvider = { stream: vi.fn() }
      const resolveWorkspaceCustomLlm = vi.fn().mockResolvedValue({
        provider: customProvider,
        selector: 'custom:doc-profile',
        profileId: 'doc-profile',
        modelTier: 'standard',
        providerKeySource: 'user',
        inputTokenLimit: 32000,
        maxTokens: 4000,
      })
      const recordUsage = vi.fn().mockResolvedValue(undefined)
      const callee = createCalleeExecutor({
        provider: { stream: vi.fn(() => { throw new Error('platform must not run') }) } as never,
        resolveWorkspaceCustomLlm,
        tools: new Map(),
        memoryStore: memoryStore() as never,
        capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never,
        savedViewStore: savedViewStoreWith({ id: PAGE_ID, workspaceId: 'ws-1', clearance: 'internal' }),
        usageStore: { recordUsage } as never,
      })

      await callee({ ...baseParams, pageAnchorId: PAGE_ID })

      expect(resolveWorkspaceCustomLlm).toHaveBeenCalledWith({
        workspaceId: 'ws-1',
        requestedTier: 'standard',
        allowDefault: true,
        allowAnyDefault: true,
        allowManagedRoutes: false,
      })
      const injected = mockInjectDoc.mock.calls[0][0]
      expect(injected).toMatchObject({
        provider: customProvider,
        backgroundModel: 'custom:doc-profile',
        fallbackModel: 'custom:doc-profile',
      })
      await injected.onEditUsage?.({
        model: 'custom:served-doc-model',
        usage: { inputTokens: 11, outputTokens: 7 },
        attempt: 'background',
      })
      expect(recordUsage).toHaveBeenCalledWith(expect.objectContaining({
        workspaceId: 'ws-1',
        sessionId: 'sess-1',
        model: 'custom:served-doc-model',
        modelTier: 'standard',
        providerKeySource: 'user',
        actualCostUsd: 0,
        source: 'overhead:doc-edit',
      }))
    })

    it('reads the anchor inside the agent-clearance wrap (teamspace agent access)', async () => {
      // The RLS-scoped getById must observe `app.agent_clearance` context =
      // the CALLEE assistant's clearance ('internal' in the fixture), so a
      // page in a teamspace resolves by clearance vs sensitivity — never by
      // the acting owner account's teamspace memberships (the 2026-08-07
      // page_anchor_not_found incident).
      const { currentAgentClearance } = await import('../../db/client.js')
      asWorkspaceCallee()
      yieldsText('edited')
      const seen: Array<string | undefined> = []
      const store = {
        getById: vi.fn().mockImplementation(async () => {
          seen.push(currentAgentClearance())
          return { id: PAGE_ID, workspaceId: 'ws-1', clearance: 'internal' }
        }),
        setAutoPruneAt: vi.fn().mockResolvedValue(true),
      } as never
      const callee = anchoredExecutor(store)
      await callee({ ...baseParams, pageAnchorId: PAGE_ID })
      expect(seen).toEqual(['internal', 'internal'])
      // No agent context leaks outside the execution (fail-closed).
      expect(currentAgentClearance()).toBeUndefined()
    })

    it('throws page_anchor_not_found before any session or LLM spend', async () => {
      asWorkspaceCallee()
      const callee = anchoredExecutor(savedViewStoreWith(null))
      await expect(callee({ ...baseParams, pageAnchorId: PAGE_ID })).rejects.toMatchObject({
        reason: 'page_anchor_not_found',
      })
      expect(mockSession).not.toHaveBeenCalled()
      expect(mockQueryLoop).not.toHaveBeenCalled()
      expect(mockInjectDoc).not.toHaveBeenCalled()
    })

    it('throws page_anchor_forbidden on a cross-workspace anchor', async () => {
      asWorkspaceCallee()
      const callee = anchoredExecutor(
        savedViewStoreWith({ id: PAGE_ID, workspaceId: 'ws-OTHER', clearance: 'internal' }),
      )
      await expect(callee({ ...baseParams, pageAnchorId: PAGE_ID })).rejects.toMatchObject({
        reason: 'page_anchor_forbidden',
      })
      expect(mockQueryLoop).not.toHaveBeenCalled()
    })

    it('throws page_anchor_forbidden when the page clearance exceeds the assistant clearance', async () => {
      asWorkspaceCallee() // calleeAssistant.clearance = 'internal'
      const callee = anchoredExecutor(
        savedViewStoreWith({ id: PAGE_ID, workspaceId: 'ws-1', clearance: 'confidential' }),
      )
      await expect(callee({ ...baseParams, pageAnchorId: PAGE_ID })).rejects.toMatchObject({
        reason: 'page_anchor_forbidden',
      })
      expect(mockQueryLoop).not.toHaveBeenCalled()
    })

    it('throws page_anchor_unavailable when no savedViewStore is configured', async () => {
      asWorkspaceCallee()
      await expect(executor()({ ...baseParams, pageAnchorId: PAGE_ID })).rejects.toMatchObject({
        reason: 'page_anchor_unavailable',
      })
      expect(mockQueryLoop).not.toHaveBeenCalled()
    })

    it('bumps autoPruneAt on a draft anchor (touch-on-use) but not on a saved page', async () => {
      asWorkspaceCallee()
      yieldsText()
      const draftStore = savedViewStoreWith({
        id: PAGE_ID, workspaceId: 'ws-1', clearance: 'internal', state: 'draft',
      })
      await anchoredExecutor(draftStore)({ ...baseParams, pageAnchorId: PAGE_ID })
      const bump = (draftStore as { setAutoPruneAt: ReturnType<typeof vi.fn> }).setAutoPruneAt
      expect(bump).toHaveBeenCalledWith('owner-1', PAGE_ID, expect.any(Date))
      // ~30 days out.
      const when = bump.mock.calls[0][2] as Date
      expect(when.getTime() - Date.now()).toBeGreaterThan(29 * 24 * 60 * 60 * 1000)

      yieldsText()
      const savedStore = savedViewStoreWith({
        id: PAGE_ID, workspaceId: 'ws-1', clearance: 'internal', state: 'saved',
      })
      await anchoredExecutor(savedStore)({ ...baseParams, pageAnchorId: PAGE_ID })
      expect(
        (savedStore as { setAutoPruneAt: ReturnType<typeof vi.fn> }).setAutoPruneAt,
      ).not.toHaveBeenCalled()
    })

    it('a draft-bump failure never fails the consult', async () => {
      asWorkspaceCallee()
      yields([
        { type: 'text_delta', text: 'done' },
        { type: 'assistant_turn', response: { content: [{ type: 'text', text: 'done' }] }, toolResults: [] },
        { type: 'turn_complete', response: { content: [] } },
      ])
      const store = {
        getById: vi.fn().mockResolvedValue({
          id: PAGE_ID, workspaceId: 'ws-1', clearance: 'internal', state: 'draft',
        }),
        setAutoPruneAt: vi.fn().mockRejectedValue(new Error('db down')),
      }
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const out = await anchoredExecutor(store as never)({ ...baseParams, pageAnchorId: PAGE_ID })
      expect(out).toBe('done')
    })

    it('applies the step allow-list AFTER doc injection (tools compose over doc tools)', async () => {
      asWorkspaceCallee()
      yieldsText()
      // Make the doc injector actually add a tool to the live map, like the
      // real one does — proving injection precedes filterToolsByAllowList.
      mockInjectDoc.mockImplementationOnce(async (opts: { tools: Map<string, unknown> }) => {
        opts.tools.set('delegateDocEdit', buildTool({ name: 'delegateDocEdit', description: 'Fictional injected tool.', inputSchema: z.object({}), execute: async () => ({ data: 'unused fixture' }) }))
        return { injected: true, injectedCount: 1 } as never
      })
      const base = new Map([['search', buildTool({ name: 'search', description: 'Fictional search.', inputSchema: z.object({}), execute: async () => ({ data: 'unused fixture' }) })]])
      const callee = anchoredExecutor(
        savedViewStoreWith({ id: PAGE_ID, workspaceId: 'ws-1', clearance: 'internal' }),
        base,
      )

      // Existing workflow definitions may still pin the historical raw verb;
      // page-anchored execution maps that intent onto the gateway.
      await callee({ ...baseParams, pageAnchorId: PAGE_ID, allowedTools: ['patchPage'] })

      const passedTools = mockQueryLoop.mock.calls[0][0].tools as Map<string, unknown>
      expect(passedTools.has('delegateDocEdit')).toBe(true) // injected, then allowed
      expect(passedTools.has('search')).toBe(false) // narrowed away by the allow-list
    })
  })

  it('threads the episode ingestor + workspace into persistent-session compaction', async () => {
    // A workspace-scoped callee so the workspace id resolves non-null.
    mockFindAssistant.mockImplementation(async (id: string) =>
      (id === 'callee-1'
        ? { ...calleeAssistant, workspaceId: 'ws-1' }
        : id === 'caller-1'
          ? callerAssistant
          : null) as never,
    )
    yieldsText('ok')
    const ingestor = vi.fn()
    const callee = createCalleeExecutor({
      provider: {} as never,
      tools: new Map(),
      memoryStore: memoryStore() as never,
      capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never,
      chatEpisodeIngestor: ingestor as never,
    })
    // A `sessionKey` marks a durable (persistent) session — the path that
    // runs proactive compaction and so feeds the brain.
    await callee({ ...baseParams, sessionKey: 'workflow:wf-1:step-1' })
    expect(mockRunProactiveCompaction).toHaveBeenCalledWith(
      expect.objectContaining({ chatEpisodeIngestor: ingestor, workspaceId: 'ws-1' }),
    )
  })
})

describe('[COMP:api/inter-assistant-executor] workflow research fan-out + memory continuity', () => {
  // A workspace-scoped callee — research fan-out + prior-run memory both
  // require a workspace. No pageAnchorId, so the page gate is skipped.
  const wsCallee = { ...calleeAssistant, workspaceId: 'ws-1', name: 'Callee Bot' }

  function wsMemoryStore(overrides: Record<string, unknown> = {}) {
    return {
      getSoul: vi.fn().mockResolvedValue(null),
      getIdentity: vi.fn().mockResolvedValue([]),
      getIndexRanked: vi.fn().mockResolvedValue({ rows: [], totalCount: 0 }),
      getWorkspaceIdentity: vi.fn().mockResolvedValue([]),
      getWorkspaceIndex: vi.fn().mockResolvedValue([]),
      getWorkspaceMemoriesByCategory: vi.fn().mockResolvedValue([]),
      ...overrides,
    }
  }

  const workerRunsStore = { recordSpawn: vi.fn(), recordTurn: vi.fn(), recordCompletion: vi.fn(), loadForSession: vi.fn() }

  beforeEach(() => {
    mockFindAssistant.mockImplementation(async (id: string) =>
      (id === 'callee-1' ? wsCallee : id === 'caller-1' ? callerAssistant : null) as never,
    )
    yieldsText('brief')
  })

  it('runs research fan-out on the research tier and injects findings (deep, no page, workspace, store wired)', async () => {
    mockRunPreflight.mockResolvedValue({ type: 'researched', context: 'HK SME stat: 62% adoption', usage: null, model: null })
    const callee = createCalleeExecutor({
      provider: {} as never,
      tools: new Map(),
      memoryStore: wsMemoryStore() as never,
      capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never,
      workerRunsStore: workerRunsStore as never,
    })
    await callee({ ...baseParams, depth: { tier: 'deep' }, callerChannelType: 'workflow', workflowId: 'wf-1' })

    expect(mockRunPreflight).toHaveBeenCalledTimes(1)
    expect(mockRunPreflight.mock.calls[0][0]).toMatchObject({ model: 'gemini-4-argon-research', researchMode: true, forceResearch: true })
    const loopArg = mockQueryLoop.mock.calls[0][0] as { model: string; systemPrompt: string }
    expect(loopArg.model).toBe('gemini-4-argon-research')
    expect(loopArg.systemPrompt).toContain('HK SME stat: 62% adoption')
    expect(loopArg.systemPrompt).toContain('Pre-Researched Context')
  })

  it('skips research fan-out when no workerRunsStore is wired', async () => {
    const callee = createCalleeExecutor({
      provider: {} as never,
      tools: new Map(),
      memoryStore: wsMemoryStore() as never,
      capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never,
      // no workerRunsStore
    })
    await callee({ ...baseParams, depth: { tier: 'deep' }, callerChannelType: 'workflow', workflowId: 'wf-1' })
    expect(mockRunPreflight).not.toHaveBeenCalled()
    expect((mockQueryLoop.mock.calls[0][0] as { systemPrompt: string }).systemPrompt).not.toContain('Pre-Researched Context')
  })

  it('skips research fan-out on a page-anchored step (authoring path preserved)', async () => {
    // pageAnchorId set → the executor takes the doc-authoring path, never fan-out.
    // The page gate needs a savedViewStore returning a same-workspace page.
    const savedViewStore = { getById: vi.fn().mockResolvedValue({ id: 'page-1', workspaceId: 'ws-1', clearance: 'internal', state: 'saved' }), setAutoPruneAt: vi.fn() }
    const callee = createCalleeExecutor({
      provider: {} as never,
      tools: new Map(),
      memoryStore: wsMemoryStore() as never,
      capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never,
      workerRunsStore: workerRunsStore as never,
      savedViewStore: savedViewStore as never,
    })
    await callee({ ...baseParams, depth: { tier: 'deep' }, pageAnchorId: 'page-1', callerChannelType: 'workflow', workflowId: 'wf-1' })
    expect(mockRunPreflight).not.toHaveBeenCalled()
  })

  it('injects prior-run workflow memories with a save-only-new instruction', async () => {
    const store = wsMemoryStore({
      getIndexRanked: vi.fn().mockResolvedValue({ rows: [
        { id: 'abcd1234-0000-0000-0000-000000000000', summary: 'HK TVP subsidy fact', tags: [] },
      ], totalCount: 1 }),
      getWorkspaceIndex: vi.fn().mockResolvedValue([
        { id: 'abcd1234-0000-0000-0000-000000000000', summary: 'HK TVP subsidy fact', tags: [] },
      ]),
      getWorkspaceMemoriesByCategory: vi.fn().mockResolvedValue([
        { id: 'abcd1234-0000-0000-0000-000000000000', summary: 'HK TVP subsidy fact' },
      ]),
    })
    const callee = createCalleeExecutor({
      provider: {} as never,
      tools: new Map(),
      memoryStore: store as never,
      capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never,
      workerRunsStore: workerRunsStore as never,
    })
    // No depth → no fan-out; exercises the memory-continuity path in isolation.
    await callee({ ...baseParams, callerChannelType: 'workflow', workflowId: 'wf-1' })

    expect(store.getWorkspaceMemoriesByCategory).toHaveBeenCalledWith(expect.anything(), 'workflow:wf-1')
    const sp = (mockQueryLoop.mock.calls[0][0] as { systemPrompt: string }).systemPrompt
    expect(sp).toContain('Already recorded by this workflow')
    expect(sp).toContain('HK TVP subsidy fact')
    expect(sp).toContain('[id:abcd1234]')
    expect(sp.match(/HK TVP subsidy fact/g)).toHaveLength(1)
  })

  it('does not fetch prior-run memories for an ordinary (non-workflow) consult', async () => {
    const store = wsMemoryStore()
    const callee = createCalleeExecutor({
      provider: {} as never,
      tools: new Map(),
      memoryStore: store as never,
      capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never,
      workerRunsStore: workerRunsStore as never,
    })
    await callee(baseParams) // no workflowId
    expect(store.getWorkspaceMemoriesByCategory).not.toHaveBeenCalled()
  })

  // ── Structural-synthesis P4: the RESEARCH fill ──
  // A research-tier step carrying a blueprintId + a page anchor runs the fan-out
  // as the gather, then fills the blueprint into the anchored page via the
  // injected synthesizer INSTEAD of the free-form authoring loop.
  const anchoredSavedViewStore = () => ({
    getById: vi.fn().mockResolvedValue({ id: 'page-1', workspaceId: 'ws-1', clearance: 'internal', state: 'saved' }),
    setAutoPruneAt: vi.fn(),
  })
  const blueprintParams = {
    ...baseParams,
    depth: { tier: 'deep' as const },
    pageAnchorId: 'page-1',
    blueprintId: 'my-blueprint',
    callerChannelType: 'workflow' as const,
    workflowId: 'wf-1',
  }

  it('runs fan-out and anchored blueprint synthesis with the same conversation authority', async () => {
    mockRunPreflight.mockResolvedValue({ type: 'researched', context: 'finding: 62% adoption (census.example)', usage: null, model: null })
    const researchSynthesize = vi.fn().mockResolvedValue({ pageId: 'page-1' })
    const callee = createCalleeExecutor({
      provider: {} as never,
      tools: new Map(),
      memoryStore: wsMemoryStore() as never,
      capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never,
      workerRunsStore: workerRunsStore as never,
      savedViewStore: anchoredSavedViewStore() as never,
      researchSynthesize: researchSynthesize as never,
    })

    const callerDestination = { clearance: 'internal' as const, compartments: [], projectIds: [] }
    const out = await callee({ ...blueprintParams, callerDestination })

    // The fan-out gather ran (the page-anchored exception), then synthesis filled it.
    expect(mockRunPreflight).toHaveBeenCalledTimes(1)
    expect(researchSynthesize).toHaveBeenCalledTimes(1)
    const preflightContext = mockRunPreflight.mock.calls[0][0].context
    const { invocation } = researchSynthesize.mock.calls[0][0]
    expect(invocation.execution).toBe(preflightContext.executionContext)
    expect(invocation.execution.security.destination).toEqual(callerDestination)
    expect(invocation.accumulator).toBe(preflightContext.scopeAccumulator)
    expect(researchSynthesize.mock.calls[0][0]).toMatchObject({
      blueprintSlug: 'my-blueprint',
      findings: 'finding: 62% adoption (census.example)',
      pageId: 'page-1',
      workspaceId: 'ws-1',
      sourceRef: 'workflow:wf-1',
    })
    // The structured synthesis REPLACES the free-form authoring loop.
    expect(mockQueryLoop).not.toHaveBeenCalled()
    expect(out).toContain('Filled the blueprint into the anchored page')
  })

  it('falls back to the authoring loop when the synthesizer returns null (unresolved blueprint)', async () => {
    mockRunPreflight.mockResolvedValue({ type: 'researched', context: 'some findings', usage: null, model: null })
    yieldsText('authored')
    const researchSynthesize = vi.fn().mockResolvedValue(null) // blueprint unresolved
    const callee = createCalleeExecutor({
      provider: {} as never,
      tools: new Map(),
      memoryStore: wsMemoryStore() as never,
      capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never,
      workerRunsStore: workerRunsStore as never,
      savedViewStore: anchoredSavedViewStore() as never,
      researchSynthesize: researchSynthesize as never,
    })

    await callee(blueprintParams)

    expect(researchSynthesize).toHaveBeenCalledTimes(1)
    // Failure isolation: the step still authors via the normal loop.
    expect(mockQueryLoop).toHaveBeenCalledTimes(1)
  })

  it('falls back to the authoring loop when the synthesizer throws (failure isolation)', async () => {
    mockRunPreflight.mockResolvedValue({ type: 'researched', context: 'some findings', usage: null, model: null })
    yieldsText('authored')
    const researchSynthesize = vi.fn().mockRejectedValue(new Error('synthesis boom'))
    const callee = createCalleeExecutor({
      provider: {} as never,
      tools: new Map(),
      memoryStore: wsMemoryStore() as never,
      capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never,
      workerRunsStore: workerRunsStore as never,
      savedViewStore: anchoredSavedViewStore() as never,
      researchSynthesize: researchSynthesize as never,
    })

    // A synthesis throw must not fail the step.
    await expect(callee(blueprintParams)).resolves.toBeTruthy()
    expect(mockQueryLoop).toHaveBeenCalledTimes(1)
  })

  it('does NOT run fan-out or synthesis on a page-anchored step WITHOUT a blueprintId (authoring preserved)', async () => {
    const researchSynthesize = vi.fn()
    const callee = createCalleeExecutor({
      provider: {} as never,
      tools: new Map(),
      memoryStore: wsMemoryStore() as never,
      capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never,
      workerRunsStore: workerRunsStore as never,
      savedViewStore: anchoredSavedViewStore() as never,
      researchSynthesize: researchSynthesize as never,
    })
    // pageAnchorId but no blueprintId → the existing authoring path, no fan-out.
    await callee({ ...blueprintParams, blueprintId: undefined })
    expect(mockRunPreflight).not.toHaveBeenCalled()
    expect(researchSynthesize).not.toHaveBeenCalled()
  })

  it('does NOT synthesize when the gather found nothing (no source → author normally)', async () => {
    mockRunPreflight.mockResolvedValue({ type: 'passthrough', usage: null, model: null })
    yieldsText('authored')
    const researchSynthesize = vi.fn().mockResolvedValue({ pageId: 'page-1' })
    const callee = createCalleeExecutor({
      provider: {} as never,
      tools: new Map(),
      memoryStore: wsMemoryStore() as never,
      capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never,
      workerRunsStore: workerRunsStore as never,
      savedViewStore: anchoredSavedViewStore() as never,
      researchSynthesize: researchSynthesize as never,
    })
    await callee(blueprintParams)
    // Fan-out ran but yielded no findings → no synthesis, author via the loop.
    expect(mockRunPreflight).toHaveBeenCalledTimes(1)
    expect(researchSynthesize).not.toHaveBeenCalled()
    expect(mockQueryLoop).toHaveBeenCalledTimes(1)
  })

  // ── Output-contract binding (blueprint-output-contract plan §7) ──
  // A step carrying a blueprintId whose record was NOT produced by the
  // research-synthesis arm directs the callee to persist its deliverable as
  // the blueprint's typed record, and the run id threads onto ToolContext so
  // the save stamps `source_id=<runId>` ({{lastRun.output.*}} provenance).
  const recordToolStub = { name: 'saveBlueprintRecord', description: 'stub', execute: vi.fn() }

  it('directs a blueprint-bound (non-research) step to save the typed record + threads the run id', async () => {
    const callee = createCalleeExecutor({
      provider: {} as never,
      tools: new Map(),
      memoryStore: wsMemoryStore() as never,
      capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never,
      blueprintRecordTools: [recordToolStub as never],
    })
    // This scripted model authors prose and never saves — the bound-record
    // enforcement below correctly fails the consult typed. The directive +
    // run-id threading assertions read the captured loop call either way.
    await expect(
      callee({
        ...baseParams,
        blueprintId: 'bp-9',
        callerChannelType: 'workflow',
        workflowId: 'wf-1',
        workflowRunId: 'run-77',
      }),
    ).rejects.toMatchObject({ reason: 'blueprint_record_missing' })
    const loopArg = mockQueryLoop.mock.calls[0][0] as {
      systemPrompt: string
      tools: Map<string, unknown>
      context: { workflowRunId?: string | null }
    }
    expect(loopArg.tools.has('saveBlueprintRecord')).toBe(true)
    expect(loopArg.systemPrompt).toContain('## Output contract')
    expect(loopArg.systemPrompt).toContain('bp-9')
    expect(loopArg.context.workflowRunId).toBe('run-77')
  })

  it('adds no output-contract directive when the record tools are absent', async () => {
    const callee = createCalleeExecutor({
      provider: {} as never,
      tools: new Map(),
      memoryStore: wsMemoryStore() as never,
      capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never,
    })
    await callee({ ...baseParams, blueprintId: 'bp-9', callerChannelType: 'workflow', workflowId: 'wf-1' })
    const loopArg = mockQueryLoop.mock.calls[0][0] as { systemPrompt: string; context: { workflowRunId?: string | null } }
    expect(loopArg.systemPrompt).not.toContain('## Output contract')
    expect(loopArg.context.workflowRunId).toBeNull()
  })

  // ── Bound-record enforcement (the silent-lie guard) ──
  // A bound consult that was GIVEN the save tool but finished without one
  // successful record write fails typed (`blueprint_record_missing`) instead
  // of recording a `completed` step with nothing persisted — reply prose is
  // not the deliverable. Sibling of the `empty_response` guard.

  const enforcementTools = (
    over: Partial<{ save: () => Promise<unknown>; fill: () => Promise<unknown> }> = {},
  ) => [
    {
      name: 'saveBlueprintRecord',
      description: 'stub',
      execute: over.save ?? vi.fn().mockResolvedValue({ data: { saved: true } }),
    },
    {
      name: 'fillBlueprintFromBrain',
      description: 'stub',
      execute: over.fill ?? vi.fn().mockResolvedValue({ data: { recordId: null, pageId: null } }),
    },
  ]

  function boundCallee(tools: ReturnType<typeof enforcementTools>) {
    return createCalleeExecutor({
      provider: {} as never,
      tools: new Map(),
      memoryStore: wsMemoryStore() as never,
      capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never,
      blueprintRecordTools: tools as never,
    })
  }
  const boundParams = {
    ...baseParams,
    blueprintId: 'bp-9',
    callerChannelType: 'workflow' as const,
    workflowId: 'wf-1',
    workflowRunId: 'run-77',
  }

  it('fails a bound consult typed when the model never saves the record', async () => {
    mockQueryLoop.mockReset()
    yieldsText('I researched it thoroughly. Here is the summary in prose.')
    await expect(boundCallee(enforcementTools())(boundParams)).rejects.toMatchObject({
      reason: 'blueprint_record_missing',
    })
  })

  it('a FAILED save does not satisfy the binding', async () => {
    const failingSave = vi.fn().mockResolvedValue({ data: { error: 'bad key' }, isError: true })
    mockQueryLoop.mockReset()
    mockQueryLoop.mockImplementationOnce(async function* (opts: {
      tools: Map<string, { execute: (i: unknown, c: unknown) => Promise<unknown> }>
      context: Record<string, unknown>
    }) {
      await opts.tools.get('saveBlueprintRecord')!.execute({ blueprint: 'bp-9' }, opts.context)
      yield { type: 'assistant_turn', response: { content: [{ type: 'text', text: 'tried' }] }, toolResults: [] }
      yield { type: 'turn_complete', response: { content: [{ type: 'text', text: 'tried' }] } }
    })
    await expect(boundCallee(enforcementTools({ save: failingSave }))(boundParams)).rejects.toMatchObject({
      reason: 'blueprint_record_missing',
    })
    expect(failingSave).toHaveBeenCalledTimes(1)
  })

  it('a successful fill (recordId returned) satisfies the binding', async () => {
    const fill = vi.fn().mockResolvedValue({ data: { recordId: 'rec-9', pageId: null } })
    mockQueryLoop.mockReset()
    mockQueryLoop.mockImplementationOnce(async function* (opts: {
      tools: Map<string, { execute: (i: unknown, c: unknown) => Promise<unknown> }>
      context: Record<string, unknown>
    }) {
      await opts.tools.get('fillBlueprintFromBrain')!.execute({ blueprint: 'bp-9', subject: 'Acme' }, opts.context)
      yield { type: 'assistant_turn', response: { content: [{ type: 'text', text: 'Filled.' }] }, toolResults: [] }
      yield { type: 'turn_complete', response: { content: [{ type: 'text', text: 'Filled.' }] } }
    })
    await expect(boundCallee(enforcementTools({ fill }))(boundParams)).resolves.toBe('Filled.')
  })

  it('no enforcement without the binding, and none when the tool was never available', async () => {
    // Unbound consult with the tools present: prose completes normally.
    // (Reset first: this section's beforeEach queues its own one-shot loop.)
    mockQueryLoop.mockReset()
    yieldsText('just prose')
    await expect(
      boundCallee(enforcementTools())({ ...baseParams, callerChannelType: 'workflow', workflowId: 'wf-1' }),
    ).resolves.toBe('just prose')

    // Bound consult whose allow-list stripped the save tool: the directive
    // never fired, so enforcement must not demand the impossible.
    yieldsText('prose only')
    await expect(
      boundCallee(enforcementTools())({ ...boundParams, allowedTools: ['getMemory'] }),
    ).resolves.toBe('prose only')
  })

  // ── End-to-end proof: the skill+blueprint+workflow premise ──
  // Drives the REAL record tools through the executor: a workflow-origin
  // consult bound to a blueprint, whose "model" executes the injected
  // saveBlueprintRecord with the loop's own ToolContext — asserting the
  // record lands validated, merged (not reset), and stamped with the RUN id
  // (the {{lastRun.output.*}} provenance). This is the executable version of
  // the audit chain: dispatch → injection → directive → tool → store.
  it('workflow-bound step saves a validated, run-stamped record through the real tool', async () => {
    const { createBlueprintRecordTools, blueprintSubjectAnchorKey } = await import(
      '../../synthesis/blueprint-record-tools.js'
    )
    const spec = {
      fields: [
        { key: 'summary', heading: 'Summary', instruction: 's', type: 'markdown', required: true },
        { key: 'budget', heading: 'Budget', instruction: 'b', type: 'number', required: false },
      ],
      capture: [],
    }
    const pageTemplateStore = {
      list: vi.fn().mockResolvedValue([
        { id: 'bp-9', workspaceId: 'ws-1', name: 'Research Brief', description: null, extraction: spec },
      ]),
      getById: vi.fn(),
      create: vi.fn(),
      remove: vi.fn(),
    }
    const ensured = { id: 'rec-1', fields: {} }
    const blueprintRecordStore = {
      ensure: vi.fn().mockResolvedValue(ensured),
      mergeFields: vi.fn().mockResolvedValue(true),
      finalize: vi.fn().mockResolvedValue(null),
      getById: vi.fn(),
      getByAnchor: vi.fn(),
      getLatestForSource: vi.fn(),
      getLatestBySubject: vi.fn(),
      listForBlueprint: vi.fn(),
    }
    const realTools = createBlueprintRecordTools({
      pageTemplateStore: pageTemplateStore as never,
      blueprintRecordStore: blueprintRecordStore as never,
    })

    // The scripted "model": obey the Output-contract directive — call the
    // injected tool with the loop context, exactly as the real loop would.
    // (Reset first: this section's beforeEach queues its own one-shot loop.)
    mockQueryLoop.mockReset()
    mockQueryLoop.mockImplementationOnce(async function* (opts: {
      tools: Map<string, { execute: (i: unknown, c: unknown) => Promise<{ isError?: boolean }> }>
      context: Record<string, unknown>
      systemPrompt: string
    }) {
      expect(opts.systemPrompt).toContain('## Output contract')
      const save = opts.tools.get('saveBlueprintRecord')
      expect(save).toBeDefined()
      const result = await save!.execute(
        { blueprint: 'bp-9', subject: 'Acme Q3', fields: { summary: 'Findings…', budget: '120' } },
        opts.context,
      )
      expect(result.isError).toBeFalsy()
      yield {
        type: 'assistant_turn',
        response: { content: [{ type: 'text', text: 'Saved the brief.' }] },
        toolResults: [],
      }
      yield { type: 'turn_complete', response: { content: [{ type: 'text', text: 'Saved the brief.' }] } }
    })

    const callee = createCalleeExecutor({
      provider: {} as never,
      tools: new Map(),
      memoryStore: wsMemoryStore() as never,
      capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never,
      blueprintRecordTools: realTools,
    })
    const out = await callee({
      ...baseParams,
      blueprintId: 'bp-9',
      callerChannelType: 'workflow',
      workflowId: 'wf-1',
      workflowRunId: 'run-77',
    })
    expect(out).toBe('Saved the brief.')

    // The record write: workflow provenance stamped with the RUN id, the
    // shared subject anchor, merge semantics (never a fresh-fill reset).
    expect(blueprintRecordStore.ensure).toHaveBeenCalledTimes(1)
    expect(blueprintRecordStore.ensure.mock.calls[0][1]).toMatchObject({
      blueprintId: 'bp-9',
      subject: 'Acme Q3',
      anchorKey: blueprintSubjectAnchorKey('ws-1', 'bp-9', 'Acme Q3'),
      sourceKind: 'workflow',
      sourceId: 'run-77',
      resetFields: false,
    })
    // Typed validation ran: the numeric string coerced to a number.
    expect(blueprintRecordStore.mergeFields).toHaveBeenCalledWith(expect.any(String), 'rec-1', {
      summary: 'Findings…',
      budget: 120,
    })
    // Completeness stamped from required coverage.
    expect(blueprintRecordStore.finalize.mock.calls[0][2]).toMatchObject({ status: 'complete', missing: [] })
  })
})

// ── Browser tools on the goal path (task+goal → workflow-origin consult) ──
// A task's goal works through the workflow executor: the goal driver runs a
// one-step assistant_call each iteration (callerChannelType 'workflow'), and
// THAT consult's tool surface is what a "spin up the browser for this task"
// goal actually holds. Two contracts, per computer-use.md → "Working a task's
// goal": (1) the one-call-in-VM tools (runBrowserSkill / browserExplore) and
// the flat READ tools survive the ask-drop, while browserClick — the
// click-altitude primitive — drops fail-closed (its send gate cannot resolve
// a label with no live session), so autonomous acting happens through the
// governed runner, never a model-driven click loop; (2) with Barrier 2 + the
// paid gate satisfied, a goal-shaped context executes a read-only skill end
// to end, and with the flag off it refuses honestly.
/**
 * Session-state bridge (context-engine/session-state.md → "Delivery-
 * conversation bridging"). A consult that DELIVERS into a user channel reads
 * that conversation's `# Open commitments` rows — resolved by
 * `(channelType, channelId)` across the callee workspace's assistants, so a
 * step targeting `'primary'` still sees what another assistant tracked in
 * the same Telegram topic (the 2026-08-18 daily health report). Read-only.
 */
describe('[COMP:api/inter-assistant-executor] delivery-conversation commitments bridge', () => {
  const wsCallee = { ...calleeAssistant, workspaceId: 'ws-1', name: 'Brian' }
  const deliverTarget = { channelType: 'telegram' as const, channelId: '-100123:topic:2' }

  function stateStore(rowsBySession: Record<string, SessionStateRecord[]>) {
    return {
      upsert: vi.fn(),
      resolve: vi.fn(),
      listOpenBySession: vi.fn(async (id: string) => rowsBySession[id] ?? []),
      listRecentBySession: vi.fn(async (id: string) => rowsBySession[id] ?? []),
      purgeResolvedOlderThan: vi.fn(),
    }
  }
  function row(key: string, summary: string, detail: string | null = null): SessionStateRecord {
    const t = new Date()
    // This historical unit fixture has no canonical reader binding. It must
    // remain held; the healthy positive case now runs through the real SQL
    // adapter, executor and source decision in persistent-consumers.
    return {
      id: `id-${key}`, sessionId: 'trainer-sess', userId: 'owner-1', assistantId: 'trainer-1',
      key, status: 'open', summary, detail, source: 'tool', createdAt: t, updatedAt: t, resolvedAt: null,
    }
  }

  function calleeWith(store: ReturnType<typeof stateStore> | undefined) {
    return createCalleeExecutor({
      provider: {} as never,
      tools: new Map(),
      // Workspace-scoped callee + workflowId → the executor also reads
      // prior-run workflow memories; give it the method (empty).
      memoryStore: { ...memoryStore(), getWorkspaceMemoriesByCategory: vi.fn().mockResolvedValue([]) } as never,
      capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never,
      sessionStateStore: store as never,
    })
  }
  const systemPromptOf = () => (mockQueryLoop.mock.calls[0][0] as { systemPrompt: string }).systemPrompt

  beforeEach(() => {
    mockFindAssistant.mockImplementation(async (id: string) =>
      (id === 'callee-1' ? wsCallee : id === 'caller-1' ? callerAssistant : null) as never,
    )
    mockListConversationSessions.mockResolvedValue([])
    yieldsText('report')
  })

  it('holds unbound historical delivery rows while forwarding the exact canonical context', async () => {
    mockListConversationSessions.mockResolvedValueOnce([
      { id: 'trainer-sess', assistantId: 'trainer-1', assistantName: 'Health Personal Trainer' },
    ])
    const store = stateStore({
      'trainer-sess': [
        row('diet:2026-08-17', 'Meals + workout log', 'Breakfast: oats 60g. Gym: squat 5x5 @ 80kg.'),
        row('session:health', 'Health tracking session'),
      ],
    })
    await calleeWith(store)({ ...baseParams, callerChannelType: 'workflow', workflowId: 'wf-1', deliverTarget })

    // Resolved by the deliver target across the CALLEE workspace, not by the
    // callee assistant id — the topic belongs to another assistant.
    expect(mockListConversationSessions).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: 'ws-1', channelType: 'telegram', channelId: '-100123:topic:2' }),
    )
    expect(store.listRecentBySession).toHaveBeenCalledWith('trainer-sess', expect.any(Number), expect.objectContaining({
      execution: mockQueryLoop.mock.calls[0][0].context.executionContext,
      accumulator: mockQueryLoop.mock.calls[0][0].context.scopeAccumulator,
    }))
    const sp = systemPromptOf()
    expect(sp).not.toContain('# Open commitments (delivery conversation)')
    expect(sp).not.toContain('`diet:2026-08-17`')
    expect(sp).not.toContain('squat 5x5 @ 80kg')
    // The per-run # Context (date, memory) rides the trusted runtime channel,
    // never the cacheable stable prompt the commitments block sits in.
    expect(sp).not.toContain('# Context')
    const runtime = (mockQueryLoop.mock.calls[0][0] as { runtimeSystemContext?: string }).runtimeSystemContext ?? ''
    expect(runtime).toContain('# Context')
    // Read-only: no commitment write tools reach the callee surface.
    const tools = mockQueryLoop.mock.calls[0][0].tools as Map<string, unknown>
    expect(tools.has('trackCommitment')).toBe(false)
    expect(tools.has('resolveCommitment')).toBe(false)
  })

  it('adds nothing for a consult with no deliverTarget (ordinary askAssistant / intermediate step)', async () => {
    const store = stateStore({ 'trainer-sess': [row('diet:2026-08-17', 'Meals')] })
    mockListConversationSessions.mockResolvedValue([
      { id: 'trainer-sess', assistantId: 'trainer-1', assistantName: 'Trainer' },
    ])
    await calleeWith(store)({ ...baseParams, callerChannelType: 'workflow', workflowId: 'wf-1' })
    expect(mockListConversationSessions).not.toHaveBeenCalled()
    expect(store.listRecentBySession).not.toHaveBeenCalled()
    expect(systemPromptOf()).not.toContain('# Open commitments (delivery conversation)')
  })

  it('adds nothing when the executor has no sessionStateStore, or the conversation has no rows', async () => {
    mockListConversationSessions.mockResolvedValue([
      { id: 'trainer-sess', assistantId: 'trainer-1', assistantName: 'Trainer' },
    ])
    await calleeWith(undefined)({ ...baseParams, callerChannelType: 'workflow', deliverTarget })
    expect(mockListConversationSessions).not.toHaveBeenCalled()
    expect(systemPromptOf()).not.toContain('# Open commitments (delivery conversation)')

    mockQueryLoop.mockClear()
    yieldsText('report')
    const empty = stateStore({ 'trainer-sess': [] })
    await calleeWith(empty)({ ...baseParams, callerChannelType: 'workflow', deliverTarget })
    expect(empty.listRecentBySession).toHaveBeenCalledWith('trainer-sess', expect.any(Number), expect.objectContaining({
      execution: mockQueryLoop.mock.calls[0][0].context.executionContext,
      accumulator: mockQueryLoop.mock.calls[0][0].context.scopeAccumulator,
    }))
    expect(systemPromptOf()).not.toContain('# Open commitments (delivery conversation)')
  })

  it('a lookup failure is logged and skipped, never fails the consult', async () => {
    mockListConversationSessions.mockRejectedValueOnce(new Error('relation "sessions" is on fire'))
    const store = stateStore({})
    const text = await calleeWith(store)({ ...baseParams, callerChannelType: 'workflow', deliverTarget })
    expect(text).toBe('report')
    expect(systemPromptOf()).not.toContain('# Open commitments (delivery conversation)')
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('delivery-conversation commitments fetch failed'),
      expect.any(Error),
    )
  })
})

describe('[COMP:sandbox/browser-tools] browser surface on the goal path (workflow-origin consult)', () => {
  function browserExecutor(baseTools: Map<string, unknown>) {
    return createCalleeExecutor({
      provider: {} as never,
      tools: baseTools as never,
      memoryStore: memoryStore() as never,
      // Computer Use is an `auth_type: 'none'` built-in primitive, so the
      // callee must hold the `computer` capability for the browser surface to
      // reach it at all — the goal path runs through the same
      // `filterToolsByCapabilities` gate as an interactive turn. Default-on in
      // production (seeded at creation, backfilled by migration 412); the
      // withheld case is covered below.
      // See docs/architecture/features/builtin-primitives.md.
      capabilityStore: { listActive: vi.fn().mockResolvedValue(['computer', 'home_app:browsers:read', 'home_app:browsers:write']) } as never,
    })
  }

  /** The same executor with the `computer` primitive switched OFF. */
  function browserExecutorWithComputerOff(baseTools: Map<string, unknown>) {
    return createCalleeExecutor({
      provider: {} as never,
      tools: baseTools as never,
      memoryStore: memoryStore() as never,
      capabilityStore: { listActive: vi.fn().mockResolvedValue([]) } as never,
    })
  }

  async function realBrowserTools(opts: { unattended: boolean }) {
    const provider = new StubSandboxProvider()
    const profileStore = createInMemoryBrowserProfileStore()
    const skillStore = createInMemoryBrowserSkillStore()
    const orchestrator = createSandboxOrchestrator({
      provider,
      taskStore: createInMemorySandboxTaskStore(),
      vault: createInMemorySessionVault(),
      profileStore,
    })
    const profiles = {
      store: profileStore,
      vault: null,
      assistantClearance: async () => 'confidential' as const,
    }
    const unattendedEnabled = () => opts.unattended
    const getWorkspacePlan = async () => 'pro'
    const computer = createComputerTools({
      local: createLocalBrowserProvider({ admit: async () => async () => {}, transport: null }),
      cloud: createCloudBrowserProvider({ provider, binding: orchestrator.binding }),
      cloudAvailable: () => true,
      profiles,
      unattendedEnabled,
      getWorkspacePlan,
    })
    const skillTools = createSkillRunnerTools({
      provider,
      binding: orchestrator.binding,
      skills: skillStore,
      grants: createInMemoryBrowserSkillGrantStore(),
      approvals: createInMemoryBlockApprovals(),
      profiles,
      unattendedEnabled,
      getWorkspacePlan,
      approvalWaitMs: 300,
      pollMs: 5,
    })
    const bu = createBuFallbackTool({
      provider,
      binding: orchestrator.binding,
      skills: skillStore,
      profiles,
      unattendedEnabled,
      getWorkspacePlan,
    })
    const tools = new Map<string, unknown>([
      ['browserNavigate', computer.browserNavigate],
      ['browserSnapshot', computer.browserSnapshot],
      ['browserClick', computer.browserClick],
      ['browserType', computer.browserType],
      ['browserCurrentUrl', computer.browserCurrentUrl],
      ['runBrowserSkill', skillTools.runBrowserSkill],
      ['listBrowserSkills', skillTools.listBrowserSkills],
      ['listBrowserProfiles', skillTools.listBrowserProfiles],
      ['browserExplore', bu.browserExplore],
    ])
    return { tools, provider, profileStore, skillStore }
  }

  it('workflow-origin consults keep the one-call browser tools and drop browserClick (fail-closed)', async () => {
    yieldsText()
    const { tools } = await realBrowserTools({ unattended: true })
    await browserExecutor(tools)({ ...baseParams, callerChannelType: 'workflow' })
    const call = mockQueryLoop.mock.calls[0][0]
    const passed = call.tools as Map<string, unknown>
    for (const name of [
      'browserNavigate',
      'browserSnapshot',
      'browserType',
      'browserCurrentUrl',
      'runBrowserSkill',
      'listBrowserSkills',
      'listBrowserProfiles',
      'browserExplore',
    ]) {
      expect(passed.has(name), `expected ${name} on the goal-path surface`).toBe(true)
    }
    expect(passed.has('browserClick')).toBe(false)
    // The drop note names the tool so the callee steers to the governed paths.
    expect(call.systemPrompt as string).toContain('browserClick')
  })

  it('the Computer Use off switch holds on the autonomous path — no browser tool survives a withheld grant', async () => {
    // The switch has to bind here, not just in interactive chat: a goal
    // iteration or workflow consult is exactly where an assistant the user
    // switched browsing off for would otherwise still browse, unattended.
    yieldsText()
    const { tools } = await realBrowserTools({ unattended: true })
    await browserExecutorWithComputerOff(tools)({ ...baseParams, callerChannelType: 'workflow' })
    const passed = mockQueryLoop.mock.calls[0][0].tools as Map<string, unknown>
    for (const name of [
      'browserNavigate',
      'browserSnapshot',
      'browserType',
      'browserCurrentUrl',
      'runBrowserSkill',
      'listBrowserSkills',
      'listBrowserProfiles',
      'browserExplore',
    ]) {
      expect(passed.has(name), `${name} must be gone when 'computer' is off`).toBe(false)
    }
  })

  it.each([true, false])('executes the actual owned goal skill with unattended=%s', async unattended => {
    mockFindAssistant.mockImplementation(async id => ({ ...(id === 'callee-1' ? calleeAssistant : callerAssistant), workspaceId: 'ws-1' }) as never)
    const { tools, provider, profileStore, skillStore } = await realBrowserTools({ unattended })
    await profileStore.create({
      workspaceId: 'ws-1',
      ownerUserId: 'owner-1',
      name: 'Ops',
      defaultBackend: 'cloud',
      enabledAssistantIds: ['callee-1'],
    })
    const code = 'def run(runner, params):\n    runner.open("https://www.example.com/")\n    return "collected"\n'
    await skillStore.create({
      workspaceId: 'ws-1',
      name: 'collect-example',
      site: 'example.com',
      code,
      contract: extractEffectContract({ code, site: 'example.com' }),
      recording: [{ step: 1, action: 'open', url: 'https://www.example.com/' }],
      origin: 'assistant',
    })
    provider.scriptSkillRun(async (io) => {
      io.writeFile(RESULT_PATH, JSON.stringify({ ok: true, summary: 'collected 3 items' }))
      return { stdout: '', stderr: '', exitCode: 0 }
    })
    let result: { data: unknown; isError?: boolean } | undefined
    mockQueryLoop.mockImplementationOnce(async function* (options) {
      const runSkill = options.tools.get('runBrowserSkill')!
      result = await runSkill.execute(runSkill.inputSchema.parse({ skill: unattended ? 'collect-example' : 'whatever' }), {
        ...options.context,
      })
      yield { type: 'assistant_turn', response: { content: [{ type: 'text', text: 'Fictional completed goal.' }] }, toolResults: [] }
      yield { type: 'turn_complete', response: { content: [{ type: 'text', text: 'Fictional completed goal.' }] } }
    })
    await browserExecutor(tools)({ ...baseParams, callerChannelType: 'workflow' })
    expect(result).toBeDefined()
    if (unattended) {
      expect(result!.isError ?? false, JSON.stringify(result)).toBe(false)
      expect(String(result!.data)).toContain('collected 3 items')
    } else {
      expect(result!.isError).toBe(true)
      expect(String(result!.data)).toContain('unattended')
    }
  })
})

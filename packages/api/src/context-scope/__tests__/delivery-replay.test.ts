import { beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

const mocks = vi.hoisted(() => ({
  findSessionById: vi.fn(),
  getSessionMessages: vi.fn(),
  addSessionMessage: vi.fn(),
  toStampedMessages: vi.fn((messages: unknown[]) => messages),
  findAssistantById: vi.fn(),
  getWorkspaceRoleSystem: vi.fn(async (_userId: string, _workspaceId: string) => 'admin'),
  resolveLiveAccessCeilingSystem: vi.fn(),
  resolveTurnScopeSystem: vi.fn(),
  queryLoop: vi.fn(),
  authorizeAudience: vi.fn(async (input: { scopeEvidence?: object }) => ({ allowed: true, evidence: input.scopeEvidence ?? {} })),
}))

// The audience gate reads live sessions and membership; here it is a seam.
vi.mock('../delivery-authority.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../delivery-authority.js')>()),
  createDeliveryAudienceAuthorizer: () => mocks.authorizeAudience,
}))

// The durable stored writer and completion reconciliation stay off any database (8277).
vi.mock('../../db/conversation-store.js', async importOriginal => (await import('../../turn/__tests__/fixtures/stored-publication.js')).storedPublicationModule(await importOriginal()))
vi.mock('../../db/conversation-publication-recovery.js', async importOriginal => (await import('../../turn/__tests__/fixtures/stored-publication.js')).completionRecoveryModule(await importOriginal()))
vi.mock('../../db/sessions.js', () => ({
  findSessionById: mocks.findSessionById,
  getSessionMessages: mocks.getSessionMessages,
  addSessionMessage: mocks.addSessionMessage,
  toStampedMessages: mocks.toStampedMessages,
  // Turn-kernel lease (the replay holds one like every runner).
  reclaimStaleTurn: async () => false,
  claimTurnLease: async () => 'lease-token',
  claimTurnLeaseOutcome: async () => ({token:'lease-token',turnId:null}),
  touchTurnLease: async () => ({ held: true, cancelRequested: false }),
  releaseTurnLease: async () => true,
  releaseTurnOutcome: async (_session:string,reason:string) => ({turnId:null,reason}),
  TURN_HEARTBEAT_INTERVAL_MS: 20_000,
}))

vi.mock('../../db/users.js', () => ({
  findAssistantById: mocks.findAssistantById,
}))
vi.mock('../../db/workspace-store.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../db/workspace-store.js')>(), getWorkspaceRoleSystem: mocks.getWorkspaceRoleSystem,
}))

vi.mock('../resolve-turn-scope.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../resolve-turn-scope.js')>()),
  formatActiveWorkspaceContext: vi.fn(() => ''),
  resolveLiveAccessCeilingSystem: mocks.resolveLiveAccessCeilingSystem,
  resolveTurnScopeSystem: mocks.resolveTurnScopeSystem,
}))

vi.mock('../../ledger/recorder.js', () => ({
  createTurnLedger: vi.fn(() => ({ ledger: {} })),
}))

vi.mock('../../ledger/runtime.js', () => ({
  getLedgerPayloadStore: vi.fn(() => ({})),
}))

vi.mock('@use-brian/core/engine/query-loop-defaults.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@use-brian/core/engine/query-loop-defaults.js')>()),
  queryLoop: async function* (options: import('@use-brian/agent-runtime/engine/query-loop.js').QueryLoopOptions) {
    for await (const event of mocks.queryLoop(options)) {
      if (options.dispatchOutput) await options.dispatchOutput(options.context, event)
      else yield event
    }
  },
}))

import type { AccessCeiling } from '@use-brian/agent-runtime/security/access-ceiling.js'
import { buildTool, type Tool } from '@use-brian/agent-runtime/tools/types.js'
import { currentAgentAccess } from '../../db/agent-access-context.js'
import { AuthorityChangedError, isAuthorityChangedError } from '../authority-lease.js'
import { createSessionResumeReplay } from '../../routes/session-resume-replay.js'
import type { ResumeReplayParams } from '../../routes/chat.js'

const PROJECT = 'c7077152-5bbf-4bb4-bf6e-929b9104b888'
const SESSION = {
  id: 'session-1',
  userId: 'user-1',
  assistantId: 'assistant-1',
  channelType: 'web',
  channelId: 'web-1',
  contextGroupId: null,
  contextProjectId: PROJECT,
  contextLockedAt: null,
  effectiveClearance: 'confidential',
  contextCompartments: ['product', `project:${PROJECT}`],
}

const ASSISTANT = {
  id: 'assistant-1',
  workspaceId: 'workspace-1',
  kind: 'standard',
  clearance: 'confidential',
  systemPrompt: null,
}

function ceiling(overrides: Partial<AccessCeiling> = {}): AccessCeiling {
  return {
    workspaceId: 'workspace-1',
    userId: 'user-1',
    clearance: 'confidential',
    compartments: ['product'],
    mutationCompartments: ['product'],
    projectIds: [PROJECT],
    visibilityAssistantIds: ['assistant-1'],
    ...overrides,
  }
}

function turnScope(access: AccessCeiling) {
  return {
    access: {
      ...access,
      assistantId: 'assistant-1',
      assistantKind: 'standard',
    },
    effectiveCompartments: access.compartments,
    effectiveProjectIds: access.projectIds,
    // The resolver's write defaults are concrete labels, never an unbounded grant.
    writeCompartments: access.mutationCompartments ?? ['product'],
    writeProjectIds: access.projectIds ?? [PROJECT],
    activeGroupId: null,
    activeProjectId: null,
    activeTeam: null,
    activeProject: null,
  }
}

function params(overrides: Partial<ResumeReplayParams> = {}): ResumeReplayParams {
  return {
    sessionId: 'session-1',
    approvalId: 'approval-1',
    suspendedToolName: 'sendThing',
    suspendedToolInput: { value: 'hello' },
    loopStepIndex: 2,
    startingAccessCeiling: ceiling(),
    approvalStatus: 'approved',
    rejectReason: null,
    answerText: null,
    approvalKind: 'tool_invocation',
    ...overrides,
  }
}

function replay(tools: Tool[] = []) {
  return createSessionResumeReplay({
    provider: {} as never,
    resolveWorkspaceCustomLlm: null,
    resolveWorkspaceByoGeminiKey: null,
    buildWorkspaceProvider: null,
    tools: new Map(tools.map((tool) => [tool.name, tool])),
    systemPrompt: 'system',
  })
}

function completedTurn() {
  mocks.queryLoop.mockImplementation(async function* () {
    yield {
      type: 'turn_complete',
      response: {
        role: 'assistant',
        content: [{ type: 'text', text: 'done' }],
        model: 'gemini-flash',
      },
    }
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.findSessionById.mockResolvedValue(SESSION)
  mocks.findAssistantById.mockResolvedValue(ASSISTANT)
  mocks.getSessionMessages.mockResolvedValue([])
  mocks.addSessionMessage.mockResolvedValue(undefined)
  const current = ceiling()
  mocks.resolveLiveAccessCeilingSystem.mockResolvedValue(current)
  mocks.resolveTurnScopeSystem.mockResolvedValue(turnScope(current))
  completedTurn()
})

describe('[COMP:api/scope-delivery-replay] persisted replay authority', () => {
  it('refuses a legacy checkpoint before loading session state or generating output', async () => {
    await expect(replay()(params({ startingAccessCeiling: undefined }))).rejects.toMatchObject({
      code: 'session_resume_authority_unavailable',
    })
    expect(mocks.findSessionById).not.toHaveBeenCalled()
    expect(mocks.queryLoop).not.toHaveBeenCalled()
    expect(mocks.addSessionMessage).not.toHaveBeenCalled()
  })

  it('refuses a saved principal that does not own the suspended session', async () => {
    mocks.findSessionById.mockResolvedValue({ ...SESSION, userId: 'other-user' })
    await expect(replay()(params())).rejects.toMatchObject({
      code: 'session_resume_authority_unavailable',
    })
    expect(mocks.resolveLiveAccessCeilingSystem).not.toHaveBeenCalled()
    expect(mocks.queryLoop).not.toHaveBeenCalled()
  })

  it('keeps an expanded current grant pinned to the starting ceiling', async () => {
    const expanded = ceiling({
      compartments: null,
      mutationCompartments: null,
      projectIds: null,
      visibilityAssistantIds: null,
    })
    mocks.resolveLiveAccessCeilingSystem.mockResolvedValue(expanded)
    mocks.resolveTurnScopeSystem.mockResolvedValue(turnScope(expanded))
    let executionAccess: ReturnType<typeof currentAgentAccess>
    const tool = buildTool({
      name: 'sendThing',
      description: 'fixed test operation',
      inputSchema: z.object({ value: z.string() }),
      isReadOnly: false,
      isConcurrencySafe: false,
      async execute() {
        executionAccess = currentAgentAccess()
        return { data: 'sent' }
      },
    })

    await expect(replay([tool])(params())).resolves.toBe('completed')
    expect(executionAccess).toMatchObject({
      compartments: ['product'],
      mutationCompartments: ['product'],
      projectIds: [PROJECT],
      visibilityAssistantIds: ['assistant-1'],
    })
    expect(mocks.queryLoop.mock.calls[0]?.[0].context).toMatchObject({
      compartments: ['product'],
      mutationCompartments: ['product'],
      projectIds: [PROJECT],
    })
  })

  it('refuses a contraction before tool, history, model or persistence work', async () => {
    const contracted = ceiling({ compartments: [], mutationCompartments: [] })
    mocks.resolveLiveAccessCeilingSystem.mockResolvedValue(contracted)
    mocks.resolveTurnScopeSystem.mockResolvedValue(turnScope(contracted))
    const execute = vi.fn(async () => ({ data: 'sent' }))
    const tool = buildTool({
      name: 'sendThing',
      description: 'fixed test operation',
      inputSchema: z.object({ value: z.string() }),
      isReadOnly: false,
      isConcurrencySafe: false,
      execute,
    })

    await expect(replay([tool])(params())).rejects.toMatchObject({
      code: 'session_resume_authority_unavailable',
    })
    expect(execute).not.toHaveBeenCalled()
    expect(mocks.getSessionMessages).not.toHaveBeenCalled()
    expect(mocks.queryLoop).not.toHaveBeenCalled()
    expect(mocks.addSessionMessage).not.toHaveBeenCalled()
  })

  it('keeps the original actor and uses the separately verified admin approval on replay', async () => {
    const execute = vi.fn(async (_input, context: import('@use-brian/agent-runtime/tools/types.js').ToolContext) => {
      expect(context.userId).toBe('user-1')
      expect(context.approvedToolInvocation).toEqual({ approvalId: 'approval-1', approverUserId: 'admin-1', toolName: 'sendThing' })
      return { data: 'sent' }
    })
    const tool = buildTool({ name: 'sendThing', description: 'test operation', inputSchema: z.object({ value: z.string() }),
      isReadOnly: false, isConcurrencySafe: false, execute })
    await expect(replay([tool])(params({ startingResponderAssistantId:'assistant-1',approvalAssistantId:'assistant-1',
      approvalActorUserId:'admin-1' }))).resolves.toBe('completed')
    expect(execute).toHaveBeenCalledOnce()
    expect(mocks.getWorkspaceRoleSystem).toHaveBeenCalledWith('admin-1', 'workspace-1')
  })

  it('withholds a possibly executed tool result after mid-operation revocation', async () => {
    let current = ceiling()
    mocks.resolveLiveAccessCeilingSystem.mockImplementation(async () => current)
    const tool = buildTool({
      name: 'sendThing',
      description: 'fixed test operation',
      inputSchema: z.object({ value: z.string() }),
      isReadOnly: false,
      isConcurrencySafe: false,
      async execute() {
        current = ceiling({ compartments: [], mutationCompartments: [] })
        return { data: 'provider accepted the request' }
      },
    })

    const error = await replay([tool])(params()).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(AuthorityChangedError)
    expect(error).toMatchObject({ operationMayHaveExecuted: true, retrySafe: false })
    expect(mocks.getSessionMessages).not.toHaveBeenCalled()
    expect(mocks.queryLoop).not.toHaveBeenCalled()
    expect(mocks.addSessionMessage).not.toHaveBeenCalled()
  })

  it('saves no continuation output its session audience cannot receive', async () => {
    mocks.authorizeAudience.mockImplementationOnce(async () => ({
      allowed: false, reason: 'delivery_audience_unverified', diagnostic: 'user_visibility',
    }) as never)
    mocks.queryLoop.mockImplementation(async function* () {
      yield {
        type: 'turn_complete',
        response: { role: 'assistant', content: [{ type: 'text', text: 'personal result' }], model: 'gemini-flash' },
      }
    })
    const error = await replay()(params({
      suspendedToolName: 'askQuestion',
      suspendedToolInput: { question: 'Which one?' },
      approvalKind: 'question',
      answerText: 'the first',
    })).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ reason: 'delivery_audience_unverified', diagnostic: 'user_visibility' })
    // The captured answer remains authorized input. Audience refusal publishes no assistant row.
    expect(mocks.addSessionMessage.mock.calls).toEqual([[
      expect.objectContaining({ role: 'system', content: [
        expect.objectContaining({ type: 'text', text: expect.stringContaining('The user answered: the first') }),
      ] }),
    ]])
  })

  it('withholds a completed model event when authority changes before persistence', async () => {
    let current = ceiling()
    mocks.resolveLiveAccessCeilingSystem.mockImplementation(async () => current)
    mocks.queryLoop.mockImplementation(async function* () {
      current = ceiling({ compartments: [], mutationCompartments: [] })
      yield {
        type: 'turn_complete',
        response: {
          role: 'assistant',
          content: [{ type: 'text', text: 'restricted result' }],
          model: 'gemini-flash',
        },
      }
    })

    const error = await replay()(params({
      suspendedToolName: 'askQuestion',
      suspendedToolInput: { question: 'Which one?' },
      approvalKind: 'question',
      answerText: 'the first',
    })).catch((caught: unknown) => caught)
    // The kernel's canonical output admission on the resume's own execution
    // refuses the event first (as on every lane), before the sink or publication.
    expect(isAuthorityChangedError(error)).toBe(true)
    expect(error).toMatchObject({ retrySafe: false })
    expect((error as { operationMayHaveExecuted?: unknown }).operationMayHaveExecuted).not.toBe(true)
    expect(mocks.addSessionMessage).toHaveBeenCalledTimes(1)
    expect(mocks.addSessionMessage).toHaveBeenCalledWith(expect.objectContaining({ role: 'system' }))
    expect(mocks.addSessionMessage).not.toHaveBeenCalledWith(expect.objectContaining({ role: 'assistant' }))
  })
})

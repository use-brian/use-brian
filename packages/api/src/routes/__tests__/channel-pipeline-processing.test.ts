import { createExecutionContext } from '@use-brian/agent-runtime/security/execution-context.js'
import { SourceProtocolError } from '@use-brian/brian-app/connector'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  persist: vi.fn(), history: vi.fn(),
  current: vi.fn(),
  audience: vi.fn(),
  budget: vi.fn(),
  markDowngradeNotice: vi.fn(),
  claim: vi.fn(), release: vi.fn(),
}))

vi.mock('../../db/sessions.js', async original => ({
  ...(await original<typeof import('../../db/sessions.js')>()),
  findOrCreateSession: vi.fn(async () => ({ id: 'session', visibility: 'personal', channelType: 'feishu' })),
  addSessionMessage: mocks.persist, getSessionMessages: mocks.history,
  claimTurnLeaseOutcome: mocks.claim,
  releaseTurnOutcome: mocks.release,
  markDowngradeNoticeSent: mocks.markDowngradeNotice,
  touchTurnLease: vi.fn(async () => ({ held: true, cancelRequested: false })),
}))
vi.mock('../../db/workspace-store.js', async original => ({
  ...(await original<typeof import('../../db/workspace-store.js')>()),
  getWorkspaceRoleSystem: vi.fn(async () => 'member'),
  getWorkspacePlan: vi.fn(async () => 'pro'),
}))
vi.mock('../../billing-party.js', () => ({ billingPartyForAssistant: vi.fn(async () => 'owner') }))
vi.mock('../../channel-room/room.js', async original => ({
  ...(await original<typeof import('../../channel-room/room.js')>()),
  resolveRoomBinding: vi.fn(async () => null),
}))
vi.mock('../../context-scope/execution-context.js', async original => ({
  ...(await original<typeof import('../../context-scope/execution-context.js')>()),
  resolveExecutionContextSystem: vi.fn(async (input: { workspaceId?: string | null; sessionId?: string }) => ({
    turnScope: {
      access: { userId: 'user', workspaceId: input.workspaceId, clearance: 'internal', compartments: [], projectIds: [] },
      effectiveCompartments: [], writeCompartments: [], effectiveProjectIds: [], writeProjectIds: [],
    },
    executionContext: createExecutionContext({
      identity: { kind: 'attended', principal: { kind: 'workspace_member', userId: 'user', authenticationKind: 'native_session' } },
      ownership: input.workspaceId ? { kind: 'workspace', workspaceId: input.workspaceId } : { kind: 'personal', ownerUserId: 'user' },
      access: { userId: 'user', workspaceId: input.workspaceId ?? '', assistantId: 'assistant', assistantKind: 'standard',
        clearance: 'internal', compartments: [], mutationCompartments: [], projectIds: [], visibilityAssistantIds: ['assistant'] },
      writeDefaults: { compartments: [], projectIds: [] },
      authority: { assertCurrent: mocks.current, async execute(operation) { await mocks.current(); return operation() } },
      lifecycle: { sessionId: input.sessionId ?? 'session', channelType: 'feishu', channelId: 'conversation', abortSignal: new AbortController().signal },
    }),
  })),
}))
vi.mock('../../context-scope/delivery-authority.js', async original => {
  const actual = await original<typeof import('../../context-scope/delivery-authority.js')>()
  const pinOriginalReplyRecipients: typeof actual.pinOriginalReplyRecipients = async input => async scopeEvidence => {
    const decision = await mocks.audience({ ...input, scopeEvidence })
    if (!decision.allowed) throw new actual.DeliveryAudienceUnverifiedError(decision.detail, decision.diagnostic, decision)
    return decision.evidence
  }
  return { ...actual, createDeliveryAudienceAuthorizer: () => mocks.audience, pinOriginalReplyRecipients }
})
vi.mock('../route-helpers.js', async original => ({
  ...(await original<typeof import('../route-helpers.js')>()), checkUsageBudget: mocks.budget,
}))

import { processChannelMessage, type ChannelPipelineParams } from '../channel-pipeline.js'
import { channelConfirmations } from '../channel-interactions.js'
import { channelUserErrorText } from '../_channel-error-text.js'
import { AuthorityChangedError } from '../../context-scope/authority-lease.js'
import { recordSourceVerificationFailure } from '../../context-scope/delivery-failure.js'
import type { ChannelIntegrationStore } from '../../db/channel-integrations.js'

const scope = { channelType: 'feishu', integrationId: 'integration', conversationId: 'conversation', senderId: 'sender' }

function turn() {
  const hooks = {
    onProcessingStart: vi.fn(async () => {}),
    onCleanup: vi.fn(async () => {}),
    sendResponse: vi.fn(async () => {}),
    sendError: vi.fn(async (_error: Error) => {}),
  }
  const params = {
    admittedAnswerContext: { kind: 'continue' },
    interactionScope: scope,
    abortController: new AbortController(),
    assistant: { id: 'assistant', workspaceId: null, clearance: 'internal' },
    userId: 'user', ownerId: 'owner', isIdentified: true,
    channelType: 'feishu', channelId: 'conversation', isGroupChat: false,
    messageText: 'What is in progress?', userContentBlocks: [{ type: 'text', text: 'What is in progress?' }],
    hooks,
  } as unknown as ChannelPipelineParams
  return { params, hooks }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.claim.mockResolvedValue({ token: "processing-token", turnId: "a".repeat(64) })
  mocks.release.mockImplementation(async (_id, reason) => ({ turnId: "a".repeat(64), reason }))
  mocks.current.mockResolvedValue(undefined)
  mocks.audience.mockResolvedValue({ allowed: true, evidence: { sensitivity: 'public', compartments: [], projectIds: [] } })
  mocks.budget.mockResolvedValue({ status: 'ok' })
})

describe('[COMP:api/channel-pipeline-audience-refusal] processing feedback lifetime', () => {
  afterEach(() => { vi.unstubAllEnvs() })

  it('keeps Stop live while another conversation holds the only channel slot', async () => {
    vi.stubEnv('CHANNEL_MESSAGE_CONCURRENCY', '1')
    let unblock!: () => void
    const blocked = new Promise<void>(resolve => { unblock = resolve })
    mocks.current.mockImplementationOnce(async () => { await blocked; throw new AuthorityChangedError(true) })
    const first = processChannelMessage(turn().params)
    try {
      await vi.waitFor(() => expect(mocks.current).toHaveBeenCalledOnce())
      const other = turn()
      const otherScope = { ...scope, conversationId: 'other' }
      const queued = processChannelMessage({ ...other.params, channelId: 'other', interactionScope: otherScope })
      expect(channelConfirmations.handle(otherScope, { kind: 'text', text: 'stop' }).handled).toBe(true)
      await queued
      expect(other.hooks.onProcessingStart).not.toHaveBeenCalled()
      expect(mocks.current).toHaveBeenCalledOnce()
    } finally {
      unblock()
      await first
    }
  })

  it('reports a real authority refusal once without starting model context or a successful reply', async () => {
    const refusal = new AuthorityChangedError(true)
    refusal.message = 'PRIVATE connector state'
    mocks.current.mockRejectedValue(refusal)
    const { params, hooks } = turn()
    await processChannelMessage(params)
    expect(hooks.sendError).toHaveBeenCalledExactlyOnceWith(refusal)
    expect(channelUserErrorText(hooks.sendError.mock.calls[0][0])).toContain('before asking again')
    expect(channelUserErrorText(refusal)).not.toContain('PRIVATE')
    expect(hooks.sendResponse).not.toHaveBeenCalled()
    expect(hooks.onCleanup).toHaveBeenCalledOnce()
    expect(mocks.history).not.toHaveBeenCalled()
    expect(channelConfirmations.handle(scope, { kind: 'text', text: 'stop' }).handled).toBe(false)
  })

  it('does not replace an explicit Stop with an authority failure notice', async () => {
    const { params, hooks } = turn()
    mocks.current.mockImplementation(async () => {
      params.abortController.abort()
      throw new AuthorityChangedError()
    })
    await processChannelMessage(params)
    expect(hooks.sendError).not.toHaveBeenCalled()
    expect(hooks.sendResponse).not.toHaveBeenCalled()
    expect(hooks.onCleanup).toHaveBeenCalledOnce()
    expect(mocks.history).not.toHaveBeenCalled()
  })

  it.each([false, true])('carries safe verifier diagnostics from the actual authorizer into the receiving analytics event and notice (protocol error: %s)', async protocol => {
    const { createDeliveryAudienceAuthorizer } = await vi.importActual<typeof import('../../context-scope/delivery-authority.js')>('../../context-scope/delivery-authority.js')
    const sourceFailure = protocol ? new SourceProtocolError('source_unavailable') : new Error('PRIVATE source metadata')
    Object.assign(sourceFailure, {
      cause: Object.assign(new Error('PRIVATE SQL statement'), { code: '57014', detail: 'PRIVATE row' }),
      diagnostic: 'source_unverifiable', verificationPhase: 'native_proof',
    })
    if (protocol) recordSourceVerificationFailure(sourceFailure, 'source_pin', 'deliver')
    mocks.audience.mockImplementation(createDeliveryAudienceAuthorizer({
      integrationStore: {
        getCredentialsForAssistantSystem: async () => ({ config: { deliveryAudienceBindings: [{
          version: 1, channelId: 'conversation', audienceType: 'individual', clearance: 'internal',
          compartments: [], projectIds: [], approvedByUserId: 'admin', approvedAt: '2026-01-01T00:00:00Z',
        }] } }),
      } as unknown as ChannelIntegrationStore,
      findChannelSession: async () => null,
      getWorkspaceRole: async () => 'admin',
      validateEvidence: async () => { throw sourceFailure },
    }))
    const { params, hooks } = turn()
    const logEvent = vi.fn()
    params.analytics = { logEvent } as unknown as ChannelPipelineParams['analytics']
    await processChannelMessage(params)
    expect(logEvent).toHaveBeenCalledOnce()
    expect(logEvent.mock.calls[0][0]).toEqual({
      userId: 'user', assistantId: 'assistant', sessionId: 'session', channelType: 'feishu', eventName: 'chat_route_error',
      metadata: { error_type: 'DeliveryAudienceUnverifiedError', stage: 'pre_generation', denial_diagnostic: 'source_unverifiable',
        verification_phase: protocol ? 'source_pin' : 'native_proof', verification_sqlstate_class: '57',
        ...(protocol ? { source_protocol_code: 'source_unavailable', source_verification_action: 'deliver' } : {}) },
    })
    expect(JSON.stringify(logEvent.mock.calls)).not.toContain('PRIVATE')
    expect(hooks.sendError).toHaveBeenCalledOnce()
    const error = hooks.sendError.mock.calls[0][0]
    expect(error).toMatchObject({ reason: 'delivery_audience_unverified', retrySafe: false, detail: undefined })
    expect(channelUserErrorText(error)).toContain("show the result in this chat")
    expect(hooks.sendResponse).not.toHaveBeenCalled()
    expect(hooks.onProcessingStart).not.toHaveBeenCalled()
    expect(hooks.onCleanup).toHaveBeenCalledOnce()
    expect(mocks.history).not.toHaveBeenCalled()
  })

  it('shows progress while setup is pending and cleans it once when setup fails', async () => {
    const failure = new Error('Synthetic append failure')
    let rejectAppend!: (error: Error) => void
    mocks.persist.mockImplementation(() => new Promise((_resolve, reject) => { rejectAppend = reject }))
    const { params, hooks } = turn()
    const running = processChannelMessage(params)
    const outcome = running.then(() => null, error => error)
    await vi.waitFor(() => expect(mocks.persist).toHaveBeenCalledOnce())
    expect(hooks.onProcessingStart).toHaveBeenCalledOnce()
    expect(mocks.audience).toHaveBeenCalledOnce() // The slot wait preserves the original recipient.
    expect(mocks.history).not.toHaveBeenCalled()
    expect(hooks.onCleanup).not.toHaveBeenCalled()
    rejectAppend(failure)
    expect(await outcome).toBe(failure)
    expect(hooks.onCleanup).toHaveBeenCalledOnce()
    expect(channelConfirmations.handle(scope, { kind: 'text', text: 'stop' }).handled).toBe(false)
  })

  it('cleans a partially failed start and unregisters even when cleanup fails', async () => {
    const { params, hooks } = turn()
    hooks.onProcessingStart.mockRejectedValue(new Error('Synthetic progress failure'))
    hooks.onCleanup.mockRejectedValue(new Error('Synthetic cleanup failure'))
    await expect(processChannelMessage(params)).rejects.toThrow('Synthetic cleanup failure')
    expect(hooks.onCleanup).toHaveBeenCalledOnce()
    expect(mocks.history).not.toHaveBeenCalled()
    expect(channelConfirmations.handle(scope, { kind: 'text', text: 'stop' }).handled).toBe(false)
  })

  it('renders billing recovery and does not start progress for a blocked budget', async () => {
    mocks.budget.mockResolvedValue({ status: 'blocked' })
    const { params, hooks } = turn()
    params.assistant.workspaceId = 'workspace'
    params.usageStore = {} as ChannelPipelineParams['usageStore']
    await processChannelMessage(params)
    expect(hooks.sendError).toHaveBeenCalledOnce()
    expect(channelUserErrorText(hooks.sendError.mock.calls[0][0])).toContain('The workspace owner can pick a plan at usebrian.ai/plans')
    expect(hooks.onProcessingStart).not.toHaveBeenCalled()
    expect(mocks.history).not.toHaveBeenCalled()
  })

  it('keeps the standard-model usage notice on the billing downgrade hook', async () => {
    const resetsAt = '2027-01-01T00:00:00Z'
    mocks.budget.mockResolvedValue({ status: 'downgraded', resetsAt })
    const { params, hooks } = turn()
    params.assistant.workspaceId = 'workspace'
    params.usageStore = {} as ChannelPipelineParams['usageStore']
    params.modelAlias = 'pro'
    const onDowngraded = vi.fn(async () => 'notice-id')
    params.hooks.onDowngraded = onDowngraded
    hooks.onProcessingStart.mockImplementation(async () => { params.abortController.abort() })

    await processChannelMessage(params)

    expect(onDowngraded).toHaveBeenCalledExactlyOnceWith(resetsAt)
    expect(mocks.markDowngradeNotice).toHaveBeenCalledExactlyOnceWith('session', 'notice-id')
    expect(hooks.sendError).not.toHaveBeenCalled()
  })

  it('does not start progress when Stop arrives during audience admission', async () => {
    const { params, hooks } = turn()
    mocks.audience.mockImplementation(async () => {
      params.abortController.abort()
      return { allowed: true, evidence: { sensitivity: 'public', compartments: [], projectIds: [] } }
    })
    await processChannelMessage(params)
    expect(hooks.onProcessingStart).not.toHaveBeenCalled()
    expect(mocks.history).not.toHaveBeenCalled()
  })

  it('cleans up without starting setup when Stop arrives during progress delivery', async () => {
    const { params, hooks } = turn()
    hooks.onProcessingStart.mockImplementation(async () => { params.abortController.abort() })
    await processChannelMessage(params)
    expect(hooks.onCleanup).toHaveBeenCalledOnce()
    expect(mocks.history).not.toHaveBeenCalled()
  })
})

import { createWhatsAppAdapter } from '@use-brian/channels'
import { beforeEach, describe, expect, it, vi } from 'vitest'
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
import { z } from 'zod'
import { buildTool } from '@use-brian/agent-runtime/tools/types.js'
const { send, execute } = vi.hoisted(() => ({ send: vi.fn(async () => 'posted'), execute: vi.fn(async () => ({ data: 'done' })) }))
vi.mock('@use-brian/channels', async (original) => ({ ...(await original<typeof import('@use-brian/channels')>()),
  createTelegramAdapter: vi.fn(() => ({ sendMessage: send })), createSlackAdapter: vi.fn(() => ({ sendMessage: send })),
  createFeishuAdapter: vi.fn(() => ({ sendMessage: send })), createMsTeamsAdapter: vi.fn(() => ({ sendMessage: send })),
  createCustomAdapter: vi.fn(() => ({ sendMessage: send })), createWhatsAppAdapter: vi.fn(() => ({ sendMessage: send })),
}))
vi.mock('../../db/sessions.js', () => ({
  findOrCreateSession: vi.fn(async () => ({ id: 'session' })),
  addSessionMessage: vi.fn(async () => ({ id: 'row' })),
  setSessionMessageChannelId: vi.fn(async () => {}),
}))
// No group here has converged into a room ([COMP:api/channel-room] covers that).
vi.mock('../../channel-room/room.js', () => ({ findRoomForDelivery: vi.fn(async () => null) }))
vi.mock('../../db/workspace-store.js', () => ({ getWorkspaceRoleSystem: vi.fn(async () => 'member') }))
vi.mock('../../feishu/client.js', () => ({ createFeishuApi: vi.fn(() => ({})) }))
vi.mock('../../context-scope/resolve-turn-scope.js', async original => {
  // The merged inbound path builds a full execution context and rechecks its lease.
  const access = { workspaceId: 'workspace', userId: 'actor', assistantId: 'assistant', assistantKind: 'standard', clearance: 'internal', compartments: [], mutationCompartments: [], projectIds: [], visibilityAssistantIds: ['assistant'] }
  return {
    ...await original<typeof import('../../context-scope/resolve-turn-scope.js')>(),
    resolveTurnScopeSystem: vi.fn(async () => ({ access, activeGroupId: null, activeProjectId: null, effectiveCompartments: [], effectiveProjectIds: [], writeCompartments: [], writeProjectIds: [] })),
    resolveLiveAccessCeilingSystem: vi.fn(async () => access),
  }
})
vi.mock('../mcp-bridge.js', () => ({ buildWorkflowToolRegistry: vi.fn() }))
vi.mock('../channel-delivery.js', async importOriginal => ({
  ...await importOriginal<typeof import('../channel-delivery.js')>(),
  resolveWorkflowDeliveryDestination: vi.fn(async ({ channelId }) => ({ channelId, binding: 'Fixture question destination', sharedAudience: false,
    scope: { clearance: 'internal', compartments: [], projectIds: [] }, isCurrent: async () => true })),
}))
import { buildWorkflowToolRegistry } from '../mcp-bridge.js'
vi.mock('../../db/client.js', async (original) => ({ ...(await original<typeof import('../../db/client.js')>()), query: vi.fn(async () => ({ rows: [{ channel_id: 'peer@s.whatsapp.net' }] })) }))
import { query } from '../../db/client.js'
import { findOrCreateSession, addSessionMessage } from '../../db/sessions.js'
import type { AuthorizeDeliveryAudience } from '../../context-scope/delivery-authority.js'
import { createWorkflowChannelDelivery, resolveWorkflowDeliveryDestination, type WorkflowChannelDeliveryOptions } from '../channel-delivery.js'
import { maybeHandleChannelWorkflowContext, type ChannelWorkflowContextParams } from '../../routes/channel-workflow-context.js'
import type { ChannelIntegrationStore } from '../../db/channel-integrations.js'
import type { ChannelQuestion, ChannelQuestionStore } from '../channel-questions.js'
function fixture(channelType: 'telegram' | 'slack' | 'feishu' | 'msteams' | 'custom' | 'whatsapp', notifications = false) {
  let row: ChannelQuestion | undefined
  const token = 'a'.repeat(24)
  const store: ChannelQuestionStore = {
    create: vi.fn(async (input) => { row = { ...input, token, messageId: null, available: true }; return token }),
    attach: vi.fn(async (_token, messageId) => { row!.messageId = messageId }),
    find: vi.fn(async (address, selector) => {
      if (!row?.messageId || !Object.entries(address).every(([key, value]) => row![key as keyof ChannelQuestion] === value)) return []
      if (selector.token) return selector.token === row.token ? [row] : []
      if (selector.messageId) return [row.messageId, row.threadRef].includes(selector.messageId) ? [row] : []
      return row.available ? [row] : []
    }),
    isQuestionMessage: vi.fn(async (_integration, _channel, messageId) => !!row && [row.messageId, row.threadRef].includes(messageId)),
    consume: vi.fn(async () => { if (!row?.available) return false; row.available = false; return true }),
  }
  const channelId = channelType === 'whatsapp' ? 'peer@s.whatsapp.net' : 'peer'
  const threadRef = channelType === 'slack' || channelType === 'feishu' ? 'native-root' : undefined
  const params: ChannelWorkflowContextParams = { userId: 'actor', isIdentified: true, integrationId: 'integration', channelType, channelId,
    assistant: { id: 'assistant', workspaceId: 'workspace', ownerUserId: 'owner', kind: 'standard', name: 'A', clearance: 'internal', systemPrompt: null },
    messageText: '', questionStore: store, connectorStore: {} as never, mcpSettingsStore: {} as never,
  }
  const integrationStore = { getCredentialsForAssistantIntegrationSystem: vi.fn(async () => ({ id: 'integration', channelId: 'account', credentials: { bot_token: 'token' }, config: { msteamsServiceUrl: 'https://teams.example' } })) } as unknown as ChannelIntegrationStore
  const deliver = (options: Partial<WorkflowChannelDeliveryOptions> = {}, scopeEvidence?: import('@use-brian/agent-runtime/security/context-scope.js').ScopeEvidence) => createWorkflowChannelDelivery({ integrationStore, questionStore: store, customChannelStore: { enqueue: vi.fn() }, waConnectorUrl: 'http://connector', waConnectorSecret: 'secret', ...options })({
    workspaceId: 'workspace', assistantId: 'assistant', userId: 'actor', channelType, channelId: notifications ? 'notifications' : channelId, channelIntegrationId: 'integration', text: '', threadRef, scopeEvidence,
    question: { question: 'Where?', options: ['dev', 'prod'], allowCustom: false },
    questionResponse: { toolName: 'pinned_answer', arguments: { version: 7 }, answerField: 'answer' },
  })
  return { params, store, integrationStore, deliver, token, nativeReply: threadRef ?? 'posted' }
}
beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(buildWorkflowToolRegistry).mockResolvedValue(new Map([['pinned_answer', buildTool({ name: 'pinned_answer', description: '', inputSchema: z.object({ version: z.literal(7), answer: z.enum(['dev', 'prod']) }), requiresConfirmation: false, isConcurrencySafe: false, isReadOnly: false, execute })]]))
})
describe('durable question delivery → scoped inbound → pinned action', () => {
  it.each(['telegram', 'slack', 'feishu', 'msteams', 'custom', 'whatsapp'] as const)('round trips typed reference/numeric choice on %s without a quoted message ID', async (channelType) => {
    const f = fixture(channelType)
    expect(await f.deliver()).toMatchObject({ status: 'delivered' })
    expect(send).toHaveBeenCalledWith(f.params.channelId, expect.objectContaining({ text: expect.stringContaining(`wq:${f.token} <answer>`) }), ...(channelType === 'telegram' || channelType === 'slack' || channelType === 'feishu' ? [channelType === 'telegram' ? undefined : { threadTs: 'native-root' }] : []))
    const p = { ...f.params, messageText: `wq:${f.token} 2`, allowUnthreaded: false }
    expect(await maybeHandleChannelWorkflowContext(p)).toBe('Your answer was sent.')
    expect(execute).toHaveBeenCalledExactlyOnceWith({ version: 7, answer: 'prod' }, expect.objectContaining({ userId: 'actor', channelType }))
    expect(await maybeHandleChannelWorkflowContext(p)).toContain('already answered')
    expect(execute).toHaveBeenCalledOnce()
  })
  it.each(['telegram', 'slack', 'feishu', 'msteams', 'custom', 'whatsapp'] as const)('round trips native reply/label on %s and does not hijack an unrelated quoted message', async (channelType) => {
    const f = fixture(channelType)
    await f.deliver()
    expect(await maybeHandleChannelWorkflowContext({ ...f.params, messageText: 'prod', replyToMessageId: 'unrelated' })).toBeNull()
    expect(execute).not.toHaveBeenCalled()
    expect(await maybeHandleChannelWorkflowContext({ ...f.params, messageText: 'PROD', replyToMessageId: f.nativeReply })).toBe('Your answer was sent.')
    expect(execute).toHaveBeenCalledExactlyOnceWith({ version: 7, answer: 'prod' }, expect.objectContaining({ channelType }))
  })
  it('leaves a recognized question unclaimed if its destination contracts during tool preparation', async () => {
    const f = fixture('slack')
    await f.deliver()
    let current = true
    vi.mocked(resolveWorkflowDeliveryDestination).mockResolvedValueOnce({ channelId: f.params.channelId, binding: 'Fixture question destination', sharedAudience: false,
      scope: { clearance: 'internal', compartments: [], projectIds: [] }, session:{id:'delivery-session',anchorKind:'none'}, isCurrent: async () => current })
    vi.mocked(buildWorkflowToolRegistry).mockImplementationOnce(async () => { current = false; return new Map() })
    expect(await maybeHandleChannelWorkflowContext({ ...f.params, messageText: `wq:${f.token} 2` })).toContain('unavailable')
    expect(f.store.consume).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })
})

const scopeEvidence = { sensitivity: 'internal' as const, compartments: ['restricted'], projectIds: [] }
describe('scoped workflow question authorization compatibility', () => {
  it.each(['telegram', 'slack', 'feishu', 'msteams', 'custom', 'whatsapp'] as const)('denies %s without a transcript, question/token, attachment or send', async (channelType) => {
    const f = fixture(channelType, channelType === 'whatsapp')
    const authorize = vi.fn<AuthorizeDeliveryAudience>(async () => ({ allowed: false, reason: 'delivery_audience_unverified' }))
    expect(await f.deliver({ authorizeDeliveryAudience: authorize }, scopeEvidence)).toEqual({ status: 'skipped', channelType, reason: 'delivery_audience_unverified' })
    expect(authorize).toHaveBeenCalledExactlyOnceWith({ workspaceId: 'workspace', assistantId: 'assistant', userId: 'actor', channelType, channelId: f.params.channelId, channelIntegrationId: 'integration', recipientType: undefined, scopeEvidence,
      ...((channelType === 'slack' || channelType === 'feishu') && { sessionChannelId: f.params.channelId + ':thread:native-root' }) })
    expect(findOrCreateSession).not.toHaveBeenCalled()
    expect(addSessionMessage).not.toHaveBeenCalled()
    expect(f.store.create).not.toHaveBeenCalled()
    expect(f.store.attach).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })
  it('uses the authorized WhatsApp JID/integration for question binding, transcript and send', async () => {
    const f = fixture('whatsapp', true)
    const authorize = vi.fn<AuthorizeDeliveryAudience>(async () => {
      expect(query).toHaveBeenCalledWith(expect.stringMatching(/user_id\s*=\s*\$2/), ['assistant', 'actor', 'whatsapp'])
      expect(findOrCreateSession).not.toHaveBeenCalled()
      expect(addSessionMessage).not.toHaveBeenCalled()
      expect(f.store.create).not.toHaveBeenCalled()
      expect(send).not.toHaveBeenCalled()
      return { allowed: true, evidence: scopeEvidence }
    })
    expect(await f.deliver({ authorizeDeliveryAudience: authorize }, scopeEvidence)).toEqual({ status: 'delivered', channelType: 'whatsapp', channelId: f.params.channelId, messageId: 'posted' })
    expect(authorize).toHaveBeenCalledExactlyOnceWith({ workspaceId: 'workspace', assistantId: 'assistant', userId: 'actor', channelType: 'whatsapp', channelId: f.params.channelId, channelIntegrationId: 'integration', recipientType: undefined, scopeEvidence })
    expect(f.integrationStore.getCredentialsForAssistantIntegrationSystem).toHaveBeenCalledExactlyOnceWith('workspace', 'assistant', 'integration', 'whatsapp', f.params.channelId)
    expect(findOrCreateSession).toHaveBeenCalledExactlyOnceWith({ assistantId: 'assistant', userId: 'actor', channelType: 'whatsapp', channelId: f.params.channelId, providerGroup: false })
    expect(addSessionMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: 'session', role: 'assistant', content: [{ type: 'text', text: expect.stringContaining('Where?') }] }))
    expect(f.store.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ workspaceId: 'workspace', assistantId: 'assistant', userId: 'actor', integrationId: 'integration', channelId: f.params.channelId, response: { toolName: 'pinned_answer', arguments: { version: 7 }, answerField: 'answer' } }))
    expect(createWhatsAppAdapter).toHaveBeenCalledExactlyOnceWith({ connectorUrl: 'http://connector', connectorSecret: 'secret', connectionId: 'account' })
    expect(send).toHaveBeenCalledExactlyOnceWith(f.params.channelId, expect.objectContaining({ text: expect.stringContaining(`wq:${f.token}`) }))
    expect(f.store.attach).toHaveBeenCalledExactlyOnceWith(f.token, 'posted')
    expect(await maybeHandleChannelWorkflowContext({ ...f.params, messageText: `wq:${f.token} 2` })).toBe('Your answer was sent.')
  })
})

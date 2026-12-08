/**
 * [COMP:tools/agentmail] AgentMail injection follows Channel handler scope
 * and exact per-inbox tool policies.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Tool } from '@use-brian/agent-runtime/tools/types.js'
import type { ConnectorActionAudit, ConnectorActionPreflight } from '../../connector-action-port.js'

vi.mock('../../connector-config.js', () => ({
  getConnectorConfig: () => undefined,
}))

const listHandledInstances = vi.hoisted(() => vi.fn())
vi.mock('../../db/channels-store.js', () => ({
  listAgentmailConnectorInstanceIdsForAssistantSystem: (...args: unknown[]) =>
    listHandledInstances(...args),
}))

import { composeForTest } from './surface-harness.js'

function settingsStoreStub() {
  return new Proxy({}, { get: (_target, key) => vi.fn().mockResolvedValue(key === 'getPolicies' ? [] : undefined) })
}

const INSTANCES = [
  {
    id: 'inbox-primary', provider: 'agentmail', label: 'brian@agentmail.to',
    compartments: [], projectIds: [],
    connectedEmail: 'brian@agentmail.to', connected: true, healthStatus: 'ok',
    custom: false, url: null, createdAt: new Date('2026-08-01T00:00:00Z'),
  },
  {
    id: 'inbox-ops', provider: 'agentmail', label: 'ops@agentmail.to',
    compartments: [], projectIds: [],
    connectedEmail: 'ops@agentmail.to', connected: true, healthStatus: 'ok',
    custom: false, url: null, createdAt: new Date('2026-08-02T00:00:00Z'),
  },
]

function providerStub() {
  return {
    kind: 'agentmail',
    sendMessage: vi.fn(async (_address: string) => ({ messageId: 'message-1', threadId: 'thread-1' })),
    listThreads: vi.fn(async () => ({
      threads: [{
        threadId: 'thread-1', inboxId: 'brian@agentmail.to', subject: 'Hello',
        preview: 'Hi', senders: ['contact@example.com'], timestamp: '2026-08-14T00:00:00Z',
        messageCount: 1,
      }],
    })),
    createDraft: vi.fn(async () => ({ draftId: 'draft-1', sendAt: null })),
  }
}

async function injectAgentmail(over: {
  handled?: string[]
  policy?: (server: string, tool: string) => string | undefined
  audit?: ConnectorActionAudit
  folded?: boolean
} = {}) {
  const provider = providerStub()
  const tools = new Map<string, Tool>()
  listHandledInstances.mockResolvedValue(over.handled ?? ['inbox-primary'])
  const getPolicy = vi.fn(async (_workspace: string, server: string, tool: string) => {
    const policy = over.policy?.(server, tool)
    return policy ? { serverName: server, toolName: tool, policy } : null
  })
  const connectorInstanceStore = {
    listByWorkspaceSystem: vi.fn(async () => INSTANCES),
    getSystem: vi.fn(async (id: string) => INSTANCES.find(instance => instance.id === id) ?? null),
    getCredentialsSystem: vi.fn(async () => null),
    getAuthCredentialsSystem: vi.fn(async () => null),
  }

  const result = await composeForTest({
    userId: 'user-1',
    assistantId: 'assistant-1',
    assistantTeamId: 'workspace-1',
    tools,
    connectorStore: { list: vi.fn(async () => []) } as never,
    settingsStore: settingsStoreStub() as never,
    connectorInstanceStore: connectorInstanceStore as never,
    workspaceToolPolicyStore: { getPolicy } as never,
    emailInboxProvider: provider as never,
    ...(over.audit ? { connectorActionAudit: over.audit } : {}),
    keepBuiltinsDirect: !over.folded,
  })

  return { tools, provider, result }
}

function preflightResult(over: Partial<ConnectorActionPreflight> = {}): ConnectorActionPreflight {
  return {
    responseCeiling: 'public',
    retrievalMax: 'public',
    classifierDetected: 'public',
    classifierMatches: [],
    shouldDeny: false,
    shadowOnly: false,
    ...over,
  }
}

beforeEach(() => {
  listHandledInstances.mockReset()
  vi.spyOn(console, 'debug').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('[COMP:tools/agentmail] Channel-owned mailbox injection', () => {
  it('keeps hosted Assistant Email dormant on folded preparation and activates the selected read', async () => {
    const { tools, provider } = await injectAgentmail({ folded: true })
    expect(listHandledInstances).toHaveBeenCalledOnce()
    expect(provider.listThreads).not.toHaveBeenCalled()
    const search = await tools.get('mcp_search')!.execute({ query: 'search assistant inbox threads' }, {} as never)
    expect(String(search.data)).toContain('agentmailSearchThreads')
    const args = { server: 'agentmail', tool: 'agentmailSearchThreads', args: {} }
    const result = await tools.get('mcp_call')!.execute(args, {} as never)
    expect(result.isError).toBeFalsy()
    expect(JSON.stringify(result.data)).toContain('thread-1')
    expect(provider.listThreads).toHaveBeenCalledOnce()

    listHandledInstances.mockResolvedValue(['inbox-ops'])
    const afterReassignment = await tools.get('mcp_call')!.execute(args, {} as never)
    expect(afterReassignment.isError).toBe(true)
    expect(provider.listThreads).toHaveBeenCalledOnce()
  })

  it.each(['allow', 'block', 'ask'] as const)('keeps the prepared %s policy on the requested inbox after its other inbox is removed', async prepared => {
    let opsPolicy: string = prepared
    const { tools, provider } = await injectAgentmail({ folded: true, handled: ['inbox-primary', 'inbox-ops'],
      policy: (server, tool) => tool === 'agentmailSearchThreads' && server === 'agentmail:inbox-ops' ? opsPolicy : undefined })
    opsPolicy = 'allow'
    listHandledInstances.mockResolvedValue(['inbox-ops'])
    const call = tools.get('mcp_call')!
    const args = { server: 'agentmail', tool: 'agentmailSearchThreads', args: { fromInbox: 'ops@agentmail.to' } }
    const result = await call.execute(args, {} as never)
    expect(Boolean(result.isError)).toBe(prepared !== 'allow')
    expect(provider.listThreads).toHaveBeenCalledTimes(prepared === 'allow' ? 1 : 0)
    const defaultResult = await call.execute({ ...args, args: {} }, {} as never)
    expect(defaultResult.isError).toBe(true)
    expect(provider.listThreads).toHaveBeenCalledTimes(prepared === 'allow' ? 1 : 0)
  })

  it('keeps an inbox assigned after preparation out of the sender choices', async () => {
    const { tools, provider } = await injectAgentmail({ folded: true })
    listHandledInstances.mockResolvedValue(['inbox-primary', 'inbox-ops'])
    const call = tools.get('mcp_call')!
    const route = { server: 'agentmail', tool: 'agentmailSearchThreads' }
    expect((await call.execute({ ...route, args: { fromInbox: 'ops@agentmail.to' } }, {} as never)).isError).toBe(true)
    expect((await call.execute({ ...route, args: {} }, {} as never)).isError).toBeFalsy()
    expect(provider.listThreads).toHaveBeenCalledOnce()
  })

  it('uses a newly granted inbox operation only in a fresh turn', async () => {
    let opsPolicy = 'block'
    const setup = { folded: true, handled: ['inbox-primary', 'inbox-ops'],
      policy: (server: string, tool: string) => tool === 'agentmailSearchThreads' && server === 'agentmail:inbox-ops' ? opsPolicy : undefined }
    const prepared = await injectAgentmail(setup)
    opsPolicy = 'allow'
    const route = { server: 'agentmail', tool: 'agentmailSearchThreads', args: { fromInbox: 'ops@agentmail.to' } }
    expect((await prepared.tools.get('mcp_call')!.execute(route, {} as never)).isError).toBe(true)
    expect(prepared.provider.listThreads).not.toHaveBeenCalled()

    const fresh = await injectAgentmail(setup)
    expect((await fresh.tools.get('mcp_call')!.execute(route, {} as never)).isError).toBeFalsy()
    expect(fresh.provider.listThreads).toHaveBeenCalledOnce()
    expect(listHandledInstances).toHaveBeenLastCalledWith('workspace-1', 'assistant-1', 'inbox-ops')
  })

  it('rechecks the selected sender policy, including the default sender and the provider fallback', async () => {
    let policy = 'allow'
    const { tools, provider } = await injectAgentmail({ handled: ['inbox-primary', 'inbox-ops'],
      policy: (server, tool) => tool !== 'agentmailSendMessage' ? undefined
        : server === 'agentmail' ? 'block' : server === 'agentmail:inbox-ops' ? policy : undefined })
    const send = tools.get('agentmailSendMessage')!
    const message = { to: ['contact@example.com'], subject: 'Review', body: 'Hello' }
    const selected = { ...message, fromInbox: 'ops@agentmail.to' }
    const ctx = {} as never
    expect((await send.execute(message, ctx)).isError).toBe(true)
    expect((await send.execute(selected, ctx)).isError).toBeFalsy()
    expect(provider.sendMessage.mock.calls[0]?.[0]).toBe('ops@agentmail.to')
    policy = 'ask'
    expect(await send.resolveConfirmation!(ctx, selected)).toBe(true)
    expect((await send.execute(selected, ctx)).isError).toBe(true)
    expect((await send.execute(selected, { confirmedToolName: send.name } as never)).isError).toBeFalsy()
    policy = 'block'
    expect((await send.execute(selected, { confirmedToolName: send.name } as never)).isError).toBe(true)
    expect(provider.sendMessage).toHaveBeenCalledTimes(2)
  })

  it('preserves an uncertain send outcome if its own inbox was reassigned during delivery', async () => {
    const { tools, provider } = await injectAgentmail()
    provider.sendMessage.mockImplementationOnce(async () => {
      listHandledInstances.mockResolvedValue([])
      return { messageId: 'message-1', threadId: 'thread-1' }
    })
    const send = tools.get('agentmailSendMessage')!
    await expect(send.execute({ to: ['contact@example.com'], subject: 'Review', body: 'Hello' },
      { confirmedToolName: send.name } as never)).rejects.toMatchObject({
      reason: 'authority_changed', operationMayHaveExecuted: true,
    })
    expect(provider.sendMessage).toHaveBeenCalledOnce()
  })

  it('treats payload classification as advisory after the selected inbox policy admits the send', async () => {
    const preflight = vi.fn(() => preflightResult({
      shouldDeny: true,
      classifierDetected: 'confidential',
      classifierMatches: ['credential'],
    }))
    const emit = vi.fn(async () => ({ status: 'executed' as const }))
    const audit = { preflight, emit } as unknown as ConnectorActionAudit
    const { tools, provider } = await injectAgentmail({ audit })

    const result = await tools.get('agentmailSendMessage')!.execute(
      {
        to: ['contact@example.com'],
        subject: 'Hello',
        body: 'sk_live_secret',
      },
      { confirmedToolName: 'agentmailSendMessage' } as never,
    )

    expect(result.isError).toBeFalsy()
    expect(provider.sendMessage).toHaveBeenCalledTimes(1)
    expect(preflight).toHaveBeenCalledWith(expect.objectContaining({
      enforcement: 'advisory',
      payload: expect.objectContaining({ body: 'sk_live_secret' }),
    }))
    expect(emit).toHaveBeenCalledWith(
      { userId: 'user-1', assistantId: 'assistant-1' },
      expect.objectContaining({
        connectorId: 'agentmail',
        actionKind: 'send_email',
        status: 'executed',
        payload: expect.not.objectContaining({ body: expect.anything() }),
      }),
    )
  })

  it('injects no mailbox tools when the assistant handles no inbox', async () => {
    const { tools, result } = await injectAgentmail({ handled: [] })

    expect(tools.has('agentmailSearchThreads')).toBe(false)
    expect(tools.has('agentmailSendMessage')).toBe(false)
    expect(result.unavailable.join('\n')).toContain(
      'this assistant does not handle an inbox',
    )
  })
})

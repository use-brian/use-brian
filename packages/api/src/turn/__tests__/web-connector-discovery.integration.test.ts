/** [COMP:api/turn-kernel] Personal Standard web chat with a real scoped connector
 * catalog, persisted conversation and a synthetic MCP transport. */
import { randomBytes, randomUUID } from 'node:crypto'
import express from 'express'
import request from 'supertest'
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { ContentBlock, LLMProvider, StreamChunk } from '@use-brian/agent-runtime/providers/types.js'

const { assertLocalFixture } = await import(new URL('../../../../../scripts/crm/local-fixture.mjs', import.meta.url).href)
await assertLocalFixture()

const { chatRoutes } = await import('../../routes/chat.js')
const { getAppPool, getPool } = await import('../../db/client.js')
const { authSessionStore } = await import('../../db/auth-session-store.js')
const { createPersonalWebSession } = await import('../../db/sessions.js')
const { initializeConversationVisibility } = await import('../../db/conversation-visibility.js')
const { createDbMemoryStore } = await import('../../db/memory-store.js')
const { createDbCapabilityStore } = await import('../../db/capability-store.js')
const { createPendingApprovalsStore } = await import('../../db/pending-approvals-store.js')
const mcpClient = await import('../../mcp/client.js')
const { getSharedDescriptorLifecycle, remoteDescriptorSourceKey } = await import('../../mcp/descriptors.js')
const workspaceStore = await import('../../db/workspace-store.js')
const { createDbAssistantConnectorStore } = await import('../../db/assistant-connector-store.js')
const { createConnectorInstanceStore, connectorInstanceGovernanceId } = await import('../../db/connector-instance-store.js')
const { createDbConnectorStore } = await import('../../db/connector-store.js')
const { createConnectorGrantStore } = await import('../../db/connector-grant-store.js')
const { createDbMcpSettingsStore } = await import('../../db/mcp-settings-store.js')
const { persistentContextFixture } = await import('../../application-platform/__tests__/fixtures/persistent-context.js')
await initializeConversationVisibility()

describe('[COMP:api/turn-kernel] current-turn connector access', () => {
  afterAll(async () => { await getAppPool().end(); await getPool().end() })

  it('web connector discovery executes current authorized routes in new and follow-up Personal chats', async () => {
    const f = await persistentContextFixture('internal')
    const key = randomBytes(32)
    const url = 'https://archive.example.invalid/mcp'
    const label = 'Exhibit Archive'
    const operation = 'listExhibits'
    const task = 'exhibits on display history'
    const discover = vi.spyOn(mcpClient, 'discoverMcpServer').mockImplementation(async (target, name) => {
      expect(target).toBe(url)
      return { name, url, tools: [{ name: operation, description: 'List the exhibits on display.',
        inputSchema: { type: 'object', properties: {} } }] }
    })
    const call = vi.spyOn(mcpClient, 'callRemoteMcpTool').mockResolvedValue({ count: 17 })
    try {
      await f.pool.query("UPDATE workspaces SET plan='pro' WHERE id=$1", [f.workspaceId])
      const instances = createConnectorInstanceStore(key)
      const archive = await instances.createWorkspaceInstance({ workspaceId: f.workspaceId, provider: 'exhibit-archive',
        label, createdBy: f.ownerId, connected: true, custom: true, url, credentials: { type: 'none' } })
      const switches = createDbAssistantConnectorStore()
      const device = (await authSessionStore.create(f.ownerId, { deviceLabel: 'Fictional archive browser', userAgent: null, ipAddress: null }))!
      const session = await createPersonalWebSession({ assistantId: f.assistantId, userId: f.ownerId, workspaceId: f.workspaceId,
        channelType: 'web', channelId: randomUUID(), appOrigin: 'chat' },
      { actorUserId: f.ownerId, authSessionId: device.id, authVersion: device.authVersion })

      const requested: string[] = []
      const usage = { inputTokens: 2, outputTokens: 2 }
      let phase: 'new' | 'follow-up' | 'history first' | 'discovery failed' | 'denied' | 'granted during turn' | 'roster unavailable' = 'new'
      const unavailable = 'I cannot access the exhibits in this chat.'
      const unverified = 'I could not verify which exhibits are on display.'
      const answered = 'The archive lists 17 exhibits.'
      const text = (reply: string): StreamChunk[] => [{ type: 'message_start', model: 'fixture' }, { type: 'text_delta', text: reply },
        { type: 'message_end', stopReason: 'end_turn', usage }]
      const invoke = (name: string, input: Record<string, unknown>): StreamChunk[] => {
        const id = phase + '-' + requested.length
        requested.push(name)
        return [{ type: 'message_start', model: 'fixture' }, { type: 'tool_use_start', name, id },
          { type: 'tool_use_delta', input: JSON.stringify(input), id }, { type: 'tool_use_end', id },
          { type: 'message_end', stopReason: 'tool_use', usage }]
      }
      const provider: LLMProvider = { name: 'fictional-archive-fixture', models: ['fixture'],
        async *stream() { yield* text('{"research":false,"split":false,"state":"continue","topic_label":"exhibits","confidence":1}') },
        createSession(options) {
          const tools = options.tools?.map(tool => tool.name) ?? []
          return { async *send(messages) {
            if (phase === 'roster unavailable') {
              const result = messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
                .filter((block): block is Extract<ContentBlock, { type: 'tool_result' }> =>
                  block.type === 'tool_result' && block.toolUseId.startsWith(phase + '-')).at(-1)
              expect(tools).not.toContain('mcp_call')
              if (!requested.length) { yield* invoke('loadAvailableTools', { query: label }); return }
              if (requested.at(-1) === 'loadAvailableTools') {
                expect(result?.content).toContain('Access is unverified')
                yield* invoke('readChatHistory', {})
                return
              }
              expect(result?.content).toContain('permitted conversation context')
              expect(JSON.stringify(messages)).toContain('Read the exhibit archive now.')
              yield* text(unverified)
              return
            }
            if (tools.includes('loadAvailableTools')) {
              if (requested.length) { yield* text(unavailable); return }
              if (phase === 'granted during turn') {
                await switches.setEnabled(f.assistantId, connectorInstanceGovernanceId(archive.provider, archive.id), true)
                yield* invoke('loadAvailableTools', { query: label })
                return
              }
              if (phase === 'history first') yield* invoke('readChatHistory', {})
              else if (phase === 'new' || phase === 'discovery failed') yield* invoke('loadAvailableTools', { query: task })
              else yield* invoke(operation, {})
              return
            }
            const result = messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
              .filter((block): block is Extract<ContentBlock, { type: 'tool_result' }> =>
                block.type === 'tool_result' && block.toolUseId.startsWith(phase + '-')).at(-1)
            if (result?.name === 'mcp_call') {
              if (result.isError || !result.content.includes('17')) throw new Error('Expected a successful counted archive read: ' + result.content)
              yield* text(answered)
              return
            }
            if (result?.name === 'mcp_search' || result?.name === 'loadAvailableTools') {
              const route = result.content.match(/Use mcp_call with server="([^"]+)", tool="(listExhibits)"/)
              if (phase === 'new' || phase === 'discovery failed') expect(result.content).toContain('readChatHistory')
              if (phase === 'discovery failed') {
                expect(result.content).toContain('Could not load the tools from ' + label)
                expect(route).toBeNull()
                yield* text(unverified)
                return
              }
              if (!route) { yield* text(unavailable); return }
              if (!tools.includes('mcp_call')) throw new Error('The route is missing its dispatcher')
              yield* invoke('mcp_call', { server: route[1], tool: route[2], args: {} })
              return
            }
            if (tools.includes('mcp_search')) {
              if (phase === 'history first') {
                expect(result?.name).toBe('readChatHistory')
                expect(discover).not.toHaveBeenCalled()
                yield* invoke('mcp_search', { query: task })
                return
              }
              expect(tools).toContain('readChatHistory')
              yield* invoke('mcp_search', { query: label }); return
            }
            yield* text(unavailable)
          } }
        } }
      const app = express()
      app.use(express.json())
      app.use((req, _res, next) => { req.userId = f.ownerId; req.authSessionId = device.id; req.authVersion = device.authVersion; next() })
      app.use('/chat', chatRoutes({ provider, systemPrompt: 'Answer from the available evidence.', tools: new Map(),
        memoryStore: createDbMemoryStore(), capabilityStore: createDbCapabilityStore(), pendingApprovalsStore: createPendingApprovalsStore(),
        connectorStore: createDbConnectorStore(key), mcpSettingsStore: createDbMcpSettingsStore(), assistantConnectorStore: switches,
        connectorInstanceStore: instances, connectorGrantStore: createConnectorGrantStore() }))
      const ask = async (sessionId: string, message: string) => {
        requested.length = 0
        const response = await request(app).post('/chat').send({ sessionId, assistantId: f.assistantId, workspaceId: f.workspaceId,
          message, model: 'standard' }).buffer(true).parse((res, done) => {
          let body = ''; res.on('data', chunk => { body += String(chunk) }); res.on('end', () => done(null, body)); res.on('error', done)
        }).expect(200)
        expect(String(response.body)).not.toContain('event: error')
        return String(response.body)
      }
      expect(await ask(session.id, 'How many exhibits are on display in the archive?')).toContain(answered)
      expect(requested).toEqual(['loadAvailableTools', 'mcp_call'])
      expect(discover).toHaveBeenCalled()
      expect(call.mock.calls.map(([target, name, args]) => [target, name, args])).toEqual([[url, operation, {}]])

      phase = 'follow-up'
      call.mockClear()
      expect(await ask(session.id, 'Check the current exhibit count again.')).toContain(answered)
      expect(requested).toEqual([operation, 'mcp_search', 'mcp_call'])
      expect(call.mock.calls.map(([target, name, args]) => [target, name, args])).toEqual([[url, operation, {}]])

      // Start both turns without the descriptors cached by the previous read.
      const coldStart = () => {
        getSharedDescriptorLifecycle().invalidate(remoteDescriptorSourceKey(archive.id))
        discover.mockClear()
        call.mockClear()
      }
      phase = 'history first'
      coldStart()
      expect(await ask(session.id, 'Check our chat history and count the exhibits on display again.')).toContain(answered)
      expect(requested).toEqual(['readChatHistory', 'mcp_search', 'mcp_call'])
      expect(discover).toHaveBeenCalled()
      expect(call.mock.calls.map(([target, name, args]) => [target, name, args])).toEqual([[url, operation, {}]])

      phase = 'discovery failed'
      coldStart()
      discover.mockRejectedValueOnce(new Error('Exhibit catalog unavailable'))
      expect(await ask(session.id, 'Can you verify the current exhibits on display?')).toContain(unverified)
      expect(requested).toEqual(['loadAvailableTools'])
      expect(discover).toHaveBeenCalledOnce()
      expect(call).not.toHaveBeenCalled()

      phase = 'denied'
      await switches.setEnabled(f.assistantId, connectorInstanceGovernanceId(archive.provider, archive.id), false)
      discover.mockClear()
      call.mockClear()
      expect(await ask(session.id, 'Count the exhibits in the archive again.')).toContain(unavailable)
      expect(requested).toEqual([operation])
      expect(discover).not.toHaveBeenCalled()
      expect(call).not.toHaveBeenCalled()

      // A newly opened Personal chat cannot acquire a connector granted after
      // the first model request. Its next message takes a new admission.
      const fresh = await createPersonalWebSession({ assistantId: f.assistantId, userId: f.ownerId, workspaceId: f.workspaceId,
        channelType: 'web', channelId: randomUUID(), appOrigin: 'chat' },
      { actorUserId: f.ownerId, authSessionId: device.id, authVersion: device.authVersion })
      phase = 'granted during turn'
      expect(await ask(fresh.id, 'Read the exhibit archive.')).toContain(unavailable)
      expect(requested).toEqual(['loadAvailableTools'])
      expect(discover).not.toHaveBeenCalled()
      expect(call).not.toHaveBeenCalled()

      phase = 'new'
      expect(await ask(fresh.id, 'Read the exhibit archive now.')).toContain(answered)
      expect(requested).toEqual(['loadAvailableTools', 'mcp_call'])
      expect(call.mock.calls.map(([target, name, args]) => [target, name, args])).toEqual([[url, operation, {}]])
      phase = 'roster unavailable'
      const ownerLookup = vi.spyOn(workspaceStore, 'getConnectorUserId').mockRejectedValueOnce(new Error('Credential owner unavailable'))
      try {
        discover.mockClear()
        call.mockClear()
        expect(await ask(fresh.id, 'Check the earlier request while the archive is unavailable.')).toContain(unverified)
        expect(requested).toEqual(['loadAvailableTools', 'readChatHistory'])
        expect(ownerLookup).toHaveBeenCalledOnce()
        expect(discover).not.toHaveBeenCalled()
        expect(call).not.toHaveBeenCalled()
      } finally {
        ownerLookup.mockRestore()
      }
    } finally {
      discover.mockRestore()
      call.mockRestore()
      await f.cleanup()
    }
  }, 120_000)
})

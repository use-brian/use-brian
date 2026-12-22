import { randomBytes, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ContentBlock, LLMProvider, StreamChunk } from '@use-brian/agent-runtime/providers/types.js'
import { getAppPool, getPool } from '../../db/client.js'
import { initializeConversationVisibility } from '../../db/conversation-visibility.js'
import { addSessionMessage, findOrCreateSession } from '../../db/sessions.js'
import { findAssistantById } from '../../db/users.js'
import { createDbLinkedAccountStore } from '../../db/linked-accounts.js'
import { createDbMemoryStore } from '../../db/memory-store.js'
import { createDbCapabilityStore } from '../../db/capability-store.js'
import { createDbAssistantConnectorStore } from '../../db/assistant-connector-store.js'
import { createConnectorInstanceStore, connectorInstanceGovernanceId } from '../../db/connector-instance-store.js'
import { createDbConnectorStore } from '../../db/connector-store.js'
import { createConnectorGrantStore } from '../../db/connector-grant-store.js'
import { createDbMcpSettingsStore } from '../../db/mcp-settings-store.js'
import { feishuReplyContext } from '../../routes/feishu.js'
import { createFeishuApi } from '../../feishu/client.js'
import { sdkTransport } from '../../feishu/__tests__/sdk-transport.js'
import { processChannelMessage } from '../../routes/channel-pipeline.js'
import * as mcpClient from '../../mcp/client.js'
import { configureConnectorSourceRuntimeFactory, createConnectorSourceRuntimeFactory } from '../source-runtime.js'
import { persistentContextFixture } from './fixtures/persistent-context.js'

const { assertLocalFixture } = await import(new URL('../../../../../scripts/crm/local-fixture.mjs', import.meta.url).href)
await assertLocalFixture()

describe.sequential('[COMP:api/turn-kernel] first connector read in a linked Feishu thread', () => {
  beforeAll(async () => { await initializeConversationVisibility() })
  afterAll(async () => { await getAppPool().end(); await getPool().end() })

  const scenarios = ['current', 'selected connector disabled', 'unrelated connector disabled', 'recipient unlinked', 'roster unavailable',
    'connector outside chat department', 'matching chat department', 'referenced retry', 'notification reply', 'listing unavailable'] as const
  it.each(scenarios)('uses the selected source and requires the original recipient (%s)', async scenario => {
    const fixture = await persistentContextFixture('internal')
    const key = randomBytes(32)
    const url = 'https://archive.example.invalid/mcp'
    const label = 'Exhibit Archive'
    const operation = 'listExhibits'
    const answer = 'The archive lists 17 exhibits.'
    const unavailable = scenario === 'listing unavailable' || scenario === 'roster unavailable'
      ? 'I could not verify access to the exhibit archive.' : 'I could not read the exhibit archive.'
    const usage = { inputTokens: 2, outputTokens: 2 }
    const offeredCalls: string[] = []
    const delivered: string[] = []
    const notices: Error[] = []
    const notification = scenario === 'notification reply'
    const referenced = scenario === 'referenced retry' || notification
    const quote = 'Feishu bot post about the Moonstone exhibit archive'
    const listingUnavailable = scenario === 'listing unavailable'
    const discover = vi.spyOn(mcpClient, 'discoverMcpServer').mockImplementation(async (target, name) => {
      expect(target).toBe(url)
      if (listingUnavailable) throw new Error('Exhibit archive unavailable')
      return {
        name, url, tools: [{
          name: operation, description: 'List the exhibits on display.',
          inputSchema: { type: 'object', properties: {} },
        }],
      }
    })
    const call = vi.spyOn(mcpClient, 'callRemoteMcpTool').mockImplementation(async (target, tool, args) => {
      expect([target, tool, args]).toEqual([url, operation, {}])
      return { count: 17 }
    })
    try {
      await fixture.pool.query("UPDATE workspaces SET plan='pro' WHERE id=$1", [fixture.workspaceId])
      const channel = (await fixture.pool.query(
        "INSERT INTO channels(workspace_id,channel_type,display_name) VALUES($1,'feishu','Fictional channel') RETURNING id",
        [fixture.workspaceId],
      )).rows[0].id
      const integration = (await fixture.pool.query(
        "INSERT INTO channel_integrations(channel_id,channel_type,credentials) VALUES($1,'feishu',decode('00','hex')) RETURNING id",
        [channel],
      )).rows[0].id
      await fixture.pool.query("INSERT INTO channel_assistants(channel_id,assistant_id,model_alias) VALUES($1,$2,'max')",
        [channel, fixture.assistantId])
      const sender = 'ou_' + randomUUID()
      const chat = 'oc_' + randomUUID()
      const root = 'om_' + randomUUID()
      const threadChannelId = chat + ':thread:' + root
      const link = (await fixture.pool.query(
        "INSERT INTO linked_identities(user_id,provider,provider_id) VALUES($1,'feishu',$2) RETURNING id,extract(epoch FROM linked_at)::text AS generation",
        [fixture.ownerId, sender],
      )).rows[0]
      await fixture.pool.query("INSERT INTO channel_routes(provider,provider_id,assistant_id) VALUES('feishu',$1,$2)",
        [sender, fixture.assistantId])

      const question = 'How many exhibits are in the archive?'
      const incoming = referenced ? 'om_' + randomUUID() : root
      const { request, factory } = sdkTransport()
      const api = createFeishuApi({ appId: 'cli_fixture', appSecret: 'fixture', brand: 'feishu' }, factory)
      request.mockResolvedValueOnce({ code: 0, data: { items: [{
        message_id: root, chat_id: chat, deleted: false, msg_type: 'text',
        sender: { id_type: 'app_id', sender_type: 'app', id: 'cli_fixture' },
        body: { content: JSON.stringify({ text: quote }) },
      }] } })
      if (referenced && !notification) {
        const thread = await findOrCreateSession({ assistantId: fixture.assistantId, userId: fixture.ownerId,
          channelType: 'feishu', channelId: threadChannelId })
        await addSessionMessage({ sessionId: thread.id, senderUserId: fixture.ownerId, channelMessageId: root,
          role: 'user', content: [{ type: 'text', text: question }], scope: { ...fixture.envelope, userId: fixture.ownerId } })
      }

      const instances = createConnectorInstanceStore(key)
      const listWorkspaceConnectors = vi.spyOn(instances, 'listByWorkspaceSystem')
      const fullCatalogReads = () => listWorkspaceConnectors.mock.calls.filter(([, providers]) => providers === undefined).length
      const accounts = createDbLinkedAccountStore()
      const capabilities = createDbCapabilityStore()
      const listActive = vi.spyOn(capabilities, 'listActive')
      const rosterUnavailable = scenario === 'roster unavailable'
      if (rosterUnavailable) listActive.mockRejectedValueOnce(new Error('Assistant capability store offline'))
      const switches = createDbAssistantConnectorStore()
      const outsideDestination = scenario === 'connector outside chat department'
      const hasDepartment = outsideDestination || scenario === 'matching chat department'
      const department = randomUUID()
      if (hasDepartment) {
        await fixture.pool.query('UPDATE workspaces SET department_read_v2=true WHERE id=$1', [fixture.workspaceId])
        await fixture.pool.query(`INSERT INTO workspace_groups(id,workspace_id,name,created_by,kind,key,compartment_key)
          VALUES($1::uuid,$2,'Exhibitions',$3,'team',$1::text,$4)`, [department, fixture.workspaceId, fixture.ownerId, 'team:' + department])
        await fixture.pool.query(`INSERT INTO workspace_compartments(workspace_id,key,label,created_by,managed_by,managed_ref_id)
          VALUES($1,$2,'Exhibitions',$3,'team',$4)`, [fixture.workspaceId, 'team:' + department, fixture.ownerId, department])
        await fixture.pool.query(`INSERT INTO department_edges(workspace_id,department_id,principal_kind,user_id,assistant_id,clearance,origin)
          VALUES($1,$2,'user',$3,NULL,'confidential','store'),($1,$2,'assistant',NULL,$4,'confidential','store')
          ON CONFLICT DO NOTHING`, [fixture.workspaceId, department, fixture.ownerId, fixture.assistantId])
        if (!outsideDestination) {
          await fixture.pool.query('UPDATE workspace_members SET home_department_id=$3 WHERE workspace_id=$1 AND user_id=$2',
            [fixture.workspaceId, fixture.ownerId, department])
        }
      }
      // This installation's shared factory can admit a legacy workspace
      // connector with no protected source profile. Use the actual factory
      // and replace only the remote MCP transport, including schema discovery.
      const sourceFactory = createConnectorSourceRuntimeFactory({ issuer: 'https://fixture.example.invalid', instances })
      configureConnectorSourceRuntimeFactory(sourceFactory, { instances })
      const archive = await instances.createWorkspaceInstance({
        workspaceId: fixture.workspaceId, provider: 'exhibit-archive', label, createdBy: fixture.ownerId,
        connected: true, custom: true, url, credentials: { type: 'none' },
        ...(hasDepartment ? { compartments: ['team:' + department] } : {}),
      })
      const otherArchive = scenario === 'unrelated connector disabled' && await instances.createWorkspaceInstance({
        workspaceId: fixture.workspaceId, provider: 'poster-library', label: 'Poster Library', createdBy: fixture.ownerId,
        connected: true, custom: true, url: 'https://posters.example.invalid/mcp', credentials: { type: 'none' },
      })
      const byTask = scenario === 'current'
      const search = byTask || referenced ? 'exhibits on display' : hasDepartment ? label.toLowerCase() : 'connector:' + archive.id + ' list exhibits'
      const providerText = (text: string): StreamChunk[] => [
        { type: 'message_start', model: 'fixture' },
        { type: 'text_delta', text },
        { type: 'message_end', stopReason: 'end_turn', usage },
      ]
      const invoke = (name: string, input: Record<string, unknown>): StreamChunk[] => {
        const id = 'fixture-call-' + offeredCalls.length
        offeredCalls.push(name)
        return [
          { type: 'message_start', model: 'fixture' },
          { type: 'tool_use_start', name, id },
          { type: 'tool_use_delta', input: JSON.stringify(input), id },
          { type: 'tool_use_end', id },
          { type: 'message_end', stopReason: 'tool_use', usage },
        ]
      }
      const provider: LLMProvider = {
        name: 'fictional-feishu-fixture', models: ['fixture'],
        async *stream() {
          yield* providerText('{"research":false,"split":false,"state":"continue","topic_label":"exhibits","confidence":1}')
        },
        createSession(options) {
          const offeredTools = options.tools?.map(tool => tool.name) ?? []
          return { async *send(messages) {
            if (notification && (!offeredCalls.length || JSON.stringify(messages).includes(prompt))) {
              expect(JSON.stringify(messages.filter(m => m.role === 'user')).split(quote)).toHaveLength(2)
              expect(JSON.stringify(options)).not.toContain(quote)
            }
            const result = messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
              .filter((block): block is Extract<ContentBlock, { type: 'tool_result' }> =>
                block.type === 'tool_result' && block.toolUseId.startsWith('fixture-call-')).at(-1)
            switch (offeredCalls.at(-1)) {
              case undefined:
                if (!referenced) expect(messages).toHaveLength(1)
                expect(listActive).toHaveBeenCalledOnce()
                expect(discover).not.toHaveBeenCalled()
                if (byTask || rosterUnavailable) {
                  yield* invoke('loadAvailableTools', { query: search })
                  return
                }
                expect(fullCatalogReads()).toBe(1)
                expect(offeredTools).toContain('discoverAvailableTools')
                if (referenced) expect(offeredTools).not.toContain('loadAvailableTools')
                yield* invoke('discoverAvailableTools', { query: search })
                return
              case 'discoverAvailableTools': {
                expect(call).not.toHaveBeenCalled()
                if (outsideDestination) {
                  expect(discover).not.toHaveBeenCalled()
                  expect(result?.content).not.toContain('connector_discovery_required')
                  expect(result?.content).not.toContain(label)
                  yield* invoke('loadAvailableTools', { query: search })
                  return
                }
                expect(discover).toHaveBeenCalledOnce()
                if (listingUnavailable) {
                  expect(result?.isError).toBe(true)
                  expect(result?.content).toContain('connector_unverified')
                  expect(result?.content).not.toContain(operation)
                  yield* providerText(unavailable)
                  return
                }
                expect(result?.isError).not.toBe(true)
                const { matches, scope } = JSON.parse(result!.content)
                expect(scope).toContain(referenced ? 'readChatHistory with {}, then mcp_search' : 'loadAvailableTools with a query')
                expect(matches).not.toHaveProperty('pendingConnectors')
                expect(matches.operations).toContainEqual({
                  name: operation, source: 'connector:' + archive.id, description: 'List the exhibits on display.',
                })
                expect(offeredTools).not.toContain('mcp_call')
                if (referenced) {
                  expect(offeredTools).toContain('readChatHistory')
                  expect(options.tools?.find(t => t.name === 'readChatHistory')?.description).toContain('no arguments')
                  yield* invoke('readChatHistory', { limit: 5 })
                  return
                }
                expect(offeredTools).toContain('loadAvailableTools')
                yield* invoke('loadAvailableTools', { query: search })
                return
              }
              case 'mcp_search':
              case 'loadAvailableTools': {
                if (outsideDestination) {
                  expect(result?.content).not.toContain(operation)
                  expect(result?.content).not.toContain(label)
                  yield* providerText(unavailable)
                  return
                }
                if (rosterUnavailable) {
                  expect(result?.content).toContain('could not be prepared')
                  expect(offeredTools).not.toContain('mcp_call')
                  yield* invoke('readChatHistory', {})
                  return
                }
                expect(discover).toHaveBeenCalledOnce()
                expect(call).not.toHaveBeenCalled()
                expect(offeredTools).toContain('mcp_call')
                const route = result?.content.match(/Use mcp_call with server="([^"]+)", tool="(listExhibits)"/)
                expect(route?.[1]).toBe('connector:' + archive.id)
                const disabled = scenario === 'selected connector disabled' ? archive : otherArchive
                if (disabled) {
                  await switches.setEnabled(fixture.assistantId, connectorInstanceGovernanceId(disabled.provider, disabled.id), false)
                }
                yield* invoke('mcp_call', { server: route![1], tool: route![2], args: {} })
                return
              }
              case 'readChatHistory':
                if (referenced && offeredCalls.length === 2) {
                  expect(result?.isError).toBe(true)
                  expect(result?.content).toContain('Retry readChatHistory with {}')
                  expect(offeredTools).not.toContain('mcp_call')
                  expect(call).not.toHaveBeenCalled()
                  yield* invoke('readChatHistory', {})
                  return
                }
                expect(result?.isError).not.toBe(true)
                expect(result?.content).toContain('permitted conversation context')
                if (referenced) {
                  expect(JSON.stringify(messages)).toContain(notification ? quote : question)
                  expect(discover).toHaveBeenCalledOnce()
                  expect(call).not.toHaveBeenCalled()
                  expect(offeredTools).toContain('mcp_search')
                  yield* invoke('mcp_search', { query: search })
                  return
                }
                expect(offeredTools).not.toContain('mcp_call')
                yield* providerText(unavailable)
                return
              case 'mcp_call':
                if (scenario === 'selected connector disabled') {
                  expect(result?.isError).toBe(true)
                  yield* providerText(unavailable)
                  return
                }
                expect(result?.isError).not.toBe(true)
                expect(result?.content).toContain('17')
                if (scenario === 'recipient unlinked') {
                  expect(await accounts.deleteForUser(fixture.ownerId, link.id)).toBe(true)
                }
                yield* providerText(answer)
                return
              default:
                throw new Error('Unexpected provider frame')
            }
          } }
        },
      }
      const prompt = notification ? 'How many exhibits are in this one?' : referenced ? 'Please try the archive again.' : question
      const assistant = (await findAssistantById(fixture.assistantId))!
      await processChannelMessage({
        userId: fixture.ownerId, ownerId: fixture.ownerId, assistant, isIdentified: true,
        channelType: 'feishu', channelId: chat, sessionChannelId: threadChannelId, isGroupChat: false,
        senderUserId: fixture.ownerId, senderLinkedIdentity: true, actorChannelId: sender, channelIntegrationId: integration,
        dmPrincipal: { accountLinkId: link.id, linkedAtGeneration: link.generation, linkedAssistantId: fixture.assistantId, providerUserId: sender, integrationId: integration },
        credentialCurrent: async () => {
          const current = await accounts.findByProvider('feishu', sender)
          return current?.id === link.id && current?.linkedAtGeneration === link.generation
        }, incomingChannelMessageId: incoming,
        ...feishuReplyContext({ chatId: chat, messageId: incoming, rootId: referenced ? root : undefined }, api),
        messageText: prompt, userContentBlocks: [{ type: 'text', text: prompt }], abortController: new AbortController(),
        provider, modelAlias: 'max', systemPrompt: 'Fictional private channel.', tools: new Map(),
        memoryStore: createDbMemoryStore(), capabilityStore: capabilities, sessionRef: {},
        connectorStore: createDbConnectorStore(key), mcpSettingsStore: createDbMcpSettingsStore(), assistantConnectorStore: switches,
        connectorInstanceStore: instances, connectorGrantStore: createConnectorGrantStore(),
        hooks: {
          async onConfirmationRequired() { throw new Error('Unexpected confirmation') },
          async sendResponse(reply) { delivered.push(reply); return { channelMessageId: 'om_fixture_reply' } },
          async sendError(error) { notices.push(error) },
        },
      })
      const { rows: sessions } = await fixture.pool.query('SELECT id,status,turn_end_reason FROM sessions WHERE channel_id=$1', [threadChannelId])
      expect(sessions).toHaveLength(1)
      const session = sessions[0]
      const { rows: messages } = await fixture.pool.query(
        'SELECT id,role,sequence_num,channel_message_id,content FROM session_messages WHERE session_id=$1 ORDER BY sequence_num', [session.id],
      )
      expect(messages[0]).toMatchObject({ role: 'user', sequence_num: 1, channel_message_id: notification ? incoming : root })
      expect(request).toHaveBeenCalledTimes(notification ? 1 : 0)
      expect(JSON.stringify(messages[0].content)).not.toContain(quote)
      const input = messages.find(row => row.channel_message_id === incoming)
      expect(input).toMatchObject({ role: 'user', sequence_num: referenced && !notification ? 2 : 1 })
      const { rows: completions } = await fixture.pool.query(
        "SELECT published_reply AS reply,stopped FROM native_turn_completions WHERE session_id=$1 AND input_kind='session_message' AND input_ref=$2",
        [session.id, input.id],
      )
      const expectedTools = referenced ? ['discoverAvailableTools', 'readChatHistory', 'readChatHistory', 'mcp_search', 'mcp_call']
        : listingUnavailable ? ['discoverAvailableTools']
        : byTask ? ['loadAvailableTools', 'mcp_call'] : rosterUnavailable ? ['loadAvailableTools', 'readChatHistory']
        : outsideDestination ? ['discoverAvailableTools', 'loadAvailableTools'] : ['discoverAvailableTools', 'loadAvailableTools', 'mcp_call']
      expect(offeredCalls).toEqual(expectedTools)
      expect(discover).toHaveBeenCalledTimes(rosterUnavailable || outsideDestination ? 0 : 1)
      const readUnavailable = rosterUnavailable || listingUnavailable || outsideDestination || scenario === 'selected connector disabled'
      expect(call).toHaveBeenCalledTimes(readUnavailable ? 0 : 1)
      expect(listActive).toHaveBeenCalledOnce()
      expect(fullCatalogReads()).toBe(rosterUnavailable ? 0 : 1)
      await vi.waitFor(async () => {
        const { rows } = await fixture.pool.query(
          `SELECT metadata->>'name' AS name, metadata->'hasResult' AS has_result, metadata->'isError' AS is_error
           FROM turn_events WHERE session_id=$1 AND kind='tool_call' ORDER BY step_ordinal`, [session.id],
        )
        expect(rows).toEqual(expectedTools.map((name, i) => ({
          name, has_result: true, is_error: (referenced && i === 1) || listingUnavailable || (name === 'mcp_call' && scenario === 'selected connector disabled'),
        })))
      })
      if (scenario !== 'recipient unlinked') {
        expect(notices).toEqual([])
        expect(delivered).toEqual([readUnavailable ? unavailable : answer])
        expect(messages.at(-1)).toMatchObject({ role: 'assistant', channel_message_id: 'om_fixture_reply' })
        expect(completions).toEqual([{ reply: true, stopped: false }])
      } else {
        expect(notices).toHaveLength(1)
        expect(delivered).toEqual([])
        expect(messages).toHaveLength(1)
        expect(completions).toEqual([])
        expect(session).toMatchObject({ status: 'failed', turn_end_reason: 'failed' })
      }
    } finally {
      configureConnectorSourceRuntimeFactory(undefined)
      call.mockRestore()
      discover.mockRestore()
      await fixture.cleanup()
    }
  }, 60_000)
})

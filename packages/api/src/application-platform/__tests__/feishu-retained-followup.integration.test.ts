import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ContentBlock, LLMProvider, StreamChunk } from '@use-brian/agent-runtime/providers/types.js'
import { getAppPool, getPool } from '../../db/client.js'
import { initializeConversationVisibility } from '../../db/conversation-visibility.js'
import { findOrCreateSession } from '../../db/sessions.js'
import { findAssistantById } from '../../db/users.js'
import { createDbMemoryStore } from '../../db/memory-store.js'
import { createDbCapabilityStore } from '../../db/capability-store.js'
import { processChannelMessage } from '../../routes/channel-pipeline.js'
import { configureConnectorSourceRuntimeFactory } from '../source-runtime.js'
import { persistentContextFixture } from './fixtures/persistent-context.js'
import { persistentSourceFixture } from './fixtures/persistent-source.js'

const { assertLocalFixture } = await import(new URL('../../../../../scripts/crm/local-fixture.mjs', import.meta.url).href)
await assertLocalFixture()

describe.sequential('[COMP:api/application-persistence] Feishu reply to a retained signed-source answer', () => {
  beforeAll(async () => { await initializeConversationVisibility() })
  afterAll(async () => { await getAppPool().end(); await getPool().end() })

  it.each(['current', 'withdrawn'] as const)('rechecks the independent source before using history (%s)', async grant => {
    const f = await persistentContextFixture('confidential')
    let source: Awaited<ReturnType<typeof persistentSourceFixture>> | undefined
    try {
      const channel = (await f.pool.query("INSERT INTO channels(workspace_id,channel_type,display_name) VALUES($1,'feishu','Fixture') RETURNING id", [f.workspaceId])).rows[0].id
      const integration = (await f.pool.query("INSERT INTO channel_integrations(channel_id,channel_type,credentials) VALUES($1,'feishu',decode('00','hex')) RETURNING id", [channel])).rows[0].id
      await f.pool.query('INSERT INTO channel_assistants(channel_id,assistant_id) VALUES($1,$2)', [channel, f.assistantId])
      const sender = 'ou_' + randomUUID(), chat = 'oc_' + randomUUID(), root = 'om_' + randomUUID()
      const threadChannelId = chat + ':thread:' + root
      const link = (await f.pool.query("INSERT INTO linked_identities(user_id,provider,provider_id) VALUES($1,'feishu',$2) RETURNING id,extract(epoch FROM linked_at)::text AS generation", [f.ownerId, sender])).rows[0]
      await f.pool.query("INSERT INTO channel_routes(provider,provider_id,assistant_id) VALUES('feishu',$1,$2)", [sender, f.assistantId])
      const thread = await findOrCreateSession({ assistantId: f.assistantId, userId: f.ownerId, channelType: 'feishu', channelId: threadChannelId })
      source = await persistentSourceFixture({ ...f, session: thread })
      configureConnectorSourceRuntimeFactory(source.factory, { instances: source.instances })
      const prior = await source.writeTranscript({
        derivationTarget: { ...f.envelope, userId: f.ownerId }, channelMessageId: root,
      })
      expect((await f.pool.query('SELECT user_id,assistant_id,channel_message_id FROM session_messages WHERE id=$1', [prior.id])).rows)
        .toEqual([{ user_id: f.ownerId, assistant_id: null, channel_message_id: root }])
      if (grant === 'withdrawn') await source.pool.query("DELETE FROM grants WHERE kind='human' AND account_id=$1", [f.ownerId])

      const protectedText = 'Fictional independently sourced reply'
      const answer = 'The earlier fictional source answer is still available.'
      const seen: string[] = [], delivered: string[] = [], errors: Error[] = []
      const historyResults: ContentBlock[] = []
      const usage = { inputTokens: 2, outputTokens: 2 }
      let round = 0
      const provider: LLMProvider = {
        name: 'fixture', models: ['fixture'],
        async *stream() { yield { type: 'text_delta', text: 'Fixture title' }; yield { type: 'message_end', stopReason: 'end_turn', usage } },
        createSession() { return { send(messages) { return (async function*(): AsyncGenerator<StreamChunk> {
          seen.push(JSON.stringify(messages))
          for (const message of messages) if (Array.isArray(message.content)) {
            historyResults.push(...message.content.filter(block => block.type === 'tool_result' && block.toolUseId === 'history'))
          }
          yield { type: 'message_start', model: 'fixture' }
          if (round++ === 0) {
            yield { type: 'tool_use_start', id: 'history', name: 'readChatHistory' }
            yield { type: 'tool_use_delta', id: 'history', input: '{}' }
            yield { type: 'tool_use_end', id: 'history' }
            yield { type: 'message_end', stopReason: 'tool_use', usage }
          } else {
            yield { type: 'text_delta', text: seen.some(frame => frame.includes(protectedText)) ? answer : 'Prior answer unavailable.' }
            yield { type: 'message_end', stopReason: 'end_turn', usage }
          }
        })() } } },
      }
      const prompt = 'What did the previous reply say?'
      const assistant = (await findAssistantById(f.assistantId))!
      await processChannelMessage({ userId: f.ownerId, ownerId: f.ownerId, assistant, isIdentified: true,
        channelType: 'feishu', channelId: chat, sessionChannelId: threadChannelId, isGroupChat: false,
        senderUserId: f.ownerId, senderLinkedIdentity: true, actorChannelId: sender, channelIntegrationId: integration,
        dmPrincipal: { accountLinkId: link.id, linkedAtGeneration: link.generation, linkedAssistantId: f.assistantId, providerUserId: sender, integrationId: integration },
        credentialCurrent: async () => true, replyToMessageId: root, incomingChannelMessageId: 'om_followup',
        messageText: prompt, userContentBlocks: [{ type: 'text', text: prompt }], abortController: new AbortController(),
        provider, modelAlias: undefined, systemPrompt: 'Fictional private channel.', tools: new Map(),
        memoryStore: createDbMemoryStore(), capabilityStore: createDbCapabilityStore(), sessionRef: {},
        hooks: { async onConfirmationRequired() { throw new Error('Unexpected confirmation') },
          async sendResponse(text) { delivered.push(text); return { channelMessageId: 'om_reply' } },
          async sendError(error) { errors.push(error) } } })
      if (grant === 'current') {
        expect(errors).toEqual([])
        expect(historyResults).toEqual([expect.objectContaining({ type: 'tool_result', name: 'readChatHistory',
          content: 'The permitted conversation context and available tools are ready.' })])
        expect(delivered).toEqual([answer])
        expect((await f.pool.query('SELECT role FROM session_messages WHERE session_id=$1 AND channel_message_id=$2', [thread.id, 'om_reply'])).rows)
          .toEqual([{ role: 'assistant' }])
      } else {
        expect(seen).toEqual([])
        expect(delivered).toEqual([])
        expect(errors).toEqual([expect.objectContaining({ name: 'SourceProtocolError', code: 'source_access_denied',
          reason: 'authority_changed', retrySafe: false })])
      }
    } finally {
      configureConnectorSourceRuntimeFactory(undefined)
      try { await source?.cleanup() } finally { await f.cleanup() }
    }
  }, 60_000)
})

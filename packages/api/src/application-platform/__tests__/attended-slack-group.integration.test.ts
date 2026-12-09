import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { LLMProvider, Message } from '@use-brian/agent-runtime/providers/types.js'
import { getAppPool, getPool } from '../../db/client.js'
import { conversationAnchorWriteAdmissionActive, initializeConversationVisibility } from '../../db/conversation-visibility.js'
import { findAssistantById } from '../../db/users.js'
import { createDbCapabilityStore } from '../../db/capability-store.js'
import { createDbMemoryStore } from '../../db/memory-store.js'
import { createDbChannelIntegrationStore, encryptCredentials } from '../../db/channel-integrations.js'
import { processChannelMessage, type ChannelHooks } from '../../routes/channel-pipeline.js'
import { persistentContextFixture } from './fixtures/persistent-context.js'

const { assertLocalFixture } = await import(new URL('../../../../../scripts/crm/local-fixture.mjs', import.meta.url).href)
await assertLocalFixture()

const signature = 'fictional-private-provider-signature'

describe.sequential('[COMP:api/channel-room] approved Slack group research admission', () => {
  let fixture: Awaited<ReturnType<typeof persistentContextFixture>> | undefined
  beforeAll(async () => { await initializeConversationVisibility(); expect(conversationAnchorWriteAdmissionActive()).toBe(true) })
  afterEach(async () => { await fixture?.cleanup(); fixture = undefined })
  afterAll(async () => { await getAppPool().end(); await getPool().end() })

  async function setup({ withdrawDuringAssessment = false, direct = false, holdPreviousReply = false } = {}) {
    fixture = await persistentContextFixture()
    const f = fixture
    await f.pool.query("UPDATE workspaces SET department_read_v2=true,plan='pro' WHERE id=$1", [f.workspaceId])
    const channelId = randomUUID(), integrationId = randomUUID()
    const providerChannel = direct ? 'D_FICTIONAL' : 'C_FICTIONAL', root = '1790000000.000001'
    const binding = {
      version: 1, channelId: providerChannel, audienceType: 'group', clearance: 'internal',
      compartments: [], projectIds: [], recipientUserId: null, expiresAt: null,
      approvedByUserId: f.ownerId, approvedAt: '2026-10-01T00:00:00Z',
    }
    const key = Buffer.alloc(32, 7)
    const credentials = encryptCredentials({ bot_token: 'fictional-token', signing_secret: 'fictional-secret' }, key)
    await f.pool.query("INSERT INTO channels(id,workspace_id,channel_type,display_name) VALUES($1,$2,'slack','Fictional group channel')", [channelId, f.workspaceId])
    await f.pool.query('INSERT INTO channel_assistants(channel_id,assistant_id) VALUES($1,$2)', [channelId, f.assistantId])
    await f.pool.query("INSERT INTO channel_integrations(id,channel_id,channel_type,credentials,config) VALUES($1,$2,'slack',$3,$4)",
      [integrationId, channelId, credentials, JSON.stringify({ deliveryAudienceBindings: [binding] })])
    const assistant = await findAssistantById(f.assistantId)
    if (!assistant) throw new Error('Missing actual fixture assistant')
    const responses: string[] = [], errors: Error[] = [], requests: Message[][] = []
    let assessments = 0, mainSends = 0, authoredAtAssessment = false
    const sessionRef: { id?: string } = {}
    const usage = { inputTokens: 3, outputTokens: 2 }
    const provider: LLMProvider = {
      name: 'fictional-slack-group', models: ['fixture'],
      async *stream(options) {
        const research = JSON.stringify(options.messages).includes('recentConversation')
        if (research) {
          assessments++
          authoredAtAssessment = (await f.pool.query("SELECT id FROM session_messages WHERE session_id=$1 AND role='user'", [sessionRef.id])).rows.length === 1
          if (withdrawDuringAssessment) {
            await f.pool.query('DELETE FROM workspace_members WHERE workspace_id=$1 AND user_id=$2', [f.workspaceId, f.ownerId])
          }
        }
        yield { type: 'message_start', model: 'fixture' }
        yield { type: 'text_delta', text: research ? '{"research":false}' : '{"topic_label":"Fictional topic","state":"continue","confidence":0.9}' }
        yield { type: 'message_end', stopReason: 'end_turn', usage }
      },
      createSession() {
        return { send(messages) { return (async function* () {
          requests.push(structuredClone(messages))
          yield { type: 'message_start' as const, model: 'fixture' }
          if (requests.length === 1 && JSON.stringify(messages).includes('several independent sources')) {
            const id = 'research-context'
            yield { type: 'tool_use_start' as const, id, name: 'readChatHistory' }
            yield { type: 'tool_use_delta' as const, id, input: '{}' }
            yield { type: 'tool_use_end' as const, id }
            yield { type: 'message_end' as const, stopReason: 'tool_use' as const, usage }
            return
          }
          if (holdPreviousReply && requests.length === 2) {
            const held = await f.pool.query("UPDATE session_messages SET scope_held=true WHERE session_id=$1 AND role='assistant' AND channel_message_id=$2",
              [sessionRef.id, '1790000001.1'])
            expect(held.rowCount).toBe(1)
          }
          mainSends++
          yield { type: 'text_delta' as const, text: mainSends === 1 ? 'Fictional admitted group response' : `Fictional handoff reply ${mainSends}`,
            providerSignature: signature }
          yield { type: 'message_end' as const, stopReason: 'end_turn' as const, usage }
        })() } }
      },
    }
    const hooks: ChannelHooks = {
      async onConfirmationRequired() { throw new Error('Unexpected fixture confirmation') },
      async sendResponse(text) {
        responses.push(text)
        return { channelMessageId: `1790000001.${responses.length}` }
      },
      async sendError(error) { errors.push(error) },
    }
    const run = (message = 'Compare the fictional options using several independent sources and explain their current differences.',
      messageId = root) => processChannelMessage({
      userId: f.ownerId, ownerId: f.ownerId, assistant, isIdentified: true,
      channelType: 'slack', channelId: providerChannel, channelIntegrationId: integrationId,
      channelIntegrationStore: createDbChannelIntegrationStore(key),
      sessionChannelId: direct ? providerChannel : `${providerChannel}:thread:${root}`, isGroupChat: !direct,
      actorChannelId: 'U_FICTIONAL', incomingChannelMessageId: messageId,
      messageText: message, userContentBlocks: [{ type: 'text', text: message }],
      modelAlias: 'standard', adaptiveResearchEnabled: true,
      abortController: new AbortController(), provider, systemPrompt: 'Fictional group fixture',
      tools: new Map(), memoryStore: createDbMemoryStore(), capabilityStore: createDbCapabilityStore(), hooks, sessionRef,
    })
    return { f, run, requests, responses, errors, sessionRef, assessments: () => assessments, mainSends: () => mainSends,
      authoredAtAssessment: () => authoredAtAssessment }
  }

  it('admits current authored input and replies without automatic room notices', async () => {
    const current = await setup()
    await current.run()
    expect(current.errors).toEqual([])
    expect(current.assessments()).toBe(1)
    expect(current.authoredAtAssessment()).toBe(true)
    expect(current.mainSends()).toBe(1)
    expect((await current.f.pool.query(`SELECT s.effective_clearance,e.cap FROM public.sessions s
      JOIN public.conversation_envelopes e ON e.session_id=s.id WHERE s.id=$1`,[current.sessionRef.id])).rows[0])
      .toEqual({effective_clearance:'internal',cap:'internal'})
    expect(current.responses).toEqual(['Fictional admitted group response'])
    const room = (await current.f.pool.query('SELECT visibility,anchor_kind,effective_clearance FROM sessions WHERE id=$1', [current.sessionRef.id])).rows[0]
    expect(room).toMatchObject({ visibility: 'workspace', anchor_kind: 'channel', effective_clearance: 'internal' })
  })
  it.each(['group thread', 'direct chat'])('includes visible text from signed Slack replies older than eight positions in the same %s', async destination => {
    const direct = destination === 'direct chat'
    const current = await setup({ direct })
    await current.f.pool.query("UPDATE users SET name='Fictional Observer' WHERE id=$1", [current.f.ownerId])
    const question = 'Please summarize the fictional calibration.'
    const followup = 'What was my original calibration request?'
    await current.run(question)
    const stored = await current.f.pool.query(`SELECT content FROM session_messages
      WHERE session_id=$1 AND channel_message_id='1790000001.1' AND role='assistant'`, [current.sessionRef.id])
    expect(stored.rows).toEqual([{ content: [{ type: 'text', text: 'Fictional admitted group response', providerSignature: signature }] }])
    for (let index = 1; index <= 4; index++) {
      await current.run(`Record handoff number ${index}.`, `1790000002.00000${index}`)
      expect(current.errors).toEqual([])
    }
    await current.run(followup, '1790000003.000001')
    expect(current.errors).toEqual([])
    expect(current.requests).toHaveLength(6)
    const messages = current.requests.at(-1)!
    expect(messages).toHaveLength(11)
    expect(messages[0]).toEqual({ role: 'user', content: direct ? question : `[Fictional Observer] ${question}` })
    expect(messages[1]).toEqual({ role: 'assistant', content: current.responses[0] })
    expect(JSON.stringify(current.requests)).not.toContain(signature)
    expect(current.responses).toEqual(['Fictional admitted group response', ...[2, 3, 4, 5, 6].map(n => `Fictional handoff reply ${n}`)])
    expect(JSON.stringify(messages.at(-1)?.content)).toContain(followup)
  })
  it('withholds the Slack follow-up when the previous reply is held after model dispatch', async () => {
    const current = await setup({ holdPreviousReply: true })
    await current.run('Which lens did we choose?')
    await current.run('What did you just say?', '1790000002.000001')
    expect(current.requests).toHaveLength(2)
    expect(JSON.stringify(current.requests[1])).toContain('Fictional admitted group response')
    expect(current.responses).toHaveLength(1)
    expect(current.errors).toHaveLength(1)
    expect(current.errors[0]).toMatchObject({ reason: 'delivery_audience_unverified', retrySafe: false })
    const delivered = await current.f.pool.query("SELECT channel_message_id FROM session_messages WHERE session_id=$1 AND role='assistant'",
      [current.sessionRef.id])
    expect(delivered.rows).toEqual([{ channel_message_id: '1790000001.1' }])
  })
  it('refuses a revoked original member before the next provider dispatch', async () => {
    const current = await setup({ withdrawDuringAssessment: true })
    await current.run()
    expect(current.errors).toHaveLength(1)
    expect(current.errors[0]).toMatchObject({ reason: 'authority_changed', retrySafe: false })
    expect(current.assessments()).toBe(1)
    expect(current.authoredAtAssessment()).toBe(true)
    expect(current.mainSends()).toBe(0)
    expect(current.responses).toEqual([])
    const replies = await current.f.pool.query("SELECT id FROM session_messages WHERE session_id=$1 AND role='assistant'", [current.sessionRef.id])
    expect(replies.rows).toEqual([])
  })
})

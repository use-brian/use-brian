import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { ContentBlock, LLMProvider, Message } from '@use-brian/agent-runtime/providers/types.js'
import { buildTool } from '@use-brian/agent-runtime/tools/types.js'
import { getAppPool, getPool } from '../../db/client.js'
import { addSessionMessage } from '../../db/sessions.js'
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
const reminderRequest = 'Please schedule the fictional calibration for Sunday.'
const approvalReply = 'A workspace owner or admin needs to approve this group before I can schedule that reminder.'

describe.sequential('[COMP:api/channel-room] approved Slack group research admission', () => {
  let fixture: Awaited<ReturnType<typeof persistentContextFixture>> | undefined
  beforeAll(async () => { await initializeConversationVisibility(); expect(conversationAnchorWriteAdmissionActive()).toBe(true) })
  afterEach(async () => { await fixture?.cleanup(); fixture = undefined })
  afterAll(async () => { await getAppPool().end(); await getPool().end() })

  async function setup({ withdrawDuringAssessment = false, direct = false, holdPreviousReply = false, unbound = false,
    holdDuringDiscovery = false, holdCurrentBeforeDiscovery = false } = {}) {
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
      [integrationId, channelId, credentials, JSON.stringify({ deliveryAudienceBindings: unbound ? [] : [binding] })])
    const assistant = await findAssistantById(f.assistantId)
    if (!assistant) throw new Error('Missing actual fixture assistant')
    const responses: string[] = [], errors: Error[] = [], requests: Message[][] = []
    const mainToolNames: string[][] = [], sentPrompts: string[] = []
    let assessments = 0, mainSends = 0, authoredAtAssessment = false
    const sessionRef: { id?: string } = {}
    const usage = { inputTokens: 3, outputTokens: 2 }
    const provider: LLMProvider = {
      name: 'fictional-slack-group', models: ['fixture'],
      async *stream(options) {
        sentPrompts.push(JSON.stringify([options.systemPrompt, options.messages]))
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
      createSession(options) {
        return { send(messages) { return (async function* () {
          sentPrompts.push(options.systemPrompt)
          requests.push(structuredClone(messages))
          mainToolNames.push((options.tools ?? []).map(tool => tool.name))
          yield { type: 'message_start' as const, model: 'fixture' }
          if ((requests.length === 1 && JSON.stringify(messages).includes('several independent sources'))
            || (requests.length === 2 && (JSON.stringify(messages).includes(reminderRequest) || JSON.stringify(messages).includes('Y3VycmVudA==')))) {
            if (holdCurrentBeforeDiscovery) {
              const held = await f.pool.query("UPDATE session_messages SET scope_held=true WHERE session_id=$1 AND channel_message_id='1790000002.000001'", [sessionRef.id])
              expect(held.rowCount).toBe(1)
            }
            const id = 'research-context'
            yield { type: 'tool_use_start' as const, id, name: 'readChatHistory' }
            yield { type: 'tool_use_delta' as const, id, input: '{}' }
            yield { type: 'tool_use_end' as const, id }
            yield { type: 'message_end' as const, stopReason: 'tool_use' as const, usage }
            return
          }
          if (holdPreviousReply && requests.length === 2 || holdDuringDiscovery && requests.length === 3) {
            const held = await f.pool.query("UPDATE session_messages SET scope_held=true WHERE session_id=$1 AND role='assistant' AND channel_message_id=$2",
              [sessionRef.id, '1790000001.1'])
            expect(held.rowCount).toBe(1)
          }
          mainSends++
          const needsApproval = requests.length === 3 && options.systemPrompt.includes('must approve this group')
          yield { type: 'text_delta' as const, text: needsApproval ? approvalReply : mainSends === 1 ? 'Fictional admitted group response' : `Fictional handoff reply ${mainSends}`,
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
      messageId = root, replyToMessageId?: string, blocks: ContentBlock[] = [{ type: 'text', text: message }],
      readProviderHistory?: () => Promise<string | null>, realtime = false) => processChannelMessage({
      userId: f.ownerId, ownerId: f.ownerId, assistant, isIdentified: true,
      channelType: 'slack', channelId: providerChannel, channelIntegrationId: integrationId,
      channelIntegrationStore: createDbChannelIntegrationStore(key),
      sessionChannelId: direct ? providerChannel : `${providerChannel}:thread:${root}`, isGroupChat: !direct,
      actorChannelId: 'U_FICTIONAL', incomingChannelMessageId: messageId,
      replyToMessageId,
      ...(realtime ? { realtimeThreadTarget: {
        id: randomUUID(), workspaceId: f.workspaceId, assistantId: assistant.id, channelType: 'slack',
        conversationRef: providerChannel, threadRef: root, taskIds: ['Fictional private task id'],
        contextText: 'Fictional private task context', expiresAt: new Date(Date.now() + 60_000),
        createdByUserId: f.ownerId, createdAt: new Date(), updatedAt: new Date(),
      } } : {}),
      messageText: message, userContentBlocks: blocks, readProviderHistory,
      modelAlias: 'standard', adaptiveResearchEnabled: true,
      abortController: new AbortController(), provider, systemPrompt: 'Fictional group fixture',
      tools: unbound ? new Map([['createWorkflow', buildTool({ name: 'createWorkflow', description: 'Save the approved workflow',
        inputSchema: z.object({}), async execute() { throw new Error('Unapproved workspace action was invoked') } })]]) : new Map(),
      memoryStore: createDbMemoryStore(), capabilityStore: createDbCapabilityStore(), hooks, sessionRef,
    })
    return { f, run, requests, responses, errors, mainToolNames, sentPrompts, sessionRef, assessments: () => assessments, mainSends: () => mainSends,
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
  it.each([false, true])('prepares a reminder request in an unapproved thread, with a new hold=%s', async holdDuringDiscovery => {
    const current = await setup({ unbound: true, holdDuringDiscovery })
    await current.run('Original calibration notes. <attached_file name="fictional.txt">embedded </attached_file> PRIVATE FILE TAIL</attached_file>')
    // Put the thread root outside the ordinary excerpt. Unposted workspace
    // entries consume sequence slots but cannot become public dialogue.
    for (let position = 0; position < 31; position++) {
      await addSessionMessage({ sessionId: current.sessionRef.id!, role: 'user',
        content: [{ type: 'text', text: 'Unposted workspace note' }], scope: current.f.envelope })
    }
    await current.run(reminderRequest, '1790000002.000001', '1790000000.000001')
    expect(current.requests).toHaveLength(3)
    const finalRequest = JSON.stringify(current.requests.at(-1))
    expect(finalRequest).toContain('Fictional admitted group response')
    expect(finalRequest).toContain('Original calibration notes.')
    expect(finalRequest).not.toContain('Unposted workspace note')
    expect(finalRequest).not.toContain(signature)
    expect(finalRequest).not.toContain('PRIVATE FILE TAIL')
    expect(current.mainToolNames.flat()).not.toContain('createWorkflow')
    if (holdDuringDiscovery) {
      expect(current.responses).toEqual(['Fictional admitted group response'])
      expect(current.errors).toMatchObject([{ reason: 'authority_changed', retrySafe: false }])
    } else {
      expect(current.errors).toEqual([])
      expect(current.responses).toEqual(['Fictional admitted group response', approvalReply])
    }
  })
  it.each(['captioned', 'image only', 'held'] as const)('rechecks the current %s attachment before full public-room discovery', async kind => {
    const current = await setup({ unbound: true, holdCurrentBeforeDiscovery: kind === 'held' })
    await current.run('First photo', undefined, undefined, [
      { type: 'text', text: 'First photo' }, { type: 'image', mimeType: 'image/png', data: 'aGlzdG9yaWNhbA==' },
    ])
    const caption = kind === 'captioned' ? reminderRequest : ''
    const image: ContentBlock = { type: 'image', mimeType: 'image/png', data: 'Y3VycmVudA==' }
    let hydrations = 0
    await current.run(caption, '1790000002.000001', '1790000099.000001',
      caption ? [{ type: 'text', text: caption }, image] : [image], async () => {
        hydrations++
        return 'Unverified stored thread snapshot'
      }, true)
    expect(hydrations).toBe(0)
    expect(JSON.stringify([current.requests, current.sentPrompts])).not.toContain('Fictional private task')
    if (kind === 'held') {
      expect(current.requests).toHaveLength(2)
      expect(current.responses).toHaveLength(1)
      expect(current.errors).toHaveLength(1)
    } else {
      expect(current.errors).toEqual([])
      expect(current.responses).toHaveLength(2)
      expect(current.requests).toHaveLength(3)
      const last = JSON.stringify(current.requests.at(-1))
      expect(last).toContain(image.data)
      expect(last).not.toContain('aGlzdG9yaWNhbA==')
      expect(last).not.toContain('Unverified stored thread snapshot')
    }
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

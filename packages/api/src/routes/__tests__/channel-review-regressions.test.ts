import express from 'express'
import request from 'supertest'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
const mocks = vi.hoisted(() => ({ pipeline: vi.fn(), resolveUser: vi.fn(), channelType: 'wechat' }))
vi.mock('../channel-pipeline.js', () => ({ processChannelMessage: mocks.pipeline }))
vi.mock('../../db/channels-store.js', () => ({
  getChannelForWebhook: async () => ({ channelType: mocks.channelType, status: 'active', enabledCapabilities: ['chat'], workspaceId: 'workspace' }),
  resolveRoutingForSurface: async () => ({ assistantId: 'assistant', modelAlias: 'pro' }),
}))
vi.mock('../../db/users.js', () => ({ findAssistantById: async () => ({ id: 'assistant', ownerUserId: 'owner', workspaceId: 'workspace' }) }))
vi.mock('../../db/channel-user-store.js', () => ({ resolveChannelUser: mocks.resolveUser, feishuAssistantAllowed: async () => true }))
vi.mock('../../billing-party.js', () => ({ billingPartyForAssistant: async () => 'owner' }))
vi.mock('../../db/chat-lock.js', () => ({ withChatLock: (_key: string, fn: () => unknown) => fn() }))
vi.mock('../../db/channel-event-dedup.js', () => ({ claimChannelEvent: async () => true }))
vi.mock('../../feishu/client.js', () => ({ createFeishuApi: () => ({ getUserProfile: async () => ({ email: null, displayName: 'Fictional Sender' }) }) }))
vi.mock('../../db/client.js', () => ({ query: async () => ({ rows: [{ id: 'abcdef12' }] }) }))
import { denormalizeActions } from '@use-brian/channels'
import { discordRoutes } from '../discord.js'
import { wechatRoutes } from '../wechat.js'
import { feishuRoutes } from '../feishu.js'
import { channelQuestions } from '../channel-questions.js'

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request) => {
    if (String(url) !== 'https://transport.example/ilink/bot/sendmessage') {
      throw new Error(`Unexpected fixture transport: ${String(url)}`)
    }
    return new Response(JSON.stringify({ ret: 0 }), { status: 200 })
  }))
  mocks.channelType = 'wechat'
  mocks.pipeline.mockResolvedValue(undefined)
  mocks.resolveUser.mockResolvedValue({ user: { id: 'actor' }, isIdentified: true })
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  channelQuestions.invalidate('11111111-1111-4111-8111-111111111111', { channelId: 'chat', userId: 'sender' } as never)
})
const integrationStore = (credentials: object) => ({
  getByChannelForWebhook: async () => ({ id: 'integration', channelId: 'channel', credentials, config: {}, connectorInstanceId: 'connector' }),
  touchLastEventAt: async () => {}, mergeConfigSystem: async () => {},
})
// WeChat no longer infers an owner or mints shadows (wechat.md → "Staff
// identity"): without a verified binding, none of the former shapes - the
// QR-bound sender, another contact, a failing or absent shadow resolver -
// reaches the pipeline, and the shadow resolver is never consulted.
it.each(['bound', 'shadow', 'resolver failure', 'no resolver'])('WeChat identity without a binding: %s never runs a turn', async mode => {
  if (mode === 'shadow') mocks.resolveUser.mockResolvedValue({ user: { id: 'shadow' }, isIdentified: false })
  if (mode === 'resolver failure') mocks.resolveUser.mockRejectedValue(new Error('resolution failed'))
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const app = express(); app.use(express.json())
  app.use('/wechat', wechatRoutes({ connectorSecret: 'secret', tools: new Map(), channelUserStore: mode === 'no resolver' ? undefined : {},
    integrationStore: integrationStore({ bot_token: 'token', base_url: 'https://transport.example', bound_user_id: 'owner-wechat' }),
  } as never))
  const sender = mode === 'bound' ? 'owner-wechat' : 'other-wechat'
  await request(app).post('/wechat/inbound').set('X-Connector-Secret', 'secret').send({ channelId: 'channel', message: {
    userId: sender, channelId: sender, messageId: 'message', text: 'hello', isGroupChat: false, timestamp: 1, raw: {},
  } }).expect(200)
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
  expect(mocks.pipeline).not.toHaveBeenCalled()
  expect(mocks.resolveUser).not.toHaveBeenCalled()
})
it.each([true, false])('successive Feishu choices preserve the session (initial binding session: %s)', async initialSession => {
  mocks.channelType = 'feishu'
  const app = express(); app.use(express.json())
  app.use('/feishu', feishuRoutes({ connectorSecret: 'secret', tools: new Map(), channelUserStore: {},
    integrationStore: integrationStore({ app_id: 'app', app_secret: 'secret', brand: 'feishu' }),
  } as never))
  const channelId = '11111111-1111-4111-8111-111111111111'
  let action = ''
  mocks.pipeline.mockImplementation(async p => {
    // Use precisely the binding constructed by the production pipeline.
    action = channelQuestions.create({ integrationId: p.interactionScope.integrationId,
      assistantId: p.assistant.id, userId: p.userId, incoming: p.incomingMessage,
      sessionId: initialSession || mocks.pipeline.mock.calls.length > 1 ? p.interactionScope.sessionId : undefined }, ['Next'])[0].data
  })
  await request(app).post('/feishu/inbound').set('X-Connector-Secret', 'secret').send({ channelId, message: {
    messageId: 'om_original', chatId: 'chat', chatType: 'p2p', senderId: 'sender', senderType: 'user', senderIsBot: false,
    content: 'hello', rawContentType: 'text', resources: [], mentions: [], mentionAll: false, mentionedBot: false, createTime: Date.now(),
  } }).expect(202)
  await vi.waitFor(() => expect(mocks.pipeline).toHaveBeenCalledTimes(1))
  const click = (messageId: string) => request(app).post('/feishu/interaction').set('X-Connector-Secret', 'secret').send({
    channelId, interaction: { messageId, chatId: 'chat', operator: { openId: 'sender' }, action: { value: { data: action } } },
  })
  await click('om_card1')
  await vi.waitFor(() => expect(mocks.pipeline).toHaveBeenCalledTimes(2))
  await click('om_card2')
  await vi.waitFor(() => expect(mocks.pipeline).toHaveBeenCalledTimes(3))
  expect(mocks.pipeline.mock.calls.map(([p]) => p.sessionChannelId)).toEqual([
    'chat:thread:om_original', 'chat:thread:om_original', 'chat:thread:om_original',
  ])
  expect(mocks.pipeline.mock.calls.map(([p]) => p.interactionScope.sessionId)).toEqual([
    'chat:thread:om_original', 'chat:thread:om_original', 'chat:thread:om_original',
  ])
})

it.each([2000, 2001])('Discord selects delivery using rendered action length %i', async renderedLength => {
  mocks.channelType = 'discord'
  const actions = [{ id: 'next', label: 'Next', data: 'ask:test:0', replyText: 'Next' }]
  const suffixLength = denormalizeActions({ text: 'x', actions }).text.length - 1
  const text = 'x'.repeat(renderedLength - suffixLength)
  const calls: { method: string; url: string; body: any }[] = []
  let sent = 0
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ method: init.method!, url: String(url), body: init.body ? JSON.parse(String(init.body)) : undefined })
    if (init.method === 'DELETE') return new Response(null, { status: 204 })
    const id = init.method === 'POST' ? `sent-${++sent}` : 'sent-1'
    return new Response(JSON.stringify({ id }), { status: 200 })
  }))
  const delivered = vi.fn()
  mocks.pipeline.mockImplementation(async p => {
    await p.hooks.onProcessingStart()
    delivered(await p.hooks.sendResponse(text, undefined, undefined, actions))
    await p.hooks.onCleanup()
  })
  const app = express(); app.use(express.json())
  app.use('/discord', discordRoutes({ connectorSecret: 'secret', tools: new Map(), channelUserStore: {},
    integrationStore: integrationStore({ bot_token: 'token' }),
  } as never))
  await request(app).post('/discord/inbound').set('X-Connector-Secret', 'secret').send({ channelId: 'channel', message: {
    userId: 'sender', channelId: 'room', messageId: 'original', text: 'hello', isGroupChat: false, timestamp: 1, raw: {},
  } }).expect(200)
  await vi.waitFor(() => expect(delivered).toHaveBeenCalledOnce())
  expect(mocks.pipeline).toHaveBeenCalledWith(expect.objectContaining({ userId: 'actor' }))
  if (renderedLength === 2000) {
    expect(calls.map(c => c.method)).toEqual(['POST', 'PATCH'])
    expect(calls[1].body.content).toBe(denormalizeActions({ text, actions }).text)
    expect(delivered).toHaveBeenCalledWith({ channelMessageId: 'sent-1' })
  } else {
    expect(calls.map(c => c.method)).toEqual(['POST', 'DELETE', 'POST', 'POST'])
    expect(calls[1].url).toContain('/channels/room/messages/sent-1')
    expect(calls[2].body.message_reference).toEqual({ message_id: 'original', fail_if_not_exists: false })
    expect(calls[3].body.message_reference).toBeUndefined()
    expect(calls[3].body.components).toBeDefined()
    expect(delivered).toHaveBeenCalledWith({ channelMessageId: 'sent-3' })
  }
})

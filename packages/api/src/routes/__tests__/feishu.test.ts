import type { FeishuApi } from '@use-brian/channels'
import { channelQuestions } from '../channel-questions.js'
import { channelConfirmations, roomInteractionScope } from '../channel-interactions.js'
import express from 'express'
import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DeliveryAudienceUnverifiedError } from '../../context-scope/delivery-authority.js'
import { copy, richPost } from '../../feishu/presentation.js'
import { FeishuApiError } from '../../feishu/client.js'
import { sdkTransport } from '../../feishu/__tests__/sdk-transport.js'
import { GOAL_ACCEPTED_CHANNEL_MESSAGE } from '../../goals/acknowledgement.js'
import { ChannelReplyWithheldError } from '../channel-pipeline.js'

const mocks = vi.hoisted(() => ({
  api: {
    streamingCards: undefined as FeishuApi['streamingCards'],
    send: vi.fn(),
    editMessage: vi.fn(),
    editPost: vi.fn(),
    updateCard: vi.fn(),
    recallMessage: vi.fn(),
    addReaction: vi.fn(),
    removeReactionByEmoji: vi.fn(),
    getMessageChatId: vi.fn(),
    readBotPost: vi.fn(),
    getUserProfile: vi.fn(),
    downloadResource: vi.fn(),
  },
  createFeishuApi: vi.fn(),
  retainedMessage: vi.fn(),
  claimChannelEvent: vi.fn(),
  getChannelForWebhook: vi.fn(),
  resolveRoutingForSurface: vi.fn(),
  findAssistantById: vi.fn(),
  findUserById: vi.fn(),
  channelLinkBindsHere: vi.fn(),
  feishuAssistantAllowed: vi.fn(),
  resolveChannelUser: vi.fn(),
  mergeShadowUser: vi.fn(),
  tryResolveSchedulerConfirmation: vi.fn(),
  dispatchReactionFeedback: vi.fn(),
  billingPartyForAssistant: vi.fn(),
  ensureFeishuConnectorInstance: vi.fn(),
  processChannelMessage: vi.fn(),
  cacheInboundImageTag: vi.fn(),
}))

vi.mock('../../feishu/client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../feishu/client.js')>()),
  createFeishuApi: mocks.createFeishuApi,
}))
vi.mock('../../db/channel-event-dedup.js', () => ({ claimChannelEvent: mocks.claimChannelEvent }))
vi.mock('../../db/research-store.js', async original => ({
  ...(await original<typeof import('../../db/research-store.js')>()),
  findSessionMessageByChannelIdSystem: mocks.retainedMessage,
}))
vi.mock('../../db/channels-store.js', () => ({
  getChannelForWebhook: mocks.getChannelForWebhook,
  resolveRoutingForSurface: mocks.resolveRoutingForSurface,
}))
vi.mock('../../db/users.js', () => ({
  findAssistantById: mocks.findAssistantById,
  findUserById: mocks.findUserById,
}))
vi.mock('../../db/channel-user-store.js', () => ({
  channelLinkBindsHere: mocks.channelLinkBindsHere,
  feishuAssistantAllowed: mocks.feishuAssistantAllowed,
  FeishuAssistantUnavailable: class extends Error {},
  resolveChannelUser: mocks.resolveChannelUser,
}))
vi.mock('../../db/linked-accounts.js', () => ({ mergeShadowUser: mocks.mergeShadowUser }))
vi.mock('../../scheduling/confirmation-registry.js', () => ({
  tryResolveSchedulerConfirmation: mocks.tryResolveSchedulerConfirmation,
}))
vi.mock('../../feedback/reaction-dispatch.js', () => ({
  dispatchReactionFeedback: mocks.dispatchReactionFeedback,
}))
vi.mock('../../billing-party.js', () => ({ billingPartyForAssistant: mocks.billingPartyForAssistant }))
vi.mock('../../ingest/feishu-connector-instance.js', () => ({
  ensureFeishuConnectorInstance: mocks.ensureFeishuConnectorInstance,
}))
vi.mock('../../db/chat-lock.js', () => ({ withChatLock: (_key: string, fn: () => unknown) => fn() }))
vi.mock('../channel-pipeline.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../channel-pipeline.js')>()),
  processChannelMessage: mocks.processChannelMessage,
}))
vi.mock('../channel-file-cache.js', () => ({ cacheInboundImageTag: mocks.cacheInboundImageTag }))
// Room convergence has its own suite ([COMP:api/channel-room]); here groups stay unbound.
vi.mock('../../channel-room/room.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../channel-room/room.js')>()),
  resolveRoomBinding: vi.fn(async () => null),
  postPassiveChannelMessage: vi.fn(async () => false),
  isWorkspaceAdmin: vi.fn(async (userId: string) => userId === 'stale-admin' || userId === 'current-admin'),
}))

import { resolveRoomBinding, isWorkspaceAdmin } from '../../channel-room/room.js'
import { feishuReplyContext, feishuRoutes, resolveFeishuThreadScope, type FeishuRouteOptions } from '../feishu.js'

const CHANNEL_ROW_ID = '11111111-1111-4111-8111-111111111111'
const ASSISTANT_ID = '22222222-2222-4222-8222-222222222222'

function normalizedMessage(over: Record<string, unknown> = {}) {
  return {
    messageId: 'om_1',
    chatId: 'oc_chat',
    chatType: 'p2p',
    senderId: 'ou_sender',
    senderName: 'Sender',
    senderType: 'user',
    senderIsBot: false,
    content: 'hello',
    rawContentType: 'text',
    resources: [],
    mentions: [],
    mentionAll: false,
    mentionedBot: false,
    createTime: Date.now(),
    ...over,
  }
}

describe('[COMP:api/feishu-route] thread session identity', () => {
  it('opens a distinct session for each top-level message when replies start threads', () => {
    expect(resolveFeishuThreadScope(normalizedMessage({ messageId: 'om_first' }), true))
      .toEqual({ sessionChannelId: 'oc_chat:thread:om_first', threadRoot: 'om_first' })
    expect(resolveFeishuThreadScope(normalizedMessage({ messageId: 'om_second' }), true))
      .toEqual({ sessionChannelId: 'oc_chat:thread:om_second', threadRoot: 'om_second' })
  })

  it('resumes a nested reply on its om_ root and never uses the omt_ topic first', () => {
    expect(resolveFeishuThreadScope(normalizedMessage({
      messageId: 'om_current',
      threadId: 'omt_topic',
      rootId: 'om_root',
      replyToMessageId: 'om_parent',
    }), true)).toEqual({
      sessionChannelId: 'oc_chat:thread:om_root',
      threadRoot: 'om_root',
    })
  })

  it('keeps existing topics isolated but preserves a bare top-level session when thread replies are disabled', () => {
    expect(resolveFeishuThreadScope(normalizedMessage({ threadId: 'omt_topic' }), false))
      .toEqual({ sessionChannelId: 'oc_chat:thread:omt_topic', threadRoot: 'omt_topic' })
    expect(resolveFeishuThreadScope(normalizedMessage(), false))
      .toEqual({ sessionChannelId: 'oc_chat', threadRoot: undefined })
  })

  it('never offers a topic ID or the incoming message as a quote', () => {
    const context = feishuReplyContext(normalizedMessage({
      messageId: 'om_current', rootId: 'om_current', replyToMessageId: 'omt_topic', threadId: 'omt_topic',
    }), mocks.api)
    expect(context).toEqual({ replyToMessageId: null })
  })

  it('keeps the direct quote distinct from the topic root and fails closed on an unknown retention state', async () => {
    const { readProviderReplyContext } = feishuReplyContext(normalizedMessage({
      rootId: 'om_root', replyToMessageId: 'om_parent',
    }), mocks.api)
    mocks.retainedMessage.mockResolvedValueOnce(null).mockResolvedValueOnce(null)
    mocks.api.readBotPost.mockResolvedValueOnce('A correction').mockResolvedValueOnce('Original review')
    const quotes = await readProviderReplyContext!('session')
    expect(quotes).toMatch(/Reply to Feishu bot post.*\n> A correction\n\nFeishu topic root.*\n> Original review/)
    mocks.retainedMessage.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce('retained')
    expect(await readProviderReplyContext!('session')).toBeNull()
    expect(mocks.api.readBotPost).toHaveBeenCalledTimes(2)
  })
})

function setup(over: {
  config?: Record<string, unknown>
  connectorInstanceId?: string | null
  list?: unknown[]
  route?: Partial<FeishuRouteOptions>
} = {}) {
  const integration = {
    id: 'integration-1',
    channelId: CHANNEL_ROW_ID,
    status: 'active',
    botUserId: 'ou_bot',
    identityGeneration: 1,
    config: over.config ?? {},
    connectorInstanceId: over.connectorInstanceId === undefined ? 'archive-instance-1' : over.connectorInstanceId,
    credentials: { app_id: 'cli_a', app_secret: 'secret', brand: 'feishu' },
  }
  const integrationStore = {
    listActiveWithCredentialsSystem: vi.fn(async () => over.list ?? [{
      channelId: CHANNEL_ROW_ID,
      botUserId: 'ou_bot',
      credentials: { app_id: 'cli_a', app_secret: 'secret', brand: 'feishu' },
    }]),
    getByChannelForWebhook: vi.fn(async (): Promise<typeof integration | null> => integration),
    getCredentialsForAssistantIntegrationSystem: vi.fn(async (): Promise<typeof integration | null> => integration),
    mergeConfigSystem: vi.fn(async (
      _id: string,
      mutate: (current: Record<string, unknown>) => Record<string, unknown>,
    ) => {
      mutate(over.config ?? {})
    }),
    touchLastEventAt: vi.fn(async () => {}),
  }
  const options = {
    connectorSecret: 'shared-secret',
    integrationStore,
    provider: {},
    systemPrompt: 'system',
    tools: new Map(),
    memoryStore: {},
    capabilityStore: {},
    channelUserStore: {},
    ...over.route,
  } as unknown as FeishuRouteOptions
  const app = express()
  app.use(express.json())
  app.use('/internal/feishu', feishuRoutes(options))
  return { app, integrationStore, integration }
}

describe('[COMP:api/feishu-route] bridge route', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.createFeishuApi.mockReturnValue(mocks.api)
    vi.mocked(resolveRoomBinding).mockResolvedValue(null)
    mocks.api.streamingCards = undefined
    mocks.claimChannelEvent.mockResolvedValue(true)
    mocks.getChannelForWebhook.mockResolvedValue({
      id: CHANNEL_ROW_ID,
      workspaceId: 'workspace-1',
      status: 'active',
      enabledCapabilities: ['chat', 'broadcast'],
    })
    mocks.resolveChannelUser.mockResolvedValue({ user: { id: 'channel-user-1' }, isIdentified: false })
    mocks.resolveRoutingForSurface.mockResolvedValue({ assistantId: ASSISTANT_ID, modelAlias: 'pro' })
    mocks.findAssistantById.mockResolvedValue({
      id: ASSISTANT_ID,
      ownerUserId: 'owner-1',
      workspaceId: 'workspace-1',
    })
    mocks.billingPartyForAssistant.mockResolvedValue('owner-1')
    mocks.ensureFeishuConnectorInstance.mockResolvedValue('promoted-instance-1')
    mocks.findUserById.mockResolvedValue({ id: 'linked-user-1' })
    mocks.channelLinkBindsHere.mockResolvedValue(true)
    mocks.feishuAssistantAllowed.mockResolvedValue(true)
    mocks.mergeShadowUser.mockResolvedValue({ merged: false })
    mocks.tryResolveSchedulerConfirmation.mockReturnValue(true)
    mocks.processChannelMessage.mockResolvedValue(undefined)
    mocks.cacheInboundImageTag.mockResolvedValue('')
    mocks.api.send.mockResolvedValue({ messageId: 'om_status' })
    mocks.api.editPost.mockResolvedValue(undefined)
    mocks.api.updateCard.mockResolvedValue(undefined)
    mocks.api.recallMessage.mockResolvedValue(undefined)
    mocks.api.addReaction.mockResolvedValue('reaction-1')
    mocks.api.getMessageChatId.mockResolvedValue('oc_chat')
    mocks.api.getUserProfile.mockResolvedValue({ email: null, displayName: null })
    mocks.api.downloadResource.mockResolvedValue({
      data: new Uint8Array([1, 2, 3]),
      contentType: 'image/png',
    })
  })

  it('delivers a finalized streaming card in the current thread without exposing raw model deltas', async () => {
    const cards = {
      open: vi.fn(async () => ({ cardId: 'card_1', messageId: 'om_card' })),
      update: vi.fn(async () => {}), finish: vi.fn(async () => {}),
    }
    mocks.api.streamingCards = cards
    let delivered: unknown
    mocks.processChannelMessage.mockImplementation(async ({ hooks }) => {
      expect(hooks.onTextDelta).toBeUndefined()
      await hooks.onProcessingStart()
      await hooks.onToolStart('t1', 'saveTask')
      await hooks.onToolResult([{ type: 'tool_result', toolUseId: 't1', isError: false }])
      delivered = await hooks.sendResponse('**Task saved**')
      await hooks.onCleanup()
    })
    const { app } = setup({ config: { replyInThread: false } })
    await request(app).post('/internal/feishu/inbound').set('X-Connector-Secret', 'shared-secret')
      .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage({ messageId: 'om_current', threadId: 'omt_topic' }) }).expect(202)
    await vi.waitFor(() => expect(delivered).toEqual({ channelMessageId: 'om_card' }))
    expect(cards.open).toHaveBeenCalledWith('oc_chat', expect.objectContaining({ en_us: 'Thinking...', zh_cn: '正在思考…', ja_jp: '考えています…' }), { replyTo: 'om_current', replyInThread: true })
    expect(cards.finish).toHaveBeenCalledExactlyOnceWith('card_1', '**Task saved**', 2)
    expect(mocks.api.send).not.toHaveBeenCalled()
    expect(mocks.api.recallMessage).not.toHaveBeenCalled()
  })

  it.each([false, true])('keeps the REST reply at the admitted group destination with threading off (nested: %s)', async nested => {
    const { factory, request: providerRequest } = sdkTransport()
    providerRequest.mockResolvedValue({ code: 0, data: { message_id: 'om_final' } })
    const { createFeishuApi } = await vi.importActual<typeof import('../../feishu/client.js')>('../../feishu/client.js')
    mocks.createFeishuApi.mockImplementation((credentials, _, dispatch) => dispatch
      ? createFeishuApi(credentials, factory, dispatch) : mocks.api)
    const { app, integrationStore } = setup({ config: { replyInThread: false } })
    let delivery: unknown
    mocks.processChannelMessage.mockImplementation(async ({ hooks }) => {
      hooks.bindDeliveryAuthority({ assertCurrent: async () => {}, assertRecipientCurrent: async () => {} })
      await hooks.admitOriginalReplyTransport()
      // A new route applies to future turns. This reply already has an addressee.
      integrationStore.getCredentialsForAssistantIntegrationSystem.mockResolvedValue(null)
      delivery = await hooks.sendResponse('Fictional answer')
    })
    const message = normalizedMessage({ messageId: 'om_current', chatType: 'group', mentionedBot: true,
      ...(nested ? { rootId: 'om_root', threadId: 'omt_topic' } : {}) })

    await request(app).post('/internal/feishu/inbound').set('X-Connector-Secret', 'shared-secret')
      .send({ channelId: CHANNEL_ROW_ID, message }).expect(202)

    await vi.waitFor(() => expect(delivery).toEqual({ channelMessageId: 'om_final' }))
    expect(mocks.processChannelMessage).toHaveBeenCalledWith(expect.objectContaining({
      sessionChannelId: nested ? 'oc_chat:thread:om_root' : 'oc_chat',
    }))
    expect(integrationStore.getCredentialsForAssistantIntegrationSystem).toHaveBeenCalledOnce()
    expect(providerRequest).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      url: expect.stringMatching(/\/open-apis\/im\/v1\/messages\/om_current\/reply$/),
      data: expect.objectContaining({ reply_in_thread: nested }),
    }))
  })

  it.each(['source', 'sender', 'link', 'connection', 'app credentials'])('checks the current %s before delivering protected text or a notice', async (changed) => {
    const { factory, request: providerRequest } = sdkTransport()
    providerRequest.mockResolvedValueOnce({ code: 0, data: { card_id: 'card_progress' } })
    const { createFeishuApi } = await vi.importActual<typeof import('../../feishu/client.js')>('../../feishu/client.js')
    mocks.createFeishuApi.mockImplementation((credentials, _, dispatch) => dispatch
      ? createFeishuApi(credentials, factory, dispatch) : mocks.api)
    const denied = new DeliveryAudienceUnverifiedError(undefined, 'source_unverifiable')
    const assertCurrent = vi.fn(async () => {})
    const assertRecipientCurrent = vi.fn(async () => {
      if (changed === 'sender') throw denied
    })
    const link = { id: 'link-original', userId: 'linked-user-1', assistantId: ASSISTANT_ID,
      linkedAt: new Date(0), linkedAtGeneration: '1', providerMetadata: { reason: 'link-code' } }
    const linkedAccountStore = { findByProvider: vi.fn<() => Promise<typeof link | null>>().mockResolvedValue(link) }
    const { app, integration, integrationStore } = setup(changed === 'link' ? { route: { linkedAccountStore } as never } : {})
    let terminated = false
    mocks.processChannelMessage.mockImplementation(async ({ hooks }) => {
      hooks.bindDeliveryAuthority({ assertCurrent, assertRecipientCurrent, assertRetryCurrent: assertCurrent })
      await hooks.onProcessingStart()
      if (changed === 'source' || changed === 'sender') assertCurrent.mockRejectedValue(denied)
      if (changed === 'link') linkedAccountStore.findByProvider.mockResolvedValue(null)
      if (changed === 'connection') integrationStore.getByChannelForWebhook.mockResolvedValue(null)
      if (changed === 'app credentials') integrationStore.getByChannelForWebhook.mockResolvedValue({
        ...integration, credentials: { ...integration.credentials, app_secret: 'rotated' },
      })
      await expect(hooks.sendResponse('Sensitive content '.repeat(300))).rejects.toBeInstanceOf(ChannelReplyWithheldError)
      if (changed === 'source') await hooks.sendError(denied)
      else await expect(hooks.sendError(denied)).rejects.toMatchObject({
        name: changed === 'sender' ? 'DeliveryAudienceUnverifiedError' : 'AuthorityChangedError',
      })
      await hooks.onCleanup()
      terminated = true
    })

    await request(app).post('/internal/feishu/inbound').set('X-Connector-Secret', 'shared-secret')
      .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage({ messageId: 'om_current' }) }).expect(202)

    await vi.waitFor(() => expect(terminated).toBe(true))
    expect(assertCurrent).toHaveBeenCalledTimes(3)
    expect(assertRecipientCurrent).toHaveBeenCalled()
    expect(integrationStore.getCredentialsForAssistantIntegrationSystem).toHaveBeenCalledWith(
      'workspace-1', ASSISTANT_ID, 'integration-1', 'feishu', 'oc_chat',
    )
    const physicalRequests = providerRequest.mock.calls.map(([call]) => call)
    expect(physicalRequests.map(call => new URL(call.url).pathname)).toEqual([
      '/open-apis/cardkit/v1/cards', '/open-apis/im/v1/messages/om_current/reply',
      ...(changed === 'source' ? [
        '/open-apis/cardkit/v1/cards/card_progress/elements/turn/content',
        '/open-apis/cardkit/v1/cards/card_progress',
      ] : []),
    ])
    expect(JSON.stringify(physicalRequests)).not.toContain('Sensitive content')
    if (changed === 'source') expect(JSON.stringify(physicalRequests.at(-1)?.data)).toContain('show the result in this chat')
  })

  it('withholds a terminal fallback after its independent source grant is revoked', async () => {
    const { factory, request: providerRequest } = sdkTransport()
    providerRequest
      .mockResolvedValueOnce({ code: 230001 })
      .mockResolvedValueOnce({ code: 0, data: { message_id: 'om_status' } })
      .mockResolvedValueOnce({ code: 230001 }) // The provider rejected the terminal edit.
    const { createFeishuApi } = await vi.importActual<typeof import('../../feishu/client.js')>('../../feishu/client.js')
    mocks.createFeishuApi.mockImplementation((credentials, _, dispatch) => dispatch
      ? createFeishuApi(credentials, factory, dispatch) : mocks.api)
    const refusal = new DeliveryAudienceUnverifiedError(undefined, 'source_unverifiable')
    const assertRetryCurrent = vi.fn(async () => { throw refusal })
    let withheld = false
    mocks.processChannelMessage.mockImplementation(async ({ hooks }) => {
      hooks.bindDeliveryAuthority({ assertCurrent: async () => {}, assertRecipientCurrent: async () => {}, assertRetryCurrent })
      await hooks.onProcessingStart()
      await expect(hooks.sendResponse('Fictional protected result')).rejects.toBe(refusal)
      withheld = true
    })
    const { app } = setup()
    await request(app).post('/internal/feishu/inbound').set('X-Connector-Secret', 'shared-secret')
      .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage() }).expect(202)
    await vi.waitFor(() => expect(withheld).toBe(true))
    expect(assertRetryCurrent).toHaveBeenCalledOnce()
    expect(providerRequest).toHaveBeenCalledTimes(3)
  })

  it('keeps the actual fallback receipt when source permission changes before progress cleanup', async () => {
    const { factory, request: providerRequest } = sdkTransport()
    const assertCurrent = vi.fn(async () => {})
    const assertRecipientCurrent = vi.fn(async () => {})
    providerRequest
      .mockResolvedValueOnce({ code: 230001 }) // CardKit unavailable for this turn.
      .mockResolvedValueOnce({ code: 0, data: { message_id: 'om_status' } })
      .mockResolvedValueOnce({ code: 230001 }) // The terminal status edit is rejected.
      .mockImplementationOnce(async () => {
        assertCurrent.mockRejectedValue(new DeliveryAudienceUnverifiedError(undefined, 'source_unverifiable'))
        return { code: 0, data: { message_id: 'om_final' } }
      })
    const { createFeishuApi } = await vi.importActual<typeof import('../../feishu/client.js')>('../../feishu/client.js')
    mocks.createFeishuApi.mockImplementation((credentials, _, dispatch) => dispatch
      ? createFeishuApi(credentials, factory, dispatch) : mocks.api)
    let delivery: unknown
    mocks.processChannelMessage.mockImplementation(async ({ hooks }) => {
      hooks.bindDeliveryAuthority({ assertCurrent, assertRecipientCurrent, assertRetryCurrent: assertCurrent })
      await hooks.onProcessingStart()
      delivery = await hooks.sendResponse('Complete reply')
      await hooks.onCleanup()
    })
    const { app } = setup()

    await request(app).post('/internal/feishu/inbound').set('X-Connector-Secret', 'shared-secret')
      .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage() }).expect(202)

    await vi.waitFor(() => expect(delivery).toEqual({ channelMessageId: 'om_final' }))
    const cleanup = providerRequest.mock.calls.at(-1)?.[0]
    expect(cleanup?.url).toMatch(/\/open-apis\/im\/v1\/messages\/om_status$/)
    expect(JSON.stringify(cleanup?.data)).toContain('Response sent below.')
    expect(assertRecipientCurrent).toHaveBeenCalledOnce()
  })

  it('[COMP:goals/acknowledgement] sends localized goal acceptance separately from the answer in the original topic', async () => {
    const { factory, request: providerRequest } = sdkTransport()
    const { createFeishuApi } = await vi.importActual<typeof import('../../feishu/client.js')>('../../feishu/client.js')
    mocks.createFeishuApi.mockImplementation((credentials, _, dispatch) => dispatch
      ? createFeishuApi(credentials, factory, dispatch) : mocks.api)
    let delivery: unknown
    mocks.processChannelMessage.mockImplementation(async ({ hooks }) => {
      hooks.bindDeliveryAuthority({ assertCurrent: async () => {}, assertRecipientCurrent: async () => {} })
      await hooks.onGoalAccepted(GOAL_ACCEPTED_CHANNEL_MESSAGE, 'goal-1')
      delivery = await hooks.sendResponse('Final answer')
    })
    const { app } = setup()
    const message = normalizedMessage({ messageId: 'om_current', threadId: 'omt_topic', rootId: 'om_root' })
    await request(app).post('/internal/feishu/inbound').set('X-Connector-Secret', 'shared-secret')
      .send({ channelId: CHANNEL_ROW_ID, message }).expect(202)

    await vi.waitFor(() => expect(delivery).toEqual({ channelMessageId: 'om_reply' }))
    const calls = providerRequest.mock.calls.map(([call]) => call)
    expect(calls).toHaveLength(2)
    for (const call of calls) {
      expect(call.url).toMatch(/\/open-apis\/im\/v1\/messages\/om_current\/reply$/)
      expect(call.data).toMatchObject({ msg_type: 'post', reply_in_thread: true })
    }
    const [receipt, answer] = calls.map(call => JSON.parse((call.data as { content: string }).content))
    expect(receipt.en_us.content[0][0].text).toBe(GOAL_ACCEPTED_CHANNEL_MESSAGE)
    expect(receipt.zh_cn.content[0][0].text).toBe('已接受目标，Autopilot 已开始执行。')
    expect(answer.zh_cn.content[0][0].text).toBe('Final answer')
  })

  it('edits tool progress and the final answer in the same topic when CardKit permission is denied', async () => {
    const { factory, request: providerRequest } = sdkTransport()
    providerRequest.mockResolvedValueOnce({ code: 99991672 })
    const { createFeishuApi } = await vi.importActual<typeof import('../../feishu/client.js')>('../../feishu/client.js')
    mocks.createFeishuApi.mockImplementation((credentials, _, dispatch) => dispatch
      ? createFeishuApi(credentials, factory, dispatch) : mocks.api)
    const assertCurrent = vi.fn(async () => {})
    let delivery: unknown
    mocks.processChannelMessage.mockImplementation(async ({ hooks }) => {
      hooks.bindDeliveryAuthority({ assertCurrent, assertRecipientCurrent: assertCurrent })
      await hooks.onProcessingStart()
      const now = Date.now()
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
      try {
        await hooks.onStatus('Researching...')
        await hooks.onToolStart('tool-1', 'webSearch')
        await hooks.onToolInput('tool-1', 'webSearch', { query: 'weather' })
        clock.mockReturnValue(now + 1500)
        await hooks.onToolResult([{ type: 'tool_result', toolUseId: 'tool-1' }])
      } finally {
        clock.mockRestore()
      }
      delivery = await hooks.sendResponse('**Final answer**')
      await hooks.onCleanup()
    })
    const { app } = setup({ config: { ackReaction: '👀', replyInThread: true } })
    const message = normalizedMessage({ messageId: 'om_current', threadId: 'omt_topic', rootId: 'om_root' })

    await request(app).post('/internal/feishu/inbound').set('X-Connector-Secret', 'shared-secret')
      .send({ channelId: CHANNEL_ROW_ID, message }).expect(202)

    await vi.waitFor(() => expect(delivery).toEqual({ channelMessageId: 'om_reply' }))
    expect(mocks.processChannelMessage).toHaveBeenCalledOnce()
    expect(mocks.api.addReaction).toHaveBeenCalledExactlyOnceWith('om_current', 'EYES')
    const requests = providerRequest.mock.calls.map(([call]) => call)
    expect(requests.map(call => new URL(call.url).pathname)).toEqual([
      '/open-apis/cardkit/v1/cards',
      '/open-apis/im/v1/messages/om_current/reply',
      '/open-apis/im/v1/messages/om_reply',
      '/open-apis/im/v1/messages/om_reply',
      '/open-apis/im/v1/messages/om_reply',
      '/open-apis/im/v1/messages/om_reply',
    ])
    expect(requests[1].data).toMatchObject({ msg_type: 'post', reply_in_thread: true })
    const posts = requests.slice(1).map(call => JSON.parse((call.data as { content: string }).content))
    expect(posts.map(post => post.zh_cn.content[0][0].text)).toEqual([
      '正在思考…', '正在研究…', '⏳ 搜索网页', '✓ 搜索网页 · weather', '**Final answer**',
    ])
    expect(posts[0].en_us.content[0][0].text).toBe('Thinking...')
    expect(posts.at(-1)).not.toHaveProperty('en_us')
    expect(requests.slice(1).map(call => JSON.stringify(call.data))).toEqual([
      expect.stringContaining('Thinking...'),
      expect.stringContaining('Researching'),
      expect.stringContaining('⏳ Searching the web'),
      expect.stringContaining('✓ Searching'),
      expect.stringContaining('**Final answer**'),
    ])
    expect(assertCurrent).toHaveBeenCalledTimes(requests.length)
  })

  it.each(['in place', 'separate reply', 'cleanup rejected'])(
    'reserves two post edits after a long tool timeline (%s)',
    async (outcome) => {
      mocks.api.send.mockResolvedValueOnce({ messageId: 'om_status' }).mockResolvedValue({ messageId: 'om_answer' })
      mocks.api.editPost.mockImplementation(async (_id, text) => {
        if (text === 'Answer' && outcome !== 'in place') throw new Error('answer edit failed')
        if (text === copy.sent && outcome === 'cleanup rejected') throw new Error('cleanup failed')
      })
      let receipt: unknown
      mocks.processChannelMessage.mockImplementation(async ({ hooks }) => {
        await hooks.onProcessingStart()
        for (let i = 1; i <= 17; i++) await hooks.onStatus(`Phase ${i}`)
        await hooks.onToolStart('first', 'webSearch')
        for (let i = 18; i <= 25; i++) await hooks.onStatus(`Phase ${i}`)
        const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1500)
        try {
          await hooks.onToolResult([{ type: 'tool_result', toolUseId: 'first' }])
        } finally {
          clock.mockRestore()
        }
        const result = await hooks.sendResponse('Answer')
        await hooks.onCleanup()
        receipt = result
      })
      const { app } = setup()
      await request(app).post('/internal/feishu/inbound').set('X-Connector-Secret', 'shared-secret')
        .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage() }).expect(202)

      const inPlace = outcome === 'in place'
      await vi.waitFor(() => expect(receipt).toEqual({ channelMessageId: inPlace ? 'om_status' : 'om_answer' }))
      expect(mocks.api.editPost.mock.calls.slice(17)).toEqual([
        ['om_status', expect.objectContaining({ en_us: '⏳ Searching the web', zh_cn: '⏳ 搜索网页' })],
        ['om_status', 'Answer'],
        ...(inPlace ? [] : [['om_status', copy.sent]]),
      ])
      expect(mocks.api.send).toHaveBeenCalledTimes(inPlace ? 1 : 2)
      expect(mocks.api.recallMessage).not.toHaveBeenCalled()
    },
  )

  it('starts a fresh edit count when a confirmation closes the first post', async () => {
    mocks.api.send
      .mockResolvedValueOnce({ messageId: 'om_before' })
      .mockResolvedValueOnce({ messageId: 'om_confirmation' })
      .mockResolvedValueOnce({ messageId: 'om_after' })
    let receipt: unknown
    mocks.processChannelMessage.mockImplementation(async ({ hooks }) => {
      await hooks.onProcessingStart()
      for (let i = 0; i < 18; i++) await hooks.onStatus(`Phase ${i}`)
      await hooks.onConfirmationRequired({
        toolCallId: 'post-tool', toolName: 'tool', serverName: 'server', input: {}, classification: null, description: '',
      })
      await hooks.onStatus('Resuming')
      await hooks.onStatus('Working')
      receipt = await hooks.sendResponse('Done')
    })
    const { app } = setup()
    await request(app).post('/internal/feishu/inbound').set('X-Connector-Secret', 'shared-secret')
      .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage() }).expect(202)

    await vi.waitFor(() => expect(receipt).toEqual({ channelMessageId: 'om_after' }))
    expect(mocks.api.editPost.mock.calls.slice(18)).toEqual([
      ['om_before', copy.waiting],
      ['om_after', 'Working'],
      ['om_after', 'Done'],
    ])
  })

  it('sends the answer once without retrying an exhausted post', async () => {
    mocks.api.send.mockResolvedValueOnce({ messageId: 'om_status' }).mockResolvedValue({ messageId: 'om_answer' })
    mocks.api.editPost.mockRejectedValueOnce(new FeishuApiError(
      { response: { data: { code: 230072 } } }, 'edit_post', '/open-apis/im/v1/messages/:message_id',
    ))
    let receipt: unknown
    mocks.processChannelMessage.mockImplementation(async ({ hooks }) => {
      await hooks.onProcessingStart()
      const result = await hooks.sendResponse('Answer')
      await hooks.onCleanup()
      receipt = result
    })
    const { app } = setup()
    await request(app).post('/internal/feishu/inbound').set('X-Connector-Secret', 'shared-secret')
      .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage() }).expect(202)

    await vi.waitFor(() => expect(receipt).toEqual({ channelMessageId: 'om_answer' }))
    expect(mocks.api.editPost).toHaveBeenCalledExactlyOnceWith('om_status', 'Answer')
    expect(mocks.api.send.mock.calls.map(call => call[1])).toEqual([{ post: richPost(copy.thinking) }, { markdown: 'Answer' }])
    expect(mocks.api.recallMessage).not.toHaveBeenCalled()
  })

  it('replaces task progress with access guidance and a check-before-repeat notice', async () => {
    let complete = false
    mocks.processChannelMessage.mockImplementation(async ({ hooks }) => {
      await hooks.onProcessingStart()
      await hooks.onToolStart('t1', 'saveTask')
      await hooks.onToolResult([{ type: 'tool_result', toolUseId: 't1', isError: false }])
      await hooks.sendError(new DeliveryAudienceUnverifiedError(undefined, 'source_held'))
      await hooks.onCleanup()
      complete = true
    })
    const { app } = setup()
    await request(app).post('/internal/feishu/inbound').set('X-Connector-Secret', 'shared-secret')
      .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage() }).expect(202)
    await vi.waitFor(() => expect(complete).toBe(true))
    expect(mocks.api.editPost).toHaveBeenLastCalledWith('om_status', expect.stringContaining('check whether it went through'))
    const shown = mocks.api.editPost.mock.calls.at(-1)![1] as string
    expect(shown).toContain('before asking again')
    expect(shown).not.toMatch(/Something went wrong|source_held|DeliveryAudienceUnverifiedError/)
    expect(mocks.processChannelMessage).toHaveBeenCalledTimes(1)
    expect(mocks.api.send).toHaveBeenCalledTimes(1)
    expect(mocks.api.recallMessage).not.toHaveBeenCalled()
  })

  it('falls back to a complete rich-text reply when terminal card update fails', async () => {
    const cards = {
      open: vi.fn(async () => ({ cardId: 'card_1', messageId: 'om_card' })),
      update: vi.fn(async () => {}), finish: vi.fn().mockRejectedValueOnce(new Error('unavailable')).mockResolvedValue(undefined),
    }
    mocks.api.streamingCards = cards
    let delivered: unknown
    mocks.processChannelMessage.mockImplementation(async ({ hooks }) => {
      await hooks.onProcessingStart()
      delivered = await hooks.sendResponse('**Complete answer**')
      await hooks.onCleanup()
    })
    const { app } = setup()
    await request(app).post('/internal/feishu/inbound').set('X-Connector-Secret', 'shared-secret')
      .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage() }).expect(202)
    await vi.waitFor(() => expect(delivered).toEqual({ channelMessageId: 'om_status' }))
    expect(mocks.api.send).toHaveBeenCalledExactlyOnceWith('oc_chat', { markdown: '**Complete answer**' }, expect.objectContaining({ replyTo: 'om_1' }))
    expect(cards.finish).toHaveBeenLastCalledWith('card_1', copy.sent, 3)
  })

  it('keeps long answers complete through chunked post fallback', async () => {
    const cards = {
      open: vi.fn(async () => ({ cardId: 'card_1', messageId: 'om_card' })),
      update: vi.fn(async () => {}), finish: vi.fn(async () => {}),
    }
    mocks.api.streamingCards = cards
    const answer = 'a'.repeat(8200)
    let complete = false
    mocks.processChannelMessage.mockImplementation(async ({ hooks }) => {
      await hooks.onProcessingStart()
      await hooks.sendResponse(answer)
      await hooks.onCleanup()
      complete = true
    })
    const { app } = setup()
    await request(app).post('/internal/feishu/inbound').set('X-Connector-Secret', 'shared-secret')
      .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage() }).expect(202)
    await vi.waitFor(() => expect(complete).toBe(true))
    expect(mocks.api.send.mock.calls.map((call) => call[1].markdown).join('')).toBe(answer)
    expect(cards.finish).toHaveBeenCalledExactlyOnceWith('card_1', copy.sent, 1)
    expect(mocks.api.send.mock.invocationCallOrder.at(-1)).toBeLessThan(cards.finish.mock.invocationCallOrder[0])
  })

  it.each(['attachment', 'action'])('delivers a standalone %s before finalizing progress', async (kind) => {
    const cards = {
      open: vi.fn(async () => ({ cardId: 'card_1', messageId: 'om_status' })),
      update: vi.fn(async () => {}), finish: vi.fn(async () => {}),
    }
    mocks.api.streamingCards = cards
    mocks.api.send.mockResolvedValue({ messageId: 'om_payload' })
    let delivery: unknown
    mocks.processChannelMessage.mockImplementation(async ({ hooks }) => {
      await hooks.onProcessingStart()
      delivery = kind === 'attachment'
        ? await hooks.sendResponse('', [{ data: new Uint8Array([1]), filename: 'note.txt' }])
        : await hooks.sendResponse('', undefined, undefined, [{ id: 'confirm', label: 'Confirm', data: 'confirmed' }])
      await hooks.onCleanup()
    })
    const { app } = setup()

    await request(app).post('/internal/feishu/inbound').set('X-Connector-Secret', 'shared-secret')
      .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage() }).expect(202)

    await vi.waitFor(() => expect(delivery).toEqual({ channelMessageId: 'om_payload' }))
    expect(mocks.api.send).toHaveBeenCalledOnce()
    expect(mocks.api.send.mock.calls[0][1]).toHaveProperty(kind === 'attachment' ? 'file' : 'card')
    expect(cards.finish).toHaveBeenCalledExactlyOnceWith('card_1', copy.sent, 1)
    expect(mocks.api.send.mock.invocationCallOrder[0]).toBeLessThan(cards.finish.mock.invocationCallOrder[0])
  })

  it('finalizes abandoned progress on cleanup with an explicit error', async () => {
    const cards = {
      open: vi.fn(async () => ({ cardId: 'card_1', messageId: 'om_card' })),
      update: vi.fn(async () => {}), finish: vi.fn(async () => {}),
    }
    mocks.api.streamingCards = cards
    mocks.processChannelMessage.mockImplementation(async ({ hooks }) => {
      await hooks.onProcessingStart()
      await hooks.onToolStart('t1', 'saveTask')
      await hooks.onCleanup()
    })
    const { app } = setup()
    await request(app).post('/internal/feishu/inbound').set('X-Connector-Secret', 'shared-secret')
      .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage() }).expect(202)
    await vi.waitFor(() => expect(cards.finish).toHaveBeenCalledWith('card_1', copy.failed, 1))
  })

  it('closes the streaming card while awaiting confirmation and starts a new card on resumption', async () => {
    const cards = {
      open: vi.fn().mockResolvedValueOnce({ cardId: 'card_1', messageId: 'om_card1' }).mockResolvedValueOnce({ cardId: 'card_2', messageId: 'om_card2' }),
      update: vi.fn(async () => {}), finish: vi.fn(async () => {}),
    }
    mocks.api.streamingCards = cards
    mocks.api.send.mockResolvedValueOnce({ messageId: 'om_permission' })
    mocks.api.recallMessage.mockImplementation(async id => {
      if (id === 'om_card1') throw new Error('recall unavailable')
    })
    let complete = false
    mocks.processChannelMessage.mockImplementation(async ({ hooks, interactionScope }) => {
      await hooks.onProcessingStart()
      const prompt = { toolCallId: 'card-tool', toolName: 'tool', serverName: 'server', input: {}, classification: null, description: '' }
      channelConfirmations.register(interactionScope, prompt, { resolve: vi.fn() } as never)
      await hooks.onConfirmationRequired(prompt)
      channelConfirmations.handle(interactionScope, { kind: 'text', text: 'allow' })
      await hooks.onToolStart('card-tool', 'saveTask')
      await hooks.sendResponse('Approved action completed')
      await hooks.onCleanup()
      complete = true
    })
    const { app } = setup()
    await request(app).post('/internal/feishu/inbound').set('X-Connector-Secret', 'shared-secret')
      .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage() }).expect(202)
    await vi.waitFor(() => expect(complete).toBe(true))
    expect(cards.open).toHaveBeenCalledTimes(2)
    await vi.waitFor(() => expect(cards.finish).toHaveBeenCalledTimes(3))
    expect(cards.finish.mock.calls).toEqual(expect.arrayContaining([
      ['card_1', copy.waiting, 1],
      ['card_1', copy.closed, 2],
      ['card_2', 'Approved action completed', 2],
    ]))
    expect(mocks.api.recallMessage.mock.calls.flat().sort()).toEqual(['om_card1', 'om_permission'])
    expect(mocks.api.send).toHaveBeenCalledTimes(1)
  })

  it('finalizes progress even when the pipeline unexpectedly throws outside its cleanup hook', async () => {
    const cards = {
      open: vi.fn(async () => ({ cardId: 'card_1', messageId: 'om_card' })),
      update: vi.fn(async () => {}), finish: vi.fn(async () => {}),
    }
    mocks.api.streamingCards = cards
    mocks.processChannelMessage.mockImplementation(async ({ hooks }) => {
      await hooks.onProcessingStart()
      await hooks.onToolStart('t1', 'saveTask')
      throw new Error('unexpected failure')
    })
    const { app } = setup()
    await request(app).post('/internal/feishu/inbound').set('X-Connector-Secret', 'shared-secret')
      .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage() }).expect(202)
    await vi.waitFor(() => expect(cards.finish).toHaveBeenCalledWith('card_1', copy.failed, 1))
  })

  it('records an added Feishu reaction as linked-account feedback', async () => {
    const linkedAccountStore = {
      findByProvider: vi.fn(async () => ({
        userId: 'linked-user-1',
        assistantId: ASSISTANT_ID,
      })),
    }
    const channelUserStore = {} as never
    const { app } = setup({
      route: { linkedAccountStore, channelUserStore } as never,
    })

    await request(app)
      .post('/internal/feishu/reaction')
      .set('X-Connector-Secret', 'shared-secret')
      .send({
        channelId: CHANNEL_ROW_ID,
        reaction: {
          messageId: 'om_assistant',
          operator: { openId: 'ou_reactor' },
          emojiType: 'THUMBSDOWN',
          action: 'added',
        },
      })
      .expect(202)

    await vi.waitFor(() => expect(mocks.dispatchReactionFeedback).toHaveBeenCalledOnce())
    const input = mocks.dispatchReactionFeedback.mock.calls[0][0]
    expect(input).toMatchObject({
      source: 'feishu',
      channelId: 'oc_chat',
      channelMessageId: 'om_assistant',
      rawEmoji: 'THUMBSDOWN',
    })
    await expect(input.resolveUserId(ASSISTANT_ID)).resolves.toBe('linked-user-1')
    expect(mocks.feishuAssistantAllowed).toHaveBeenCalledWith(ASSISTANT_ID, 'linked-user-1', 'join', 'linked')
  })

  it('rechecks an automatic email-discovery link when attributing reaction feedback', async () => {
    const linkedAccountStore = { findByProvider: vi.fn(async () => ({
      userId: 'previous-user', assistantId: ASSISTANT_ID, providerMetadata: { reason: 'email-discovery' },
    })) }
    mocks.api.getUserProfile.mockResolvedValueOnce({ email: 'current@company.example', displayName: 'Current Name' })
    mocks.resolveChannelUser.mockImplementationOnce(async (_store, _provider, _sender, _assistant, fetchProfile) => {
      expect(await fetchProfile()).toEqual({ email: 'current@company.example', displayName: 'Current Name' })
      return { user: { id: 'current-user' }, isIdentified: true }
    })
    const { app } = setup({ route: { linkedAccountStore, channelUserStore: {} as never } as never })
    await request(app).post('/internal/feishu/reaction').set('X-Connector-Secret', 'shared-secret')
      .send({ channelId: CHANNEL_ROW_ID, reaction: {
        messageId: 'om_assistant', operator: { openId: 'ou_reactor' }, emojiType: 'THUMBSDOWN', action: 'added',
      } }).expect(202)
    await vi.waitFor(() => expect(mocks.dispatchReactionFeedback).toHaveBeenCalledOnce())
    const input = mocks.dispatchReactionFeedback.mock.calls[0][0]
    await expect(input.resolveUserId(ASSISTANT_ID)).resolves.toBe('current-user')
    expect(mocks.channelLinkBindsHere).not.toHaveBeenCalled()
    expect(mocks.api.getUserProfile).toHaveBeenCalledExactlyOnceWith('ou_reactor')
  })

  it('protects the credential-bearing restore endpoint', async () => {
    const { app } = setup()
    await request(app).get('/internal/feishu/channels').expect(401)
    const response = await request(app)
      .get('/internal/feishu/channels')
      .set('X-Connector-Secret', 'shared-secret')
      .expect(200)
    expect(response.body).toEqual([{
      channelId: CHANNEL_ROW_ID,
      credentials: { app_id: 'cli_a', app_secret: 'secret', brand: 'feishu' },
    }])
  })

  it('acknowledges before a slow model turn completes', async () => {
    let release!: () => void
    mocks.processChannelMessage.mockImplementation(() => new Promise<void>((resolve) => { release = resolve }))
    const { app } = setup()
    const response = await request(app)
      .post('/internal/feishu/inbound')
      .set('X-Connector-Secret', 'shared-secret')
      .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage() })
      .expect(202)
    expect(response.body).toEqual({ accepted: true })
    await vi.waitFor(() => expect(mocks.processChannelMessage).toHaveBeenCalledOnce())
    release()
  })

  it('durably deduplicates before entering the shared channel pipeline', async () => {
    mocks.claimChannelEvent.mockResolvedValue(false)
    const { app } = setup()
    await request(app)
      .post('/internal/feishu/inbound')
      .set('X-Connector-Secret', 'shared-secret')
      .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage() })
      .expect(202)
    await vi.waitFor(() => expect(mocks.claimChannelEvent).toHaveBeenCalledWith(CHANNEL_ROW_ID, 'om_1'))
    expect(mocks.processChannelMessage).not.toHaveBeenCalled()
  })

  it('records the Feishu chat against the exact integration for workflow delivery', async () => {
    const { app, integrationStore } = setup()
    await request(app)
      .post('/internal/feishu/inbound')
      .set('X-Connector-Secret', 'shared-secret')
      .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage() })
      .expect(202)

    await vi.waitFor(() => expect(integrationStore.mergeConfigSystem).toHaveBeenCalledOnce())
    const mutate = integrationStore.mergeConfigSystem.mock.calls[0][1]
    expect(mutate({})).toMatchObject({
      seenChats: [expect.objectContaining({ chatId: 'oc_chat', chatType: 'p2p' })],
    })
  })

  it('passively ingests a non-addressed message from an admin-enabled group', async () => {
    const feishuWebhookIngestor = { ingest: vi.fn(async () => null) }
    mocks.getChannelForWebhook.mockResolvedValue({
      id: CHANNEL_ROW_ID,
      workspaceId: 'workspace-1',
      status: 'active',
      enabledCapabilities: ['chat', 'broadcast', 'ingest'],
    })
    const { app } = setup({
      config: {
        requireMention: true,
        ambientIngestChatIds: ['oc_chat'],
      },
      route: { feishuWebhookIngestor } as never,
    })
    await request(app)
      .post('/internal/feishu/inbound')
      .set('X-Connector-Secret', 'shared-secret')
      .send({
        channelId: CHANNEL_ROW_ID,
        message: normalizedMessage({ chatType: 'group', mentionedBot: false }),
      })
      .expect(202)

    await vi.waitFor(() => expect(feishuWebhookIngestor.ingest).toHaveBeenCalledOnce())
    expect(feishuWebhookIngestor.ingest).toHaveBeenCalledWith(expect.objectContaining({
      workspaceId: 'workspace-1',
      connectorInstanceId: 'archive-instance-1',
      appId: 'cli_a',
      chatId: 'oc_chat',
      senderId: 'ou_sender',
      senderName: 'Sender',
      text: 'hello',
    }))
    expect(mocks.processChannelMessage).not.toHaveBeenCalled()
  })

  it('does not let an ingest rule bypass the per-group ambient allowlist', async () => {
    const feishuWebhookIngestor = { ingest: vi.fn(async () => null) }
    mocks.getChannelForWebhook.mockResolvedValue({
      id: CHANNEL_ROW_ID,
      workspaceId: 'workspace-1',
      status: 'active',
      enabledCapabilities: ['chat', 'broadcast', 'ingest'],
    })
    const { app } = setup({
      config: { requireMention: true, ambientIngestChatIds: [] },
      route: { feishuWebhookIngestor } as never,
    })
    await request(app)
      .post('/internal/feishu/inbound')
      .set('X-Connector-Secret', 'shared-secret')
      .send({
        channelId: CHANNEL_ROW_ID,
        message: normalizedMessage({ chatType: 'group', mentionedBot: false }),
      })
      .expect(202)
    await vi.waitFor(() => expect(mocks.claimChannelEvent).toHaveBeenCalled())
    expect(feishuWebhookIngestor.ingest).not.toHaveBeenCalled()
  })

  it('lazily provisions a default-off source for a pre-feature Feishu integration', async () => {
    const feishuWebhookIngestor = { ingest: vi.fn(async () => null) }
    mocks.getChannelForWebhook.mockResolvedValue({
      id: CHANNEL_ROW_ID,
      workspaceId: 'workspace-1',
      status: 'active',
      enabledCapabilities: ['chat', 'broadcast', 'ingest'],
    })
    const { app } = setup({
      connectorInstanceId: null,
      config: { requireMention: true, ambientIngestChatIds: [] },
      route: { feishuWebhookIngestor } as never,
    })
    await request(app)
      .post('/internal/feishu/inbound')
      .set('X-Connector-Secret', 'shared-secret')
      .send({
        channelId: CHANNEL_ROW_ID,
        message: normalizedMessage({ chatType: 'group', mentionedBot: false }),
      })
      .expect(202)

    await vi.waitFor(() => expect(mocks.ensureFeishuConnectorInstance).toHaveBeenCalledWith({
      channelIntegrationId: 'integration-1',
      actingUserId: 'owner-1',
      expectedIdentityGeneration: 1,
    }))
    expect(feishuWebhookIngestor.ingest).not.toHaveBeenCalled()
  })

  it('keeps addressed group turns out of passive ingest to prevent duplication', async () => {
    const feishuWebhookIngestor = { ingest: vi.fn(async () => null) }
    mocks.getChannelForWebhook.mockResolvedValue({
      id: CHANNEL_ROW_ID,
      workspaceId: 'workspace-1',
      status: 'active',
      enabledCapabilities: ['chat', 'broadcast', 'ingest'],
    })
    const { app } = setup({
      config: {
        requireMention: true,
        ambientIngestChatIds: ['oc_chat'],
      },
      route: { feishuWebhookIngestor } as never,
    })
    await request(app)
      .post('/internal/feishu/inbound')
      .set('X-Connector-Secret', 'shared-secret')
      .send({
        channelId: CHANNEL_ROW_ID,
        message: normalizedMessage({ chatType: 'group', mentionedBot: true }),
      })
      .expect(202)
    await vi.waitFor(() => expect(mocks.processChannelMessage).toHaveBeenCalledOnce())
    expect(feishuWebhookIngestor.ingest).not.toHaveBeenCalled()
  })

  it('applies the live group mention gate in the API route', async () => {
    const { app } = setup({ config: { requireMention: true } })
    await request(app)
      .post('/internal/feishu/inbound')
      .set('X-Connector-Secret', 'shared-secret')
      .send({
        channelId: CHANNEL_ROW_ID,
        message: normalizedMessage({ chatType: 'group', mentionedBot: false }),
      })
      .expect(202)
    await vi.waitFor(() => expect(mocks.claimChannelEvent).toHaveBeenCalled())
    expect(mocks.processChannelMessage).not.toHaveBeenCalled()
  })

  it.each(['allowlist', 'blocklist'])('does not trigger workflows for a sender denied by %s, even without chat', async mode => {
    const dispatcher = { dispatch: vi.fn(async () => {}) }
    const { app } = setup({
      config: { userAccessMode: mode, allowedUserIds: ['someone-else'], blockedUserIds: ['ou_sender'] },
      route: { workflowEventDispatcher: dispatcher },
    })
    mocks.getChannelForWebhook.mockResolvedValue({ workspaceId: 'workspace-1', status: 'active', enabledCapabilities: ['ingest'] })
    await request(app).post('/internal/feishu/inbound')
      .set('X-Connector-Secret', 'shared-secret')
      .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage() }).expect(202)
    // The sender gate runs before the durable claim and the finally producers.
    await new Promise(resolve => setImmediate(resolve))
    expect(mocks.claimChannelEvent).not.toHaveBeenCalled()
    expect(dispatcher.dispatch).not.toHaveBeenCalled()
    expect(mocks.processChannelMessage).not.toHaveBeenCalled()
  })

  it('dispatches bot and non-mention traffic to Feishu workflow event subscribers', async () => {
    const workflowEventDispatcher = { dispatch: vi.fn(async () => []) }
    const { app } = setup({
      config: { requireMention: true },
      route: { workflowEventDispatcher } as never,
    })
    await request(app)
      .post('/internal/feishu/inbound')
      .set('X-Connector-Secret', 'shared-secret')
      .send({
        channelId: CHANNEL_ROW_ID,
        message: normalizedMessage({
          chatType: 'group',
          mentionedBot: false,
          senderId: 'ou_monitor_bot',
          senderType: 'bot',
          senderIsBot: true,
          content: 'service alert',
          threadId: 'omt_topic', replyToMessageId: 'om_parent',
          resources: [{ type: 'file', fileName: 'report.pdf', fileKey: 'secret-resource-key' }],
        }),
      })
      .expect(202)

    await vi.waitFor(() => expect(workflowEventDispatcher.dispatch).toHaveBeenCalledOnce())
    expect(workflowEventDispatcher.dispatch).toHaveBeenCalledWith(expect.objectContaining({
      workspaceId: 'workspace-1',
      source: {
        type: 'channel',
        channelIntegrationId: 'integration-1',
        channel: 'feishu',
      },
      text: 'service alert',
      actorId: 'ou_monitor_bot',
      channelId: 'oc_chat',
      isBot: true,
      payload: expect.objectContaining({
        thread_id: 'omt_topic', reply_to_message_id: 'om_parent',
        files: [{ name: 'report.pdf', mime_type: 'application/octet-stream', size_bytes: null }],
      }),
    }))
    expect(JSON.stringify(workflowEventDispatcher.dispatch.mock.calls)).not.toContain('secret-resource-key')
    expect(mocks.processChannelMessage).not.toHaveBeenCalled()
  })

  it('routes an addressed group turn with Feishu channel context', async () => {
    const { app } = setup({ config: { requireMention: true } })
    await request(app)
      .post('/internal/feishu/inbound')
      .set('X-Connector-Secret', 'shared-secret')
      .send({
        channelId: CHANNEL_ROW_ID,
        message: normalizedMessage({ chatType: 'group', mentionedBot: true, rootId: 'om_root' }),
      })
      .expect(202)
    await vi.waitFor(() => expect(mocks.processChannelMessage).toHaveBeenCalledOnce())
    expect(mocks.processChannelMessage).toHaveBeenCalledWith(expect.objectContaining({
      channelType: 'feishu',
      channelId: 'oc_chat',
      sessionChannelId: 'oc_chat:thread:om_root',
      connectorAuthority: 'assistant',
      incomingChannelMessageId: 'om_1',
      replyToMessageId: 'om_root',
      modelAlias: 'pro',
    }))
  })

  it.each([undefined, 'om_root'])('quotes a proactive topic once with parent %s and preserves the authored turn', async parent => {
    const { app } = setup()
    const content = 'Can you summarize this?'
    mocks.retainedMessage.mockResolvedValue(null)
    mocks.api.readBotPost.mockResolvedValue('Moonstone | Episode 8\n[Review](https://example.org/review)')
    await request(app).post('/internal/feishu/inbound').set('X-Connector-Secret', 'shared-secret')
      .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage({
        rootId: 'om_root', threadId: 'omt_topic', replyToMessageId: parent, content,
      }) }).expect(202)
    await vi.waitFor(() => expect(mocks.processChannelMessage).toHaveBeenCalledOnce())
    const turn = mocks.processChannelMessage.mock.calls[0][0]
    expect(turn).toMatchObject({ messageText: content, rawUserText: content, archiveIncoming: { text: content },
      replyToMessageId: 'om_root', sessionChannelId: 'oc_chat:thread:om_root' })
    expect(mocks.api.readBotPost).not.toHaveBeenCalled()
    expect(await turn.readProviderReplyContext('session')).toContain('> Moonstone | Episode 8\n> [Review]')
    expect(mocks.retainedMessage).toHaveBeenCalledExactlyOnceWith('session', 'om_root')
    expect(mocks.api.readBotPost).toHaveBeenCalledExactlyOnceWith({
      chatId: 'oc_chat', messageId: 'om_root', rootId: 'om_root', threadId: 'omt_topic', botOpenId: 'ou_bot',
    })
  })

  it('leaves retained parents under history policy and tolerates an inaccessible topic root', async () => {
    const { app } = setup()
    mocks.retainedMessage.mockResolvedValueOnce('held-row').mockResolvedValueOnce(null)
    mocks.api.readBotPost.mockRejectedValueOnce(new Error('unavailable'))
    await request(app).post('/internal/feishu/inbound').set('X-Connector-Secret', 'shared-secret')
      .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage({
        rootId: 'om_root', threadId: 'omt_topic', replyToMessageId: 'om_parent',
      }) }).expect(202)
    await vi.waitFor(() => expect(mocks.processChannelMessage).toHaveBeenCalledOnce())
    const turn = mocks.processChannelMessage.mock.calls[0][0]
    expect(turn.replyToMessageId).toBe('om_parent')
    expect(await turn.readProviderReplyContext('session')).toBeNull()
    expect(mocks.api.readBotPost).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ messageId: 'om_root' }))
  })

  it('caches a topic image on the session the turn runs in', async () => {
    const { app } = setup({ config: { requireMention: true }, route: { fileStore: {} as never } })
    await request(app)
      .post('/internal/feishu/inbound')
      .set('X-Connector-Secret', 'shared-secret')
      .send({
        channelId: CHANNEL_ROW_ID,
        message: normalizedMessage({
          chatType: 'group', mentionedBot: true, rootId: 'om_root',
          content: '', rawContentType: 'image',
          resources: [{ type: 'image', fileKey: 'img_1', fileName: 'photo.png' }],
        }),
      })
      .expect(202)
    await vi.waitFor(() => expect(mocks.processChannelMessage).toHaveBeenCalledOnce())
    const turn = mocks.processChannelMessage.mock.calls[0][0] as { sessionChannelId: string }
    expect(mocks.cacheInboundImageTag).toHaveBeenCalledWith(expect.objectContaining({
      channelType: 'feishu',
      channelId: 'oc_chat', sessionChannelId: turn.sessionChannelId,
    }))
    expect(turn.sessionChannelId).toBe('oc_chat:thread:om_root')
  })

  it('can disable assistant connector authority explicitly in channel config', async () => {
    const { app } = setup({
      config: { requireMention: true, allowAssistantConnectorTools: false },
    })
    await request(app)
      .post('/internal/feishu/inbound')
      .set('X-Connector-Secret', 'shared-secret')
      .send({
        channelId: CHANNEL_ROW_ID,
        message: normalizedMessage({ chatType: 'group', mentionedBot: true }),
      })
      .expect(202)

    await vi.waitFor(() => expect(mocks.processChannelMessage).toHaveBeenCalledOnce())
    expect(mocks.processChannelMessage).toHaveBeenCalledWith(expect.objectContaining({
      connectorAuthority: 'disabled',
    }))
  })

  it('edits the rich-text status into the first answer without recalling it', async () => {
    const firstFinal = [
      '**coordinationOverview**',
      '',
      '1. Review the current state',
      '2. Call `whoAmI`',
    ].join('\n')
    const secondFinal = '[Open the runbook](https://example.com/runbook)'
    let firstDelivery: unknown
    mocks.processChannelMessage.mockImplementation(async (params: {
      hooks: {
        onProcessingStart(): Promise<void>
        sendResponse(text: string): Promise<unknown>
        sendError(error: Error): Promise<void>
      }
    }) => {
      await params.hooks.onProcessingStart()
      firstDelivery = await params.hooks.sendResponse(firstFinal)
      await params.hooks.sendResponse(secondFinal)
      await params.hooks.onProcessingStart()
      await params.hooks.sendError(new Error('provider failed'))
    })
    mocks.api.send
      .mockResolvedValueOnce({ messageId: 'om_status_one' })
      .mockResolvedValueOnce({ messageId: 'om_final_two' })
      .mockResolvedValueOnce({ messageId: 'om_status_two' })
    const { app } = setup({
      config: { requireMention: true, replyInThread: true },
    })

    await request(app)
      .post('/internal/feishu/inbound')
      .set('X-Connector-Secret', 'shared-secret')
      .send({
        channelId: CHANNEL_ROW_ID,
        message: normalizedMessage({
          messageId: 'om_current',
          threadId: 'omt_topic',
          rootId: 'om_root',
          replyToMessageId: 'om_parent',
          chatType: 'group',
          mentionedBot: true,
        }),
      })
      .expect(202)

    await vi.waitFor(() => expect(mocks.api.send).toHaveBeenCalledTimes(3))
    expect(firstDelivery).toEqual({ channelMessageId: 'om_status_one' })
    expect(mocks.api.editMessage).not.toHaveBeenCalled()
    expect(mocks.api.recallMessage).not.toHaveBeenCalled()
    expect(mocks.api.editPost).toHaveBeenNthCalledWith(1, 'om_status_one', firstFinal)
    expect(mocks.api.editPost).toHaveBeenNthCalledWith(2, 'om_status_two', copy.error)
    for (const call of mocks.api.send.mock.calls) {
      expect(call[2]).toEqual({
        replyTo: 'om_current',
        replyInThread: true,
        resolveMentionsInText: true,
      })
    }
    expect(mocks.api.send.mock.calls.map((call) => call[1])).toEqual([
      { post: richPost(copy.thinking) },
      { markdown: secondFinal },
      { post: richPost(copy.thinking) },
    ])
    expect(JSON.stringify(mocks.api.send.mock.calls)).not.toContain('omt_topic')
    expect(JSON.stringify(mocks.api.send.mock.calls)).not.toContain('om_root')
    expect(JSON.stringify(mocks.api.send.mock.calls)).not.toContain('om_parent')
  })

  it('sends a rich reply if editing the status fails, without recalling it', async () => {
    const providerError = new Error('rich post edit rejected')
    let delivery: unknown
    mocks.processChannelMessage.mockImplementation(async (params: {
      hooks: {
        onProcessingStart(): Promise<void>
        sendResponse(text: string): Promise<unknown>
      }
    }) => {
      await params.hooks.onProcessingStart()
      delivery = await params.hooks.sendResponse('**Formatted answer**')
    })
    mocks.api.send
      .mockResolvedValueOnce({ messageId: 'om_status' })
      .mockResolvedValueOnce({ messageId: 'om_final' })
    mocks.api.editPost.mockRejectedValueOnce(providerError)
    const { app } = setup({ config: { replyInThread: true } })

    await request(app)
      .post('/internal/feishu/inbound')
      .set('X-Connector-Secret', 'shared-secret')
      .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage({ messageId: 'om_current' }) })
      .expect(202)

    await vi.waitFor(() => expect(mocks.api.send).toHaveBeenCalledTimes(2))
    expect(delivery).toEqual({ channelMessageId: 'om_final' })
    expect(mocks.api.editPost).toHaveBeenNthCalledWith(2, 'om_status', copy.sent)
    expect(mocks.api.send).toHaveBeenNthCalledWith(
      2,
      'oc_chat',
      { markdown: '**Formatted answer**' },
      {
        replyTo: 'om_current',
        replyInThread: true,
        resolveMentionsInText: true,
      },
    )
    expect(mocks.api.recallMessage).not.toHaveBeenCalled()
  })

  it('stops editing a fallback post after a scope denial and surfaces a failed final send', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const editFailure = new FeishuApiError(
      { response: { data: { code: 99991672, msg: 'Private progress text' } } }, 'edit_post', '/open-apis/im/v1/messages/:message_id',
    )
    const sendFailure = new Error('final send rejected')
    mocks.api.send.mockResolvedValueOnce({ messageId: 'om_status' }).mockRejectedValueOnce(sendFailure)
    mocks.api.editPost.mockRejectedValueOnce(editFailure)
    let terminalError: unknown
    mocks.processChannelMessage.mockImplementation(async ({ hooks }) => {
      await hooks.onProcessingStart()
      await hooks.onStatus('Researching')
      await hooks.onStatus('Still working')
      try {
        await hooks.sendResponse('**Final answer**')
      } catch (error) {
        terminalError = error
      }
      await hooks.onCleanup()
    })
    const { app } = setup()

    try {
      await request(app).post('/internal/feishu/inbound').set('X-Connector-Secret', 'shared-secret')
        .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage() }).expect(202)

      await vi.waitFor(() => expect(terminalError).toBe(sendFailure))
      expect(mocks.api.editPost).toHaveBeenCalledExactlyOnceWith('om_status', expect.objectContaining({ zh_cn: '正在研究…' }))
      expect(warning).toHaveBeenCalledExactlyOnceWith('[feishu] progress post edit failed (code=99991672)')
    } finally {
      warning.mockRestore()
    }
  })

  it('keeps the edited answer and sends confirmation actions in a follow-up card', async () => {
    let delivery: unknown
    mocks.processChannelMessage.mockImplementation(async (params: {
      hooks: {
        onProcessingStart(): Promise<void>
        sendResponse(text: string, documents?: unknown, question?: unknown, actions?: unknown): Promise<unknown>
      }
    }) => {
      await params.hooks.onProcessingStart()
      delivery = await params.hooks.sendResponse('**Ready**', undefined, undefined, [
        { id: 'allow', label: 'Allow', data: 'mcp_confirm:example:allow' },
      ])
    })
    mocks.api.send
      .mockResolvedValueOnce({ messageId: 'om_status' })
      .mockResolvedValueOnce({ messageId: 'om_actions' })
    const { app } = setup()

    await request(app)
      .post('/internal/feishu/inbound')
      .set('X-Connector-Secret', 'shared-secret')
      .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage() })
      .expect(202)

    await vi.waitFor(() => expect(mocks.api.send).toHaveBeenCalledTimes(2))
    expect(delivery).toEqual({ channelMessageId: 'om_status' })
    expect(mocks.api.editPost).toHaveBeenCalledWith('om_status', '**Ready**')
    expect(mocks.api.send.mock.calls[1][1].card.elements)
      .toContainEqual(expect.objectContaining({ tag: 'action' }))
    expect(mocks.api.recallMessage).not.toHaveBeenCalled()
  })

  it('adds the configured acknowledgment reaction before processing', async () => {
    const { app } = setup({ config: { ackReaction: '👀' } })
    await request(app)
      .post('/internal/feishu/inbound')
      .set('X-Connector-Secret', 'shared-secret')
      .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage() })
      .expect(202)

    await vi.waitFor(() => expect(mocks.processChannelMessage).toHaveBeenCalledOnce())
    expect(mocks.api.addReaction).toHaveBeenCalledWith('om_1', 'EYES')
  })

  it.each(['hidden', 'unavailable', 'unbound', 'revoked while queued'])(
    'withholds a %s route without a reply, guest fallback or session', async failure => {
      const link = { id: 'link-private', userId: 'linked-user-1', assistantId: null,
        linkedAt: new Date(0), linkedAtGeneration: '1', providerMetadata: { reason: 'link-code' } }
      const linkedAccountStore = { findByProvider: vi.fn().mockResolvedValue(link) }
      const { app } = setup({ config: { ackReaction: '👀' }, route: { linkedAccountStore } as never })
      if (failure === 'unbound') mocks.channelLinkBindsHere.mockResolvedValueOnce(false)
      if (failure === 'hidden') mocks.feishuAssistantAllowed.mockResolvedValueOnce(false)
      if (failure === 'unavailable') mocks.feishuAssistantAllowed.mockRejectedValueOnce(new Error('lookup failed'))
      if (failure === 'revoked while queued') mocks.feishuAssistantAllowed.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
      await request(app).post('/internal/feishu/inbound').set('X-Connector-Secret', 'shared-secret')
        .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage() }).expect(202)
      await vi.waitFor(() => expect(failure === 'unbound' ? mocks.channelLinkBindsHere : mocks.feishuAssistantAllowed)
        .toHaveBeenCalledTimes(failure === 'revoked while queued' ? 2 : 1))
      expect(mocks.resolveChannelUser).not.toHaveBeenCalled()
      expect(mocks.processChannelMessage).not.toHaveBeenCalled()
      expect(mocks.api.send).not.toHaveBeenCalled()
      if (failure !== 'revoked while queued') expect(mocks.api.addReaction).not.toHaveBeenCalled()
    },
  )

  it('does not dispatch a code when the link lookup is unavailable', async () => {
    const dispatch = vi.fn()
    const lookup = vi.fn().mockRejectedValue(new Error('unavailable'))
    const { app } = setup({ route: {
      linkCodeStore: { findValidCode: lookup }, linkedAccountStore: {}, workflowEventDispatcher: { dispatch },
    } as never })
    await request(app).post('/internal/feishu/inbound').set('X-Connector-Secret', 'shared-secret')
      .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage({ content: 'ABC123' }) }).expect(202)
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledOnce())
    expect(dispatch).not.toHaveBeenCalled()
    expect(mocks.resolveRoutingForSurface).not.toHaveBeenCalled()
    expect(mocks.processChannelMessage).not.toHaveBeenCalled()
  })

  it('claims a code, merges the shadow and uses the linked member on the next message', async () => {
    const linkAssistantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const linkCodeStore = {
      findValidCode: vi.fn(async () => ({ id: 'code-1' })),
      claim: vi.fn(async () => ({
        id: 'code-1',
        userId: 'linked-user-1',
        assistantId: linkAssistantId,
      })),
    }
    const linkedAccountStore = {
      upsert: vi.fn().mockResolvedValue({}),
      findByProvider: vi.fn(),
    }
    const { app } = setup({
      route: { linkCodeStore, linkedAccountStore, channelUserStore: { cache: vi.fn() } } as never,
    })

    await request(app)
      .post('/internal/feishu/inbound')
      .set('X-Connector-Secret', 'shared-secret')
      .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage({ content: 'ABC123' }) })
      .expect(202)

    await vi.waitFor(() => expect(mocks.api.send).toHaveBeenCalledOnce())
    expect(JSON.stringify(mocks.api.send.mock.calls)).toContain('Connected to your Use Brian account.')
    expect(JSON.stringify(mocks.api.send.mock.calls)).not.toContain(linkAssistantId)
    expect(mocks.resolveRoutingForSurface).not.toHaveBeenCalled()
    expect(linkedAccountStore.upsert).toHaveBeenCalledOnce()
    expect(linkedAccountStore.upsert).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'linked-user-1',
      assistantId: linkAssistantId,
      provider: 'feishu',
      providerId: 'ou_sender',
      providerMetadata: expect.objectContaining({ brand: 'feishu', channelId: 'oc_chat', integrationId: 'integration-1', chatType: 'p2p' }),
    }))
    expect(mocks.mergeShadowUser).toHaveBeenCalledWith(
      'linked-user-1',
      'ou_sender',
      'feishu',
      expect.objectContaining({ reason: 'link-code' }),
    )
    expect(mocks.processChannelMessage).not.toHaveBeenCalled()

    linkedAccountStore.findByProvider.mockResolvedValue({
      ...linkedAccountStore.upsert.mock.calls[0][0],
      id: 'link-1', linkedAt: new Date(), linkedAtGeneration: '1738368000.000001',
    })
    await request(app)
      .post('/internal/feishu/inbound')
      .set('X-Connector-Secret', 'shared-secret')
      .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage({ messageId: 'om_next', content: 'Hello Brian' }) })
      .expect(202)
    await vi.waitFor(() => expect(mocks.processChannelMessage).toHaveBeenCalledOnce())
    expect(mocks.processChannelMessage).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'linked-user-1',
      assistant: expect.objectContaining({ id: ASSISTANT_ID }),
      dmPrincipal: expect.objectContaining({ linkedAssistantId: linkAssistantId }),
    }))
    expect(mocks.api.getUserProfile).not.toHaveBeenCalled()
  })

  it.each(['p2p', 'group'])('renews the original claimed link and bounds personal context in %s', async chatType => {
    const original = { id: 'link-1', userId: 'linked-user-1', assistantId: ASSISTANT_ID,
      linkedAt: new Date('2025-02-01T00:00:00Z'), linkedAtGeneration: '1738368000.000001', providerMetadata: { reason: 'link-code' } }
    const linkedAccountStore = {
      findByProvider: vi.fn<() => Promise<typeof original | null>>()
        .mockResolvedValue(original),
    }
    const channelUserStore = { cache: vi.fn() }
    const { app } = setup({
      route: { linkedAccountStore, channelUserStore } as never,
    })

    await request(app)
      .post('/internal/feishu/inbound')
      .set('X-Connector-Secret', 'shared-secret')
      .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage({ chatType, mentionedBot: true }) })
      .expect(202)

    await vi.waitFor(() => expect(mocks.processChannelMessage).toHaveBeenCalledOnce())
    expect(mocks.channelLinkBindsHere).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'linked-user-1' }),
      ASSISTANT_ID,
      'owner-1',
      'workspace-1',
    )
    expect(mocks.feishuAssistantAllowed).toHaveBeenCalledWith(ASSISTANT_ID, 'linked-user-1', 'join', 'linked')
    expect(mocks.resolveChannelUser).not.toHaveBeenCalled()
    expect(mocks.processChannelMessage).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'linked-user-1',
      isIdentified: true,
      senderLinkedIdentity: chatType === 'p2p',
      ...(chatType === 'p2p' ? { dmPrincipal: expect.objectContaining({ linkedAtGeneration: original.linkedAtGeneration,
        linkedAssistantId: original.assistantId, accountLinkId: original.id, providerUserId: 'ou_sender' }) } : {}),
      actorDisplayName: 'Sender',
    }))
    const { credentialCurrent, dmPrincipal } = mocks.processChannelMessage.mock.calls[0][0]
    if (chatType === 'group') expect(dmPrincipal).toBeUndefined()
    expect(await credentialCurrent()).toBe(true)
    mocks.feishuAssistantAllowed.mockResolvedValueOnce(false)
    expect(await credentialCurrent()).toBe(false)
    for (const changed of [null, { ...original, id: 'new-link' }, { ...original, linkedAtGeneration: '1738368000.000002' }, { ...original, userId: 'another-user' },
      { ...original, assistantId: 'another-assistant' }, { ...original, linkedAt: new Date('2025-02-02T00:00:00Z') },
      { ...original, providerMetadata: { reason: 'email-discovery' } }]) {
      linkedAccountStore.findByProvider.mockResolvedValueOnce(changed)
      expect(await credentialCurrent()).toBe(false)
    }
    expect(mocks.api.getUserProfile).not.toHaveBeenCalled()
  })

  it.each(['current@company.example', null])('rechecks an automatic email-discovery link against the current email %s', async email => {
    const linkedAccountStore = { findByProvider: vi.fn(async () => ({
      userId: 'previous-user', assistantId: ASSISTANT_ID, providerMetadata: { reason: 'email-discovery' },
    })) }
    mocks.api.getUserProfile.mockResolvedValueOnce({ email, displayName: 'Current Name' })
    mocks.resolveChannelUser.mockImplementationOnce(async (_store, _provider, _sender, _assistant, fetchProfile) => {
      expect(await fetchProfile()).toEqual({ email, displayName: 'Current Name' })
      return { user: { id: email ? 'current-user' : 'anonymous-shadow' }, isIdentified: email !== null }
    })
    const { app } = setup({ route: { linkedAccountStore, channelUserStore: {} as never } as never })
    await request(app).post('/internal/feishu/inbound').set('X-Connector-Secret', 'shared-secret')
      .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage() }).expect(202)
    await vi.waitFor(() => expect(mocks.processChannelMessage).toHaveBeenCalledOnce())
    expect(mocks.channelLinkBindsHere).not.toHaveBeenCalled()
    expect(mocks.api.getUserProfile).toHaveBeenCalledExactlyOnceWith('ou_sender')
    expect(mocks.processChannelMessage).toHaveBeenCalledWith(expect.objectContaining({
      userId: email ? 'current-user' : 'anonymous-shadow', isIdentified: email !== null, actorDisplayName: 'Current Name',
      senderLinkedIdentity: false, credentialCurrent: expect.any(Function),
    }))
  })

  it.each([
    ['anonymous-shadow', false, 'other-addresser', false],
    ['current-user', true, 'other-addresser', false],
    ['current-admin', true, 'other-addresser', true],
    ['anonymous-shadow', false, 'ou_sender', true],
  ] as const)('uses resolved actor %s for room approval (identified=%s, addresser=%s)', async (actorId, identified, addresser, allowed) => {
    vi.mocked(resolveRoomBinding).mockResolvedValue({ workspaceId: 'workspace-1', channelIntegrationId: 'integration-1' })
    const linkedAccountStore = { findByProvider: vi.fn(async () => ({ userId: 'stale-admin', assistantId: ASSISTANT_ID, providerMetadata: { reason: 'email-discovery' } })) }
    mocks.resolveChannelUser.mockResolvedValueOnce({ user: { id: actorId }, isIdentified: identified })
    const { app } = setup({ config: { requireMention: false }, route: { linkedAccountStore, channelUserStore: {} as never } as never })
    const scope = roomInteractionScope({ channelType: 'feishu', integrationId: CHANNEL_ROW_ID, conversationId: 'oc_chat', senderId: addresser, sessionId: 'oc_chat:thread:om_1' })
    const resolve = vi.fn()
    const disposeTurn = channelConfirmations.registerTurn(scope, new AbortController(), { addresserId: addresser, onAbort: () => {} })
    const disposeConfirmation = channelConfirmations.register(scope,
      { toolCallId: 'feishu-room-approval', toolName: 'sendEmail', input: {}, allowPersistentApproval: false } as never, { resolve } as never)
    try {
      await request(app).post('/internal/feishu/inbound').set('X-Connector-Secret', 'shared-secret')
        .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage({ chatType: 'group', content: 'approve' }) }).expect(202)
      await vi.waitFor(() => expect(mocks.resolveChannelUser).toHaveBeenCalled())
      await new Promise(r => setImmediate(r))
      if (allowed) expect(resolve).toHaveBeenCalledExactlyOnceWith('feishu-room-approval', 'allow', undefined)
      else {
        expect(resolve).not.toHaveBeenCalled()
        expect(mocks.processChannelMessage).toHaveBeenCalledWith(expect.objectContaining({ userId: actorId, isIdentified: identified }))
      }
      expect(linkedAccountStore.findByProvider).toHaveBeenCalledOnce()
      if (addresser !== 'ou_sender' && identified) expect(isWorkspaceAdmin).toHaveBeenCalledWith(actorId, 'workspace-1')
    } finally { disposeConfirmation(); disposeTurn() }
  })

  it.each([
    ['ou_sender', 'member', true],
    ['ou_other', 'member', false],
    ['ou_other', 'current-admin', true],
  ] as const)('checks the original room thread before retiring a card (addresser=%s, actor=%s)', async (addresser, actor, allowed) => {
    vi.mocked(resolveRoomBinding).mockResolvedValue({ workspaceId: 'workspace-1', channelIntegrationId: 'integration-1' })
    mocks.resolveChannelUser.mockResolvedValueOnce({ user: { id: actor }, isIdentified: true })
    const { app } = setup()
    const scope = roomInteractionScope({ channelType: 'feishu', integrationId: CHANNEL_ROW_ID,
      conversationId: 'oc_chat', senderId: addresser, sessionId: 'oc_chat:thread:om_original' })
    const resolve = vi.fn()
    const retire = vi.fn(async () => {})
    const end = channelConfirmations.registerTurn(scope, new AbortController(), { addresserId: addresser, onAbort: () => {} })
    const dispose = channelConfirmations.register(scope, { toolCallId: 'room-call' } as never, { resolve } as never)
    try {
      expect(channelConfirmations.bindMessage(scope, 'room-call', 'om_card', retire)).toBe(true)
      await request(app).post('/internal/feishu/interaction').set('X-Connector-Secret', 'shared-secret')
        .send({ channelId: CHANNEL_ROW_ID, interaction: {
          messageId: 'om_card', chatId: 'oc_chat', operator: { openId: 'ou_sender' },
          action: { value: 'mcp_confirm:room-call:allow', tag: 'button' },
        } }).expect(202)
      await vi.waitFor(() => expect(mocks.resolveChannelUser).toHaveBeenCalled())
      await new Promise(r => setImmediate(r))
      if (addresser !== 'ou_sender') expect(isWorkspaceAdmin).toHaveBeenCalledWith(actor, 'workspace-1')
      expect(resolve).toHaveBeenCalledTimes(allowed ? 1 : 0)
      expect(retire).toHaveBeenCalledTimes(allowed ? 1 : 0)
      expect(mocks.processChannelMessage).not.toHaveBeenCalled()
    } finally { dispose(); end() }
  })

  it.each(['missing', 'failed'])('keeps room cancel available when identity resolution is %s', async mode => {
    vi.mocked(resolveRoomBinding).mockResolvedValue({ workspaceId: 'workspace-1', channelIntegrationId: 'integration-1' })
    const { app } = setup({ config: { requireMention: false }, route: mode === 'missing' ? { channelUserStore: undefined } : {} })
    if (mode === 'failed') mocks.resolveChannelUser.mockRejectedValue(new Error('identity lookup unavailable'))
    const scope = roomInteractionScope({ channelType: 'feishu', integrationId: CHANNEL_ROW_ID, conversationId: 'oc_chat', senderId: 'other-addresser', sessionId: 'oc_chat:thread:om_1' })
    const controller = new AbortController()
    const onAbort = vi.fn()
    const resolve = vi.fn()
    const disposeTurn = channelConfirmations.registerTurn(scope, controller, { addresserId: 'other-addresser', onAbort })
    const disposeConfirmation = channelConfirmations.register(scope,
      { toolCallId: 'feishu-stop', toolName: 'sendEmail', input: {}, allowPersistentApproval: false } as never, { resolve } as never)
    try {
      await request(app).post('/internal/feishu/inbound').set('X-Connector-Secret', 'shared-secret')
        .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage({ chatType: 'group', content: '/cancel' }) }).expect(202)
      await vi.waitFor(() => expect(controller.signal.aborted).toBe(true))
      expect(resolve).toHaveBeenCalledExactlyOnceWith('feishu-stop', 'deny')
      expect(onAbort).toHaveBeenCalledOnce()
      expect(mocks.resolveChannelUser).not.toHaveBeenCalled()
      expect(mocks.processChannelMessage).not.toHaveBeenCalled()
      expect(isWorkspaceAdmin).not.toHaveBeenCalled()
    } finally { disposeConfirmation(); disposeTurn() }
  })

  it('enriches a linked nameless account with its exact Feishu sender profile', async () => {
    mocks.findUserById.mockResolvedValue({ id: 'linked-user-1', name: null, email: 'alex@example.com' })
    mocks.api.getUserProfile.mockResolvedValue({ email: 'other@example.com', displayName: 'Alex Example' })
    const linkedAccountStore = { findByProvider: vi.fn(async () => ({
      id: 'link-1', userId: 'linked-user-1', assistantId: ASSISTANT_ID, linkedAt: new Date(0), linkedAtGeneration: '1',
    })) }
    const { app } = setup({ route: { linkedAccountStore } as never })
    await request(app).post('/internal/feishu/inbound').set('X-Connector-Secret', 'shared-secret')
      .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage({ senderName: undefined }) }).expect(202)
    await vi.waitFor(() => expect(mocks.processChannelMessage).toHaveBeenCalledOnce())
    expect(mocks.api.getUserProfile).toHaveBeenCalledExactlyOnceWith('ou_sender')
    expect(mocks.resolveChannelUser).not.toHaveBeenCalled()
    expect(mocks.processChannelMessage).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'linked-user-1', isIdentified: true, actorChannelId: 'ou_sender', actorDisplayName: 'Alex Example',
    }))
  })

  it.each(['missing', 'denied'])('keeps linked identity when the provider name is %s', async failure => {
    if (failure === 'denied') mocks.api.getUserProfile.mockRejectedValueOnce(new Error('Access denied'))
    const linkedAccountStore = { findByProvider: vi.fn(async () => ({
      id: 'link-1', userId: 'linked-user-1', assistantId: ASSISTANT_ID, linkedAt: new Date(0), linkedAtGeneration: '1',
    })) }
    const { app } = setup({ route: { linkedAccountStore } as never })
    await request(app).post('/internal/feishu/inbound').set('X-Connector-Secret', 'shared-secret')
      .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage({ senderName: undefined }) }).expect(202)
    await vi.waitFor(() => expect(mocks.processChannelMessage).toHaveBeenCalledOnce())
    expect(mocks.processChannelMessage).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'linked-user-1', isIdentified: true, actorDisplayName: undefined,
    }))
    expect(mocks.resolveChannelUser).not.toHaveBeenCalled()
  })

  it.each([undefined, 'Cached Roster Name'])('shares one email and name snapshot when the bridge name is %s', async senderName => {
    mocks.api.getUserProfile.mockResolvedValue({ email: 'alex@example.com', displayName: 'Alex Example' })
    mocks.resolveChannelUser.mockImplementationOnce(async (_store, _provider, _sender, _assistant, fetchProfile) => {
      const [identityProfile, sameProfile] = await Promise.all([fetchProfile(), fetchProfile()])
      expect(identityProfile).toBe(sameProfile)
      expect(identityProfile).toEqual({ email: 'alex@example.com', displayName: 'Alex Example' })
      return { user: { id: 'matched-user-1' }, isIdentified: true }
    })
    const { app } = setup({ route: { channelUserStore: {} as never } })
    await request(app).post('/internal/feishu/inbound').set('X-Connector-Secret', 'shared-secret')
      .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage({ senderName }) }).expect(202)
    await vi.waitFor(() => expect(mocks.processChannelMessage).toHaveBeenCalledOnce())
    expect(mocks.api.getUserProfile).toHaveBeenCalledExactlyOnceWith('ou_sender')
    expect(mocks.processChannelMessage).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'matched-user-1', actorDisplayName: 'Alex Example',
    }))
  })

  it('does not repeat a failed identity profile lookup for display enrichment', async () => {
    mocks.api.getUserProfile.mockRejectedValueOnce(new Error('Access denied'))
    mocks.resolveChannelUser.mockImplementationOnce(async (_store, _provider, _sender, _assistant, fetchProfile) => {
      expect(await fetchProfile()).toEqual({ email: null, displayName: 'Sender' })
      return { user: { id: 'anonymous-shadow' }, isIdentified: false }
    })
    const { app } = setup({ route: { channelUserStore: {} as never } })
    await request(app).post('/internal/feishu/inbound').set('X-Connector-Secret', 'shared-secret')
      .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage() }).expect(202)
    await vi.waitFor(() => expect(mocks.processChannelMessage).toHaveBeenCalledOnce())
    expect(mocks.api.getUserProfile).toHaveBeenCalledExactlyOnceWith('ou_sender')
    expect(mocks.processChannelMessage).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'anonymous-shadow', isIdentified: false, actorDisplayName: 'Sender',
    }))
  })

  it.each(['wq:abcdefghijklmnopqrstuvwx:0', 'mcp_confirm:deferred:allow'])(
    'passes native workflow callback %s with the original message and sender identity', async data => {
      mocks.resolveChannelUser.mockImplementation(async (_store, _provider, sender) => ({ user: { id: `resolved:${sender}` }, isIdentified: true }))
      const dispatcher = { dispatch: vi.fn() }
      const { app, integrationStore } = setup({ route: { channelUserStore: {} as never, workflowEventDispatcher: dispatcher as never } })
      for (const sender of ['intruder', 'ou_sender']) {
        await request(app).post('/internal/feishu/interaction').set('X-Connector-Secret', 'shared-secret').send({
          channelId: CHANNEL_ROW_ID, interaction: { messageId: 'om_workflow', chatId: 'oc_chat',
            operator: { openId: sender }, action: { value: data, tag: 'button' } },
        }).expect(202)
        await vi.waitFor(() => expect(mocks.processChannelMessage).toHaveBeenCalledWith(expect.objectContaining({
          questionIntegrationId: 'integration-1', userId: `resolved:${sender}`, isIdentified: true,
          workflowCallback: { data, messageId: 'om_workflow' },
          incomingMessage: expect.objectContaining({ userId: sender, messageId: 'om_workflow', text: '' }),
          interactionScope: expect.objectContaining({ integrationId: CHANNEL_ROW_ID, senderId: sender }),
        })))
      }
      expect(integrationStore.mergeConfigSystem).not.toHaveBeenCalled()
      expect(mocks.claimChannelEvent).not.toHaveBeenCalled()
      expect(mocks.api.updateCard).not.toHaveBeenCalled()
      expect(dispatcher.dispatch).not.toHaveBeenCalled()
    },
  )

  it('passes the Feishu profile email into channel identity resolution', async () => {
    const channelUserStore = { cache: vi.fn() }
    mocks.api.getUserProfile.mockResolvedValueOnce({
      email: 'member@company.example',
      displayName: 'Workspace Member',
    })
    mocks.resolveChannelUser.mockImplementationOnce(async (
      _store,
      _provider,
      _providerUserId,
      _assistantId,
      fetchProfile,
    ) => {
      expect(await fetchProfile()).toEqual({
        email: 'member@company.example',
        displayName: 'Workspace Member',
      })
      return { user: { id: 'workspace-member-1' }, isIdentified: true }
    })
    const { app } = setup({ route: { channelUserStore } as never })

    await request(app)
      .post('/internal/feishu/inbound')
      .set('X-Connector-Secret', 'shared-secret')
      .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage() })
      .expect(202)

    await vi.waitFor(() => expect(mocks.processChannelMessage).toHaveBeenCalledOnce())
    expect(mocks.api.getUserProfile).toHaveBeenCalledWith('ou_sender')
    expect(mocks.processChannelMessage).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'workspace-member-1',
      isIdentified: true,
    }))
  })

  it('keeps chat on the anonymous lane when Feishu email permission is unavailable', async () => {
    const channelUserStore = { cache: vi.fn() }
    mocks.api.getUserProfile.mockRejectedValueOnce(new Error('Access denied'))
    mocks.resolveChannelUser.mockImplementationOnce(async (
      _store,
      _provider,
      _providerUserId,
      _assistantId,
      fetchProfile,
    ) => {
      expect(await fetchProfile()).toEqual({ email: null, displayName: 'Sender' })
      return { user: { id: 'anonymous-shadow-1' }, isIdentified: false }
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { app } = setup({ route: { channelUserStore } as never })
    try {
      await request(app)
        .post('/internal/feishu/inbound')
        .set('X-Connector-Secret', 'shared-secret')
        .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage() })
        .expect(202)
      await vi.waitFor(() => expect(mocks.processChannelMessage).toHaveBeenCalledOnce())
    } finally {
      warn.mockRestore()
    }
    expect(mocks.processChannelMessage).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'anonymous-shadow-1',
      isIdentified: false,
    }))
  })

  it.each(['missing', 'failed'])('refuses an unresolved sender when resolution is %s', async mode => {
    if (mode === 'failed') mocks.resolveChannelUser.mockRejectedValueOnce(new Error('resolution failed'))
    const { app } = setup({ route: mode === 'failed' ? { channelUserStore: {} as never } : { channelUserStore: undefined } })
    await request(app).post('/internal/feishu/inbound').set('X-Connector-Secret', 'shared-secret')
      .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage() }).expect(202)
    await vi.waitFor(() => expect(mocks.api.send).toHaveBeenCalled())
    expect(mocks.processChannelMessage).not.toHaveBeenCalled()
    expect(JSON.stringify(mocks.api.send.mock.calls)).toContain('Your identity could not be verified. Please try again shortly.')
  })

  it.each([
    ['允许', 'allow', false], ['deny', 'deny', true], ['拒否', 'deny', false],
  ] as const)('retires only the waiting post and prompt on %s (%s), card rejected=%s', async (text, decision, rejected) => {
    const { app } = setup()
    const resolve = vi.fn()
    const prompt = { toolCallId: 'ask', toolName: 'testAction', serverName: 'server', input: {},
      classification: null, description: 'Review the change', allowPersistentApproval: true }
    mocks.api.send.mockResolvedValueOnce({ messageId: 'om_wait' })
    if (rejected) mocks.api.send.mockRejectedValueOnce(new Error('card rejected'))
    mocks.api.send.mockResolvedValueOnce({ messageId: 'om_prompt' })
    let dispose: (() => void) | undefined
    let ready = false
    mocks.processChannelMessage.mockImplementationOnce(async params => {
      await params.hooks.onProcessingStart()
      dispose = channelConfirmations.register(params.interactionScope, prompt, { resolve } as never)
      await params.hooks.onConfirmationRequired(prompt)
      ready = true
    })
    const send = (message: ReturnType<typeof normalizedMessage>) => request(app).post('/internal/feishu/inbound')
      .set('X-Connector-Secret', 'shared-secret').send({ channelId: CHANNEL_ROW_ID, message }).expect(202)
    try {
      await send(normalizedMessage())
      await vi.waitFor(() => expect(ready).toBe(true))
      expect(mocks.api.editPost).toHaveBeenCalledWith('om_wait', copy.waiting)
      const delivered = JSON.stringify(mocks.api.send.mock.calls.at(-1)![1])
      expect(delivered).toContain('Review the change')
      expect(delivered).toContain('允许')
      expect(delivered).not.toMatch(/always|never/i)
      if (rejected) expect(mocks.api.send.mock.calls.at(-1)![1]).toHaveProperty('post')
      await send(normalizedMessage({ messageId: 'om_invalid', rootId: 'om_1', content: 'always allow' }))
      expect(resolve).not.toHaveBeenCalled()
      expect(mocks.api.recallMessage).not.toHaveBeenCalled()
      await send(normalizedMessage({ messageId: 'om_decision', rootId: 'om_1', content: text }))
      await vi.waitFor(() => expect(mocks.api.recallMessage).toHaveBeenCalledTimes(2))
      expect(resolve).toHaveBeenCalledExactlyOnceWith('ask', decision, undefined)
      expect(mocks.api.recallMessage.mock.calls.flat().sort()).toEqual(['om_prompt', 'om_wait'])
      expect(mocks.processChannelMessage).toHaveBeenCalledOnce()
    } finally { dispose?.() }
  })

  it('removes interactive controls when a late card cannot be recalled', async () => {
    const { app } = setup()
    const resolve = vi.fn()
    const prompt = { toolCallId: 'late', toolName: 'tool', serverName: 'server', input: {}, classification: null, description: '' }
    mocks.api.recallMessage.mockRejectedValueOnce(new Error('recall unavailable'))
    mocks.processChannelMessage.mockImplementationOnce(async params => {
      channelConfirmations.register(params.interactionScope, prompt, { resolve } as never)
      mocks.api.send.mockImplementationOnce(async () => {
        channelConfirmations.handle(params.interactionScope, { kind: 'text', text: 'deny' })
        return { messageId: 'om_late' }
      })
      await params.hooks.onConfirmationRequired(prompt)
    })
    await request(app).post('/internal/feishu/inbound').set('X-Connector-Secret', 'shared-secret')
      .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage() }).expect(202)
    await vi.waitFor(() => expect(mocks.api.updateCard).toHaveBeenCalledExactlyOnceWith('om_late', {
      config: { update_multi: true },
      elements: [{ tag: 'markdown', content: 'Request closed.', i18n_content: copy.closed }],
    }))
    expect(resolve).toHaveBeenCalledExactlyOnceWith('late', 'deny', undefined)
  })

  it('binds the delivered confirmation card and recovers its thread only for the exact actor and message', async () => {
    const { app } = setup()
    const resolve = vi.fn()
    let dispose: (() => void) | undefined
    const confirmation = { allowPersistentApproval: true, toolCallId: 'tool-1', toolName: 'tool', serverName: 'server', input: {}, classification: null, description: '' }
    mocks.api.send.mockResolvedValue({ messageId: 'om_card' })
    // Model the pipeline contract: register at the event, then deliver via the
    // real route hook. The hook must bind the actual adapter return value.
    mocks.processChannelMessage.mockImplementationOnce(async params => {
      expect(params.interactionScope).toEqual({
        channelType: 'feishu', integrationId: CHANNEL_ROW_ID, conversationId: 'oc_chat', senderId: 'ou_sender',
        sessionId: 'oc_chat:thread:om_1',
      })
      dispose = channelConfirmations.register(params.interactionScope, confirmation, { resolve } as never)
      await params.hooks.onConfirmationRequired(confirmation, { resolve })
    })
    try {
      await request(app).post('/internal/feishu/inbound').set('X-Connector-Secret', 'shared-secret')
        .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage() }).expect(202)
      await vi.waitFor(() => expect(mocks.api.send).toHaveBeenCalledOnce())
      const { card } = mocks.api.send.mock.calls[0][1]
      expect(card.config.update_multi).toBe(true)
      expect(JSON.stringify(card)).not.toMatch(/always|never/i)
      expect(card.elements.at(-1).actions.map((button: { value: { data: string } }) => button.value.data))
        .toEqual(['mcp_confirm:tool-1:allow', 'mcp_confirm:tool-1:deny'])
      expect(card.elements.at(-1).actions[0].text.i18n_content).toMatchObject({ zh_cn: '允许', zh_tw: '允許', ja_jp: '許可' })
      expect(card.elements[1].i18n_content.zh_cn).toContain('拒绝')
      const click = (sender = 'ou_sender', messageId = 'om_card', chatId = 'oc_chat', channelId = CHANNEL_ROW_ID, data = 'mcp_confirm:tool-1:allow') => request(app).post('/internal/feishu/interaction')
        .set('X-Connector-Secret', 'shared-secret').send({ channelId, interaction: {
          messageId, chatId, operator: { openId: sender },
          action: { value: data, tag: 'button' },
        } })
      mocks.feishuAssistantAllowed.mockClear().mockResolvedValueOnce(false)
      await click().expect(202)
      await vi.waitFor(() => expect(mocks.feishuAssistantAllowed).toHaveBeenCalledOnce())
      expect(resolve).not.toHaveBeenCalled()
      expect(mocks.api.updateCard).not.toHaveBeenCalled()
      await click('intruder').expect(202)
      await click('ou_sender', 'wrong-card').expect(202)
      await click('ou_sender', 'om_card', 'other-chat').expect(202)
      await click('ou_sender', 'om_card', 'oc_chat', '33333333-3333-4333-8333-333333333333').expect(202)
      await click('ou_sender', 'om_card', 'oc_chat', CHANNEL_ROW_ID, 'mcp_confirm:wrong-tool:allow').expect(202)
      await click('ou_sender', 'om_card', 'oc_chat', CHANNEL_ROW_ID, 'mcp_confirm:tool-1:always_deny').expect(202)
      expect(mocks.api.recallMessage).not.toHaveBeenCalled()
      expect(resolve).not.toHaveBeenCalled()
      expect(mocks.api.updateCard).not.toHaveBeenCalled()
      await click().expect(202)
      await vi.waitFor(() => expect(resolve).toHaveBeenCalledExactlyOnceWith('tool-1', 'allow', undefined))
      await vi.waitFor(() => expect(mocks.api.recallMessage).toHaveBeenCalledExactlyOnceWith('om_card'))
      await click().expect(202)
      expect(resolve).toHaveBeenCalledTimes(1)
      expect(mocks.api.recallMessage).toHaveBeenCalledOnce()
      expect(mocks.api.updateCard).not.toHaveBeenCalled()
    } finally { dispose?.() }
  })

  it('does not recover a threaded confirmation from an unbound card', async () => {
    const { app } = setup()
    const resolve = vi.fn()
    const dispose = channelConfirmations.register({
      channelType: 'feishu', integrationId: CHANNEL_ROW_ID, conversationId: 'oc_chat', senderId: 'ou_sender',
      sessionId: 'oc_chat:thread:om_1',
    }, { toolCallId: 'unbound', toolName: 'tool', serverName: 'server', input: {}, classification: null, description: '' }, { resolve } as never)
    try {
      await request(app).post('/internal/feishu/interaction').set('X-Connector-Secret', 'shared-secret')
        .send({ channelId: CHANNEL_ROW_ID, interaction: {
          messageId: 'om_card', chatId: 'oc_chat', operator: { openId: 'ou_sender' },
          action: { value: 'mcp_confirm:unbound:allow', tag: 'button' },
        } }).expect(202)
      expect(resolve).not.toHaveBeenCalled()
      expect(mocks.api.updateCard).not.toHaveBeenCalled()
    } finally { dispose() }
  })

  it('forwards native question answers only after actor and resolved identity checks', async () => {
    const { app } = setup()
    const actions = channelQuestions.create({
      integrationId: CHANNEL_ROW_ID, assistantId: ASSISTANT_ID, userId: 'channel-user-1',
      incoming: { userId: 'ou_sender', channelId: 'oc_chat', text: 'question', isGroupChat: false,
        timestamp: Date.now(), raw: normalizedMessage() },
    }, ['approve abc123'])
    const click = (sender: string) => request(app).post('/internal/feishu/interaction')
      .set('X-Connector-Secret', 'shared-secret').send({ channelId: CHANNEL_ROW_ID, interaction: {
        messageId: 'om_question', chatId: 'oc_chat', operator: { openId: sender },
        action: { value: actions[0].data, tag: 'button' },
      } })
    await click('intruder').expect(202)
    expect(mocks.processChannelMessage).not.toHaveBeenCalled()
    await click('ou_sender').expect(202)
    await vi.waitFor(() => expect(mocks.processChannelMessage).toHaveBeenCalledOnce())
    expect(mocks.processChannelMessage).toHaveBeenCalledWith(expect.objectContaining({
      messageText: 'approve abc123', conversationalAnswer: true, userId: 'channel-user-1', isIdentified: false, ownerId: 'owner-1', sessionChannelId: 'oc_chat:thread:om_1',
      interactionScope: expect.objectContaining({ integrationId: CHANNEL_ROW_ID, senderId: 'ou_sender' }),
    }))
    await click('ou_sender').expect(202)
    expect(mocks.processChannelMessage).toHaveBeenCalledTimes(1)
  })

  it.each([true, false])('uses only the verified original message for a scoped card continuation (matched: %s)', async matched => {
    const { app } = setup({ config: { replyInThread: false } })
    const raw = normalizedMessage({ messageId: 'om_original_question', rootId: 'om_root', threadId: 'omt_topic' })
    const binding = { integrationId: CHANNEL_ROW_ID, assistantId: ASSISTANT_ID, userId: 'channel-user-1',
      sessionId: matched ? 'oc_chat:thread:om_root' : 'oc_chat:thread:om_other',
      incoming: { userId: 'ou_sender', channelId: 'oc_chat', text: 'question', isGroupChat: false, timestamp: Date.now(), raw },
    }
    const actions = channelQuestions.create(binding, ['First option'])
    mocks.processChannelMessage.mockImplementation(async ({ hooks }) => { await hooks.sendResponse('Fictional reply') })

    await request(app).post('/internal/feishu/interaction').set('X-Connector-Secret', 'shared-secret').send({
      channelId: CHANNEL_ROW_ID, interaction: { messageId: 'om_clicked_card', chatId: 'oc_chat', operator: { openId: 'ou_sender' },
        action: { value: actions[0].data, tag: 'button' } },
    }).expect(202)

    await vi.waitFor(() => expect(channelQuestions.has(binding)).toBe(false))
    if (matched) {
      await vi.waitFor(() => expect(mocks.api.send).toHaveBeenCalledExactlyOnceWith('oc_chat', { markdown: 'Fictional reply' },
        expect.objectContaining({ replyTo: 'om_original_question', replyInThread: true })))
      expect(mocks.processChannelMessage).toHaveBeenCalledWith(expect.objectContaining({
        sessionChannelId: 'oc_chat:thread:om_root', isGroupChat: false, incomingChannelMessageId: 'om_clicked_card',
      }))
      const next = channelQuestions.create({ ...binding, incoming: mocks.processChannelMessage.mock.calls[0][0].incomingMessage }, ['Next option'])
      await request(app).post('/internal/feishu/interaction').set('X-Connector-Secret', 'shared-secret').send({
        channelId: CHANNEL_ROW_ID, interaction: { messageId: 'om_next_card', chatId: 'oc_chat', operator: { openId: 'ou_sender' },
          action: { value: next[0].data, tag: 'button' } },
      }).expect(202)
      await vi.waitFor(() => expect(mocks.api.send).toHaveBeenCalledTimes(2))
      expect(mocks.api.send).toHaveBeenLastCalledWith('oc_chat', { markdown: 'Fictional reply' },
        expect.objectContaining({ replyTo: 'om_original_question', replyInThread: true }))
    } else {
      expect(mocks.processChannelMessage).not.toHaveBeenCalled()
      expect(mocks.api.send).not.toHaveBeenCalled()
    }
  })

  it('intercepts common text confirmations before the pipeline', async () => {
    const { app } = setup()
    const resolve = vi.fn()
    const dispose = channelConfirmations.register({
      channelType: 'feishu', integrationId: CHANNEL_ROW_ID, conversationId: 'oc_chat', senderId: 'ou_sender',
      sessionId: 'oc_chat:thread:om_1',
    }, { toolCallId: 'tool-2', toolName: 'tool', serverName: 'server', input: {}, classification: null, description: '' }, { resolve } as never)
    try {
      await request(app).post('/internal/feishu/inbound').set('X-Connector-Secret', 'shared-secret')
        .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage({ content: 'yes' }) }).expect(202)
      await vi.waitFor(() => expect(resolve).toHaveBeenCalledOnce())
      expect(mocks.processChannelMessage).not.toHaveBeenCalled()
    } finally { dispose() }
  })

  it('downloads and stages provider media before the archive append', async () => {
    const storeBuffer = vi.fn(async () => ({
      assetId: 'asset-1',
      sha256: 'a'.repeat(64),
      filename: 'photo.png',
      mime: 'image/png',
      sizeBytes: 3,
    }))
    const { app } = setup({
      route: { archiveMedia: { storeBuffer } as never },
    })
    await request(app)
      .post('/internal/feishu/inbound')
      .set('X-Connector-Secret', 'shared-secret')
      .send({
        channelId: CHANNEL_ROW_ID,
        message: normalizedMessage({
          content: '',
          rawContentType: 'image',
          resources: [{ type: 'image', fileKey: 'img_1', fileName: 'photo.png' }],
        }),
      })
      .expect(202)

    await vi.waitFor(() => expect(mocks.processChannelMessage).toHaveBeenCalledOnce())
    expect(mocks.api.downloadResource).toHaveBeenCalledWith('om_1', 'img_1', 'image')
    expect(storeBuffer).toHaveBeenCalledWith(expect.objectContaining({
      source: 'feishu',
      providerMessageId: 'om_1',
      kind: 'image',
      filename: 'photo.png',
      mime: 'image/png',
    }))
    expect(mocks.processChannelMessage).toHaveBeenCalledWith(expect.objectContaining({
      archiveConnectorInstanceId: 'archive-instance-1',
      archiveIncoming: expect.objectContaining({
        archiveMediaRef: expect.objectContaining({ assetId: 'asset-1' }),
      }),
      userContentBlocks: expect.arrayContaining([
        expect.objectContaining({ type: 'image', mimeType: 'image/png' }),
      ]),
    }))
  })
})

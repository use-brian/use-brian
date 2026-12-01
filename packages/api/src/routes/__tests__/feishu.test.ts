import type { FeishuApi } from '@use-brian/channels'
import { channelQuestions } from '../channel-questions.js'
import { channelConfirmations, roomInteractionScope } from '../channel-interactions.js'
import express from 'express'
import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DeliveryAudienceUnverifiedError } from '../../context-scope/delivery-authority.js'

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
    getUserProfile: vi.fn(),
    downloadResource: vi.fn(),
  },
  claimChannelEvent: vi.fn(),
  getChannelForWebhook: vi.fn(),
  resolveRoutingForSurface: vi.fn(),
  findAssistantById: vi.fn(),
  findUserById: vi.fn(),
  channelLinkBindsHere: vi.fn(),
  ensureAssistantMember: vi.fn(),
  resolveChannelUser: vi.fn(),
  mergeShadowUser: vi.fn(),
  tryResolveSchedulerConfirmation: vi.fn(),
  dispatchReactionFeedback: vi.fn(),
  billingPartyForAssistant: vi.fn(),
  ensureFeishuConnectorInstance: vi.fn(),
  processChannelMessage: vi.fn(),
  cacheInboundImageTag: vi.fn(),
}))

vi.mock('../../feishu/client.js', () => ({ createFeishuApi: () => mocks.api }))
vi.mock('../../db/channel-event-dedup.js', () => ({ claimChannelEvent: mocks.claimChannelEvent }))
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
  ensureAssistantMember: mocks.ensureAssistantMember,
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
vi.mock('../channel-pipeline.js', () => ({ processChannelMessage: mocks.processChannelMessage }))
vi.mock('../channel-file-cache.js', () => ({ cacheInboundImageTag: mocks.cacheInboundImageTag }))
// Room convergence has its own suite ([COMP:api/channel-room]); here groups stay unbound.
vi.mock('../../channel-room/room.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../channel-room/room.js')>()),
  resolveRoomBinding: vi.fn(async () => null),
  postPassiveChannelMessage: vi.fn(async () => false),
  isWorkspaceAdmin: vi.fn(async (userId: string) => userId === 'stale-admin' || userId === 'current-admin'),
}))

import { resolveRoomBinding, isWorkspaceAdmin } from '../../channel-room/room.js'
import { feishuRoutes, resolveFeishuThreadScope, type FeishuRouteOptions } from '../feishu.js'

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
})

function setup(over: {
  config?: Record<string, unknown>
  connectorInstanceId?: string | null
  list?: unknown[]
  route?: Partial<FeishuRouteOptions>
} = {}) {
  const integrationStore = {
    listActiveWithCredentialsSystem: vi.fn(async () => over.list ?? [{
      channelId: CHANNEL_ROW_ID,
      botUserId: 'ou_bot',
      credentials: { app_id: 'cli_a', app_secret: 'secret', brand: 'feishu' },
    }]),
    getByChannelForWebhook: vi.fn(async () => ({
      id: 'integration-1',
      channelId: CHANNEL_ROW_ID,
      botUserId: 'ou_bot',
      config: over.config ?? {},
      connectorInstanceId: over.connectorInstanceId === undefined
        ? 'archive-instance-1'
        : over.connectorInstanceId,
      credentials: { app_id: 'cli_a', app_secret: 'secret', brand: 'feishu' },
    })),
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
  return { app, integrationStore }
}

describe('[COMP:api/feishu-route] bridge route', () => {
  beforeEach(() => {
    vi.clearAllMocks()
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
    mocks.ensureAssistantMember.mockResolvedValue(undefined)
    mocks.mergeShadowUser.mockResolvedValue(undefined)
    mocks.tryResolveSchedulerConfirmation.mockReturnValue(true)
    mocks.processChannelMessage.mockResolvedValue(undefined)
    mocks.cacheInboundImageTag.mockResolvedValue('')
    mocks.api.send.mockResolvedValue({ messageId: 'om_status' })
    mocks.api.editPost.mockResolvedValue(undefined)
    mocks.api.updateCard.mockResolvedValue(undefined)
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
    expect(cards.open).toHaveBeenCalledWith('oc_chat', 'Thinking...', { replyTo: 'om_current', replyInThread: false })
    expect(cards.finish).toHaveBeenCalledExactlyOnceWith('card_1', '**Task saved**', 2)
    expect(mocks.api.send).not.toHaveBeenCalled()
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
    expect(cards.finish).toHaveBeenLastCalledWith('card_1', 'Response sent below.', 4)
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
    expect(cards.finish).toHaveBeenCalledExactlyOnceWith('card_1', 'Response follows below.', 2)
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
    await vi.waitFor(() => expect(cards.finish).toHaveBeenCalledWith('card_1', "I couldn't complete this reply. Please try again.", 2))
  })

  it('closes the streaming card while awaiting confirmation and starts a new card on resumption', async () => {
    const cards = {
      open: vi.fn().mockResolvedValueOnce({ cardId: 'card_1', messageId: 'om_card1' }).mockResolvedValueOnce({ cardId: 'card_2', messageId: 'om_card2' }),
      update: vi.fn(async () => {}), finish: vi.fn(async () => {}),
    }
    mocks.api.streamingCards = cards
    let complete = false
    mocks.processChannelMessage.mockImplementation(async ({ hooks }) => {
      await hooks.onProcessingStart()
      await hooks.onConfirmationRequired({ toolCallId: 'card-tool', toolName: 'tool', serverName: 'server', input: {}, classification: null, description: '' })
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
    expect(cards.finish.mock.calls).toEqual([
      ['card_1', 'Waiting for your decision below.', 2],
      ['card_2', 'Approved action completed', 2],
    ])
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
    await vi.waitFor(() => expect(cards.finish).toHaveBeenCalledWith('card_1', "I couldn't complete this reply. Please try again.", 2))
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
    expect(mocks.ensureAssistantMember).toHaveBeenCalledWith(ASSISTANT_ID, 'linked-user-1')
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
      replyToMessageId: null,
      modelAlias: 'pro',
    }))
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
      channelId: turn.sessionChannelId,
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
    expect(mocks.api.editPost).toHaveBeenNthCalledWith(2, 'om_status_two', 'Something went wrong. Please try again.')
    for (const call of mocks.api.send.mock.calls) {
      expect(call[2]).toEqual({
        replyTo: 'om_current',
        replyInThread: true,
        resolveMentionsInText: true,
      })
    }
    expect(mocks.api.send.mock.calls.map((call) => call[1])).toEqual([
      { markdown: 'Thinking...' },
      { markdown: secondFinal },
      { markdown: 'Thinking...' },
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
    expect(mocks.api.editPost).toHaveBeenNthCalledWith(2, 'om_status', 'Response sent below.')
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

  it('claims a link code and merges the prior Feishu shadow before chat', async () => {
    const linkCodeStore = {
      findValidCode: vi.fn(async () => ({ id: 'code-1' })),
      claim: vi.fn(async () => ({
        id: 'code-1',
        userId: 'linked-user-1',
        assistantId: ASSISTANT_ID,
      })),
    }
    const linkedAccountStore = {
      upsert: vi.fn(async () => ({})),
      findByProvider: vi.fn(),
    }
    const { app } = setup({
      route: { linkCodeStore, linkedAccountStore } as never,
    })

    await request(app)
      .post('/internal/feishu/inbound')
      .set('X-Connector-Secret', 'shared-secret')
      .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage({ content: 'ABC123' }) })
      .expect(202)

    await vi.waitFor(() => expect(linkedAccountStore.upsert).toHaveBeenCalledOnce())
    expect(linkedAccountStore.upsert).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'linked-user-1',
      provider: 'feishu',
      providerId: 'ou_sender',
      providerMetadata: expect.objectContaining({ brand: 'feishu', channelId: 'oc_chat' }),
    }))
    expect(mocks.mergeShadowUser).toHaveBeenCalledWith(
      'linked-user-1',
      'ou_sender',
      'feishu',
      expect.objectContaining({ reason: 'link-code' }),
    )
    expect(mocks.processChannelMessage).not.toHaveBeenCalled()
  })

  it('uses a linked Feishu identity before anonymous shadow resolution', async () => {
    const linkedAccountStore = {
      findByProvider: vi.fn(async () => ({
        userId: 'linked-user-1',
        assistantId: ASSISTANT_ID,
      })),
    }
    const channelUserStore = { cache: vi.fn() }
    const { app } = setup({
      route: { linkedAccountStore, channelUserStore } as never,
    })

    await request(app)
      .post('/internal/feishu/inbound')
      .set('X-Connector-Secret', 'shared-secret')
      .send({ channelId: CHANNEL_ROW_ID, message: normalizedMessage() })
      .expect(202)

    await vi.waitFor(() => expect(mocks.processChannelMessage).toHaveBeenCalledOnce())
    expect(mocks.channelLinkBindsHere).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'linked-user-1' }),
      ASSISTANT_ID,
      'owner-1',
      'workspace-1',
    )
    expect(mocks.ensureAssistantMember).toHaveBeenCalledWith(ASSISTANT_ID, 'linked-user-1')
    expect(mocks.resolveChannelUser).not.toHaveBeenCalled()
    expect(mocks.processChannelMessage).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'linked-user-1',
      isIdentified: true,
      actorDisplayName: 'Sender',
    }))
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
    const linkedAccountStore = { findByProvider: vi.fn(async () => ({ userId: 'linked-user-1', assistantId: ASSISTANT_ID })) }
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
    const linkedAccountStore = { findByProvider: vi.fn(async () => ({ userId: 'linked-user-1', assistantId: ASSISTANT_ID })) }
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
      const { app } = setup({ route: { channelUserStore: {} as never, workflowEventDispatcher: dispatcher as never } })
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

  it('binds the delivered confirmation card and recovers its thread only for the exact actor and message', async () => {
    const { app } = setup()
    const resolve = vi.fn()
    let dispose: (() => void) | undefined
    const confirmation = { toolCallId: 'tool-1', toolName: 'tool', serverName: 'server', input: {}, classification: null, description: '' }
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
      const click = (sender = 'ou_sender', messageId = 'om_card', chatId = 'oc_chat', channelId = CHANNEL_ROW_ID, data = 'mcp_confirm:tool-1:allow') => request(app).post('/internal/feishu/interaction')
        .set('X-Connector-Secret', 'shared-secret').send({ channelId, interaction: {
          messageId, chatId, operator: { openId: sender },
          action: { value: data, tag: 'button' },
        } })
      await click('intruder').expect(202)
      await click('ou_sender', 'wrong-card').expect(202)
      await click('ou_sender', 'om_card', 'other-chat').expect(202)
      await click('ou_sender', 'om_card', 'oc_chat', '33333333-3333-4333-8333-333333333333').expect(202)
      await click('ou_sender', 'om_card', 'oc_chat', CHANNEL_ROW_ID, 'mcp_confirm:wrong-tool:allow').expect(202)
      expect(resolve).not.toHaveBeenCalled()
      expect(mocks.api.updateCard).not.toHaveBeenCalled()
      await click().expect(202)
      await vi.waitFor(() => expect(resolve).toHaveBeenCalledExactlyOnceWith('tool-1', 'allow', undefined))
      expect(mocks.api.updateCard).toHaveBeenCalledExactlyOnceWith('om_card', expect.any(Object))
      await click().expect(202)
      expect(resolve).toHaveBeenCalledTimes(1)
      expect(mocks.api.updateCard).toHaveBeenCalledOnce()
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

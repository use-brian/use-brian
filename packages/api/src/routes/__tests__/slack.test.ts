import { describe, it, expect, vi, beforeEach } from 'vitest'
import request from 'supertest'
import { createTestApp } from './helpers.js'

// Mock channels
vi.mock('@use-brian/channels', () => {
  const sendMessage = vi.fn().mockResolvedValue('msg_1')
  const sendStatus = vi.fn().mockResolvedValue('status_1')
  const editMessage = vi.fn().mockResolvedValue(undefined)
  const handleEvent = vi.fn()
  return {
    createSlackAdapter: vi.fn(() => ({
      sendMessage,
      sendStatus,
      editMessage,
      handleEvent,
    })),
    createSlackApi: vi.fn(() => ({
      conversationsReplies: vi.fn(async () => ({ messages: [], truncated: false })),
      conversationsHistory: vi.fn(async () => ({ messages: [] })),
    })),
    describeSlackError: vi.fn((err: unknown) => err instanceof Error ? err.message : String(err)),
    isSlackApiError: vi.fn(() => false),
    verifySlackSignature: vi.fn(),
    __mocks: { sendMessage, sendStatus, editMessage, handleEvent },
  }
})

vi.mock('../../db/channel-event-dedup.js', () => ({ claimChannelEvent: vi.fn(async () => true) }))
import { claimChannelEvent } from '../../db/channel-event-dedup.js'

// Mock DB modules
vi.mock('../../db/users.js', () => ({
  findAssistantById: vi.fn(),
  findUserById: vi.fn(),
}))
// Webhook routing resolution — channel-keyed since the channel_integrations
// split. The route resolves the answering assistant via the channel.
vi.mock('../../db/channels-store.js', () => ({
  getChannelForWebhook: vi.fn(),
  resolveAssistantForSurface: vi.fn(),
  resolveRoutingForSurface: vi.fn(),
}))
// billingPartyForAssistant queries `teams` post-089; stub in route tests.
vi.mock('../../billing-party.js', () => ({
  billingPartyForAssistant: vi.fn(async (a: { ownerUserId: string | null; workspaceId: string | null }) => {
    return a.ownerUserId ?? `team-owner-of-${a.workspaceId}`
  }),
}))
vi.mock('../../db/sessions.js', () => ({
  buildSlackSessionChannelId: (channelId: string, threadTs?: string | null) =>
    threadTs ? `${channelId}:thread:${threadTs}` : channelId,
  findSessionByChannel: vi.fn(async () => null),
  findSlackVisibleMessageByChannelId: vi.fn(async () => null),
  findOrCreateSession: vi.fn(),
  addSessionMessage: vi.fn(),
  toStampedMessages: vi.fn((msgs: Array<{ role: string; content: unknown }>) => msgs.map((m) => ({ role: m.role, content: m.content }))),
  getSessionMessages: vi.fn(),
  updateSessionStatus: vi.fn(),
  getPreferredChannel: vi.fn(),
}))

// Mock core
vi.mock('@use-brian/core/engine/query-loop-defaults.js', async () => ({
  ...(await vi.importActual<typeof import('@use-brian/core/engine/query-loop-defaults.js')>('@use-brian/core/engine/query-loop-defaults.js')),
  queryLoop: vi.fn(),
}))
vi.mock('@use-brian/core/memory/context-builder.js', async () => ({
  ...(await vi.importActual<typeof import('@use-brian/core/memory/context-builder.js')>('@use-brian/core/memory/context-builder.js')),
  buildMemoryContext: vi.fn(() => ''),
}))
vi.mock('@use-brian/core/memory/tools.js', async () => ({
  ...(await vi.importActual<typeof import('@use-brian/core/memory/tools.js')>('@use-brian/core/memory/tools.js')),
  createMemoryTools: vi.fn(() => ({
    saveMemory: { name: 'saveMemory' },
    getMemory: { name: 'getMemory' },
  })),
}))
vi.mock('@use-brian/agent-runtime/engine/tool-pairing.js', async () => ({
  ...(await vi.importActual<typeof import('@use-brian/agent-runtime/engine/tool-pairing.js')>('@use-brian/agent-runtime/engine/tool-pairing.js')),
  ensureToolResultPairing: vi.fn((msgs: unknown[]) => msgs),
  synthesizeMissingToolResults: vi.fn(() => []),
}))
// The live budget gate (monthly credit cap) lives in billing/credit-gate.js;
// mock it so the gate is deterministic and never touches the DB.
vi.mock('../../billing/credit-gate.js', () => ({
  checkCreditBudget: vi.fn(async () => ({ status: 'ok', creditsUsed: 0, creditCap: 2000, resetsAt: null })),
  getPeriodCredits: vi.fn(async () => 0),
  creditGateStatus: vi.fn(() => 'ok'),
}))

import {
  slackRoutes,
  shouldAbortForEdit,
  resolveSlackSender,
  resolveSlackAddressing,
  resolveSlackThreadScope,
} from '../slack.js'
import { verifySlackSignature } from '@use-brian/channels'
import { getChannelForWebhook, resolveAssistantForSurface, resolveRoutingForSurface } from '../../db/channels-store.js'

const mockVerifySignature = vi.mocked(verifySlackSignature)
const mockGetChannelForWebhook = vi.mocked(getChannelForWebhook)
const mockResolveAssistantForSurface = vi.mocked(resolveAssistantForSurface)
const mockResolveRoutingForSurface = vi.mocked(resolveRoutingForSurface)

describe('[COMP:api/slack-route] Slack webhook route', () => {
  const integrationStore = {
    upsert: vi.fn(),
    getByChannelForWebhook: vi.fn(),
    getCredentialsForAssistantSystem: vi.fn(),
    listForWorkspace: vi.fn(),
    deleteForUser: vi.fn(),
    touchLastEventAt: vi.fn().mockResolvedValue(undefined),
  }

  const memoryStore = {
    create: vi.fn().mockResolvedValue({ id: 'm_1' }),
    getSoul: vi.fn().mockResolvedValue(null),
    getIdentity: vi.fn().mockResolvedValue([]),
    getIndex: vi.fn().mockResolvedValue([]),
    getIndexRanked: vi.fn().mockResolvedValue({ rows: [], totalCount: 0 }),
  }

  const options = {
    provider: { stream: vi.fn() } as never,
    systemPrompt: 'Test',
    tools: new Map(),
    memoryStore: memoryStore as never,
    taskStore: { create: vi.fn(), getById: vi.fn(), list: vi.fn().mockResolvedValue([]), update: vi.fn() } as never,
    crmStore: {} as never,
    integrationStore: integrationStore as never,
    capabilityStore: {
      listActive: vi.fn().mockResolvedValue([]),
      hasActive: vi.fn().mockResolvedValue(false),
      listAllActive: vi.fn().mockResolvedValue([]),
      listHistoryForAssistant: vi.fn().mockResolvedValue([]),
      grant: vi.fn(),
      revoke: vi.fn(),
    } as never,
  }

  beforeEach(() => {
    vi.resetAllMocks()
    integrationStore.touchLastEventAt.mockResolvedValue(undefined)
  })

  it.each([
    ['message', 'app_mention'], ['app_mention', 'message'], ['app_mention', 'app_mention'],
  ])('dispatches %s then %s only once per Slack message', async (first, second) => {
    const claimed = new Set<string>()
    vi.mocked(claimChannelEvent).mockImplementation(async (channel, id) => {
      const key = `${channel}:${id}`
      if (claimed.has(key)) return false
      claimed.add(key)
      return true
    })
    const dispatch = vi.fn(async () => {})
    const app = createTestApp('/webhook/slack', slackRoutes({ ...options, workflowEventDispatcher: { dispatch } }))
    integrationStore.getByChannelForWebhook.mockResolvedValue({
      id: 'int_1', credentials: { bot_token: 'token', signing_secret: 'secret' }, botUserId: 'SELF',
    })
    mockVerifySignature.mockReturnValue(true)
    mockGetChannelForWebhook.mockResolvedValue({ workspaceId: 'workspace', status: 'active', enabledCapabilities: [] } as never)
    for (const type of [first, second]) {
      await request(app).post('/webhook/slack/00000000-0000-4000-a000-000000000001').send({
        type: 'event_callback', event_id: `${type}-envelope`,
        event: { type, user: 'sender', channel: 'room', text: '<@SELF> alert', ts: '123.456', thread_ts: '100.000',
          files: [{ name: 'report.pdf', mimetype: 'application/pdf', size: 42, url_private: 'https://secret-slack' }],
        },
      }).expect(200)
    }
    await vi.waitFor(() => expect(claimChannelEvent).toHaveBeenCalledTimes(2))
    expect(dispatch).toHaveBeenCalledOnce()
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      payload: expect.objectContaining({ message_id: '123.456', thread_id: '100.000', reply_to_message_id: '100.000',
        files: [{ name: 'report.pdf', mime_type: 'application/pdf', size_bytes: 42 }],
      }),
    }))
    expect(JSON.stringify(dispatch.mock.calls)).not.toContain('secret-slack')
    // The same timestamp in a different room is not a duplicate.
    await request(app).post('/webhook/slack/00000000-0000-4000-a000-000000000001').send({
      type: 'event_callback', event: { type: first, user: 'sender', channel: 'other-room', text: 'alert', ts: '123.456' },
    }).expect(200)
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(2))
  })

  // Native Slack envelope (not an adapter fixture): no onMessage callback is
  // emitted by the chat mock, so every assertion exercises the finally path.
  function slackPost(event: Record<string, unknown> = {}) {
    return {
      token: 'verification-token', team_id: 'T123', api_app_id: 'A123',
      type: 'event_callback', event_id: 'Ev123', event_time: 1710000000,
      event: {
        type: 'message', user: 'U123', channel: 'C123', channel_type: 'channel',
        text: 'ordinary unmentioned post', ts: '1710000000.000001', event_ts: '1710000000.000001',
        ...event,
      },
    }
  }

  function workflowApp(config: Record<string, unknown> = {}, status = 'active') {
    const dispatch = vi.fn(async () => {})
    integrationStore.getByChannelForWebhook.mockResolvedValue({
      id: 'int_1', credentials: { bot_token: 'token', signing_secret: 'secret' },
      botUserId: 'SELF', config,
    })
    mockVerifySignature.mockReturnValue(true)
    mockGetChannelForWebhook.mockResolvedValue({
      workspaceId: 'workspace', status, enabledCapabilities: ['ingest'],
    } as never)
    vi.mocked(claimChannelEvent).mockResolvedValue(true)
    const app = createTestApp('/webhook/slack', slackRoutes({ ...options, workflowEventDispatcher: { dispatch } }))
    return { app, dispatch }
  }

  it.each([
    { status: 'disabled', config: {} },
    { status: 'archived', config: {} },
    { status: 'active', config: { userAccessMode: 'allowlist', allowedUserIds: ['OTHER'] } },
    { status: 'active', config: { userAccessMode: 'blocklist', blockedUserIds: ['U123'] } },
  ])('does not trigger or claim unauthorized posts: %j', async ({ status, config }) => {
    const { app, dispatch } = workflowApp(config, status)
    await request(app).post('/webhook/slack/00000000-0000-4000-a000-000000000001').send(slackPost()).expect(200)
    await vi.waitFor(() => expect(mockGetChannelForWebhook).toHaveBeenCalled())
    await new Promise(resolve => setImmediate(resolve))
    expect(dispatch).not.toHaveBeenCalled()
    expect(claimChannelEvent).not.toHaveBeenCalled()
  })

  it.each([
    {},
    { userAccessMode: 'allowlist', allowedUserIds: ['U123'] },
    { userAccessMode: 'allowlist', allowedUserIds: [] },
    { userAccessMode: 'blocklist', blockedUserIds: ['OTHER'] },
  ])('dispatches authorized unmentioned posts without chat capability: %j', async config => {
    const { app, dispatch } = workflowApp(config)
    await request(app).post('/webhook/slack/00000000-0000-4000-a000-000000000001').send(slackPost()).expect(200)
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce())
    expect(claimChannelEvent).toHaveBeenCalledOnce()
  })

  it.each(['', 'Attached is the report'])('dispatches native file_share messages with text %j', async text => {
    const { app, dispatch } = workflowApp({ userAccessMode: 'allowlist', allowedUserIds: ['U123'] })
    await request(app).post('/webhook/slack/00000000-0000-4000-a000-000000000001').send(slackPost({
      subtype: 'file_share', text, files: [{
        id: 'F123', name: 'report.pdf', mimetype: 'application/pdf', size: 1234,
        url_private: 'https://files.slack.com/secret', url_private_download: 'https://files.slack.com/secret-download',
      }],
    })).expect(200)
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce())
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      text: text || null, actorId: 'U123',
      payload: expect.objectContaining({
        message_id: '1710000000.000001', text,
        files: [{ name: 'report.pdf', mime_type: 'application/pdf', size_bytes: 1234 }],
      }),
    }))
    expect(JSON.stringify(dispatch.mock.calls)).not.toContain('secret')
  })

  it.each(['message_changed', 'message_deleted', 'message_replied', 'channel_join', 'channel_leave', 'channel_topic'])
    ('does not trigger on Slack %s lifecycle events', async subtype => {
      const { app, dispatch } = workflowApp()
      await request(app).post('/webhook/slack/00000000-0000-4000-a000-000000000001').send(slackPost({
        subtype,
        message: { type: 'message', user: 'U123', text: 'edited post', ts: '1710000000.000001' },
        previous_message: { type: 'message', user: 'U123', text: 'old post', ts: '1710000000.000001' },
        deleted_ts: '1710000000.000001',
      })).expect(200)
      await new Promise(resolve => setImmediate(resolve))
      expect(dispatch).not.toHaveBeenCalled()
      expect(claimChannelEvent).not.toHaveBeenCalled()
    })

  it.each(['00000000-0000-4000-a000-000000000001', 'REPLACE-AFTER-CONNECT'])('responds to url_verification challenge at %s before credentials exist', async (channelId) => {
    const app = createTestApp('/webhook/slack', slackRoutes(options))

    const res = await request(app)
      .post(`/webhook/slack/${channelId}`)
      .send({ type: 'url_verification', challenge: 'test_challenge' })

    expect(res.status).toBe(200)
    expect(res.body.challenge).toBe('test_challenge')
    expect(integrationStore.getByChannelForWebhook).not.toHaveBeenCalled()
  })

  it('rejects the manifest placeholder before integration lookup', async () => {
    const app = createTestApp('/webhook/slack', slackRoutes(options))
    await request(app)
      .post('/webhook/slack/REPLACE-AFTER-CONNECT')
      .send({ type: 'event_callback', event: { type: 'message', text: 'hi' } })
      .expect(404)
    expect(integrationStore.getByChannelForWebhook).not.toHaveBeenCalled()
    expect(mockVerifySignature).not.toHaveBeenCalled()
    expect(integrationStore.touchLastEventAt).not.toHaveBeenCalled()
  })

  it('returns 404 when no integration found', async () => {
    const app = createTestApp('/webhook/slack', slackRoutes(options))
    integrationStore.getByChannelForWebhook.mockResolvedValueOnce(null)

    const res = await request(app)
      .post('/webhook/slack/00000000-0000-4000-a000-000000000001')
      .send({ event: { type: 'message', text: 'hi' } })

    expect(res.status).toBe(404)
  })

  it('returns 401 when signature is invalid', async () => {
    const app = createTestApp('/webhook/slack', slackRoutes(options))
    integrationStore.getByChannelForWebhook.mockResolvedValueOnce({
      id: 'int_1',
      credentials: { bot_token: 'xoxb-test', signing_secret: 'secret' },
      botUserId: 'B123',
    })
    mockVerifySignature.mockReturnValueOnce(false)

    const res = await request(app)
      .post('/webhook/slack/00000000-0000-4000-a000-000000000001')
      .set('x-slack-signature', 'bad')
      .set('x-slack-request-timestamp', '12345')
      .send({ event: { type: 'message', text: 'hi' } })

    expect(res.status).toBe(401)
  })

  it('returns 200 and processes message on valid request', async () => {
    const app = createTestApp('/webhook/slack', slackRoutes(options))
    integrationStore.getByChannelForWebhook.mockResolvedValueOnce({
      id: 'int_1',
      credentials: { bot_token: 'xoxb-test', signing_secret: 'secret' },
      botUserId: 'B123',
    })
    mockVerifySignature.mockReturnValueOnce(true)
    // The route resolves the answering assistant from the channel: an active
    // chat-capable channel + a default routing row.
    mockGetChannelForWebhook.mockResolvedValueOnce({
      id: 'a_1',
      status: 'active',
      enabledCapabilities: ['chat', 'broadcast'],
    } as never)
    mockResolveAssistantForSurface.mockResolvedValueOnce('asst_1')
    mockResolveRoutingForSurface.mockResolvedValueOnce({
      id: 'ca_1',
      channelId: 'a_1',
      assistantId: 'asst_1',
      externalSurfaceId: null,
      modelAlias: 'standard',
      createdAt: new Date('2026-05-18T00:00:00Z'),
    })

    const res = await request(app)
      .post('/webhook/slack/00000000-0000-4000-a000-000000000001')
      .set('x-slack-signature', 'v0=valid')
      .set('x-slack-request-timestamp', String(Math.floor(Date.now() / 1000)))
      .send({
        event: {
          type: 'message',
          text: 'hello',
          user: 'U123',
          channel: 'C456',
        },
      })

    // Slack webhook should ACK immediately with 200
    expect(res.status).toBe(200)
  })

  // ── Pipeline B ingest producer (webhook → engine → Episode) ────
  //
  // The route's third best-effort fire-and-forget — after touchLastEventAt
  // and the workflow event dispatcher. Gated on the channel's `'ingest'`
  // capability; bot traffic, drops, and filter-misses resolve to a no-op
  // inside the ingestor itself.

  describe('Pipeline B ingest dispatch', () => {
    // Per-message recipient — what dispatchSlackIngest hands the ingestor.
    const ingest = vi.fn(async () => null)
    const slackWebhookIngestor = { ingest }
    const ingestOpts = { ...options, slackWebhookIngestor } as typeof options & {
      slackWebhookIngestor: { ingest: typeof ingest }
    }

    beforeEach(() => {
      ingest.mockReset()
      ingest.mockResolvedValue(null)
    })

    function validEvent(extra: Record<string, unknown> = {}) {
      return {
        type: 'event_callback',
        team_id: 'T100',
        event: {
          type: 'message',
          text: 'hello team',
          user: 'U123',
          channel: 'C456',
          ts: '1700000000.000100',
          ...extra,
        },
      }
    }

    function setupValidIntegration() {
      integrationStore.getByChannelForWebhook.mockResolvedValue({
        id: 'int_1',
        credentials: { bot_token: 'xoxb-test', signing_secret: 'secret' },
        botUserId: 'B123',
        // Paired connector_instance (migration 182). Without this the
        // ingest dispatcher would attempt lazy provisioning against the
        // real DB and bail.
        connectorInstanceId: 'ci_test_1',
      })
      mockVerifySignature.mockReturnValue(true)
      mockResolveAssistantForSurface.mockResolvedValue('asst_1')
      mockResolveRoutingForSurface.mockResolvedValue({
        id: 'ca_1',
        channelId: 'a_1',
        assistantId: 'asst_1',
        externalSurfaceId: null,
        modelAlias: 'standard',
        createdAt: new Date('2026-05-18T00:00:00Z'),
      })
    }

    /** Let the fire-and-forget ingest promise resolve before asserting. */
    async function flushMicrotasks() {
      await new Promise((resolve) => setImmediate(resolve))
      await new Promise((resolve) => setImmediate(resolve))
    }

    it('calls ingestor.ingest with normalized payload when ingest capability is enabled', async () => {
      setupValidIntegration()
      mockGetChannelForWebhook.mockResolvedValue({
        id: 'a_1',
        workspaceId: 'w_1',
        status: 'active',
        enabledCapabilities: ['chat', 'broadcast', 'ingest'],
      } as never)
      // findAssistantById is mocked via the global mock — supply a return.
      const usersModule = await import('../../db/users.js')
      vi.mocked(usersModule.findAssistantById).mockResolvedValue({
        id: 'asst_1',
        name: 'Test',
        ownerUserId: 'u_owner',
        workspaceId: 'w_1',
        defaultModelAlias: 'gemini-flash',
        systemPrompt: null,
        clearance: 'internal',
      } as never)

      const app = createTestApp('/webhook/slack', slackRoutes(ingestOpts))
      const res = await request(app)
        .post('/webhook/slack/00000000-0000-4000-a000-000000000001')
        .set('x-slack-signature', 'v0=valid')
        .set('x-slack-request-timestamp', String(Math.floor(Date.now() / 1000)))
        .send(validEvent())

      expect(res.status).toBe(200)
      await flushMicrotasks()
      expect(ingest).toHaveBeenCalledTimes(1)
      const ingestCall = ingest.mock.calls[0] as unknown as [Record<string, unknown>]
      expect(ingestCall[0]).toMatchObject({
        workspaceId: 'w_1',
        userId: 'u_owner',
        assistantId: 'asst_1',
        teamId: 'T100',
        channelId: 'C456',
        ts: '1700000000.000100',
        userSlackId: 'U123',
        text: 'hello team',
        isBot: false,
      })
    })

    it('does NOT call ingestor when ingest capability is missing', async () => {
      setupValidIntegration()
      mockGetChannelForWebhook.mockResolvedValue({
        id: 'a_1',
        workspaceId: 'w_1',
        status: 'active',
        enabledCapabilities: ['chat', 'broadcast'],
      } as never)

      const app = createTestApp('/webhook/slack', slackRoutes(ingestOpts))
      const res = await request(app)
        .post('/webhook/slack/00000000-0000-4000-a000-000000000001')
        .set('x-slack-signature', 'v0=valid')
        .set('x-slack-request-timestamp', String(Math.floor(Date.now() / 1000)))
        .send(validEvent())

      expect(res.status).toBe(200)
      await flushMicrotasks()
      expect(ingest).not.toHaveBeenCalled()
    })

    it('does NOT call ingestor for bot-authored events', async () => {
      setupValidIntegration()
      mockGetChannelForWebhook.mockResolvedValue({
        id: 'a_1',
        workspaceId: 'w_1',
        status: 'active',
        enabledCapabilities: ['chat', 'broadcast', 'ingest'],
      } as never)

      const app = createTestApp('/webhook/slack', slackRoutes(ingestOpts))
      const res = await request(app)
        .post('/webhook/slack/00000000-0000-4000-a000-000000000001')
        .set('x-slack-signature', 'v0=valid')
        .set('x-slack-request-timestamp', String(Math.floor(Date.now() / 1000)))
        .send(
          validEvent({
            bot_id: 'B999',
            user: undefined,
          }),
        )

      expect(res.status).toBe(200)
      await flushMicrotasks()
      expect(ingest).not.toHaveBeenCalled()
    })

    it('does NOT ingest an app_mention twin (deduped against the message.* event)', async () => {
      // Slack delivers a `<@bot>` message as TWO separate events — a `message.*`
      // event AND an `app_mention` event with the same ts. The `message.*` event
      // already covers ingest, so the `app_mention` twin must be dropped or the
      // same message is double-materialized (extra extraction + duplicate
      // entities — the 2026-06-30 prod finding). Full happy-path setup so that,
      // WITHOUT the dedup guard, ingest would fire — the not-called assertion is
      // the regression. The `message`-event positive case is covered above.
      setupValidIntegration()
      mockGetChannelForWebhook.mockResolvedValue({
        id: 'a_1',
        workspaceId: 'w_1',
        status: 'active',
        enabledCapabilities: ['chat', 'broadcast', 'ingest'],
      } as never)
      const usersModule = await import('../../db/users.js')
      vi.mocked(usersModule.findAssistantById).mockResolvedValue({
        id: 'asst_1',
        name: 'Test',
        ownerUserId: 'u_owner',
        workspaceId: 'w_1',
        defaultModelAlias: 'gemini-flash',
        systemPrompt: null,
        clearance: 'internal',
      } as never)

      const app = createTestApp('/webhook/slack', slackRoutes(ingestOpts))
      const res = await request(app)
        .post('/webhook/slack/00000000-0000-4000-a000-000000000001')
        .set('x-slack-signature', 'v0=valid')
        .set('x-slack-request-timestamp', String(Math.floor(Date.now() / 1000)))
        .send(validEvent({ type: 'app_mention', text: '<@B123> hello team' }))

      expect(res.status).toBe(200)
      await flushMicrotasks()
      expect(ingest).not.toHaveBeenCalled()
    })
  })
})

// ── Edit-to-retry targets the message being answered, never the channel ──
//
// `activeAbortControllers` is keyed by channel, so an `isEdit` inbound used
// to abort WHATEVER turn was running there. On 2026-08-18 a link-unfurl
// `message_changed` on the user's next message killed an in-flight "yes"
// confirmation ("Something went wrong. Please try again."). The adapter now
// drops non-edit `message_changed` events, and the route only aborts when
// the edited message IS the one the loop is answering.
describe('[COMP:api/slack-route] shouldAbortForEdit', () => {
  const running = (messageId?: string) => ({ controller: new AbortController(), messageId })

  it('aborts when the edited message is the one being answered', () => {
    expect(shouldAbortForEdit(running('1.100'), '1.100')).toBe(true)
  })

  it('does NOT abort an unrelated running turn', () => {
    expect(shouldAbortForEdit(running('1.100'), '1.200')).toBe(false)
  })

  it('never aborts on an unknown id on either side', () => {
    expect(shouldAbortForEdit(running(undefined), '1.100')).toBe(false)
    expect(shouldAbortForEdit(running('1.100'), undefined)).toBe(false)
    expect(shouldAbortForEdit(running(undefined), undefined)).toBe(false)
  })
})

describe('[COMP:api/slack-route] Slack thread session scope', () => {
  const incoming = (over: Partial<{
    channelId: string
    messageId: string
    replyToMessageId: string
  }> = {}) => ({
    channelId: 'C123',
    messageId: '100.001',
    replyToMessageId: undefined,
    ...over,
  })

  it('opens a different session for each top-level thread root', () => {
    expect(resolveSlackThreadScope(incoming({ messageId: '100.001' }), true)).toEqual({
      threadTs: '100.001',
      sessionChannelId: 'C123:thread:100.001',
    })
    expect(resolveSlackThreadScope(incoming({ messageId: '100.002' }), true)).toEqual({
      threadTs: '100.002',
      sessionChannelId: 'C123:thread:100.002',
    })
  })

  it('resumes every reply on its parent thread session', () => {
    expect(resolveSlackThreadScope(incoming({
      messageId: '100.099',
      replyToMessageId: '100.001',
    }), true)).toEqual({
      threadTs: '100.001',
      sessionChannelId: 'C123:thread:100.001',
    })
  })

  it('keeps channel-level identity when thread replies are disabled', () => {
    expect(resolveSlackThreadScope(incoming(), false)).toEqual({
      threadTs: undefined,
      sessionChannelId: 'C123',
    })
  })
})

describe('[COMP:api/slack-route] realtime thread addressing', () => {
  const target = {
    id: 'target-1',
    workspaceId: 'w-1',
    assistantId: 'a-1',
    channelType: 'slack',
    conversationRef: 'C123',
    threadRef: '100.001',
    taskIds: ['task-1'],
    contextText: 'Daily workflow task',
    expiresAt: new Date('2099-01-01T00:00:00Z'),
    createdByUserId: 'u-1',
    createdAt: new Date(),
    updatedAt: new Date(),
  }

  it('admits an unmentioned reply only when the exact active target exists', async () => {
    const findActive = vi.fn(async () => target)
    const result = await resolveSlackAddressing({
      incoming: {
        channelId: 'C123',
        replyToMessageId: '100.001',
        isGroupChat: true,
        isMentioned: false,
      },
      requireMention: true,
      workspaceId: 'w-1',
      assistantId: 'a-1',
      targetStore: { findActive } as never,
    })
    expect(result).toEqual({ accepted: true, target })
    expect(findActive).toHaveBeenCalledWith({
      workspaceId: 'w-1',
      assistantId: 'a-1',
      channelType: 'slack',
      conversationRef: 'C123',
      threadRef: '100.001',
    })
  })

  it('keeps the ordinary mention gate when no active target exists', async () => {
    const result = await resolveSlackAddressing({
      incoming: {
        channelId: 'C123',
        replyToMessageId: '100.001',
        isGroupChat: true,
        isMentioned: false,
      },
      requireMention: true,
      workspaceId: 'w-1',
      assistantId: 'a-1',
      targetStore: { findActive: vi.fn(async () => null) } as never,
    })
    expect(result).toEqual({ accepted: false, target: null })
  })
})

// ── Link-first sender resolution ────────────────────────────────
//
// The 2026-08-18 Ken incident: a Slack profile email that is NOT the email
// of the account the person actually uses routed every Slack turn to a
// non-member of the workspace, so workflows/tasks read as empty. The
// designed remedy (link code -> linked_identities) was written but never
// READ on the inbound path. These pin the order: link first (scoped by the
// bindsHere rule), then the profile-email path; unavailable identity never borrows the owner.
describe('[COMP:api/slack-route] resolveSlackSender', () => {
  const base = {
    slackUserId: 'U_KEN',
    assistantId: 'asst_1',
    ownerId: 'owner_1',
    workspaceId: 'ws_1',
    fetchProfile: vi.fn(async () => ({ email: 'ken@company.example', displayName: 'Ken' })),
  }
  const emailPathUser = { user: { id: 'u_company_email' } as never, isIdentified: true }

  it('honours a link that binds here and skips the email path', async () => {
    const resolveByEmail = vi.fn(async () => emailPathUser)
    const ensureMember = vi.fn(async () => undefined)
    const out = await resolveSlackSender({
      ...base,
      linkedAccountStore: { findByProvider: vi.fn(async () => ({ userId: 'u_gmail', assistantId: null })) } as never,
      channelUserStore: {} as never,
      deps: {
        linkBindsHere: vi.fn(async () => true),
        findUser: vi.fn(async (id: string) => ({ id })),
        ensureMember,
        resolveByEmail: resolveByEmail as never,
      },
    })
    expect(out).toEqual({ userId: 'u_gmail', isIdentified: true, link: { userId: 'u_gmail', assistantId: null } })
    expect(ensureMember).toHaveBeenCalledWith('asst_1', 'u_gmail')
    expect(resolveByEmail).not.toHaveBeenCalled()
  })

  it('falls through to the email path when the link does not bind here', async () => {
    const resolveByEmail = vi.fn(async () => emailPathUser)
    const out = await resolveSlackSender({
      ...base,
      linkedAccountStore: { findByProvider: vi.fn(async () => ({ userId: 'u_other_tenant', assistantId: 'asst_other' })) } as never,
      channelUserStore: {} as never,
      deps: {
        linkBindsHere: vi.fn(async () => false),
        findUser: vi.fn(async (id: string) => ({ id })),
        ensureMember: vi.fn(async () => undefined),
        resolveByEmail: resolveByEmail as never,
      },
    })
    expect(out).toEqual({ userId: 'u_company_email', isIdentified: true })
    expect(resolveByEmail).toHaveBeenCalledTimes(1)
  })

  it('uses the email path when no link exists', async () => {
    const resolveByEmail = vi.fn(async () => emailPathUser)
    const out = await resolveSlackSender({
      ...base,
      linkedAccountStore: { findByProvider: vi.fn(async () => null) } as never,
      channelUserStore: {} as never,
      deps: { resolveByEmail: resolveByEmail as never, ensureMember: vi.fn(async () => undefined) },
    })
    expect(out?.userId).toBe('u_company_email')
    expect(out?.link).toBeUndefined()
  })

  it('a failing link lookup degrades to the email path, never to a dropped turn', async () => {
    const resolveByEmail = vi.fn(async () => emailPathUser)
    const out = await resolveSlackSender({
      ...base,
      linkedAccountStore: { findByProvider: vi.fn(async () => { throw new Error('db down') }) } as never,
      channelUserStore: {} as never,
      deps: { resolveByEmail: resolveByEmail as never },
    })
    expect(out?.userId).toBe('u_company_email')
  })

  it('retains a successfully resolved shadow as the actual actor', async () => {
    const out = await resolveSlackSender({ ...base, channelUserStore: {} as never,
      deps: { resolveByEmail: vi.fn(async () => ({ user: { id: 'shadow-actor' }, isIdentified: false })) as never } })
    expect(out).toEqual({ userId: 'shadow-actor', isIdentified: false })
  })

  it('returns no execution identity when both identity lookup paths fail', async () => {
    const out = await resolveSlackSender({ ...base,
      linkedAccountStore: { findByProvider: vi.fn(async () => { throw new Error('offline') }) } as never,
      channelUserStore: {} as never,
      deps: { resolveByEmail: vi.fn(async () => { throw new Error('offline') }) as never },
    })
    expect(out).toBeNull()
  })

  it('returns no execution identity when neither identity store is wired', async () => {
    const out = await resolveSlackSender({ ...base })
    expect(out).toBeNull()
  })
})

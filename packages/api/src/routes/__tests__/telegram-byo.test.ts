import { findTelegramConversationContext } from '../../telegram-conversation-context.js'
vi.mock('../../telegram-conversation-context.js', () => ({ findTelegramConversationContext: vi.fn(async () => null), assertTelegramConversationCurrent: vi.fn(async () => {}) }))
import { telegramRecordingEnabled, admitTelegramRecording } from '../../channel-recording.js'
vi.mock('../../channel-recording.js', () => ({
  telegramRecordingEnabled: vi.fn(async () => true),
  admitTelegramRecording: vi.fn(async (input) => ({ policy: { id: 'policy', destination: 'personal', revision: 1 },
    session: { id: 'personal-recording', userId: 'connector-owner', visibility: 'personal' }, ownerUserId: 'connector-owner', workspaceId: 'workspace_1' })),
}))
import { hasTelegramWorkspaceConversationBinding } from '../../telegram-conversation-admission.js'
vi.mock('../../telegram-conversation-admission.js', async original => ({ ...await original<typeof import('../../telegram-conversation-admission.js')>(), hasTelegramWorkspaceConversationBinding: vi.fn(async () => true) }))
import { expectMentionMatches } from './incoming-event-assertions.js'
import { dispatchIncomingMessageEvent } from '../../message-events.js'
import { archiveProviderMessageId, normalizeInboundChatMessage } from '../../chat-archive/normalize.js'
import { createHash } from 'node:crypto'
vi.mock('../../message-events.js', () => ({ dispatchIncomingMessageEvent: vi.fn(async () => {}) }))
const { archiveUnroutedInbound, resolveChatArchiveInstanceId, archiveOwnerQuery } = vi.hoisted(() => ({
  archiveUnroutedInbound: vi.fn(async (_input: unknown) => {}),
  resolveChatArchiveInstanceId: vi.fn(async (_input: unknown) => 'archive_instance_1'),
  archiveOwnerQuery: vi.fn(async () => ({ rows: [{ ownerUserId: 'archive_owner_1' }] })),
}))
vi.mock('../../chat-archive/live-writer.js', async (original) => ({
  ...await original<typeof import('../../chat-archive/live-writer.js')>(),
  archiveUnroutedInbound, resolveChatArchiveInstanceId,
}))
vi.mock('../../db/client.js', async (original) => ({
  ...await original<typeof import('../../db/client.js')>(), query: archiveOwnerQuery,
}))

vi.mock('../../context-scope/delivery-authority.js', async (original) => ({ ...(await original<typeof import('../../context-scope/delivery-authority.js')>()), createDeliveryAudienceEnvelopeResolver: vi.fn() }))
vi.mock('../../context-scope/resolve-turn-scope.js', async (original) => ({ ...(await original<typeof import('../../context-scope/resolve-turn-scope.js')>()), resolveLiveAccessCeilingSystem: vi.fn() }))
// Room convergence has its own suite ([COMP:api/channel-room]); here groups stay unbound.
vi.mock('../../channel-room/room.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../channel-room/room.js')>()),
  resolveRoomBinding: vi.fn(async () => null),
  postToChannelRoom: vi.fn(async () => null),
}))
import type { ChannelQuestionStore } from '../../workflow/channel-questions.js'
import { channelQuestionActions, resolveChannelQuestion } from '../channel-questions.js'
import { channelConfirmations, type ChannelInteractionScope } from '../channel-interactions.js'
import type { IncomingMessage, OutgoingAction } from '@use-brian/channels'
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import request from 'supertest'
import { createTestApp } from './helpers.js'
import { TelegramApiError } from '@use-brian/channels'
import { createDeliveryAudienceEnvelopeResolver } from '../../context-scope/delivery-authority.js'
import { resolveLiveAccessCeilingSystem } from '../../context-scope/resolve-turn-scope.js'
import { CUSTOM_MODEL_IMAGE_REJECTION } from '../_channel-error-text.js'
import { channelUserErrorText } from '../_channel-error-text.js'
import { AuthorityChangedError } from '../../context-scope/authority-lease.js'
import { processChannelMessage, type ChannelHooks } from '../channel-pipeline.js'
import type { OutgoingMessage } from '@use-brian/channels'
import type { ToolConfirmationRequest, ConfirmationResolver } from '@use-brian/agent-runtime/mcp/types.js'

/**
 * [COMP:api/telegram-byo-route]
 *
 * Focused coverage for the BYO Telegram webhook route. These tests exercise
 * the end-to-end path from an inbound Telegram `update` object to the
 * channel-pipeline call, asserting the forum-topic behaviour documented in
 * docs/architecture/channels/adapter-pattern.md → "Telegram forum topics":
 *
 *   - Forum supergroup messages carry `chat.id:topic:<thread_id>` in
 *     `incoming.channelId`, so sessions, chat locks and group-chat context
 *     partition per topic.
 *   - Non-forum supergroups keep the bare chat id even when the Telegram
 *     update happens to include `message_thread_id` (reply chains aren't
 *     real topics).
 *   - The adapter callback on `hooks.sendResponse` targets the same
 *     topic-qualified channel id, which is what makes the Telegram API call
 *     include `message_thread_id` on the outbound reply.
 */

vi.mock('../../workflow/channel-questions.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../workflow/channel-questions.js')>(),
  createChannelQuestionStore: () => ({ find: async () => [], isQuestionMessage: async () => false }),
}))

// Neither discussion routing nor group media intake may use legacy stores.
afterEach(() => {
  expect(archiveOwnerQuery.mock.calls.flat().join(' ')).not.toMatch(/telegram_channel_posts|telegram_discussion_roots|channel_media_receipts/i)
})

// ── Mocks ───────────────────────────────────────────────────────

// Capture adapter.leaveChat calls for the group add-protection tests.
const leaveChatCalls: string[] = []
const mediaDownloadCalls: string[] = []
const mediaResolveCalls: string[] = []
const confirmationOrder: string[] = []

// Capture createTelegramApi().setWebhook calls so the legacy-URL self-heal
// path can be asserted without touching api.telegram.org.
let linkedDiscussionChatId: number | undefined
let chatLookupFails = false
let useRealTelegramSend = false
const setWebhookCalls: Array<{ url: string; secret: string }> = []

// Overridable so a test can fail the DOWNLOAD leg the way Telegram actually
// does (a 5xx from its own file service) and assert the turn blames Telegram
// rather than the transcriber. Reset in beforeEach.
const DEFAULT_DOWNLOAD_VOICE = async () => ({
  buffer: Buffer.from('voice'),
  mime: 'audio/ogg; codecs=opus',
})
let downloadVoiceImpl: () => Promise<{ buffer: Buffer; mime: string }> = DEFAULT_DOWNLOAD_VOICE
let mediaDownloadError: Error | undefined

const { mergeShadowUser } = vi.hoisted(() => ({
  mergeShadowUser: vi.fn(async () => ({ merged: false })),
}))

vi.mock('../../db/linked-accounts.js', () => ({ mergeShadowUser }))

// Use the real Telegram adapter so parseIncoming runs the real topic-encoding
// logic (we want to assert the route's behaviour on real parse output), but
// stub out the network-touching bits.
vi.mock('@use-brian/channels', async () => {
  const actual = await vi.importActual<typeof import('@use-brian/channels')>('@use-brian/channels')
  return {
    ...actual,
    verifyTelegramWebhook: vi.fn(() => true),
    validateTelegramCredentials: vi.fn(async () => ({
      botId: 1,
      botUsername: 'testbot',
      botFirstName: 'Test Bot',
    })),
    // Stub the bare Telegram API client — used by the route's legacy-URL
    // self-heal to re-register the webhook. The real impl hits
    // api.telegram.org which fails in unit tests; capture the calls so
    // tests can assert the new URL was issued.
    createTelegramApi: vi.fn(() => ({
      getChat: vi.fn(async (id: string) => {
        if (chatLookupFails) throw new Error('chat metadata unavailable')
        return { id: Number(id), type: 'supergroup', linked_chat_id: linkedDiscussionChatId }
      }),
      setWebhook: vi.fn(async (url: string, secret: string) => {
        setWebhookCalls.push({ url, secret })
      }),
    })),
    // Wrap the real factory so parseMessage logic stays real, but every
    // network-touching method is stubbed. `leaveChat` records calls for
    // the add-protection assertions.
    createTelegramAdapter: (opts: Parameters<typeof actual.createTelegramAdapter>[0]) => {
      const real = actual.createTelegramAdapter(opts)
      const realSendMessage = real.sendMessage.bind(real)
      return Object.assign(real, {
        sendMessage: vi.fn(async (channelId: string, message: OutgoingMessage) => {
          adapterSendCalls.push({ channelId, ...message })
          if (adapterSendFailure) throw adapterSendFailure
          if (useRealTelegramSend) return realSendMessage(channelId, message)
          return 'msg_stub'
        }),
        answerCallbackQuery: vi.fn(async () => { confirmationOrder.push('ack') }),
        sendStatus: vi.fn(async () => {
          adapterStatusCalls++
          return adapterStatusPending ? await adapterStatusPending : 'status_stub'
        }),
        sendTypingIndicator: vi.fn(async () => {}),
        editMessage: vi.fn(async (...args: unknown[]) => { adapterEditCalls.push(args) }),
        setMessageActions: vi.fn(async (...args: unknown[]) => { adapterActionCalls.push(args) }),
        deleteMessage: vi.fn(async (...args: unknown[]) => {
          adapterDeleteCalls.push(args)
          if (adapterDeleteFailure) throw adapterDeleteFailure
          await adapterDeletePending
        }),
        reactToMessage: vi.fn(async () => {}),
        leaveChat: vi.fn(async (chatId: string) => { leaveChatCalls.push(chatId) }),
        // Stub the network-touching media helpers — the real impl calls
        // api.telegram.org which fails fast in unit tests but adds noise.
        // `downloadMedia` echoes the file_id into the buffer so tests can
        // assert each photo of a media group flowed through independently.
        downloadVoice: vi.fn(() => downloadVoiceImpl()),
        resolveFileUrl: vi.fn(async (fileId: string) => {
          mediaResolveCalls.push(fileId)
          return `https://telegram.test/${fileId}`
        }),
        downloadMedia: vi.fn(async (fileId: string) => {
          mediaDownloadCalls.push(fileId)
          if (mediaDownloadError) throw mediaDownloadError
          return { buffer: Buffer.from(`bytes-of-${fileId}`), mime: 'image/jpeg', name: `${fileId}.jpg` }
        }),
      })
    },
  }
})

// Team-store helper mock — the route calls this when checking if the adder
// is a team owner/admin for team-scoped assistants.
const teamRoleCalls: Array<{ userId: string; workspaceId: string }> = []
let teamRoleResponse: 'owner' | 'admin' | 'member' | null = null
vi.mock('../../db/workspace-store.js', () => ({
  getWorkspacePlan: vi.fn(async () => 'pro'),
  getWorkspaceRoleSystem: vi.fn(async (userId: string, workspaceId: string) => {
    teamRoleCalls.push({ userId, workspaceId })
    return teamRoleResponse
  }),
  getWorkspaceMembershipWithClearanceSystem: vi.fn(async () =>
    teamRoleResponse ? { role: teamRoleResponse, clearance: 'confidential' as const } : null),
}))

// billingPartyForAssistant performs a DB query against `teams` to resolve
// the team owner post-089. Route-level tests don't exercise that lookup;
// returning a stable stub keeps the test focused on routing/auth logic.
vi.mock('../../billing-party.js', () => ({
  billingPartyForAssistant: vi.fn(async (a: { ownerUserId: string | null; workspaceId: string | null }) => {
    return a.ownerUserId ?? `team-owner-of-${a.workspaceId}`
  }),
}))

// Capture chat-lock keys for per-topic assertions.
const chatLockCalls: string[] = []
vi.mock('../../db/chat-lock.js', () => ({
  withChatLock: vi.fn(async (key: string, fn: () => Promise<unknown>) => {
    chatLockCalls.push(key)
    return await fn()
  }),
}))

// Capture processChannelMessage calls and invoke sendResponse so we can
// verify the adapter is called with a topic-qualified channel id on reply.
const pipelineCalls: Array<{
  conversationContext?: unknown
  recording?: unknown
  admittedAnswerContext?: { kind: 'continue'; questionAnswer?: string }
  archiveInboundAlreadyPersisted?: boolean
  channelId: string
  interactionScope?: ChannelInteractionScope
  incomingMessage?: IncomingMessage
  questionIntegrationId?: string
  conversationalAnswer?: boolean
  workflowCallback?: { data: string; messageId: string }
  questionStore?: unknown
  userId: string
  actorChannelId?: string | null
  isIdentified: boolean
  senderLinkedIdentity: boolean
  externalGuest: boolean
  externalGuestConnectorTools: boolean
  isGroupChat: boolean
  replyRaw?: unknown
  providerVisibleContext?: string | null
  messageText?: string
  userContentBlocks?: Array<{ type: string; mimeType?: string }>
}> = []
let pipelineError: Error | undefined
let pipelineHookRun: ((hooks: ChannelHooks) => Promise<void>) | undefined
let deliverChannelResponse: typeof import('../channel-pipeline.js')['deliverChannelResponse']
type ProgressDispatch = Parameters<NonNullable<ChannelHooks['onToolProgress']>>[1]
const dispatchProgress: ProgressDispatch = write => write()

beforeAll(async () => {
  // Load before any webhook starts: importing inside the fire-and-forget
  // handler can outlive a test and deliver into the next test's shared state.
  const pipeline = await vi.importActual<typeof import('../channel-pipeline.js')>('../channel-pipeline.js')
  deliverChannelResponse = pipeline.deliverChannelResponse
})

vi.mock('../channel-pipeline.js', () => ({
  processChannelMessage: vi.fn(async (params: {
    conversationContext?: unknown
    recording?: unknown
    admittedAnswerContext?: { kind: 'continue'; questionAnswer?: string }
    archiveInboundAlreadyPersisted?: boolean
    interactionScope?: ChannelInteractionScope
    incomingMessage?: IncomingMessage
    questionIntegrationId?: string
    conversationalAnswer?: boolean
  workflowCallback?: { data: string; messageId: string }
    questionStore?: unknown
    assistant: { id: string }
    channelId: string
    userId: string
    actorChannelId?: string | null
    isIdentified: boolean
    senderLinkedIdentity?: boolean
    externalGuest?: boolean
    externalGuestConnectorTools?: boolean
    isGroupChat: boolean
    replyRaw?: unknown
    providerVisibleContext?: string | null
    messageText?: string
    userContentBlocks?: Array<{ type: string; mimeType?: string }>
    hooks: ChannelHooks
  }) => {
    const binding = params.interactionScope && params.incomingMessage ? {
      integrationId: params.interactionScope.integrationId, assistantId: params.assistant.id,
      userId: params.userId, incoming: params.incomingMessage,
    } : undefined
    // The real central pipeline owns typed-answer resolution and action registration.
    if (!params.admittedAnswerContext && binding && !params.workflowCallback) resolveChannelQuestion(binding)
    pipelineCalls.push({
      conversationContext: params.conversationContext, recording: params.recording,
      archiveInboundAlreadyPersisted: params.archiveInboundAlreadyPersisted,
      admittedAnswerContext: params.admittedAnswerContext,
      interactionScope: params.interactionScope,
      incomingMessage: params.incomingMessage,
      questionIntegrationId: params.questionIntegrationId,
      conversationalAnswer: params.conversationalAnswer,
      workflowCallback: params.workflowCallback,
      questionStore: params.questionStore,
      channelId: params.channelId,
      userId: params.userId,
      actorChannelId: params.actorChannelId,
      isIdentified: params.isIdentified,
      senderLinkedIdentity: params.senderLinkedIdentity === true,
      externalGuest: params.externalGuest === true,
      externalGuestConnectorTools: params.externalGuestConnectorTools === true,
      isGroupChat: params.isGroupChat,
      replyRaw: params.replyRaw,
      providerVisibleContext: params.providerVisibleContext,
      messageText: params.messageText,
      userContentBlocks: params.userContentBlocks,
    })
    if (pipelineHookRun) {
      await pipelineHookRun(params.hooks)
    } else if (pipelineConfirmation) {
      await params.hooks.onToolProgress?.({ type: 'tool_start', id: pipelineConfirmation.toolCallId, name: pipelineConfirmation.toolName }, dispatchProgress)
      pipelineConfirmationDispose = channelConfirmations.register(params.interactionScope!, pipelineConfirmation, pipelineResolver as unknown as ConfirmationResolver)
      await params.hooks.onConfirmationRequired?.(pipelineConfirmation, pipelineResolver as unknown as ConfirmationResolver)
    } else if (pipelineError) {
      await params.hooks.sendError?.(pipelineError)
    } else {
      await deliverChannelResponse({ ...params.hooks, sendResponse: (text, documents, question) =>
        params.hooks.sendResponse(text, documents, question, binding ? channelQuestionActions(binding, question) : undefined),
      }, 'ok', pipelineDocuments, pipelineQuestion)
    }
  }),
}))

vi.mock('../../db/users.js', () => ({
  findAssistantById: vi.fn(async () => ({
    id: 'assistant_1',
    name: 'Test Assistant',
    ownerUserId: 'owner_1',
    workspaceId: null,
    defaultModelAlias: 'gemini-flash',
    systemPrompt: null,
  })),
  findUserById: vi.fn(async () => ({
    id: 'owner_1',
    plan: 'free',
    timezone: 'UTC',
  })),
}))

// Webhook routing resolution — channel-keyed since the channel_integrations
// split. The route resolves the answering assistant via the channel: an
// active chat-capable channel, with `channel_assistants` routing to
// `assistant_1` as the default.
vi.mock('../../db/channels-store.js', () => ({
  getChannelForWebhook: vi.fn(async () => ({
    id: 'channel_1',
    workspaceId: 'ws_1',
    channelType: 'telegram',
    status: 'active',
    enabledCapabilities: ['chat', 'broadcast'],
    displayName: 'Test Telegram',
  })),
  resolveAssistantForSurface: vi.fn(async () => 'assistant_1'),
  resolveRoutingForSurface: vi.fn(async () => ({
    id: 'ca_1',
    channelId: 'channel_1',
    assistantId: 'assistant_1',
    externalSurfaceId: null,
    modelAlias: 'standard',
    createdAt: new Date('2026-05-18T00:00:00Z'),
  })),
  resolveTelegramRoutingForSurface: vi.fn(async () => ({
    id: 'ca_1',
    channelId: 'channel_1',
    assistantId: 'assistant_1',
    externalSurfaceId: null,
    modelAlias: 'standard',
    createdAt: new Date('2026-05-18T00:00:00Z'),
  })),
  resolveAnyRoutingForChannel: vi.fn(async () => ({
    id: 'ca_1',
    channelId: 'channel_1',
    assistantId: 'assistant_1',
    externalSurfaceId: null,
    modelAlias: 'standard',
    createdAt: new Date('2026-05-18T00:00:00Z'),
  })),
}))

vi.mock('../../db/channel-user-store.js', async () => {
  const actual = await vi.importActual<typeof import('../../db/channel-user-store.js')>(
    '../../db/channel-user-store.js',
  )
  return {
    ...actual,
    resolveChannelUser: vi.fn(async () => ({
      user: { id: 'owner_1' },
      isIdentified: true,
    })),
    ensureTrustedChannelWorkspaceMembership: vi.fn(async () => {}),
    fetchTelegramProfile: vi.fn(async () => null),
  }
})

// Capture outbound sendMessage invocations so we can assert the channel id.
type OutgoingTestDocument = { filename: string; mime: string; data: Uint8Array; caption?: string }
const adapterSendCalls: Array<OutgoingMessage & { channelId: string }> = []
const adapterEditCalls: unknown[][] = []
const adapterDeleteCalls: unknown[][] = []
let adapterDeleteFailure: Error | undefined
let adapterDeletePending: Promise<void> | undefined
let adapterSendFailure: Error | undefined
let adapterStatusPending: Promise<string> | undefined
let adapterStatusCalls = 0
const adapterActionCalls: unknown[][] = []
let pipelineConfirmation: ToolConfirmationRequest | undefined
const pipelineResolver = { resolve: vi.fn() }
let pipelineConfirmationDispose: (() => void) | undefined
// Set by a test to make the mocked pipeline hand documents to `sendResponse`
// (the second argument the real pipeline passes at turn_complete).
let pipelineQuestion: { question: string; options?: string[] } | undefined
let pipelineDocuments: OutgoingTestDocument[] | undefined
vi.mock('../../db/chat-lock.js', () => ({
  withChatLock: vi.fn(async (key: string, fn: () => Promise<unknown>) => {
    chatLockCalls.push(key)
    return await fn()
  }),
}))

// Only the save-on-request photo cache (`channel-file-cache.ts`) resolves a
// session in this route's import graph — the pipeline itself is mocked above.
vi.mock('../../db/sessions.js', () => ({
  findOrCreateSession: vi.fn(async () => ({ id: 'byo_sess_1' })),
}))

// The recording lane creates the anchor Episode directly; nothing else in this
// route's import graph reads episodes, so one stub covers the whole file.
vi.mock('../../db/episodes-store.js', () => ({
  createEpisode: vi.fn(async () => ({ id: 'episode_rec_1' })),
}))

// ── Route import (must come after vi.mock calls) ───────────────

import {
  telegramByoRoutes,
  telegramIncomingFailureText,
  withBotAddApproval,
  persistSeenChat,
  telegramLinkBindsHere,
  shouldUseUniversalTelegramIntake,
} from '../telegram-byo.js'
import { findOrCreateSession } from '../../db/sessions.js'
import {
  resolveAnyRoutingForChannel,
  resolveTelegramRoutingForSurface,
} from '../../db/channels-store.js'

const mockFindOrCreateSession = vi.mocked(findOrCreateSession)
const mockResolveAnyRouting = vi.mocked(resolveAnyRoutingForChannel)
const mockResolveTelegramRouting = vi.mocked(resolveTelegramRoutingForSurface)

// ── Test setup ──────────────────────────────────────────────────

function makeIntegrationStore(
  config: Record<string, unknown> = { requireMention: true },
  pinTrustedUsername = true,
) {
  return {
    getByChannelForWebhook: vi.fn(async () => ({
      id: 'integ_1',
      channelId: 'channel_1',
      channelType: 'telegram',
      botUsername: 'testbot',
      botUserId: '999999',
      identityGeneration: 0,
      config,
      credentials: {
        bot_token: 'fake-token',
        webhook_secret: 'webhook-secret',
      },
    })),
    touchLastEventAt: vi.fn(async () => undefined),
    setBotUsername: vi.fn(async () => undefined),
    pinTrustedTelegramUsernameSystem: vi.fn(async () => pinTrustedUsername),
    mergeConfigSystem: vi.fn(async () => undefined),
  }
}

async function postUpdate(
  app: Parameters<typeof request>[0],
  update: Record<string, unknown>,
): Promise<void> {
  // The webhook is mounted at `/:channelId` since the channel_integrations
  // split — the workspace `channels` id, not the assistant id.
  await request(app)
    .post('/webhook/telegram-byo/channel_1')
    .set('x-telegram-bot-api-secret-token', 'webhook-secret')
    .send(update)
}

function flushMicrotasks(): Promise<void> {
  // Route ACKs 200 immediately then processes async — two microtask flushes
  // give findOrCreateSession / processChannelMessage time to complete.
  return new Promise((r) => setImmediate(r))
}

beforeEach(() => {
  const ceiling = { workspaceId: 'ws_1', userId: '', clearance: 'public' as const, compartments: [],
    mutationCompartments: [], projectIds: [], visibilityAssistantIds: null }
  vi.mocked(createDeliveryAudienceEnvelopeResolver).mockReturnValue(async () => ({ allowed: true, source: 'public', ceiling }))
  vi.mocked(resolveLiveAccessCeilingSystem).mockResolvedValue({ ...ceiling, userId: 'owner_1' })
  vi.mocked(findTelegramConversationContext).mockReset().mockResolvedValue(null)
  vi.mocked(admitTelegramRecording).mockClear()
  vi.mocked(telegramRecordingEnabled).mockClear()
  archiveUnroutedInbound.mockClear()
  resolveChatArchiveInstanceId.mockReset().mockResolvedValue('archive_instance_1')
  archiveOwnerQuery.mockReset().mockResolvedValue({ rows: [{ ownerUserId: 'archive_owner_1' }] })
  vi.mocked(hasTelegramWorkspaceConversationBinding).mockReset().mockResolvedValue(true)
  chatLookupFails = false
  linkedDiscussionChatId = undefined
  chatLockCalls.length = 0
  pipelineCalls.length = 0
  adapterSendCalls.length = 0
  pipelineQuestion = undefined
  adapterEditCalls.length = 0
  adapterDeleteCalls.length = 0
  adapterDeleteFailure = undefined
  adapterDeletePending = undefined
  adapterSendFailure = undefined
  adapterStatusPending = undefined
  adapterStatusCalls = 0
  pipelineHookRun = undefined
  adapterActionCalls.length = 0
  pipelineConfirmation = undefined
  pipelineResolver.resolve.mockClear()
  pipelineConfirmationDispose?.()
  pipelineConfirmationDispose = undefined
  pipelineDocuments = undefined
  pipelineError = undefined
  leaveChatCalls.length = 0
  mediaDownloadCalls.length = 0
  mediaResolveCalls.length = 0
  teamRoleCalls.length = 0
  teamRoleResponse = null
  setWebhookCalls.length = 0
  downloadVoiceImpl = DEFAULT_DOWNLOAD_VOICE
  mediaDownloadError = undefined
  mergeShadowUser.mockClear()
})

describe('[COMP:api/telegram-byo-route] compact action details', () => {
  function makeApp() {
    return createTestApp('/webhook/telegram-byo', telegramByoRoutes({
      provider: {} as never, systemPrompt: '', tools: new Map(), memoryStore: {} as never,
      integrationStore: makeIntegrationStore() as never, capabilityStore: {} as never, apiUrl: 'http://test',
    }))
  }

  it.each(['allow', 'deny', 'always_allow', 'always_deny'] as const)('preserves the email when the user chooses %s', async (decision) => {
    const app = makeApp()
    pipelineConfirmation = {
      toolCallId: 'email_1', toolName: 'ImapSendMessage', serverName: 'imap',
      description: 'Send an email', classification: null, allowPersistentApproval: true,
      input: {}, displayLines: ['From: sender@example.com', 'To: recipient@example.com', 'Subject: Receipt', 'Body: Thank you.\nBest regards, Sender', 'Attachment: receipt.pdf'],
    }
    await postUpdate(app, { update_id: 1, message: {
      message_id: 1, from: { id: 42, first_name: 'Alice' }, chat: { id: 42, type: 'private' }, date: 1700000000, text: 'send',
    } })
    await flushMicrotasks()
    const prompt = adapterSendCalls.find((msg) => msg.actions?.some((action) => 'data' in action && action.data === 'mcp_confirm:email_1:allow'))
    expect(prompt?.collapsibleDetails).toContain('Body: Thank you.\nBest regards, Sender')
    expect(prompt?.collapsibleDetails).toContain('Attachment: receipt.pdf')
    const status = adapterSendCalls.find((msg) => msg.ephemeral)
    expect(status?.text).toContain('Imap')
    expect(status?.collapsibleDetails).toBeUndefined()
    await postUpdate(app, { update_id: 2, callback_query: {
      id: 'click_1', from: { id: 42, first_name: 'Alice' }, data: `mcp_confirm:email_1:${decision}`,
      message: { message_id: 10, chat: { id: 42, type: 'private' }, date: 1700000000, text: 'original email' },
    } })
    await flushMicrotasks()
    expect(pipelineResolver.resolve).toHaveBeenCalledWith('email_1', decision, undefined)
    expect(adapterEditCalls).toHaveLength(0)
    expect(adapterActionCalls).toHaveLength(1)
    expect(adapterActionCalls[0].slice(0, 2)).toEqual(['42', '10'])
    const labels = { allow: 'Allowed', deny: 'Denied', always_allow: 'Always allowed', always_deny: 'Always denied' }
    expect(adapterActionCalls[0][2]).toEqual([{ id: 'decision', label: labels[decision], data: `mcp_decision:${decision}` }])
  })

  it('preserves approval previews inside a forum topic', async () => {
    const app = makeApp()
    const dispose = channelConfirmations.register({ channelType: 'telegram', integrationId: 'channel_1',
      conversationId: '-100:topic:42', senderId: '42',
    }, { toolCallId: 'scheduled_email', toolName: 'tool', serverName: 'server', input: {}, classification: null, description: '' }, pipelineResolver as unknown as ConfirmationResolver)
    try {
      await postUpdate(app, { update_id: 3, callback_query: {
        id: 'scheduled_click', from: { id: 42, first_name: 'Alice' }, data: 'mcp_confirm:scheduled_email:allow',
        message: { message_id: 11, chat: { id: -100, type: 'supergroup', is_forum: true }, message_thread_id: 42, date: 1700000000 },
      } })
      await flushMicrotasks()
      expect(pipelineResolver.resolve).toHaveBeenCalledWith('scheduled_email', 'allow', undefined)
      expect(adapterEditCalls).toHaveLength(0)
      expect(adapterActionCalls[0]?.slice(0, 2)).toEqual(['-100:topic:42', '11'])
    } finally { dispose() }
  })

  it.each(['mcp_confirm:expired_email:allow', 'mcp_decision:allow'])('leaves the preview intact for %s', async (data) => {
    await postUpdate(makeApp(), { update_id: 4, callback_query: {
      id: 'click', from: { id: 42, first_name: 'Alice' }, data,
      message: { message_id: 12, chat: { id: 42, type: 'private' }, date: 1700000000, text: 'email preview' },
    } })
    await flushMicrotasks()
    expect(pipelineResolver.resolve).not.toHaveBeenCalled()
    expect(adapterEditCalls).toHaveLength(0)
    expect(adapterActionCalls).toHaveLength(0)
  })
})

describe('[COMP:api/telegram-byo-route] safe error delivery', () => {
  function makeApp() {
    return createTestApp(
      '/webhook/telegram-byo',
      telegramByoRoutes({
        provider: {} as never,
        systemPrompt: '',
        tools: new Map(),
        memoryStore: {} as never,
        integrationStore: makeIntegrationStore() as never,
        capabilityStore: {} as never,
        apiUrl: 'http://test',
      }),
    )
  }

  async function startSyntheticTurn() {
    await postUpdate(makeApp(), {
      update_id: 790,
      message: { message_id: 790, from: { id: 42, first_name: 'Casey' },
        chat: { id: 42, type: 'private' }, date: Math.floor(Date.now() / 1000), text: 'hello' },
    })
  }

  it.each(['reply', 'authority refusal', 'Stop', 'cancellation'] as const)(
    'removes its progress card exactly once on %s and ignores later status', async terminal => {
      let finished = false
      const refusal = new AuthorityChangedError(true)
      refusal.message = 'PRIVATE connector payload; usage limit'
      pipelineHookRun = async hooks => {
        await hooks.onStatus?.('Searching tools')
        try {
          if (terminal === 'reply') await hooks.sendResponse('Synthetic final reply')
          else if (terminal === 'authority refusal') await hooks.sendError(refusal)
          else if (terminal === 'Stop') await hooks.sendResponse('Stopped.')
        } finally { await hooks.onCleanup?.() }
        await hooks.onCleanup?.()
        await hooks.onStatus?.('Late search')
        await hooks.onToolProgress?.({ type: 'tool_start', id: 'late-tool', name: 'mcp_search' }, dispatchProgress)
        finished = true
      }
      await startSyntheticTurn()
      await vi.waitFor(() => expect(finished).toBe(true))
      expect(adapterDeleteCalls).toEqual([['42', 'status_stub']])
      expect(adapterStatusCalls).toBe(1)
      expect(adapterEditCalls).toHaveLength(0)
      expect(adapterSendCalls.map(call => call.text)).toEqual(terminal === 'cancellation' ? [] : [
        terminal === 'reply' ? 'Synthetic final reply' : terminal === 'Stop' ? 'Stopped.' : channelUserErrorText(refusal),
      ])
      expect(JSON.stringify(adapterSendCalls)).not.toContain('PRIVATE')
    },
  )

  it('shows only completed calls below the headline as overlapping calls finish', async () => {
    pipelineHookRun = async hooks => {
      let now = Date.now()
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
      const progress = async (event: Parameters<NonNullable<ChannelHooks['onToolProgress']>>[0]) => {
        now += 1600
        await hooks.onToolProgress!(event, dispatchProgress)
      }
      try {
        await progress({ type: 'tool_start', id: 'history', name: 'readChatHistory' })
        await progress({ type: 'tool_start', id: 'tools', name: 'discoverAvailableTools' })
        await progress({ type: 'tool_result', id: 'tools', results: [
          { type: 'tool_result', toolUseId: 'tools', name: 'discoverAvailableTools', content: 'ok' },
        ] })
        await progress({ type: 'tool_result', id: 'history', results: [
          { type: 'tool_result', toolUseId: 'history', name: 'readChatHistory', content: 'ok' },
        ] })
        await progress({ type: 'tool_start', id: 'more-tools', name: 'discoverAvailableTools' })
      } finally {
        clock.mockRestore()
      }
    }
    await startSyntheticTurn()
    await vi.waitFor(() => expect(adapterEditCalls).toHaveLength(4))
    expect(adapterSendCalls).toMatchObject([{ channelId: '42', ephemeral: true, text: '⏳ Checking chat history', telegramDispatch: { assertCurrent: expect.any(Function) } }])
    expect(adapterEditCalls.map(call => call[2])).toMatchObject([
      { ephemeral: true, text: '⏳ Checking available tools' },
      { ephemeral: true, text: '⏳ Checking chat history', collapsibleDetails: 'Watch more\n✓ Checking available tools' },
      { ephemeral: true, text: '✓ Checking available tools', collapsibleDetails: 'Watch more\n✓ Checking chat history' },
      { ephemeral: true, text: '⏳ Checking available tools', collapsibleDetails: 'Watch more\n✓ Checking chat history\n✓ Checking available tools' },
    ])
  })

  it('admits only actual tool card writes and refuses a revoked edit', async () => {
    let finished = false
    const dispatch = vi.fn<ProgressDispatch>(dispatchProgress)
    const refusal = new AuthorityChangedError(false)
    pipelineHookRun = async hooks => {
      let now = Date.now()
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
      try {
        await hooks.onStatus?.('Searching tools')
        await hooks.onToolProgress!({ type: 'tool_start', id: 'search', name: 'webSearch' }, dispatch)
        await hooks.onToolProgress!({ type: 'tool_input', id: 'search', name: 'webSearch', input: { query: 'fictional observatory' } }, dispatch)
        now += 1600
        await hooks.onToolProgress!({ type: 'tool_input', id: 'search', name: 'mcp_search', input: {} }, dispatch)
        expect(dispatch).toHaveBeenCalledOnce()
        expect(adapterEditCalls).toHaveLength(1)

        dispatch.mockRejectedValueOnce(refusal)
        await expect(hooks.onToolProgress!({ type: 'tool_input', id: 'search', name: 'webSearch', input: { query: 'private observation' } }, dispatch)).rejects.toBe(refusal)
        expect(dispatch).toHaveBeenCalledTimes(2)
        expect(adapterEditCalls).toHaveLength(1)
        await hooks.sendError(refusal)
      } finally {
        clock.mockRestore()
        await hooks.onCleanup?.()
        finished = true
      }
    }
    await startSyntheticTurn()
    await vi.waitFor(() => expect(finished).toBe(true))
    expect(adapterEditCalls[0]?.[2]).toMatchObject({ ephemeral: true, text: '⏳ Searching the web', telegramDispatch: { assertCurrent: expect.any(Function) } })
    expect(adapterDeleteCalls).toEqual([['42', 'status_stub']])
    expect(adapterSendCalls.map(call => call.text)).toEqual([channelUserErrorText(refusal)])
    expect(JSON.stringify(adapterEditCalls)).not.toContain('private observation')
  })

  it('does not write a tool card when Stop closes its queue during admission', async () => {
    let finished = false
    let release!: () => void
    const admission = new Promise<void>(resolve => { release = resolve })
    const dispatch = vi.fn<ProgressDispatch>(async write => { await admission; await write() })
    pipelineHookRun = async hooks => {
      const progress = hooks.onToolProgress!({ type: 'tool_start', id: 'search', name: 'webSearch' }, dispatch)
      await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce())
      await hooks.sendResponse('Stopped.')
      release()
      await progress
      await hooks.onCleanup?.()
      finished = true
    }
    await startSyntheticTurn()
    await vi.waitFor(() => expect(finished).toBe(true))
    expect(adapterSendCalls.map(call => call.text)).toEqual(['Stopped.'])
    expect(adapterEditCalls).toHaveLength(0)
  })

  it('deletes an in-flight card after it gets its id without recreating it from queued status', async () => {
    let resolveStatus!: (id: string) => void
    adapterStatusPending = new Promise(resolve => { resolveStatus = resolve })
    let finished = false
    pipelineHookRun = async hooks => {
      const sending = hooks.onStatus?.('Searching tools')
      await vi.waitFor(() => expect(adapterStatusCalls).toBe(1))
      const queued = hooks.onToolProgress?.({ type: 'tool_start', id: 'queued-tool', name: 'mcp_search' }, dispatchProgress)
      const cleaning = hooks.onCleanup?.()
      resolveStatus('owned-progress')
      await Promise.all([sending, queued, cleaning])
      await hooks.onStatus?.('Late status')
      await hooks.onCleanup?.()
      finished = true
    }
    await startSyntheticTurn()
    await vi.waitFor(() => expect(finished).toBe(true))
    expect(adapterDeleteCalls).toEqual([['42', 'owned-progress']])
    expect(adapterStatusCalls).toBe(1)
    expect(adapterEditCalls).toHaveLength(0)
    expect(adapterSendCalls).toHaveLength(0)
  })

  it.each(['Stop', 'authority refusal'] as const)('finishes %s without waiting for an unresolved status send', async terminal => {
    let resolveStatus!: (id: string) => void
    adapterStatusPending = new Promise(resolve => { resolveStatus = resolve })
    let sending: Promise<void> | undefined
    let finished = false
    pipelineHookRun = async hooks => {
      sending = hooks.onStatus?.('Searching tools')
      await vi.waitFor(() => expect(adapterStatusCalls).toBe(1))
      if (terminal === 'Stop') await hooks.sendResponse('Stopped.')
      else await hooks.sendError(new AuthorityChangedError(true))
      await hooks.onCleanup?.()
      await hooks.onStatus?.('Late status')
      await hooks.onToolProgress?.({ type: 'tool_start', id: 'late-tool', name: 'mcp_search' }, dispatchProgress)
      finished = true
    }
    await startSyntheticTurn()
    await vi.waitFor(() => expect(finished).toBe(true))
    expect(adapterSendCalls.map(call => call.text)).toEqual([
      terminal === 'Stop' ? 'Stopped.' : channelUserErrorText(new AuthorityChangedError(true)),
    ])
    expect(adapterDeleteCalls).toHaveLength(0)
    resolveStatus('late-owned-progress')
    await sending
    await vi.waitFor(() => expect(adapterDeleteCalls).toEqual([['42', 'late-owned-progress']]))
    expect(adapterStatusCalls).toBe(1)
    expect(adapterEditCalls).toHaveLength(0)
  })

  it('does not wait for an unresolved progress deletion before final delivery or cleanup', async () => {
    let resolveDelete!: () => void
    adapterDeletePending = new Promise(resolve => { resolveDelete = resolve })
    let finished = false
    pipelineHookRun = async hooks => {
      await hooks.onStatus?.('Searching tools')
      await hooks.sendResponse('Synthetic final reply')
      await hooks.onCleanup?.()
      finished = true
    }
    await startSyntheticTurn()
    await vi.waitFor(() => expect(finished).toBe(true))
    expect(adapterDeleteCalls).toEqual([['42', 'status_stub']])
    expect(adapterSendCalls.map(call => call.text)).toEqual(['Synthetic final reply'])
    resolveDelete()
    await flushMicrotasks()
  })

  it('still delivers the final reply when progress deletion fails', async () => {
    adapterDeleteFailure = new Error('Synthetic status deletion failure')
    let finished = false
    pipelineHookRun = async hooks => {
      await hooks.onStatus?.('Searching tools')
      await hooks.sendResponse('Synthetic final reply')
      await hooks.onCleanup?.()
      finished = true
    }
    await startSyntheticTurn()
    await vi.waitFor(() => expect(finished).toBe(true))
    expect(adapterDeleteCalls).toEqual([['42', 'status_stub']])
    expect(adapterSendCalls.map(call => call.text)).toEqual(['Synthetic final reply'])
  })

  it.each(['reply', 'error'] as const)('cleans up without replacing a failed %s delivery', async delivery => {
    const failure = new Error('Synthetic delivery failure')
    let observed: unknown
    let finished = false
    pipelineHookRun = async hooks => {
      await hooks.onStatus?.('Searching tools')
      adapterSendFailure = failure
      try {
        if (delivery === 'reply') await hooks.sendResponse('Synthetic final reply')
        else await hooks.sendError(new AuthorityChangedError())
      } catch (error) { observed = error }
      finally { await hooks.onCleanup?.() }
      finished = true
    }
    await startSyntheticTurn()
    await vi.waitFor(() => expect(finished).toBe(true))
    expect(observed).toBe(failure)
    expect(adapterDeleteCalls).toEqual([['42', 'status_stub']])
    expect(adapterSendCalls).toHaveLength(1)
  })

  it('uses the same safe authority notice in detached Telegram error handling', () => {
    const error = new AuthorityChangedError(true)
    expect(telegramIncomingFailureText('42', error)).toBe(channelUserErrorText(error))
    expect(telegramIncomingFailureText('-1002000000001', error)).toBe(channelUserErrorText(error))
  })

  it('explains that a custom text-only model cannot inspect an inbound image', async () => {
    // The one shared copy of this sentence — matched by identity in
    // `channelUserErrorText`, so a literal here would drift out of the
    // whitelist the moment the copy is corrected (it was, on 2026-08-19).
    pipelineError = new Error(CUSTOM_MODEL_IMAGE_REJECTION)

    await postUpdate(makeApp(), {
      update_id: 700,
      message: {
        message_id: 700,
        from: { id: 42, first_name: 'Casey', username: 'casey' },
        chat: { id: 42, type: 'private' },
        date: Math.floor(Date.now() / 1000),
        caption: 'Summarize this customer feedback.',
        photo: [{ file_id: 'feedback_screenshot' }],
      },
    })
    await flushMicrotasks()
    await flushMicrotasks()

    expect(pipelineCalls).toHaveLength(1)
    expect(pipelineCalls[0].userContentBlocks).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'image', mimeType: 'image/jpeg' }),
    ]))
    expect(adapterSendCalls.at(-1)?.text).toBe(pipelineError.message)
  })

  it('keeps arbitrary provider errors out of the Telegram reply', async () => {
    pipelineError = new Error(
      'Custom model endpoints currently support text and tools only. Upstream vendor detail that must stay private.',
    )

    await postUpdate(makeApp(), {
      update_id: 701,
      message: {
        message_id: 701,
        from: { id: 42, first_name: 'Casey', username: 'casey' },
        chat: { id: 42, type: 'private' },
        date: Math.floor(Date.now() / 1000),
        text: 'hello',
      },
    })
    await flushMicrotasks()
    await flushMicrotasks()

    expect(adapterSendCalls.at(-1)?.text).toBe('Something went wrong. Please try again.')
  })

  it('explains how an admin can approve an unverified Telegram group', () => {
    expect(telegramIncomingFailureText('-1002000000001', {
      reason: 'delivery_audience_unverified',
      detail: 'unbound',
    })).toBe(
      'Telegram is connected, but this group is not approved for workspace replies. Ask a workspace owner or admin to approve it in Studio > Channels > Group reply access.',
    )
  })

  it('uses the shared access notice in a DM without asking users to repeat possibly saved work', () => {
    const text = telegramIncomingFailureText('42', {
      reason: 'delivery_audience_unverified',
      diagnostic: 'source_held',
      message: 'Private fixture error',
    })
    expect(text).toContain('show the result in this chat')
    expect(text).toContain('check whether it went through')
    expect(text).toContain('before asking again')
    expect(text).not.toMatch(/Please send it again|Private fixture error|source_held/)
  })

  // 2026-09-29: an approved group was told it was "not approved" when the
  // reply actually needed context the approval does not grant.
  it('keeps an existing group approval exactly as an admin configured it', () => {
    const existing = {
      version: 1 as const, channelId: '-100555', audienceType: 'group' as const, clearance: 'internal' as const,
      compartments: ['team:finance'], projectIds: [], recipientUserId: null, expiresAt: null,
      approvedByUserId: 'admin_a', approvedAt: '2026-09-01T00:00:00.000Z',
    }
    const config = { deliveryAudienceBindings: [existing] }
    expect(withBotAddApproval(config, {
      chatId: '-100555', approvedByUserId: 'admin_b', clearance: 'confidential', approvedAt: '2026-10-01T00:00:00.000Z',
    })).toBe(config)
  })

  it('does not tell an approved group it is unapproved', () => {
    expect(telegramIncomingFailureText('-1002000000001:topic:15', {
      reason: 'delivery_audience_unverified',
      detail: 'evidence_exceeds_audience',
    })).toContain('not approved to receive')
  })

  it.each(['source_held', 'source_changed', 'source_unverifiable', 'verification_error', 'shape', 'unknown'])(
    'uses the access-unverified notice for %s even with a historical coarse detail', diagnostic => {
      for (const detail of [undefined, 'unbound', 'evidence_exceeds_audience']) {
        const text = telegramIncomingFailureText('-1002000000001:topic:15', {
          reason: 'delivery_audience_unverified', detail, diagnostic,
          message: 'PRIVATE SQL and source ids', verificationPhase: 'native_proof', verificationSqlstateClass: '57',
        })
        expect(text).toContain("show the result in this chat")
        expect(text).toContain('check whether it went through')
        expect(text).not.toMatch(/not approved|Group reply access|try again|PRIVATE|native_proof|57/)
      }
    },
  )

  it('does not assert missing group approval when the coarse reason and diagnostic are absent', () => {
    expect(telegramIncomingFailureText('-1002000000001', { reason: 'delivery_audience_unverified' }))
      .toContain("show the result in this chat")
  })

  it.each(['binding_expired', 'binding_audience_mismatch', 'binding_approver_not_admin'])(
    'retains approval guidance for proven %s', diagnostic => {
      expect(telegramIncomingFailureText('-1002000000001', { reason: 'delivery_audience_unverified', diagnostic }))
        .toContain('not approved for workspace replies')
    },
  )
})

describe('[COMP:api/telegram-byo-route] OSS owner pairing', () => {
  it('claims a setup code once and links the Telegram sender to the local owner', async () => {
    const code = {
      id: 'code-1',
      userId: 'owner_1',
      assistantId: 'assistant_1',
      code: 'ABC234',
      expiresAt: new Date(Date.now() + 60_000),
      claimedAt: null,
      claimedByProviderId: null,
      createdAt: new Date(),
    }
    const linkCodeStore = {
      findValidCode: vi.fn().mockResolvedValue(code),
      claim: vi.fn().mockResolvedValue(code),
    }
    const linkedAccountStore = {
      upsert: vi.fn().mockResolvedValue({}),
      findByProvider: vi.fn().mockResolvedValue(null),
    }
    const app = createTestApp(
      '/webhook/telegram-byo',
      telegramByoRoutes({
        provider: {} as never,
        systemPrompt: '',
        tools: new Map(),
        memoryStore: {} as never,
        integrationStore: makeIntegrationStore() as never,
        linkedAccountStore: linkedAccountStore as never,
        ownerPairing: { enabled: true, linkCodeStore: linkCodeStore as never },
        capabilityStore: {} as never,
        apiUrl: 'http://test',
      }),
    )

    await postUpdate(app, {
      update_id: 1,
      message: {
        message_id: 10,
        from: { id: 42, first_name: 'Owner', username: 'localowner' },
        chat: { id: 42, type: 'private' },
        date: Math.floor(Date.now() / 1000),
        text: '/start ABC234',
      },
    })
    await flushMicrotasks()
    await flushMicrotasks()

    expect(linkCodeStore.claim).toHaveBeenCalledWith('ABC234', '42')
    expect(linkedAccountStore.upsert).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'owner_1',
      assistantId: 'assistant_1',
      provider: 'telegram',
      providerId: '42',
    }))
    expect(mergeShadowUser).toHaveBeenCalledWith(
      'owner_1',
      '42',
      'telegram',
      expect.objectContaining({ reason: 'link-code' }),
    )
    expect(adapterSendCalls.at(-1)?.text).toContain('as your Use Brian account')
    expect(pipelineCalls).toHaveLength(0)
  })

  it('does not link when the atomic claim has already been won', async () => {
    const candidate = {
      id: 'code-1', userId: 'owner_1', assistantId: 'assistant_1', code: 'ABC234',
    }
    const linkCodeStore = {
      findValidCode: vi.fn().mockResolvedValue(candidate),
      claim: vi.fn().mockResolvedValue(null),
    }
    const linkedAccountStore = {
      upsert: vi.fn(),
      findByProvider: vi.fn().mockResolvedValue(null),
    }
    const app = createTestApp(
      '/webhook/telegram-byo',
      telegramByoRoutes({
        provider: {} as never,
        systemPrompt: '',
        tools: new Map(),
        memoryStore: {} as never,
        integrationStore: makeIntegrationStore() as never,
        linkedAccountStore: linkedAccountStore as never,
        ownerPairing: { enabled: true, linkCodeStore: linkCodeStore as never },
        capabilityStore: {} as never,
        apiUrl: 'http://test',
      }),
    )

    await postUpdate(app, {
      update_id: 2,
      message: {
        message_id: 11,
        from: { id: 43, first_name: 'Imposter' },
        chat: { id: 43, type: 'private' },
        date: Math.floor(Date.now() / 1000),
        text: 'ABC234',
      },
    })
    await flushMicrotasks()
    await flushMicrotasks()

    expect(linkedAccountStore.upsert).not.toHaveBeenCalled()
  })
})

describe('[COMP:api/telegram-byo-route] recording intake', () => {
  /**
   * The route creates the anchor Episode and hands everything else to the
   * `recordingIngest` port. What it hands over is load-bearing: the port owns
   * the `recordings` index row, and `listRecordings` shows `title ?? fileName`,
   * so an intake that drops the name produces a nameless entry even once the
   * row exists. See docs/architecture/media/transcription.md →
   * "The inline channel lane".
   */
  async function runAudioIntake(recordingIngest: {
    surchargeCredits: ReturnType<typeof vi.fn>
    run: ReturnType<typeof vi.fn>
  }, caption?: string, mediaType: 'audio' | 'document' = 'audio',
    ingestChannelMediaRef: Parameters<typeof telegramByoRoutes>[0]['ingestChannelMediaRef'] = vi.fn(),
    admissionOptions?: { questionStore: ChannelQuestionStore; duringAdmission?: (app: ReturnType<typeof createTestApp>) => Promise<void> },
  ) {
    const { findAssistantById } = await import('../../db/users.js')
    const prevImpl = vi.mocked(findAssistantById).getMockImplementation()
    vi.mocked(findAssistantById).mockResolvedValue({
      id: 'assistant_1',
      name: 'Test Assistant',
      ownerUserId: 'owner_1',
      workspaceId: 'ws_1', // recordings are workspace-scoped
      defaultModelAlias: 'gemini-flash',
      systemPrompt: null,
    } as never)
    try {
      const app = createTestApp(
        '/webhook/telegram-byo',
        telegramByoRoutes({
          provider: {} as never,
          systemPrompt: '',
          tools: new Map(),
          memoryStore: {} as never,
          integrationStore: makeIntegrationStore({ requireMention: false }) as never,
          capabilityStore: {} as never,
          apiUrl: 'http://test',
          appUrl: 'https://portal.example',
          uploadUrl: 'https://workspace.example',
          recordingIngest: recordingIngest as never,
          ingestChannelMediaRef,
          questionStore: admissionOptions?.questionStore,
          linkedAccountStore: { findByProvider: vi.fn(async () => ({ userId: 'owner_1', assistantId: 'assistant_1' })) } as never,
          channelUserStore: {} as never,
        }),
      )
      await postUpdate(app, {
        update_id: 900,
        message: {
          message_id: 900,
          from: { id: 42, first_name: 'Casey', username: 'casey' },
          chat: { id: 42, type: 'private' },
          date: Math.floor(Date.now() / 1000),
          caption,
          [mediaType]: {
            file_id: 'standup_audio_id',
            duration: 90, // under the surcharge threshold — transcribes inline
            mime_type: 'audio/mpeg',
            file_name: 'standup.mp3',
            file_size: 1024,
          },
        },
      })
      await admissionOptions?.duringAdmission?.(app)
      await flushMicrotasks()
      await flushMicrotasks()
    } finally {
      vi.mocked(findAssistantById).mockImplementation(prevImpl!)
    }
  }

  it.each(['audio', 'document'] as const)('intercepts a %s workflow caption before downloading or ingesting', async mediaType => {
    const recording = { surchargeCredits: vi.fn(() => 0), run: vi.fn() }
    const ingest = vi.fn()
    await runAudioIntake(recording, `wq:${'a'.repeat(24)} yes`, mediaType, ingest)
    expect(adapterSendCalls.at(-1)?.text).toContain('question is unavailable')
    expect(mediaDownloadCalls).toEqual([])
    expect(mediaResolveCalls).toEqual([])
    expect(recording.surchargeCredits).not.toHaveBeenCalled()
    expect(recording.run).not.toHaveBeenCalled()
    expect(ingest).not.toHaveBeenCalled()
    expect(pipelineCalls).toHaveLength(0)
  })

  it.each(['audio', 'document'] as const)('Stop during %s admission prevents all media work', async mediaType => {
    let entered!: () => void
    let release!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    const pending = new Promise<void>(resolve => { release = resolve })
    const store = {
      find: vi.fn(async () => { entered(); await pending; return [] }),
      isQuestionMessage: vi.fn(async () => false), consume: vi.fn(),
      create: vi.fn(), attach: vi.fn(),
    } satisfies ChannelQuestionStore
    const recording = { surchargeCredits: vi.fn(() => 0), run: vi.fn() }
    const ingest = vi.fn()
    await runAudioIntake(recording, 'Please file this', mediaType, ingest, {
      questionStore: store,
      duringAdmission: async app => {
        await started
        await postUpdate(app, { update_id: 901, message: {
          message_id: 901, from: { id: 42, first_name: 'Casey' },
          chat: { id: 42, type: 'private' }, date: Math.floor(Date.now() / 1000), text: 'Stop',
        } })
        await flushMicrotasks()
        release()
      },
    })
    expect(store.find).toHaveBeenCalledTimes(1)
    expect(adapterSendCalls.filter(call => call.text === 'Stopped.')).toHaveLength(1)
    expect(store.consume).not.toHaveBeenCalled()
    expect(mediaDownloadCalls).toEqual([])
    expect(mediaResolveCalls).toEqual([])
    expect(recording.surchargeCredits).not.toHaveBeenCalled()
    expect(recording.run).not.toHaveBeenCalled()
    expect(ingest).not.toHaveBeenCalled()
    expect(pipelineCalls).toHaveLength(0)
  })

  it('directs an oversized document to this installation’s authenticated web app', async () => {
    const recording = { surchargeCredits: vi.fn(), run: vi.fn() }
    const ingest = vi.fn(async () => ({
      status: 'rejected' as const, reason: 'doc_too_large' as const, limitMb: 25, sizeMb: 30,
    }))
    await runAudioIntake(recording, 'Please file this', 'document', ingest)
    expect(adapterSendCalls.some(call => call.text?.includes('Upload it at https://workspace.example'))).toBe(true)
  })

  it('keeps ordinary document captions on the media intake path', async () => {
    const recording = { surchargeCredits: vi.fn(() => 0), run: vi.fn() }
    const ingest = vi.fn(async () => ({ status: 'ingested' as const, kind: 'document' as const, episodeId: null, fileName: 'standup.mp3' }))
    await runAudioIntake(recording, 'Please file this', 'document', ingest)
    expect(ingest).toHaveBeenCalledTimes(1)
    expect(mediaDownloadCalls).toContain('standup_audio_id')
    expect(recording.run).not.toHaveBeenCalled()
    expect(pipelineCalls).toHaveLength(1)
  })

  it('hands the uploaded file name to the ingest port so the recording is nameable', async () => {
    const recordingIngest = {
      surchargeCredits: vi.fn(() => 0),
      run: vi.fn(async () => ({ surchargeCredits: 0, truncated: false })),
    }

    await runAudioIntake(recordingIngest)

    expect(recordingIngest.run).toHaveBeenCalledTimes(1)
    expect(recordingIngest.run).toHaveBeenCalledWith(
      expect.objectContaining({
        recordingId: 'episode_rec_1',
        workspaceId: 'ws_1',
        assistantId: 'assistant_1',
        fileName: 'standup.mp3',
      }),
    )
    expect(adapterSendCalls.at(-1)?.text).toContain('filed it to the brain')
  })

  it('reports a port failure instead of claiming the recording was filed', async () => {
    // The port rejects when it cannot index the recording. Answering "filed it
    // to the brain" anyway is the incident of 2026-08-29: a true-sounding
    // success over a recording nothing can find.
    const recordingIngest = {
      surchargeCredits: vi.fn(() => 0),
      run: vi.fn(async () => {
        throw new Error('gcs unavailable')
      }),
    }

    await runAudioIntake(recordingIngest)

    expect(adapterSendCalls.at(-1)?.text).toContain('Something went wrong transcribing')
    expect(adapterSendCalls.at(-1)?.text).not.toContain('filed it to the brain')
  })
})

describe('[COMP:api/telegram-byo-route] OSS audio intake fallback', () => {
  it('routes audio to universal intake only when hosted recordingIngest is absent', () => {
    expect(shouldUseUniversalTelegramIntake('audio', false)).toBe(true)
    expect(shouldUseUniversalTelegramIntake('audio', true)).toBe(false)
    expect(shouldUseUniversalTelegramIntake('document', true)).toBe(true)
  })

  // `voice` is the gap this describe's sibling above does not cover: it is
  // excluded from universal intake AND from the non-voice content-block
  // branch, so the voice-transcription preflight is its ONLY path. On OSS,
  // where the kill switch defaulted off until 2026-07-29, that path was shut
  // and the turn reached the model with nothing in it — so it answered "I
  // don't see a recording attachment" and asked for a re-upload that failed
  // the same way (2026-07-28, live Telegram bot).
  it('never routes a voice note to universal intake', () => {
    expect(shouldUseUniversalTelegramIntake('voice', false)).toBe(false)
    expect(shouldUseUniversalTelegramIntake('voice', true)).toBe(false)
  })
})

describe('[COMP:api/telegram-byo-route] voice note without a transcript', () => {
  function buildVoiceUpdate(caption?: string): Record<string, unknown> {
    return {
      update_id: 900,
      message: {
        message_id: 900,
        from: { id: 42, first_name: 'Hinson', username: 'hinson' },
        chat: { id: 42, type: 'private' },
        date: Math.floor(Date.now() / 1000),
        voice: { file_id: 'voice_file_1', duration: 5, file_size: 4096 },
        ...(caption ? { caption } : {}),
      },
    }
  }

  function appWith(voiceTranscription?: { enabled: boolean; apiKey: string; model?: string }, questionStore?: ChannelQuestionStore) {
    return createTestApp(
      '/webhook/telegram-byo',
      telegramByoRoutes({
        provider: {} as never,
        systemPrompt: '',
        tools: new Map(),
        memoryStore: {} as never,
        integrationStore: makeIntegrationStore() as never,
        capabilityStore: {} as never,
        apiUrl: 'http://test',
        ...(voiceTranscription ? { voiceTranscription } : {}),
        questionStore,
      }),
    )
  }

  it('defers voice question admission until transcription instead of rejecting an empty answer', async () => {
    const core = await import('@use-brian/core/media/preflight.js')
    const transcribe = vi.spyOn(core, 'transcribeFirstAudio').mockResolvedValue({ text: 'spoken answer', usage: null, model: 'test' })
    const store = { find: vi.fn(async () => []), isQuestionMessage: vi.fn(async () => true),
      create: vi.fn(), attach: vi.fn(), consume: vi.fn() } satisfies ChannelQuestionStore
    const update = buildVoiceUpdate() as { message: Record<string, unknown> }
    update.message.reply_to_message = { message_id: 800, from: { id: 1, is_bot: true },
      text: `Where?\nQuestion reference: wq:${'a'.repeat(24)}` }
    try {
      await postUpdate(appWith({ enabled: true, apiKey: 'k' }, store), update)
      await vi.waitFor(() => expect(pipelineCalls).toHaveLength(1))
      expect(transcribe).toHaveBeenCalledOnce()
      expect(store.find).not.toHaveBeenCalled()
      expect(pipelineCalls[0].admittedAnswerContext).toBeUndefined()
      expect(pipelineCalls[0].incomingMessage?.text).toContain('spoken answer')
      expect(pipelineCalls[0].incomingMessage?.replyToMessageId).toBe('800')
      expect(adapterSendCalls.some(call => /valid answer|question.*unavailable/.test(call.text))).toBe(false)
    } finally { transcribe.mockRestore() }
  })

  it('tells the model the voice note arrived when the kill switch is off', async () => {
    await postUpdate(appWith({ enabled: false, apiKey: 'k' }), buildVoiceUpdate())
    await flushMicrotasks()
    await flushMicrotasks()

    expect(pipelineCalls).toHaveLength(1)
    // The turn must not be empty — an empty turn is what the model reads as
    // "the user sent nothing".
    expect(pipelineCalls[0].messageText).toMatch(/voice note received/i)
    expect(pipelineCalls[0].messageText).toContain('VOICE_TRANSCRIPTION_ENABLED')
    expect(pipelineCalls[0].messageText).toMatch(/no attachment/i)
  })

  it('preserves the caption alongside the unavailable note', async () => {
    await postUpdate(appWith({ enabled: false, apiKey: 'k' }), buildVoiceUpdate('listen to this'))
    await flushMicrotasks()
    await flushMicrotasks()

    expect(pipelineCalls).toHaveLength(1)
    expect(pipelineCalls[0].messageText).toMatch(/voice note received/i)
    expect(pipelineCalls[0].messageText).toContain('listen to this')
  })

  it('reports the same way when transcription is wired but unavailable at boot', async () => {
    // No voiceTranscription option at all — the shape an incompletely wired
    // deployment produces. Still a voice note, still must be named.
    await postUpdate(appWith(undefined), buildVoiceUpdate())
    await flushMicrotasks()
    await flushMicrotasks()

    expect(pipelineCalls).toHaveLength(1)
    expect(pipelineCalls[0].messageText).toMatch(/voice note received/i)
  })

  it('blames Telegram, with its status code, when the download leg 5xxs', async () => {
    // The 2026-08-17 regression: `getFile` returned 504, the shared catch ran
    // the error through `describeTranscriptionFailure`, its /timeout|abort/i
    // branch matched "Gateway Timeout", and the assistant told the user their
    // voice note was too long for the transcriber — about audio the
    // transcriber had never been handed.
    downloadVoiceImpl = async () => {
      throw new TelegramApiError('getFile', 'Gateway Timeout', 504)
    }
    await postUpdate(appWith({ enabled: true, apiKey: 'k' }), buildVoiceUpdate())
    await flushMicrotasks()
    await flushMicrotasks()

    expect(pipelineCalls).toHaveLength(1)
    const text = pipelineCalls[0].messageText
    // Still arrives AS a voice note — an empty turn reads as "user sent nothing".
    expect(text).toMatch(/voice note received/i)
    // Names the real culprit and its code.
    expect(text).toContain('504')
    expect(text).toMatch(/Telegram/)
    // And never re-describes a Telegram fault in the transcriber's vocabulary.
    expect(text).not.toMatch(/transcription (timed out|failed)/i)
  })

  it('keeps the caption when the download leg fails', async () => {
    downloadVoiceImpl = async () => {
      throw new TelegramApiError('downloadFile', 'Bad Gateway', 502)
    }
    await postUpdate(appWith({ enabled: true, apiKey: 'k' }), buildVoiceUpdate('listen to this'))
    await flushMicrotasks()
    await flushMicrotasks()

    expect(pipelineCalls).toHaveLength(1)
    expect(pipelineCalls[0].messageText).toContain('listen to this')
    expect(pipelineCalls[0].messageText).toContain('502')
  })
})

describe('[COMP:api/telegram-byo-route] forum-topic routing', () => {
  function buildForumUpdate(params: {
    updateId: number
    messageId: number
    threadId: number
    chatId?: number
    text?: string
  }): Record<string, unknown> {
    return {
      update_id: params.updateId,
      message: {
        message_id: params.messageId,
        from: { id: 42, first_name: 'Hinson', username: 'hinson' },
        chat: { id: params.chatId ?? -1001234567890, type: 'supergroup', is_forum: true },
        date: Math.floor(Date.now() / 1000),
        text: params.text ?? '@testbot hello',
        entities: [{ type: 'mention', offset: 0, length: 8 }],
        message_thread_id: params.threadId,
      },
    }
  }

  it('drives the chat lock with a topic-qualified key per forum topic', async () => {
    const app = createTestApp(
      '/webhook/telegram-byo',
      telegramByoRoutes({
        provider: {} as never,
        systemPrompt: '',
        tools: new Map(),
        memoryStore: {} as never,
        integrationStore: makeIntegrationStore() as never,
        capabilityStore: {} as never,
        apiUrl: 'http://test',
      }),
    )

    await postUpdate(app, buildForumUpdate({ updateId: 1, messageId: 100, threadId: 42 }))
    await postUpdate(app, buildForumUpdate({ updateId: 2, messageId: 101, threadId: 99 }))
    await flushMicrotasks()
    await flushMicrotasks()

    // One lock key per topic — parallel topics do not serialize against each other.
    expect(chatLockCalls).toContain('tg-byo:-1001234567890:topic:42')
    expect(chatLockCalls).toContain('tg-byo:-1001234567890:topic:99')
  })

  it('passes topic-qualified channelId to the channel pipeline', async () => {
    const app = createTestApp(
      '/webhook/telegram-byo',
      telegramByoRoutes({
        provider: {} as never,
        systemPrompt: '',
        tools: new Map(),
        memoryStore: {} as never,
        integrationStore: makeIntegrationStore() as never,
        capabilityStore: {} as never,
        apiUrl: 'http://test',
      }),
    )

    await postUpdate(app, buildForumUpdate({ updateId: 10, messageId: 200, threadId: 7 }))
    await flushMicrotasks()
    await flushMicrotasks()

    expect(pipelineCalls).toHaveLength(1)
    expect(pipelineCalls[0]).toMatchObject({ channelId: '-1001234567890:topic:7', isGroupChat: true })
  })

  it('routes a privacy-mode /ask command without an @mention', async () => {
    const app = createTestApp(
      '/webhook/telegram-byo',
      telegramByoRoutes({
        provider: {} as never,
        systemPrompt: '',
        tools: new Map(),
        memoryStore: {} as never,
        integrationStore: makeIntegrationStore() as never,
        capabilityStore: {} as never,
        apiUrl: 'http://test',
      }),
    )

    const update = buildForumUpdate({
      updateId: 11,
      messageId: 201,
      threadId: 7,
      text: '/ask summarize this thread',
    }) as { message: { entities: Array<{ type: string; offset: number; length: number }> } }
    update.message.entities = [{ type: 'bot_command', offset: 0, length: 4 }]
    await postUpdate(app, update)
    await flushMicrotasks()
    await flushMicrotasks()

    expect(pipelineCalls).toHaveLength(1)
    expect(pipelineCalls[0]).toMatchObject({
      channelId: '-1001234567890:topic:7',
      messageText: 'summarize this thread',
      isGroupChat: true,
    })
  })

  it('keeps the bare chat id when the supergroup is not a forum', async () => {
    const app = createTestApp(
      '/webhook/telegram-byo',
      telegramByoRoutes({
        provider: {} as never,
        systemPrompt: '',
        tools: new Map(),
        memoryStore: {} as never,
        integrationStore: makeIntegrationStore() as never,
        capabilityStore: {} as never,
        apiUrl: 'http://test',
      }),
    )

    // Same update shape, but chat.is_forum is not set → Telegram reply chain
    // in a regular supergroup, which we treat as a single conversation.
    await postUpdate(app, {
      update_id: 50,
      message: {
        message_id: 500,
        from: { id: 42, first_name: 'Hinson', username: 'hinson' },
        chat: { id: -1001234567890, type: 'supergroup' },
        date: Math.floor(Date.now() / 1000),
        text: '@testbot hi',
        entities: [{ type: 'mention', offset: 0, length: 8 }],
        message_thread_id: 7,
      },
    })
    await flushMicrotasks()
    await flushMicrotasks()

    expect(chatLockCalls).toEqual(['tg-byo:-1001234567890'])
    expect(pipelineCalls).toHaveLength(1)
    expect(pipelineCalls[0]).toMatchObject({ channelId: '-1001234567890', isGroupChat: true })
  })

  it('boots from a surface route when the channel has no default assistant', async () => {
    const app = createTestApp(
      '/webhook/telegram-byo',
      telegramByoRoutes({
        provider: {} as never,
        systemPrompt: '',
        tools: new Map(),
        memoryStore: {} as never,
        integrationStore: makeIntegrationStore() as never,
        capabilityStore: {} as never,
        apiUrl: 'http://test',
      }),
    )
    mockResolveTelegramRouting.mockResolvedValueOnce(null)

    await postUpdate(app, buildForumUpdate({ updateId: 51, messageId: 501, threadId: 42 }))
    await flushMicrotasks()
    await flushMicrotasks()

    expect(mockResolveAnyRouting).toHaveBeenCalledWith('channel_1')
    expect(pipelineCalls).toHaveLength(1)
    expect(pipelineCalls[0]).toMatchObject({ channelId: '-1001234567890:topic:42' })
  })

  it('drops an unmatched topic when a surface-only channel has no default', async () => {
    const app = createTestApp(
      '/webhook/telegram-byo',
      telegramByoRoutes({
        provider: {} as never,
        systemPrompt: '',
        tools: new Map(),
        memoryStore: {} as never,
        integrationStore: makeIntegrationStore() as never,
        capabilityStore: {} as never,
        apiUrl: 'http://test',
      }),
    )
    mockResolveTelegramRouting
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)

    await postUpdate(app, buildForumUpdate({ updateId: 52, messageId: 502, threadId: 99 }))
    await flushMicrotasks()
    await flushMicrotasks()

    expect(mockResolveAnyRouting).toHaveBeenCalledWith('channel_1')
    expect(pipelineCalls).toHaveLength(0)
  })
})

describe('[COMP:api/telegram-byo-route] media-group buffering', () => {
  // Regression: pre-refactor the BYO route captured the parsed message into a
  // closure variable (`extractedMessage = msg`) and then ran the post-extract
  // pipeline inline in the request handler. Media groups arrive as N webhook
  // updates with the same `media_group_id`; the adapter buffers them for
  // 500ms and only then fires `onMessage`. By then the request handler had
  // already returned, so the closure was dead and the message was silently
  // dropped (zero `session_messages` rows). See the GM Bro 5:33 PM business
  // cards in prod — both photos vanished.
  //
  // Fix has two layers:
  //   1. `onMessage` routes through `handleIncoming` (an async function whose
  //      closure outlives the request).
  //   2. Cross-webhook merge buffer at the route factory scope (BYO builds a
  //      fresh adapter per request, so the adapter's own buffer can't merge).
  //      Photos accumulate by `(assistantId, media_group_id)`, then flush as
  //      ONE `IncomingMessage` carrying `files[]` so the model sees both
  //      cards in a single turn (one reply, downloads parallelised).

  function buildMediaGroupPhoto(params: {
    updateId: number
    messageId: number
    fileId: string
    mediaGroupId: string
    chatId?: number
    fromId?: number
    caption?: string
  }): Record<string, unknown> {
    return {
      update_id: params.updateId,
      message: {
        message_id: params.messageId,
        from: { id: params.fromId ?? 42, first_name: 'Hinson', username: 'hinson' },
        chat: { id: params.chatId ?? 9001, type: 'private' },
        date: Math.floor(Date.now() / 1000),
        photo: [
          { file_id: `${params.fileId}_small` },
          { file_id: params.fileId },
        ],
        media_group_id: params.mediaGroupId,
        caption: params.caption,
      },
    }
  }

  it('routes a buffered media-group photo through to the pipeline (regression)', async () => {
    const app = createTestApp(
      '/webhook/telegram-byo',
      telegramByoRoutes({
        provider: {} as never,
        systemPrompt: '',
        tools: new Map(),
        memoryStore: {} as never,
        integrationStore: makeIntegrationStore() as never,
        capabilityStore: {} as never,
        apiUrl: 'http://test',
      }),
    )

    // Two photos sent as one media group — Telegram delivers them as two
    // webhook updates that the adapter merges via a 500ms buffer (see
    // packages/channels/src/telegram/adapter.ts MEDIA_GROUP_TIMEOUT_MS).
    await postUpdate(app, buildMediaGroupPhoto({
      updateId: 501,
      messageId: 419,
      fileId: 'card_1_id',
      mediaGroupId: 'mg_business_cards',
    }))
    await postUpdate(app, buildMediaGroupPhoto({
      updateId: 502,
      messageId: 420,
      fileId: 'card_2_id',
      mediaGroupId: 'mg_business_cards',
    }))

    // Pre-refactor the request handler had already returned by now and the
    // closure that was meant to receive `onMessage` was dead — verify the
    // pipeline has not been called yet (the 500ms timer hasn't fired).
    expect(pipelineCalls).toHaveLength(0)

    // Wait past the 500ms media-group buffer + microtask drain so the
    // buffered `onMessage` fires and `handleIncoming` runs to completion.
    await new Promise((r) => setTimeout(r, 700))
    await flushMicrotasks()

    // The two webhooks merge into ONE pipeline call carrying both image
    // blocks. This is the product-correct behaviour: one user-intent moment
    // (drop two cards) → one model turn → one reply.
    expect(pipelineCalls).toHaveLength(1)
    const call = pipelineCalls[0]
    expect(call.channelId).toBe('9001')
    const imageBlocks = (call.userContentBlocks ?? []).filter((b) => b.type === 'image')
    expect(imageBlocks).toHaveLength(2)
    expect(imageBlocks.every((b) => b.mimeType === 'image/jpeg')).toBe(true)
  })

  it('caches media-group photos into file_cache and stamps <attached_file id> tags (save-on-request)', async () => {
    // With a fileStore wired and a workspace assistant, each photo of the
    // merged group is cached (data-URL row) BEFORE block-building, so the one
    // merged turn carries a promotable `<attached_file id>` tag per photo —
    // that id is what `saveFileToBrain` promotes when the user asks. See
    // docs/architecture/engine/file-handling.md → "Save-on-request".
    const { findAssistantById } = await import('../../db/users.js')
    const prevImpl = vi.mocked(findAssistantById).getMockImplementation()
    vi.mocked(findAssistantById).mockResolvedValue({
      id: 'assistant_1',
      name: 'Test Assistant',
      ownerUserId: 'owner_1',
      workspaceId: 'ws_1', // the cache gate requires a workspace
      defaultModelAlias: 'gemini-flash',
      systemPrompt: null,
    } as never)
    let cacheN = 0
    const fileStore = { cache: vi.fn(async () => ({ id: `fc_${++cacheN}` })) }
    try {
      const app = createTestApp(
        '/webhook/telegram-byo',
        telegramByoRoutes({
          provider: {} as never,
          systemPrompt: '',
          tools: new Map(),
          memoryStore: {} as never,
          integrationStore: makeIntegrationStore() as never,
          capabilityStore: {} as never,
          apiUrl: 'http://test',
          fileStore: fileStore as never,
          linkedAccountStore: { findByProvider: vi.fn(async () => ({ userId: 'owner_1', assistantId: 'assistant_1',
            id: 'link', linkedAtGeneration: '100.000001' })) } as never,
          channelUserStore: {} as never,
        }),
      )

      await postUpdate(app, buildMediaGroupPhoto({
        updateId: 601,
        messageId: 519,
        fileId: 'save_1_id',
        mediaGroupId: 'mg_save_on_request',
      }))
      await postUpdate(app, buildMediaGroupPhoto({
        updateId: 602,
        messageId: 520,
        fileId: 'save_2_id',
        mediaGroupId: 'mg_save_on_request',
      }))
      await new Promise((r) => setTimeout(r, 700))
      await flushMicrotasks()

      expect(pipelineCalls).toHaveLength(1)
      // Both photos cached, keyed to this route's own pipeline session key
      // (userId = the CHANNEL user, not the owner-as-such — same value the
      // pipeline passes) and stamped workspace-shared.
      const dmPrincipal = { accountLinkId: 'link', linkedAtGeneration: '100.000001', linkedAssistantId: 'assistant_1',
        providerUserId: '42', integrationId: 'integ_1' }
      expect(processChannelMessage).toHaveBeenLastCalledWith(expect.objectContaining({ dmPrincipal }))
      expect(mockFindOrCreateSession).toHaveBeenCalledWith({
        assistantId: 'assistant_1', workspaceId: 'ws_1', userId: 'owner_1', channelType: 'telegram', channelId: '9001',
      }, dmPrincipal)
      expect(fileStore.cache).toHaveBeenCalledTimes(2)
      expect(fileStore.cache).toHaveBeenCalledWith(expect.objectContaining({
        sessionId: 'byo_sess_1',
        mimeType: 'image/jpeg',
        workspaceId: 'ws_1',
      }))
      // The merged turn carries one promotable tag per photo.
      const textBlock = (pipelineCalls[0].userContentBlocks ?? []).find(
        (b) => b.type === 'text',
      ) as { text?: string } | undefined
      expect(textBlock?.text).toContain('<attached_file id="fc_1"')
      expect(textBlock?.text).toContain('<attached_file id="fc_2"')
    } finally {
      // Restore the file-level default (workspaceId: null) — later tests'
      // add-protection / routing behavior depends on it.
      vi.mocked(findAssistantById).mockImplementation(prevImpl!)
    }
  })

  it('downloads media-group photos in parallel (Promise.all)', async () => {
    // Records start/end events on a single timeline. Parallel execution
    // interleaves them (start_a, start_b, end_a, end_b); a serial
    // `for await` loop would give (start_a, end_a, start_b, end_b).
    const timeline: string[] = []
    const channels = await import('@use-brian/channels')
    const adapterFactory = channels.createTelegramAdapter
    const originalCreate = adapterFactory
    ;(channels as unknown as { createTelegramAdapter: typeof adapterFactory }).createTelegramAdapter =
      ((opts: Parameters<typeof adapterFactory>[0]) => {
        const inst = originalCreate(opts) as ReturnType<typeof originalCreate> & {
          downloadMedia: (fileId: string) => Promise<{ buffer: Buffer; mime: string; name: string }>
        }
        inst.downloadMedia = async (fileId: string) => {
          timeline.push(`start:${fileId}`)
          await new Promise((r) => setTimeout(r, 50))
          timeline.push(`end:${fileId}`)
          return { buffer: Buffer.from(`bytes-of-${fileId}`), mime: 'image/jpeg', name: `${fileId}.jpg` }
        }
        return inst
      }) as typeof adapterFactory
    try {
      const app = createTestApp(
        '/webhook/telegram-byo',
        telegramByoRoutes({
          provider: {} as never,
          systemPrompt: '',
          tools: new Map(),
          memoryStore: {} as never,
          integrationStore: makeIntegrationStore() as never,
          capabilityStore: {} as never,
          apiUrl: 'http://test',
        }),
      )

      await postUpdate(app, buildMediaGroupPhoto({
        updateId: 601,
        messageId: 519,
        fileId: 'par_a',
        mediaGroupId: 'mg_parallel',
      }))
      await postUpdate(app, buildMediaGroupPhoto({
        updateId: 602,
        messageId: 520,
        fileId: 'par_b',
        mediaGroupId: 'mg_parallel',
      }))

      await new Promise((r) => setTimeout(r, 800))
      await flushMicrotasks()

      // Parallel: both starts precede both ends.
      expect(timeline).toEqual(['start:par_a', 'start:par_b', 'end:par_a', 'end:par_b'])
    } finally {
      ;(channels as unknown as { createTelegramAdapter: typeof adapterFactory }).createTelegramAdapter = originalCreate
    }
  })
})

describe('[COMP:api/telegram-byo-route] cross-assistant identity bleed', () => {
  function buildPrivateDm(fromId: number, text: string): Record<string, unknown> {
    return {
      update_id: fromId * 10,
      message: {
        message_id: fromId,
        from: { id: fromId, first_name: 'Sender', username: `sender${fromId}` },
        chat: { id: fromId, type: 'private' },
        date: Math.floor(Date.now() / 1000),
        text,
      },
    }
  }

  function makeLinkedAccountStore(row: { userId: string; assistantId: string | null } | null) {
    return {
      findByProvider: vi.fn(async () =>
        row
          ? {
              id: 'la_1',
              userId: row.userId,
              assistantId: row.assistantId,
              provider: 'telegram',
              providerId: '42',
              providerMetadata: null,
              linkedAt: new Date(),
            }
          : null,
      ),
      upsert: vi.fn(),
      findByAssistant: vi.fn(),
      listForUser: vi.fn(),
      deleteForUser: vi.fn(),
    }
  }

  // Minimal channel-user-store mock — enough to satisfy the store-present
  // branch. The module-level `vi.mock('../../db/channel-user-store.js', ...)`
  // stubs `resolveChannelUser` directly, so this object just has to be truthy.
  const channelUserStoreStub = {
    resolve: vi.fn(),
    cache: vi.fn(),
    invalidateForAssistant: vi.fn(),
  }

  it('does not run pipeline when the TG sender is linked to a different assistant (private DM redirect)', async () => {
    // Step 1 returns a link scoped to 'other_assistant' — our route should
    // reject it and fall through to Step 2. The module-level stub makes
    // resolveChannelUser return { user: owner_1, isIdentified: true }, but
    // we override it here to simulate a Tier-2 anonymous shadow, which is
    // what a real unlinked Telegram user produces in a private DM → redirect.
    const { resolveChannelUser } = await import('../../db/channel-user-store.js')
    vi.mocked(resolveChannelUser).mockResolvedValueOnce({
      user: { id: 'shadow_1' } as never,
      isIdentified: false,
    })

    const linkedAccountStore = makeLinkedAccountStore({
      userId: 'stranger',
      assistantId: 'other_assistant',
    })

    const app = createTestApp(
      '/webhook/telegram-byo',
      telegramByoRoutes({
        provider: {} as never,
        systemPrompt: '',
        tools: new Map(),
        memoryStore: {} as never,
        integrationStore: makeIntegrationStore() as never,
        linkedAccountStore: linkedAccountStore as never,
        channelUserStore: channelUserStoreStub as never,
        capabilityStore: {} as never,
        apiUrl: 'http://test',
      }),
    )

    await postUpdate(app, buildPrivateDm(42, 'hello'))
    await flushMicrotasks()
    await flushMicrotasks()

    expect(linkedAccountStore.findByProvider).toHaveBeenCalledWith('telegram', '42')
    expect(pipelineCalls).toEqual([])
  })

  it('accepts the owner even if their TG link is scoped to a different assistant they also own', async () => {
    // Owner exception: linked.userId === ownerId matches even though
    // linked.assistantId points at another assistant the owner also owns.
    const linkedAccountStore = makeLinkedAccountStore({
      userId: 'owner_1',
      assistantId: 'other_assistant_of_owner',
    })

    const app = createTestApp(
      '/webhook/telegram-byo',
      telegramByoRoutes({
        provider: {} as never,
        systemPrompt: '',
        tools: new Map(),
        memoryStore: {} as never,
        integrationStore: makeIntegrationStore() as never,
        linkedAccountStore: linkedAccountStore as never,
        channelUserStore: channelUserStoreStub as never,
        capabilityStore: {} as never,
        apiUrl: 'http://test',
      }),
    )

    await postUpdate(app, buildPrivateDm(42, 'hello'))
    await flushMicrotasks()
    await flushMicrotasks()

    expect(pipelineCalls).toHaveLength(1)
    expect(pipelineCalls[0].channelId).toBe('42')
  })

  it('serves a workspace member as their real identity even when their TG link is scoped to another assistant', async () => {
    // Regression — incident 2026-06-02 ("the bot keeps saying there are no
    // tasks"). A workspace-owned assistant has `owner_user_id` NULL, so its
    // admin/member is NOT the billing-party owner, and their verified TG link
    // (made against a *different* assistant) does not match `=== ownerId`.
    // Before the fix they were dropped to an anonymous channel shadow that is
    // an `assistant_members` row but not a `workspace_members` row, so the
    // `tasks_workspace_member` RLS policy blanked every task. They must be
    // served as their real account because they ARE a member of this
    // assistant's workspace.
    const users = await import('../../db/users.js')
    vi.mocked(users.findAssistantById).mockResolvedValueOnce({
      id: 'assistant_1',
      name: 'Test Assistant',
      ownerUserId: 'owner_1',
      workspaceId: 'ws_1',
      defaultModelAlias: 'gemini-flash',
      systemPrompt: null,
    } as never)
    vi.mocked(users.findUserById).mockResolvedValueOnce({
      id: 'member_user',
      plan: 'free',
      timezone: 'UTC',
    } as never)
    teamRoleResponse = 'admin' // member_user is a workspace admin of ws_1

    const linkedAccountStore = makeLinkedAccountStore({
      userId: 'member_user',
      assistantId: 'other_assistant', // link routes elsewhere — not this bot
    })

    const app = createTestApp(
      '/webhook/telegram-byo',
      telegramByoRoutes({
        provider: {} as never,
        systemPrompt: '',
        tools: new Map(),
        memoryStore: {} as never,
        integrationStore: makeIntegrationStore() as never,
        linkedAccountStore: linkedAccountStore as never,
        channelUserStore: channelUserStoreStub as never,
        capabilityStore: {} as never,
        apiUrl: 'http://test',
      }),
    )

    await postUpdate(app, buildPrivateDm(42, 'what are all the tasks?'))
    await flushMicrotasks()
    await flushMicrotasks()

    // Membership was checked for the linked user against this workspace, and
    // the turn ran as that real member — not redirected, not a shadow.
    expect(teamRoleCalls).toContainEqual({ userId: 'member_user', workspaceId: 'ws_1' })
    expect(pipelineCalls).toHaveLength(1)
    expect(pipelineCalls[0].userId).toBe('member_user')
  })
})

describe('[COMP:api/telegram-byo-route] allowlisted Telegram guests', () => {
  function buildPrivateDm(
    fromId: number,
    text: string,
    username?: string,
  ): Record<string, unknown> {
    return {
      update_id: fromId * 10,
      message: {
        message_id: fromId,
        from: {
          id: fromId,
          first_name: 'Guest',
          ...(username ? { username } : {}),
        },
        chat: { id: fromId, type: 'private' },
        date: Math.floor(Date.now() / 1000),
        text,
      },
    }
  }

  function buildGroupMessage(
    fromId: number,
    text: string,
    username?: string,
  ): Record<string, unknown> {
    return {
      update_id: fromId * 10,
      message: {
        message_id: fromId,
        from: {
          id: fromId,
          first_name: 'Guest',
          ...(username ? { username } : {}),
        },
        chat: { id: -1001234567890, type: 'supergroup' },
        date: Math.floor(Date.now() / 1000),
        text: `@testbot ${text}`,
        entities: [{ type: 'mention', offset: 0, length: 8 }],
      },
    }
  }

  function makeLinkedAccountStore(
    row: { userId: string; assistantId: string | null } | null,
  ) {
    return {
      findByProvider: vi.fn(async () => row
        ? {
            id: 'la_guest',
            userId: row.userId,
            assistantId: row.assistantId,
            provider: 'telegram',
            providerId: '42',
            providerMetadata: null,
            linkedAt: new Date(),
          }
        : null),
      upsert: vi.fn(),
      findByAssistant: vi.fn(),
      listForUser: vi.fn(),
      deleteForUser: vi.fn(),
    }
  }

  const channelUserStoreStub = {
    resolve: vi.fn(),
    cache: vi.fn(),
    invalidateForAssistant: vi.fn(),
  }

  function makeGuestApp(
    allowedUserIds: string[],
    linked: { userId: string; assistantId: string | null } | null = null,
    allowGuestConnectorTools = false,
    userAccessMode: 'allowlist' | 'allow_all' = 'allowlist',
    allowTrustedGuestFullAccess = false,
    pinTrustedUsername = true,
  ) {
    return createTestApp(
      '/webhook/telegram-byo',
      telegramByoRoutes({
        provider: {} as never,
        systemPrompt: '',
        tools: new Map(),
        memoryStore: {} as never,
        integrationStore: makeIntegrationStore({
          requireMention: true,
          userAccessMode,
          allowedUserIds,
          allowGuestConnectorTools,
          allowTrustedGuestFullAccess,
        }, pinTrustedUsername) as never,
        linkedAccountStore: makeLinkedAccountStore(linked) as never,
        channelUserStore: channelUserStoreStub as never,
        capabilityStore: {} as never,
        apiUrl: 'http://test',
      }),
    )
  }

  it('does not copy automatic forwards into workspace discussion storage or Personal reply context', async () => {
    linkedDiscussionChatId = -10010
    const app = makeGuestApp([], null, false, 'allow_all')
    await postUpdate(app, { message: {
      message_id: 30, chat: { id: -10020, type: 'supergroup' }, is_automatic_forward: true,
      forward_origin: { type: 'channel', chat: { id: -10010 }, message_id: 7 }, caption: 'Broadcast caption',
    } })
    await flushMicrotasks(); await flushMicrotasks()
    expect(admitTelegramRecording).not.toHaveBeenCalled()
    expect(pipelineCalls).toHaveLength(0)
    expect(adapterSendCalls).toHaveLength(0)
    await postUpdate(makeGuestApp([], null, false, 'allow_all'), { message: {
      message_id: 32, chat: { id: -10020, type: 'supergroup' }, message_thread_id: 30,
      from: { id: 42 }, reply_to_message: { message_id: 31, text: 'Not the original' },
      text: '@testbot explain', entities: [{ type: 'mention', offset: 0, length: 8 }],
    } })
    await flushMicrotasks(); await flushMicrotasks()
    expect(pipelineCalls).toHaveLength(1)
    expect(pipelineCalls[0].providerVisibleContext).toBeUndefined()
    expect(pipelineCalls[0].messageText).not.toContain('Broadcast caption')
  })

  it('keeps the exact discussion destination without persisting a quoted automatic forward', async () => {
    const app = makeGuestApp([], null, false, 'allow_all')
    await postUpdate(app, { message: {
      message_id: 32, chat: { id: -10020, type: 'supergroup' }, from: { id: 42 },
      reply_to_message: { message_id: 30, is_automatic_forward: true,
        sender_chat: { id: -10010 }, text: 'Old post' },
      text: '@testbot explain', entities: [{ type: 'mention', offset: 0, length: 8 }],
    } })
    await flushMicrotasks(); await flushMicrotasks()
    expect(pipelineCalls[0].providerVisibleContext).toBeUndefined()
    expect(pipelineCalls[0].channelId).toBe('-10020:discussion:30')
    expect(pipelineCalls[0].replyRaw).toHaveProperty('reply_to_message', undefined)
  })

  it('rejects unauthenticated webhooks before context writes', async () => {
    const { verifyTelegramWebhook } = await import('@use-brian/channels')
    vi.mocked(verifyTelegramWebhook).mockReturnValueOnce(false)
    await postUpdate(makeGuestApp([], null, false, 'allow_all'), { channel_post: {
      message_id: 7, chat: { id: -10010, type: 'channel' }, text: 'Do not store',
    } })
    await flushMicrotasks()
    expect(admitTelegramRecording).not.toHaveBeenCalled()
    expect(pipelineCalls).toHaveLength(0)
  })

  it('does not persist context for an inactive channel', async () => {
    const { getChannelForWebhook } = await import('../../db/channels-store.js')
    vi.mocked(getChannelForWebhook).mockResolvedValueOnce(null)
    await postUpdate(makeGuestApp([], null, false, 'allow_all'), { channel_post: {
      message_id: 7, chat: { id: -10010, type: 'channel' }, text: 'Do not store',
    } })
    await flushMicrotasks(); await flushMicrotasks()
    expect(admitTelegramRecording).not.toHaveBeenCalled()
    expect(pipelineCalls).toHaveLength(0)
  })

  it('keeps nested comment quotes without importing the original broadcast', async () => {
    linkedDiscussionChatId = -10010
    const app = makeGuestApp([], null, false, 'allow_all')
    const message = { message_id: 32, chat: { id: -10020, type: 'supergroup' }, from: { id: 42 },
      message_thread_id: 30, reply_to_message: { message_id: 31, text: 'Nested comment' },
      text: '@testbot explain', entities: [{ type: 'mention', offset: 0, length: 8 }] }
    await postUpdate(app, { message })
    await flushMicrotasks(); await flushMicrotasks()
    expect(pipelineCalls).toHaveLength(1)
    await postUpdate(app, { message: { ...message, message_id: 33 } })
    await flushMicrotasks(); await flushMicrotasks()
    expect(pipelineCalls).toHaveLength(2)
    expect(pipelineCalls[0].providerVisibleContext).toBeUndefined()
    expect(pipelineCalls[0].replyRaw).toMatchObject({ reply_to_message: { text: 'Nested comment' } })
  })

  it('handles channel posts as isolated chat shadows, never a linked or trusted human', async () => {
    const { resolveChannelUser } = await import('../../db/channel-user-store.js')
    vi.mocked(resolveChannelUser).mockResolvedValueOnce({ user: { id: 'shadow_channel' } as never, isIdentified: false })
    const app = makeGuestApp(['42', '@friend'], { userId: 'owner_1', assistantId: 'asst_1' }, true, 'allow_all', true)
    await postUpdate(app, { update_id: 901, channel_post: {
      message_id: 901, date: 100, chat: { id: -10010, type: 'channel', title: 'News' },
      sender_chat: { id: -10010, title: 'News' }, from: { id: 42, username: 'friend' },
      text: '@testbot summarize', entities: [{ type: 'mention', offset: 0, length: 8 }],
    } })
    await flushMicrotasks(); await flushMicrotasks()
    expect(pipelineCalls).toHaveLength(1)
    expect(pipelineCalls[0]).toMatchObject({ userId: 'shadow_channel', actorChannelId: null, isIdentified: false, isGroupChat: true, externalGuest: true, externalGuestConnectorTools: false })
    expect(resolveChannelUser).toHaveBeenLastCalledWith(expect.anything(), 'telegram', 'chat:-10010', expect.anything(), expect.any(Function))
  })

  it('uses verified linked-chat metadata to scope nested comments and outbound replies', async () => {
    vi.mocked(dispatchIncomingMessageEvent).mockClear()
    linkedDiscussionChatId = -10010
    const app = makeGuestApp([], null, false, 'allow_all')
    for (const root of [30, 40]) {
      await postUpdate(app, { update_id: 902 + root, message: {
        message_id: 902 + root, date: 100, chat: { id: -10020, type: 'supergroup' },
        from: { id: 42, first_name: 'Casey' }, message_thread_id: root,
        reply_to_message: { message_id: root + 1 },
        text: '@testbot hello', entities: [{ type: 'mention', offset: 0, length: 8 }],
      } })
      await flushMicrotasks(); await flushMicrotasks()
    }
    expect(pipelineCalls).toHaveLength(2)
    expect(vi.mocked(admitTelegramRecording).mock.calls.map(([input]) => input.conversationId)).toEqual(['-10020:discussion:30', '-10020:discussion:40'])
    expect(dispatchIncomingMessageEvent).not.toHaveBeenCalled()
    expect(adapterSendCalls.map(c => c.channelId)).toEqual(expect.arrayContaining(['-10020:discussion:30', '-10020:discussion:40']))
  })

  it('does not answer automatic forwards or edited broadcast posts', async () => {
    const app = makeGuestApp([], null, false, 'allow_all')
    const post = { message_id: 910, date: 100, chat: { id: -10010, type: 'channel' },
      text: '@testbot hello', entities: [{ type: 'mention', offset: 0, length: 8 }] }
    await postUpdate(app, { update_id: 910, edited_channel_post: post })
    await postUpdate(app, { update_id: 911, message: { ...post,
      chat: { id: -10020, type: 'supergroup' }, is_automatic_forward: true, media_group_id: 'album',
      photo: [{ file_id: 'copy' }],
    } })
    await flushMicrotasks(); await flushMicrotasks()
    expect(pipelineCalls).toHaveLength(0)
    expect(adapterSendCalls).toHaveLength(0)
  })

  it('denies anonymous senders in human allowlist mode even if their synthetic from matches', async () => {
    const app = makeGuestApp(['42', '@friend'], { userId: 'owner_1', assistantId: 'assistant_1' }, true, 'allowlist', true)
    await postUpdate(app, { update_id: 912, message: {
      message_id: 912, date: 100, chat: { id: -10020, type: 'supergroup' },
      sender_chat: { id: -10020 }, from: { id: 42, username: 'friend', is_bot: true },
      text: '@testbot hello', entities: [{ type: 'mention', offset: 0, length: 8 }],
    } })
    await flushMicrotasks(); await flushMicrotasks()
    expect(pipelineCalls).toHaveLength(0)
  })

  it('fails closed rather than collapsing a discussion into the room when getChat fails', async () => {
    chatLookupFails = true
    await postUpdate(makeGuestApp([], null, false, 'allow_all'), { update_id: 913, message: {
      message_id: 913, date: 100, chat: { id: -10020, type: 'supergroup' },
      from: { id: 42 }, message_thread_id: 30,
      text: '@testbot hello', entities: [{ type: 'mention', offset: 0, length: 8 }],
    } })
    await flushMicrotasks(); await flushMicrotasks()
    expect(pipelineCalls).toHaveLength(0)
    expect(adapterSendCalls).toHaveLength(0)
  })

  it('merges channel-post albums once without processing their automatic discussion copies', async () => {
    const app = makeGuestApp([], null, false, 'allow_all')
    for (const id of [920, 921]) {
      const post = { message_id: id, date: 100, chat: { id: -10010, type: 'channel' },
        media_group_id: 'channel-album', photo: [{ file_id: `photo_${id}` }],
        ...(id === 920 ? { caption: '@testbot describe', caption_entities: [{ type: 'mention', offset: 0, length: 8 }] } : {}),
      }
      await postUpdate(app, { update_id: id, channel_post: post })
      await postUpdate(app, { update_id: id + 100, message: { ...post,
        chat: { id: -10020, type: 'supergroup' }, is_automatic_forward: true,
      } })
    }
    await new Promise(resolve => setTimeout(resolve, 700))
    expect(pipelineCalls).toHaveLength(1)
    expect(pipelineCalls[0]).toMatchObject({ channelId: '-10010', externalGuest: true })
    expect(pipelineCalls[0].userContentBlocks?.filter(b => b.type === 'image')).toHaveLength(2)
  })

  it('treats a case-insensitive @handle match as an isolated guest grant', async () => {
    const { resolveChannelUser } = await import('../../db/channel-user-store.js')
    vi.mocked(resolveChannelUser).mockResolvedValueOnce({
      user: { id: 'shadow_friend' } as never,
      isIdentified: false,
    })

    const app = makeGuestApp(['@FrIeNd'])
    await postUpdate(app, buildPrivateDm(42, 'hello', 'friend'))
    await flushMicrotasks()
    await flushMicrotasks()

    expect(pipelineCalls).toHaveLength(1)
    expect(pipelineCalls[0]).toMatchObject({
      channelId: '42',
      userId: 'shadow_friend',
      isIdentified: false,
      externalGuest: true,
      externalGuestConnectorTools: false,
      isGroupChat: false,
    })
    expect(adapterSendCalls.at(-1)?.text).toBe('ok')
  })

  it('accepts a stable numeric Telegram id when the sender has no username', async () => {
    const { resolveChannelUser } = await import('../../db/channel-user-store.js')
    vi.mocked(resolveChannelUser).mockResolvedValueOnce({
      user: { id: 'shadow_numeric' } as never,
      isIdentified: false,
    })

    const app = makeGuestApp(['42'])
    await postUpdate(app, buildPrivateDm(42, 'hello'))
    await flushMicrotasks()
    await flushMicrotasks()

    expect(pipelineCalls).toHaveLength(1)
    expect(pipelineCalls[0]).toMatchObject({
      userId: 'shadow_numeric',
      externalGuest: true,
    })
  })

  it('forwards the explicit connector opt-in without changing guest identity', async () => {
    const { resolveChannelUser } = await import('../../db/channel-user-store.js')
    vi.mocked(resolveChannelUser).mockResolvedValueOnce({
      user: { id: 'shadow_with_tools' } as never,
      isIdentified: false,
    })

    const app = makeGuestApp(['@friend'], null, true)
    await postUpdate(app, buildPrivateDm(42, 'check my calendar', 'friend'))
    await flushMicrotasks()
    await flushMicrotasks()

    expect(pipelineCalls).toHaveLength(1)
    expect(pipelineCalls[0]).toMatchObject({
      userId: 'shadow_with_tools',
      externalGuest: true,
      externalGuestConnectorTools: true,
    })
  })

  it('extends the isolated connector opt-in to an explicitly allowlisted group guest', async () => {
    const { resolveChannelUser } = await import('../../db/channel-user-store.js')
    vi.mocked(resolveChannelUser).mockResolvedValueOnce({
      user: { id: 'shadow_group_guest' } as never,
      isIdentified: false,
    })

    const app = makeGuestApp(['@friend'], null, true)
    await postUpdate(app, buildGroupMessage(42, 'check the calendar', 'friend'))
    await flushMicrotasks()
    await flushMicrotasks()

    expect(pipelineCalls).toHaveLength(1)
    expect(pipelineCalls[0]).toMatchObject({
      channelId: '-1001234567890',
      userId: 'shadow_group_guest',
      isIdentified: false,
      isGroupChat: true,
      externalGuest: true,
      externalGuestConnectorTools: true,
    })
  })

  it('provisions a numeric allowlist match as a full workspace member when explicitly enabled', async () => {
    const {
      ensureTrustedChannelWorkspaceMembership,
      resolveChannelUser,
    } = await import('../../db/channel-user-store.js')
    const { findAssistantById } = await import('../../db/users.js')
    vi.mocked(ensureTrustedChannelWorkspaceMembership).mockClear()
    vi.mocked(findAssistantById).mockResolvedValueOnce({
      id: 'assistant_1',
      name: 'Test Assistant',
      ownerUserId: 'owner_1',
      workspaceId: 'workspace_1',
      defaultModelAlias: 'gemini-flash',
      systemPrompt: null,
      clearance: 'confidential',
      kind: 'standard',
    } as never)
    vi.mocked(resolveChannelUser).mockResolvedValueOnce({
      user: { id: 'shadow_trusted_member' } as never,
      isIdentified: false,
    })

    const app = makeGuestApp(['42'], null, false, 'allowlist', true)
    await postUpdate(app, buildPrivateDm(42, 'search the web'))
    await flushMicrotasks()
    await flushMicrotasks()

    expect(ensureTrustedChannelWorkspaceMembership).toHaveBeenCalledWith({
      integrationId: 'integ_1',
      workspaceId: 'workspace_1',
      userId: 'shadow_trusted_member',
      provider: 'telegram',
      providerUserId: '42',
    })
    expect(pipelineCalls).toHaveLength(1)
    expect(pipelineCalls[0]).toMatchObject({
      userId: 'shadow_trusted_member',
      isIdentified: true,
      externalGuest: false,
      externalGuestConnectorTools: false,
    })
  })

  it('pins a username allowlist match and provisions the sender as a full workspace member', async () => {
    const {
      ensureTrustedChannelWorkspaceMembership,
      resolveChannelUser,
    } = await import('../../db/channel-user-store.js')
    const { findAssistantById } = await import('../../db/users.js')
    vi.mocked(ensureTrustedChannelWorkspaceMembership).mockClear()
    vi.mocked(findAssistantById).mockResolvedValueOnce({
      id: 'assistant_1',
      name: 'Test Assistant',
      ownerUserId: 'owner_1',
      workspaceId: 'workspace_1',
      defaultModelAlias: 'gemini-flash',
      systemPrompt: null,
      clearance: 'confidential',
      kind: 'standard',
    } as never)
    vi.mocked(resolveChannelUser).mockResolvedValueOnce({
      user: { id: 'shadow_handle_guest' } as never,
      isIdentified: false,
    })

    const app = makeGuestApp(['@friend'], null, false, 'allowlist', true)
    await postUpdate(app, buildPrivateDm(42, 'hello', 'friend'))
    await flushMicrotasks()
    await flushMicrotasks()

    expect(ensureTrustedChannelWorkspaceMembership).toHaveBeenCalledWith({
      integrationId: 'integ_1',
      workspaceId: 'workspace_1',
      userId: 'shadow_handle_guest',
      provider: 'telegram',
      providerUserId: '42',
    })
    expect(pipelineCalls[0]).toMatchObject({
      userId: 'shadow_handle_guest',
      isIdentified: true,
      externalGuest: false,
    })
  })

  it('fails closed when a username grant changes before it can be pinned', async () => {
    const {
      ensureTrustedChannelWorkspaceMembership,
      resolveChannelUser,
    } = await import('../../db/channel-user-store.js')
    const { findAssistantById } = await import('../../db/users.js')
    vi.mocked(ensureTrustedChannelWorkspaceMembership).mockClear()
    vi.mocked(findAssistantById).mockResolvedValueOnce({
      id: 'assistant_1',
      name: 'Test Assistant',
      ownerUserId: 'owner_1',
      workspaceId: 'workspace_1',
      defaultModelAlias: 'gemini-flash',
      systemPrompt: null,
      clearance: 'confidential',
      kind: 'standard',
    } as never)
    vi.mocked(resolveChannelUser).mockResolvedValueOnce({
      user: { id: 'shadow_stale_handle' } as never,
      isIdentified: false,
    })

    const app = makeGuestApp(['@friend'], null, false, 'allowlist', true, false)
    await postUpdate(app, buildPrivateDm(42, 'hello', 'friend'))
    await flushMicrotasks()
    await flushMicrotasks()

    expect(ensureTrustedChannelWorkspaceMembership).not.toHaveBeenCalled()
    expect(pipelineCalls).toEqual([])
    expect(adapterSendCalls.at(-1)?.text).toContain('Trusted access could not be activated')
  })

  it('fails closed when trusted membership cannot be provisioned', async () => {
    const {
      ensureTrustedChannelWorkspaceMembership,
      resolveChannelUser,
    } = await import('../../db/channel-user-store.js')
    const { findAssistantById } = await import('../../db/users.js')
    vi.mocked(ensureTrustedChannelWorkspaceMembership).mockClear()
    vi.mocked(ensureTrustedChannelWorkspaceMembership).mockRejectedValueOnce(new Error('db unavailable'))
    vi.mocked(findAssistantById).mockResolvedValueOnce({
      id: 'assistant_1',
      name: 'Test Assistant',
      ownerUserId: 'owner_1',
      workspaceId: 'workspace_1',
      defaultModelAlias: 'gemini-flash',
      systemPrompt: null,
      clearance: 'confidential',
      kind: 'standard',
    } as never)
    vi.mocked(resolveChannelUser).mockResolvedValueOnce({
      user: { id: 'shadow_failed_grant' } as never,
      isIdentified: false,
    })

    const app = makeGuestApp(['42'], null, false, 'allowlist', true)
    await postUpdate(app, buildPrivateDm(42, 'search the web'))
    await flushMicrotasks()
    await flushMicrotasks()

    expect(pipelineCalls).toEqual([])
    expect(adapterSendCalls.at(-1)?.text).toContain('Trusted access could not be activated')
  })

  it('keeps an unlinked allow_all group sender isolated without inheriting a stale tool opt-in', async () => {
    const { resolveChannelUser } = await import('../../db/channel-user-store.js')
    vi.mocked(resolveChannelUser).mockResolvedValueOnce({
      user: { id: 'shadow_unlisted_group_sender' } as never,
      isIdentified: false,
    })

    const app = makeGuestApp([], null, true, 'allow_all')
    await postUpdate(app, buildGroupMessage(42, 'hello', 'visitor'))
    await flushMicrotasks()
    await flushMicrotasks()

    expect(pipelineCalls).toHaveLength(1)
    expect(pipelineCalls[0]).toMatchObject({
      userId: 'shadow_unlisted_group_sender',
      isGroupChat: true,
      senderLinkedIdentity: false,
      externalGuest: true,
      externalGuestConnectorTools: false,
    })
  })

  // Personal context in a group needs the SAME Telegram account the member
  // connected to Brian; a shadow or allowlisted sender never qualifies.
  it('marks a group sender as linked only through their own linked Telegram account', async () => {
    const app = makeGuestApp([], { userId: 'owner_1', assistantId: 'assistant_1' }, true, 'allow_all')
    await postUpdate(app, buildGroupMessage(42, 'hello', 'ownerhandle'))
    await flushMicrotasks()
    await flushMicrotasks()

    expect(pipelineCalls).toHaveLength(1)
    expect(pipelineCalls[0]).toMatchObject({ userId: 'owner_1', isGroupChat: true, senderLinkedIdentity: true })
  })

  it('silently ignores an unlisted stranger, including when the list is empty', async () => {
    for (const allowedUserIds of [['@friend'], []]) {
      const app = makeGuestApp(allowedUserIds)
      await postUpdate(app, buildPrivateDm(42, 'hello', 'stranger'))
      await flushMicrotasks()
      await flushMicrotasks()

      expect(pipelineCalls).toEqual([])
      expect(adapterSendCalls).toEqual([])
    }
  })

  it('keeps the verified owner implicitly allowed when the list is empty', async () => {
    const app = makeGuestApp([], {
      userId: 'owner_1',
      assistantId: 'other_assistant_owned_by_same_user',
    })

    await postUpdate(app, buildPrivateDm(42, 'owner message', 'ownerhandle'))
    await flushMicrotasks()
    await flushMicrotasks()

    expect(pipelineCalls).toHaveLength(1)
    expect(pipelineCalls[0]).toMatchObject({
      userId: 'owner_1',
      isIdentified: true,
      externalGuest: false,
    })
  })
})

describe('[COMP:api/telegram-byo-route] telegramLinkBindsHere', () => {
  const link = (userId: string, assistantId: string | null) => ({ userId, assistantId })

  it('does not bind when there is no link', async () => {
    expect(await telegramLinkBindsHere(null, 'a1', 'owner', 'ws1', async () => 'admin')).toBe(false)
    expect(await telegramLinkBindsHere(undefined, 'a1', 'owner', 'ws1', async () => 'admin')).toBe(false)
  })

  it('binds when the link routes to this exact assistant (no membership query)', async () => {
    const roleLookup = vi.fn(async () => null)
    expect(await telegramLinkBindsHere(link('u', 'a1'), 'a1', 'owner', 'ws1', roleLookup)).toBe(true)
    expect(roleLookup).not.toHaveBeenCalled()
  })

  it('binds when the linked user is the billing-party owner (no membership query)', async () => {
    const roleLookup = vi.fn(async () => null)
    expect(await telegramLinkBindsHere(link('owner', 'other'), 'a1', 'owner', 'ws1', roleLookup)).toBe(true)
    expect(roleLookup).not.toHaveBeenCalled()
  })

  it('binds a workspace member whose link is scoped elsewhere (the 2026-06-02 incident fix)', async () => {
    // Workspace admin who is NOT the billing-party owner and whose verified
    // link routes to a different assistant. Before the fix this returned
    // false → anonymous shadow → RLS blanked every workspace task.
    const roleLookup = vi.fn(async () => 'admin' as const)
    expect(await telegramLinkBindsHere(link('member', 'other'), 'a1', 'owner', 'ws1', roleLookup)).toBe(true)
    expect(roleLookup).toHaveBeenCalledWith('member', 'ws1')
  })

  it('binds for any workspace role, not just owner/admin', async () => {
    const roleLookup = vi.fn(async () => 'member' as const)
    expect(await telegramLinkBindsHere(link('m', 'other'), 'a1', 'owner', 'ws1', roleLookup)).toBe(true)
  })

  it('does NOT bind a cross-tenant stranger who is not a member of this workspace', async () => {
    const roleLookup = vi.fn(async () => null)
    expect(await telegramLinkBindsHere(link('stranger', 'other'), 'a1', 'owner', 'ws1', roleLookup)).toBe(false)
  })

  it('does NOT query membership when the assistant has no workspace', async () => {
    const roleLookup = vi.fn(async () => 'admin' as const)
    expect(await telegramLinkBindsHere(link('m', 'other'), 'a1', 'owner', null, roleLookup)).toBe(false)
    expect(roleLookup).not.toHaveBeenCalled()
  })
})

describe('[COMP:api/telegram-byo-route] group add-protection', () => {
  // `my_chat_member` update: bot added to a group by a user. Telegram reports
  // old.status='left' → new.status='member' (or 'administrator') along with
  // `from` = the user who performed the add.
  function buildGroupAdd(params: {
    adderTgId: number
    chatId?: number
    chatType?: 'group' | 'supergroup' | 'channel'
  }): Record<string, unknown> {
    return {
      update_id: params.adderTgId * 100,
      my_chat_member: {
        chat: {
          id: params.chatId ?? -1002000000001,
          type: params.chatType ?? 'supergroup',
          title: 'Test Group',
        },
        from: { id: params.adderTgId, first_name: 'Adder', username: `adder${params.adderTgId}` },
        date: Math.floor(Date.now() / 1000),
        old_chat_member: { status: 'left', user: { id: 999999, is_bot: true } },
        new_chat_member: { status: 'member', user: { id: 999999, is_bot: true } },
      },
    }
  }

  function makeLinkedAccountStore(row: { userId: string; assistantId: string | null } | null) {
    return {
      findByProvider: vi.fn(async () =>
        row
          ? {
              id: 'la_1',
              userId: row.userId,
              assistantId: row.assistantId,
              provider: 'telegram',
              providerId: '42',
              providerMetadata: null,
              linkedAt: new Date(),
            }
          : null,
      ),
      upsert: vi.fn(),
      findByAssistant: vi.fn(),
      listForUser: vi.fn(),
      deleteForUser: vi.fn(),
    }
  }

  it('leaves the group when the adder has no linked Use Brian account', async () => {
    const linkedAccountStore = makeLinkedAccountStore(null)

    const app = createTestApp(
      '/webhook/telegram-byo',
      telegramByoRoutes({
        provider: {} as never,
        systemPrompt: '',
        tools: new Map(),
        memoryStore: {} as never,
        integrationStore: makeIntegrationStore() as never,
        linkedAccountStore: linkedAccountStore as never,
        capabilityStore: {} as never,
        apiUrl: 'http://test',
      }),
    )

    await postUpdate(app, buildGroupAdd({ adderTgId: 42, chatId: -1002000000001 }))
    await flushMicrotasks()
    await flushMicrotasks()

    expect(leaveChatCalls).toEqual(['-1002000000001'])
  })

  it('stays when the adder is the assistant owner', async () => {
    // Linked row pins adder to owner_1 — the assistant owner.
    const linkedAccountStore = makeLinkedAccountStore({
      userId: 'owner_1',
      assistantId: 'assistant_1',
    })

    const app = createTestApp(
      '/webhook/telegram-byo',
      telegramByoRoutes({
        provider: {} as never,
        systemPrompt: '',
        tools: new Map(),
        memoryStore: {} as never,
        integrationStore: makeIntegrationStore() as never,
        linkedAccountStore: linkedAccountStore as never,
        capabilityStore: {} as never,
        apiUrl: 'http://test',
      }),
    )

    await postUpdate(app, buildGroupAdd({ adderTgId: 42 }))
    await flushMicrotasks()
    await flushMicrotasks()

    expect(leaveChatCalls).toEqual([])
  })

  it('leaves the group when a non-owner linked user adds a personal bot (no team)', async () => {
    // Linked row resolves the adder to a stranger. Assistant has workspaceId=null,
    // so team-admin check is skipped and the route leaves.
    const linkedAccountStore = makeLinkedAccountStore({
      userId: 'stranger',
      assistantId: 'assistant_1',
    })

    const app = createTestApp(
      '/webhook/telegram-byo',
      telegramByoRoutes({
        provider: {} as never,
        systemPrompt: '',
        tools: new Map(),
        memoryStore: {} as never,
        integrationStore: makeIntegrationStore() as never,
        linkedAccountStore: linkedAccountStore as never,
        capabilityStore: {} as never,
        apiUrl: 'http://test',
      }),
    )

    await postUpdate(app, buildGroupAdd({ adderTgId: 42, chatId: -1002000000002 }))
    await flushMicrotasks()
    await flushMicrotasks()

    expect(leaveChatCalls).toEqual(['-1002000000002'])
    expect(teamRoleCalls).toEqual([]) // never consulted — personal bot
  })

  it('stays when the adder is a team admin on a team-scoped assistant', async () => {
    // Override findAssistantById to attach a workspaceId for this test only.
    const { findAssistantById } = await import('../../db/users.js')
    vi.mocked(findAssistantById).mockResolvedValueOnce({
      id: 'assistant_1',
      name: 'Team Bot',
      ownerUserId: 'owner_1',
      workspaceId: 'team_1',
      defaultModelAlias: 'gemini-flash',
      systemPrompt: null,
    } as never)

    teamRoleResponse = 'admin'

    const linkedAccountStore = makeLinkedAccountStore({
      userId: 'team_admin_user',
      assistantId: 'assistant_1',
    })

    const app = createTestApp(
      '/webhook/telegram-byo',
      telegramByoRoutes({
        provider: {} as never,
        systemPrompt: '',
        tools: new Map(),
        memoryStore: {} as never,
        integrationStore: makeIntegrationStore() as never,
        linkedAccountStore: linkedAccountStore as never,
        capabilityStore: {} as never,
        apiUrl: 'http://test',
      }),
    )

    await postUpdate(app, buildGroupAdd({ adderTgId: 42 }))
    await flushMicrotasks()
    await flushMicrotasks()

    expect(leaveChatCalls).toEqual([])
    expect(teamRoleCalls).toEqual([{ userId: 'team_admin_user', workspaceId: 'team_1' }])
  })

  // 2026-10-01: the add IS the approval. A workspace owner/admin adding the
  // bot through their own linked Telegram account approves the group.
  it('approves the group for workspace replies when a team admin adds the bot', async () => {
    const { findAssistantById } = await import('../../db/users.js')
    vi.mocked(findAssistantById).mockResolvedValueOnce({
      id: 'assistant_1', name: 'Team Bot', ownerUserId: 'owner_1', workspaceId: 'team_1',
      defaultModelAlias: 'gemini-flash', systemPrompt: null,
    } as never)
    teamRoleResponse = 'admin'
    const integrationStore = makeIntegrationStore()
    const app = createTestApp('/webhook/telegram-byo', telegramByoRoutes({
      provider: {} as never, systemPrompt: '', tools: new Map(), memoryStore: {} as never,
      integrationStore: integrationStore as never,
      linkedAccountStore: makeLinkedAccountStore({ userId: 'team_admin_user', assistantId: 'assistant_1' }) as never,
      capabilityStore: {} as never, apiUrl: 'http://test',
    }))

    await postUpdate(app, buildGroupAdd({ adderTgId: 42, chatId: -1002000000009 }))
    await vi.waitFor(() => expect(integrationStore.mergeConfigSystem).toHaveBeenCalledTimes(2))

    expect(leaveChatCalls).toEqual([])
    // One merge records seenChats; the other is the approval.
    const mutators = integrationStore.mergeConfigSystem.mock.calls.map((call) => (call as unknown[])[1] as (c: object) => { deliveryAudienceBindings?: unknown[] })
    const approved = mutators.map((mutate) => mutate({}).deliveryAudienceBindings).find(Boolean)
    expect(approved).toEqual([expect.objectContaining({
      channelId: '-1002000000009', audienceType: 'group', clearance: 'confidential',
      compartments: [], projectIds: [], recipientUserId: null, approvedByUserId: 'team_admin_user',
    })])
  })

  it('never approves a group for a personal (no workspace) bot', async () => {
    const integrationStore = makeIntegrationStore()
    const app = createTestApp('/webhook/telegram-byo', telegramByoRoutes({
      provider: {} as never, systemPrompt: '', tools: new Map(), memoryStore: {} as never,
      integrationStore: integrationStore as never,
      linkedAccountStore: makeLinkedAccountStore({ userId: 'owner_1', assistantId: 'assistant_1' }) as never,
      capabilityStore: {} as never, apiUrl: 'http://test',
    }))

    await postUpdate(app, buildGroupAdd({ adderTgId: 42 }))
    await flushMicrotasks()
    await flushMicrotasks()

    const mutators = integrationStore.mergeConfigSystem.mock.calls.map((call) => (call as unknown[])[1] as (c: object) => { deliveryAudienceBindings?: unknown[] })
    expect(mutators.some((mutate) => mutate({}).deliveryAudienceBindings)).toBe(false)
  })

  it('leaves when the adder is only a team member (not admin or owner)', async () => {
    const { findAssistantById } = await import('../../db/users.js')
    vi.mocked(findAssistantById).mockResolvedValueOnce({
      id: 'assistant_1',
      name: 'Team Bot',
      ownerUserId: 'owner_1',
      workspaceId: 'team_1',
      defaultModelAlias: 'gemini-flash',
      systemPrompt: null,
    } as never)

    teamRoleResponse = 'member' // plain member — not allowed to add

    const linkedAccountStore = makeLinkedAccountStore({
      userId: 'team_plain_member',
      assistantId: 'assistant_1',
    })

    const app = createTestApp(
      '/webhook/telegram-byo',
      telegramByoRoutes({
        provider: {} as never,
        systemPrompt: '',
        tools: new Map(),
        memoryStore: {} as never,
        integrationStore: makeIntegrationStore() as never,
        linkedAccountStore: linkedAccountStore as never,
        capabilityStore: {} as never,
        apiUrl: 'http://test',
      }),
    )

    await postUpdate(app, buildGroupAdd({ adderTgId: 42, chatId: -1002000000003 }))
    await flushMicrotasks()
    await flushMicrotasks()

    expect(leaveChatCalls).toEqual(['-1002000000003'])
  })

  it('does nothing for a private-chat membership change (not a group add)', async () => {
    const linkedAccountStore = makeLinkedAccountStore(null)

    const app = createTestApp(
      '/webhook/telegram-byo',
      telegramByoRoutes({
        provider: {} as never,
        systemPrompt: '',
        tools: new Map(),
        memoryStore: {} as never,
        integrationStore: makeIntegrationStore() as never,
        linkedAccountStore: linkedAccountStore as never,
        capabilityStore: {} as never,
        apiUrl: 'http://test',
      }),
    )

    // Private chat /start — old=left, new=member, chat.type=private.
    // We don't auto-leave DMs; those are the normal redirect path.
    await request(app)
      .post('/webhook/telegram-byo/channel_1')
      .set('x-telegram-bot-api-secret-token', 'webhook-secret')
      .send({
        update_id: 4242,
        my_chat_member: {
          chat: { id: 42, type: 'private' },
          from: { id: 42, first_name: 'Person' },
          date: Math.floor(Date.now() / 1000),
          old_chat_member: { status: 'left', user: { id: 999999, is_bot: true } },
          new_chat_member: { status: 'member', user: { id: 999999, is_bot: true } },
        },
      })
    await flushMicrotasks()
    await flushMicrotasks()

    expect(leaveChatCalls).toEqual([])
  })

  it('does nothing when the status change is not a fresh join', async () => {
    // old=member, new=administrator — privileges changed but bot was already
    // in the chat. We only act on fresh adds.
    const linkedAccountStore = makeLinkedAccountStore(null)

    const app = createTestApp(
      '/webhook/telegram-byo',
      telegramByoRoutes({
        provider: {} as never,
        systemPrompt: '',
        tools: new Map(),
        memoryStore: {} as never,
        integrationStore: makeIntegrationStore() as never,
        linkedAccountStore: linkedAccountStore as never,
        capabilityStore: {} as never,
        apiUrl: 'http://test',
      }),
    )

    await request(app)
      .post('/webhook/telegram-byo/channel_1')
      .set('x-telegram-bot-api-secret-token', 'webhook-secret')
      .send({
        update_id: 5050,
        my_chat_member: {
          chat: { id: -1002000000009, type: 'supergroup' },
          from: { id: 42, first_name: 'Person' },
          date: Math.floor(Date.now() / 1000),
          old_chat_member: { status: 'member', user: { id: 999999, is_bot: true } },
          new_chat_member: { status: 'administrator', user: { id: 999999, is_bot: true } },
        },
      })
    await flushMicrotasks()
    await flushMicrotasks()

    expect(leaveChatCalls).toEqual([])
  })
})

describe('[COMP:api/telegram-byo-route] persistSeenChat', () => {
  // Unit tests for the merge logic — no webhook involved. We drive a fake
  // store whose `mergeConfigSystem` just runs the mutator and captures the
  // produced config, so we can assert the dirty/skip behaviour.

  function makeFakeStore(initial: Record<string, unknown> = {}) {
    let current: Record<string, unknown> = { ...initial }
    const writes: Array<Record<string, unknown>> = []
    return {
      store: {
        mergeConfigSystem: vi.fn(async (_id: string, mutate: (c: Record<string, unknown>) => Record<string, unknown>) => {
          const next = mutate(current)
          if (next !== current) writes.push(next)
          current = next
        }),
      },
      getWrites: () => writes,
      getCurrent: () => current,
    }
  }

  it('adds a brand-new chat with no topic', async () => {
    const { store, getWrites } = makeFakeStore()
    await persistSeenChat(store as never, 'integ_1', {
      chatId: '-100',
      chatTitle: 'Eng',
      chatType: 'supergroup',
      isForum: false,
      topicId: null,
      topicName: null,
    })
    const writes = getWrites()
    expect(writes).toHaveLength(1)
    const seenChats = writes[0].seenChats as Array<Record<string, unknown>>
    expect(seenChats).toHaveLength(1)
    expect(seenChats[0]).toMatchObject({
      chatId: '-100',
      chatTitle: 'Eng',
      isForum: false,
      topics: [],
    })
  })

  it('adds a new topic to an existing chat', async () => {
    const { store, getWrites } = makeFakeStore({
      seenChats: [
        {
          chatId: '-100',
          chatTitle: 'Eng',
          isForum: true,
          topics: [],
          lastSeenAt: new Date().toISOString(),
        },
      ],
    })
    await persistSeenChat(store as never, 'integ_1', {
      chatId: '-100',
      chatTitle: 'Eng',
      chatType: 'supergroup',
      isForum: true,
      topicId: 7,
      topicName: 'standups',
    })
    const writes = getWrites()
    expect(writes).toHaveLength(1)
    const chat = (writes[0].seenChats as Array<Record<string, unknown>>)[0]
    expect(chat.topics).toEqual([
      expect.objectContaining({ topicId: 7, name: 'standups' }),
    ])
  })

  it('skips the write when chat is fresh, no new topic, no name change', async () => {
    const now = new Date().toISOString()
    const { store, getWrites } = makeFakeStore({
      seenChats: [
        {
          chatId: '-100',
          chatTitle: 'Eng',
          isForum: true,
          topics: [
            { topicId: 7, name: 'standups', lastSeenAt: now },
          ],
          lastSeenAt: now,
        },
      ],
    })
    await persistSeenChat(store as never, 'integ_1', {
      chatId: '-100',
      chatTitle: 'Eng',
      chatType: 'supergroup',
      isForum: true,
      topicId: 7,
      topicName: null,
    })
    expect(getWrites()).toEqual([])
  })

  it('upgrades a topic name when one becomes available', async () => {
    const now = new Date().toISOString()
    const { store, getWrites } = makeFakeStore({
      seenChats: [
        {
          chatId: '-100',
          chatTitle: 'Eng',
          isForum: true,
          topics: [
            { topicId: 7, name: null, lastSeenAt: now },
          ],
          lastSeenAt: now,
        },
      ],
    })
    await persistSeenChat(store as never, 'integ_1', {
      chatId: '-100',
      chatTitle: 'Eng',
      chatType: 'supergroup',
      isForum: true,
      topicId: 7,
      topicName: 'standups',
    })
    const writes = getWrites()
    expect(writes).toHaveLength(1)
    const chat = (writes[0].seenChats as Array<Record<string, unknown>>)[0]
    expect(chat.topics).toEqual([
      expect.objectContaining({ topicId: 7, name: 'standups' }),
    ])
  })

  it('refreshes a stale chat entry (>1h old)', async () => {
    const longAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString()
    const { store, getWrites } = makeFakeStore({
      seenChats: [
        {
          chatId: '-100',
          chatTitle: 'Eng',
          isForum: false,
          topics: [],
          lastSeenAt: longAgo,
        },
      ],
    })
    await persistSeenChat(store as never, 'integ_1', {
      chatId: '-100',
      chatTitle: 'Eng',
      chatType: 'supergroup',
      isForum: false,
      topicId: null,
      topicName: null,
    })
    expect(getWrites()).toHaveLength(1)
  })
})

// ──────────────────────────────────────────────────────────────────
// Legacy URL self-heal — channel-integrations split migration
// ──────────────────────────────────────────────────────────────────

describe('[COMP:api/telegram-byo-route] legacy URL self-heal', () => {
  // The webhook URL slug is the workspace `channels` id since migration 158.
  // Bots set up before the split still have an assistant id baked into the
  // Telegram-side webhook URL. The route must:
  //   1. Fall back from `getByChannelForWebhook` to
  //      `getCredentialsForAssistantSystem` when the URL slug doesn't match
  //      a channel row.
  //   2. Process the message normally (the integration is the same row, just
  //      reached via a different lookup).
  //   3. Re-issue `setWebhook` with the new channels-id URL fire-and-forget
  //      so the bot self-heals on the next inbound delivery.
  // See docs/architecture/channels/adapter-pattern.md.

  function makeLegacyIntegrationStore() {
    return {
      // Channel-id lookup misses — this is the legacy case.
      getByChannelForWebhook: vi.fn(async () => null),
      // Assistant-id lookup hits, returning an integration whose canonical
      // channelId is the new channels.id we want Telegram to start using.
      getCredentialsForAssistantSystem: vi.fn(async () => ({
        id: 'integ_legacy',
        channelId: 'channel_1',
        channelType: 'telegram',
        botUsername: 'testbot',
        botUserId: '999999',
        config: { requireMention: false },
        credentials: {
          bot_token: 'fake-token',
          webhook_secret: 'webhook-secret',
        },
      })),
      touchLastEventAt: vi.fn(async () => undefined),
      setBotUsername: vi.fn(async () => undefined),
      mergeConfigSystem: vi.fn(async () => undefined),
    }
  }

  function buildDmUpdate(text: string): Record<string, unknown> {
    return {
      update_id: 9001,
      message: {
        message_id: 1,
        from: { id: 42, first_name: 'Hinson', username: 'hinson' },
        chat: { id: 42, type: 'private' },
        date: Math.floor(Date.now() / 1000),
        text,
      },
    }
  }

  it('processes the message via the assistant-id fallback and re-registers the webhook URL', async () => {
    const store = makeLegacyIntegrationStore()
    const app = createTestApp(
      '/webhook/telegram-byo',
      telegramByoRoutes({
        provider: {} as never,
        systemPrompt: '',
        tools: new Map(),
        memoryStore: {} as never,
        integrationStore: store as never,
        capabilityStore: {} as never,
        apiUrl: 'http://test',
      }),
    )

    // POST with a legacy assistant-id URL — the slug is the assistant id,
    // not the canonical channels.id.
    await request(app)
      .post('/webhook/telegram-byo/legacy-assistant-id')
      .set('x-telegram-bot-api-secret-token', 'webhook-secret')
      .send(buildDmUpdate('GM Bro'))
    await flushMicrotasks()
    await flushMicrotasks()

    // Both lookups consulted.
    expect(store.getByChannelForWebhook).toHaveBeenCalledWith('legacy-assistant-id', 'telegram')
    expect(store.getCredentialsForAssistantSystem).toHaveBeenCalledWith('legacy-assistant-id', 'telegram')

    // setWebhook re-issued with the new channels-id URL.
    expect(setWebhookCalls).toEqual([
      { url: 'http://test/webhook/telegram/channel_1', secret: 'webhook-secret' },
    ])

    // The message still flowed through — no user-visible regression.
    expect(pipelineCalls).toHaveLength(1)
    expect(pipelineCalls[0]).toMatchObject({ channelId: '42', isGroupChat: false })
  })

  it('returns 404 when neither lookup resolves an integration', async () => {
    const store = {
      getByChannelForWebhook: vi.fn(async () => null),
      getCredentialsForAssistantSystem: vi.fn(async () => null),
      touchLastEventAt: vi.fn(async () => undefined),
      setBotUsername: vi.fn(async () => undefined),
      mergeConfigSystem: vi.fn(async () => undefined),
    }
    const app = createTestApp(
      '/webhook/telegram-byo',
      telegramByoRoutes({
        provider: {} as never,
        systemPrompt: '',
        tools: new Map(),
        memoryStore: {} as never,
        integrationStore: store as never,
        capabilityStore: {} as never,
        apiUrl: 'http://test',
      }),
    )

    const res = await request(app)
      .post('/webhook/telegram-byo/unknown')
      .set('x-telegram-bot-api-secret-token', 'webhook-secret')
      .send(buildDmUpdate('hi'))

    expect(res.status).toBe(404)
    expect(setWebhookCalls).toEqual([])
    expect(pipelineCalls).toEqual([])
  })

  it('does not re-register the webhook on the normal channels-id path', async () => {
    const app = createTestApp(
      '/webhook/telegram-byo',
      telegramByoRoutes({
        provider: {} as never,
        systemPrompt: '',
        tools: new Map(),
        memoryStore: {} as never,
        integrationStore: makeIntegrationStore() as never,
        capabilityStore: {} as never,
        apiUrl: 'http://test',
      }),
    )

    await request(app)
      .post('/webhook/telegram-byo/channel_1')
      .set('x-telegram-bot-api-secret-token', 'webhook-secret')
      .send(buildDmUpdate('hi'))
    await flushMicrotasks()
    await flushMicrotasks()

    expect(setWebhookCalls).toEqual([])
    expect(pipelineCalls).toHaveLength(1)
  })
})

describe('[COMP:api/telegram-byo-route] outbound documents', () => {
  it('threads pipeline documents through sendResponse to the adapter send', async () => {
    // Regression: this hook used to declare only `(text)`, so the documents
    // the pipeline resolved from sendFile vanished at this seam — adapter
    // capable, pipeline correct, tool successful, file never delivered
    // (the 2026-07-30 "sent your PDF" that never arrived).
    pipelineDocuments = [
      { filename: 'boarding-pass.pdf', mime: 'application/pdf', data: Buffer.from('%PDF-stub') },
    ]
    const app = createTestApp(
      '/webhook/telegram-byo',
      telegramByoRoutes({
        provider: {} as never,
        systemPrompt: '',
        tools: new Map(),
        memoryStore: {} as never,
        integrationStore: makeIntegrationStore() as never,
        capabilityStore: {} as never,
        apiUrl: 'http://test',
      }),
    )

    await postUpdate(app, {
      update_id: 7001,
      message: {
        message_id: 700,
        from: { id: 42, first_name: 'Hinson', username: 'hinson' },
        chat: { id: 42, type: 'private' },
        date: Math.floor(Date.now() / 1000),
        text: 'send me the pdf',
      },
    })
    await flushMicrotasks()
    await flushMicrotasks()

    expect(pipelineCalls).toHaveLength(1)
    const send = adapterSendCalls.at(-1)
    expect(send?.text).toBe('ok')
    expect(send?.documents?.map((d) => d.filename)).toEqual(['boarding-pass.pdf'])
  })
})


describe('[COMP:api/telegram-byo-route] question buttons', () => {
  function makeApp(config: Record<string, unknown> = { requireMention: true }, withIdentity = false) {
    return createTestApp('/webhook/telegram-byo', telegramByoRoutes({
      provider: {} as never, systemPrompt: '', tools: new Map(), memoryStore: {} as never,
      integrationStore: makeIntegrationStore(config) as never,
      ...(withIdentity ? {
        linkedAccountStore: { findByProvider: vi.fn(async () => ({ userId: 'owner_1', assistantId: 'assistant_1' })) } as never,
        channelUserStore: {} as never,
      } : {}),
      capabilityStore: {} as never, apiUrl: 'http://test',
    }))
  }
  const message = (text = '@testbot help') => ({ update_id: 900, message: {
    message_id: 900, from: { id: 42, first_name: 'Casey', username: 'casey' },
    chat: { id: -100, type: 'supergroup', is_forum: true }, message_thread_id: 7,
    date: 12345, text, entities: [{ type: 'mention', offset: 0, length: 8 }],
  } })
  const callback = (data: string, sender = 42, chat = -100, topic = 7) => ({
    update_id: 901, callback_query: { id: 'cq', from: { id: sender, username: 'casey' }, data,
      message: { message_id: 901, chat: { id: chat, type: 'supergroup', is_forum: true }, message_thread_id: topic },
    },
  })
  async function settle() { await flushMicrotasks(); await flushMicrotasks() }
  async function ask(app: ReturnType<typeof makeApp>) {
    pipelineQuestion = { question: 'Which?', options: ['A', '/connect'] }
    await postUpdate(app, message())
    await settle()
    const actions = adapterSendCalls.at(-1)?.actions?.filter(
      (action): action is Exclude<OutgoingAction, { kind: 'web_app' }> => 'data' in action,
    )
    expect(actions?.map((a) => a.label)).toEqual(['A', '/connect'])
    expect(adapterSendCalls.at(-1)?.text).toBe('Which?\n1. A\n2. /connect')
    pipelineQuestion = undefined
    return actions!
  }

  it('ACKs shared confirmation buttons before resolving, with sender isolation', async () => {
    const app = makeApp()
    confirmationOrder.length = 0
    const resolve = vi.fn(() => { confirmationOrder.push('resolve') })
    const dispose = channelConfirmations.register({
      channelType: 'telegram', integrationId: 'channel_1', conversationId: '-100:topic:7', senderId: '42',
    }, { toolCallId: 'tool-click', toolName: 'tool', serverName: 'server', input: {}, classification: null, description: '' }, { resolve } as never)
    try {
      await postUpdate(app, callback('mcp_confirm:tool-click:allow', 43))
      await settle()
      expect(resolve).not.toHaveBeenCalled()
      confirmationOrder.length = 0
      await postUpdate(app, callback('mcp_confirm:tool-click:allow'))
      await settle()
      expect(resolve).toHaveBeenCalledOnce()
      expect(confirmationOrder).toEqual(['ack', 'resolve'])
    } finally { dispose() }
  })

  it('intercepts shared text confirmations before acquiring the chat lock', async () => {
    const app = makeApp()
    const resolve = vi.fn()
    const dispose = channelConfirmations.register({
      channelType: 'telegram', integrationId: 'channel_1', conversationId: '-100:topic:7', senderId: '42',
    }, { toolCallId: 'tool-text', toolName: 'tool', serverName: 'server', input: {}, classification: null, description: '' }, { resolve } as never)
    try {
      await postUpdate(app, message('@testbot yes'))
      await settle()
      expect(resolve).toHaveBeenCalledOnce()
      expect(chatLockCalls).toHaveLength(0)
      expect(pipelineCalls).toHaveLength(0)
    } finally { dispose() }
  })

  it('routes a button label as ordinary text through the same sender, topic and lock, once', async () => {
    const app = makeApp()
    const actions = await ask(app)
    await postUpdate(app, callback(actions[1]!.data))
    await settle()
    expect(pipelineCalls).toHaveLength(2)
    expect(pipelineCalls[1]).toMatchObject({ userId: pipelineCalls[0]!.userId, channelId: '-100:topic:7', messageText: '/connect' })
    expect(pipelineCalls[1]?.conversationalAnswer).toBe(true)
    expect(chatLockCalls.at(-1)).toBe('tg-byo:-100:topic:7')
    await postUpdate(app, callback(actions[1]!.data))
    await settle()
    expect(pipelineCalls).toHaveLength(2)
  })

  it('marks approval-shaped native labels as conversational answers', async () => {
    const app = makeApp()
    pipelineQuestion = { question: 'Choose', options: ['approve abc123'] }
    await postUpdate(app, message())
    await settle()
    const action = adapterSendCalls.at(-1)!.actions![0]!
    if (!('data' in action)) throw new Error('Expected a conversational callback action')
    pipelineQuestion = undefined
    await postUpdate(app, callback(action.data))
    await settle()
    expect(pipelineCalls.at(-1)).toMatchObject({ messageText: 'approve abc123', conversationalAnswer: true })
  })

  it('rejects other group members, cross-chat and cross-topic clicks without consuming the valid answer', async () => {
    const app = makeApp()
    const [action] = await ask(app)
    for (const update of [callback(action!.data, 43), callback(action!.data, 42, -101), callback(action!.data, 42, -100, 8)]) {
      await postUpdate(app, update)
      await settle()
    }
    expect(pipelineCalls).toHaveLength(1)
    await postUpdate(app, callback(action!.data))
    await settle()
    expect(pipelineCalls).toHaveLength(2)
    expect(pipelineCalls[1]?.messageText).toBe('A')
  })

  it('accepts typed answers and invalidates old buttons', async () => {
    const app = makeApp()
    const [action] = await ask(app)
    await postUpdate(app, message('@testbot Something else'))
    await settle()
    expect(pipelineCalls).toHaveLength(2)
    expect(pipelineCalls[1]?.messageText).toContain('Something else')
    await postUpdate(app, callback(action!.data))
    await settle()
    expect(pipelineCalls).toHaveLength(2)
  })

  it('rechecks access policy before submitting a callback answer', async () => {
    const config: Record<string, unknown> = { requireMention: true }
    const app = makeApp(config)
    const [action] = await ask(app)
    config.userAccessMode = 'blocklist'
    config.blockedUserIds = ['42']
    await postUpdate(app, callback(action!.data))
    await settle()
    expect(pipelineCalls).toHaveLength(1)
  })

  it('rejects changed resolved identity and fails closed on identity lookup errors', async () => {
    const { findUserById } = await import('../../db/users.js')
    for (const failLookup of [false, true]) {
      const app = makeApp({ requireMention: true }, true)
      const [action] = await ask(app)
      const count = pipelineCalls.length
      if (failLookup) vi.mocked(findUserById).mockRejectedValueOnce(new Error('identity service unavailable'))
      else vi.mocked(findUserById).mockResolvedValueOnce({ id: 'other-user' } as never)
      await postUpdate(app, callback(action!.data))
      await settle()
      expect(pipelineCalls).toHaveLength(count)
    }
  })

  it('rejects a button after the chat is routed to another assistant', async () => {
    const { findAssistantById } = await import('../../db/users.js')
    const app = makeApp()
    const [action] = await ask(app)
    const original = await findAssistantById('assistant_1')
    vi.mocked(findAssistantById).mockResolvedValueOnce(original)
      .mockResolvedValueOnce({ ...original, id: 'assistant_2' } as never)
    const defaultRoute = await mockResolveTelegramRouting('channel_1', null)
    mockResolveTelegramRouting.mockResolvedValueOnce(defaultRoute).mockResolvedValueOnce({
      id: 'ca_2', channelId: 'channel_1', assistantId: 'assistant_2',
      externalSurfaceId: '-100:topic:7', modelAlias: 'standard', createdAt: new Date(),
    })
    await postUpdate(app, callback(action!.data))
    await settle()
    expect(pipelineCalls).toHaveLength(1)
  })

})

describe('[COMP:api/telegram-byo-route] durable workflow pipeline handoff', () => {
  it.each(['click', 'typed', 'persistent'] as const)('preserves authenticated %s context for central interception', async (kind) => {
    const store = { create: vi.fn(), attach: vi.fn(), find: vi.fn(), consume: vi.fn(), isQuestionMessage: vi.fn() }
    const app = createTestApp('/webhook/telegram-byo', telegramByoRoutes({
      provider: {} as never, systemPrompt: '', tools: new Map(), memoryStore: {} as never,
      integrationStore: makeIntegrationStore() as never, questionStore: store,
      linkedAccountStore: { findByProvider: vi.fn(async () => ({ userId: 'owner_1', assistantId: 'assistant_1' })) } as never,
      channelUserStore: {} as never, capabilityStore: {} as never, apiUrl: 'http://test',
    }))
    const chat = { id: -100, type: 'supergroup', is_forum: true }
    const from = { id: 42, first_name: 'Casey', username: 'casey' }
    const data = kind === 'persistent' ? 'mcp_confirm:stale:always' : `wq:${'a'.repeat(24)}:0`
    await postUpdate(app, kind !== 'typed' ? {
      update_id: 5001, callback_query: { id: 'workflow-click', from, data,
        message: { message_id: 42, chat, message_thread_id: 7 } },
    } : {
      update_id: 5002, message: { message_id: 43, from, chat, message_thread_id: 7, text: 'test', date: 12345,
        reply_to_message: { message_id: 42, from: { id: 1, is_bot: true, username: 'testbot' }, text: 'Which?' } },
    })
    await flushMicrotasks(); await flushMicrotasks()
    if (kind !== 'typed') {
      expect(pipelineCalls).toHaveLength(0)
      expect(adapterSendCalls.at(-1)?.text).toContain('unavailable')
      return
    }
    expect(pipelineCalls).toHaveLength(1)
    expect(pipelineCalls[0]).toMatchObject({
      questionIntegrationId: 'integ_1', questionStore: store,
      interactionScope: { channelType: 'telegram', integrationId: 'channel_1', conversationId: '-100:topic:7', senderId: '42' },
      incomingMessage: { channelId: '-100:topic:7', userId: '42' },
    })
    if (kind === 'typed') expect(pipelineCalls[0]?.incomingMessage?.replyToMessageId).toBe('42')
    else expect(pipelineCalls[0]?.workflowCallback).toEqual({ data, messageId: '42' })
    expect(store.find).not.toHaveBeenCalled() // route does not own workflow interpretation
  })
})


describe('[COMP:api/telegram-byo-route] unverified workflow authority', () => {
  it.each(['approve abc123', 'durable answer'])('never verifies owner fallback for %s with absent identity services', async text => {
    const app = createTestApp('/webhook/telegram-byo', telegramByoRoutes({
      provider: {} as never, systemPrompt: '', tools: new Map(), memoryStore: {} as never,
      integrationStore: makeIntegrationStore({ requireMention: false }) as never,
      capabilityStore: {} as never, apiUrl: 'http://test',
    }))
    await postUpdate(app, { update_id: 991, message: {
      message_id: 991, from: { id: 42 }, chat: { id: -100, type: 'supergroup' }, date: 1, text,
      ...(text === 'durable answer' ? { reply_to_message: { message_id: 50, text: 'Which?', from: { id: 1, is_bot: true } } } : {}),
    } })
    await flushMicrotasks(); await flushMicrotasks()
    if (text === 'approve abc123') {
      expect(pipelineCalls).toHaveLength(0)
      expect(adapterSendCalls.at(-1)?.text).toContain('unavailable')
    } else {
      expect(pipelineCalls).toHaveLength(1)
      expect(pipelineCalls[0]).toMatchObject({ userId: 'owner_1', isIdentified: false, externalGuest: true })
    }
  })

  it.each(['approve abc123', 'durable answer', 'ordinary chat'])('refuses %s when group sender identity lookup fails', async text => {
    const app = createTestApp('/webhook/telegram-byo', telegramByoRoutes({
      provider: {} as never, systemPrompt: '', tools: new Map(), memoryStore: {} as never,
      integrationStore: makeIntegrationStore({ requireMention: false }) as never,
      linkedAccountStore: { findByProvider: vi.fn(async () => { throw new Error('identity offline') }) } as never,
      channelUserStore: {} as never, capabilityStore: {} as never, apiUrl: 'http://test',
    }))
    await postUpdate(app, { update_id: 992, message: {
      message_id: 992, from: { id: 42 }, chat: { id: -100, type: 'supergroup' }, date: 1, text,
      ...(text === 'durable answer' ? { reply_to_message: { message_id: 50, text: 'Which?', from: { id: 1, is_bot: true } } } : {}),
    } })
    await flushMicrotasks(); await flushMicrotasks()
    expect(pipelineCalls).toHaveLength(0)
    expect(adapterSendCalls.at(-1)?.text).toContain('identity could not be verified')
  })
})


describe.each([
  { capabilities: [], chatType: 'private' }, { capabilities: ['chat'], chatType: 'private' },
  { capabilities: [], chatType: 'supergroup' }, { capabilities: ['chat'], chatType: 'supergroup' },
])('Telegram incoming workflow events ($capabilities, $chatType)', ({ capabilities, chatType }) => {
  it('does not turn button callbacks into incoming-message events', async () => {
    vi.mocked(dispatchIncomingMessageEvent).mockClear()
    const app = createTestApp('/webhook/telegram-byo', telegramByoRoutes({
      provider: {} as never, systemPrompt: '', tools: new Map(), memoryStore: {} as never,
      integrationStore: makeIntegrationStore() as never, capabilityStore: {} as never, apiUrl: 'http://test',
    }))
    await postUpdate(app, { update_id: 99, callback_query: {
      id: 'callback', from: { id: 42 }, data: 'unknown:callback',
      message: { message_id: 1, date: 1700000000, chat: { id: 42, type: 'private' }, text: 'button message' },
    } })
    await flushMicrotasks()
    expect(dispatchIncomingMessageEvent).not.toHaveBeenCalled()
  })

  it.each([
    ['addressed text', { text: '@testbot hello' }, {}, 1],
    ['passive text', { text: 'room chatter' }, {}, 1],
    ['passive photo', { photo: [{ file_id: 'photo', width: 1, height: 1 }] }, {}, 1],
    ['blocked sender', { text: 'blocked' }, { userAccessMode: 'blocklist', blockedUserIds: ['42'] }, 0],
    ['empty allowlist', { text: 'denied' }, { userAccessMode: 'allowlist', allowedUserIds: [] }, 0],
    ['self echo', { text: 'bot', from: { id: 999999, is_bot: true } }, {}, 0],
    ['automatic forward', { text: 'forward', is_automatic_forward: true }, {}, 0],
  ])('%s is handled before disabled chat/routing', async (_name, fields, config, count) => {
    vi.mocked(dispatchIncomingMessageEvent).mockClear()
    const { getChannelForWebhook } = await import('../../db/channels-store.js')
    vi.mocked(getChannelForWebhook).mockResolvedValueOnce({
      workspaceId: 'ws_1', status: 'active', enabledCapabilities: capabilities,
    } as never)
    const app = createTestApp('/webhook/telegram-byo', telegramByoRoutes({
      provider: {} as never, systemPrompt: '', tools: new Map(), memoryStore: {} as never,
      integrationStore: makeIntegrationStore(config) as never, capabilityStore: {} as never, apiUrl: 'http://test',
    }))
    await postUpdate(app, { update_id: 123, message: {
      message_id: 456, date: 1700000000, from: { id: 42, first_name: 'User' },
      chat: { id: chatType === 'private' ? 42 : -100, type: chatType }, ...fields,
    } })
    await flushMicrotasks()
    // Preserve direct-message workflow coverage while also proving that
    // Personal group inputs never enter workspace-wide workflow persistence.
    const expectedCount = chatType === 'private' ? count as number : 0
    expect(dispatchIncomingMessageEvent).toHaveBeenCalledTimes(expectedCount)
    if (expectedCount) expect(dispatchIncomingMessageEvent).toHaveBeenCalledWith(expect.objectContaining({
      workspaceId: 'ws_1', integrationId: 'integ_1',
      incoming: expect.objectContaining({ channelType: 'telegram', messageId: '456', userId: '42', timestamp: 1700000000 }),
    }))
  })
})


describe('Telegram workflow provider identity', () => {
  function app() {
    return createTestApp('/webhook/telegram-byo', telegramByoRoutes({
      provider: {} as never, systemPrompt: '', tools: new Map(), memoryStore: {} as never,
      integrationStore: makeIntegrationStore() as never, capabilityStore: {} as never, apiUrl: 'http://test',
    }))
  }
  async function disableChat() {
    vi.mocked(dispatchIncomingMessageEvent).mockClear()
    const { getChannelForWebhook } = await import('../../db/channels-store.js')
    vi.mocked(getChannelForWebhook).mockResolvedValueOnce({ workspaceId: 'ws', status: 'active', enabledCapabilities: [] } as never)
  }
  it.each(['text', 'caption'])('matches Telegram %s entity IDs and handles using UTF-16 offsets', async field => {
    await disableChat()
    const text = '😀 @Other Human @TESTBOT'
    await postUpdate(app(), { update_id: 1, message: {
      message_id: 1, date: 1700000000, from: { id: 42 }, chat: { id: 42, type: 'private' },
      [field]: text, [field === 'text' ? 'entities' : 'caption_entities']: [
        { type: 'mention', offset: 3, length: 6 },
        { type: 'text_mention', offset: 10, length: 5, user: { id: 123 } },
        { type: 'text_mention', offset: 10, length: 5, user: { id: 123 } },
        { type: 'mention', offset: 16, length: 8 },
      ],
    } })
    await flushMicrotasks()
    expect(dispatchIncomingMessageEvent).toHaveBeenCalledOnce()
    await expectMentionMatches(vi.mocked(dispatchIncomingMessageEvent).mock.calls[0][0], ['@other', '123', '@testbot', '999999'])
  })
  it('keeps direct and nested passive replies out of recording and events when chat is disabled', async () => {
    linkedDiscussionChatId = -10010
    mockResolveTelegramRouting.mockClear()
    mockResolveAnyRouting.mockClear()
    for (const reply of [{ message_id: 30, is_automatic_forward: true }, { message_id: 31 }]) {
      await disableChat()
      await postUpdate(app(), { update_id: 2, message: {
        message_id: 32, date: 1700000000, from: { id: 42 }, chat: { id: -10020, type: 'supergroup' },
        ...('is_automatic_forward' in reply ? {} : { message_thread_id: 30 }),
        reply_to_message: reply, text: 'passive comment',
      } })
      await flushMicrotasks()
      expect(dispatchIncomingMessageEvent).not.toHaveBeenCalled()
    }
    expect(admitTelegramRecording).not.toHaveBeenCalled()
    expect(archiveUnroutedInbound).not.toHaveBeenCalled()
    expect(mockResolveTelegramRouting).not.toHaveBeenCalled()
    expect(mockResolveAnyRouting).not.toHaveBeenCalled()
    expect(pipelineCalls).toHaveLength(0)
  })
  it('does not dispatch a room-scoped event when nested discussion metadata lookup fails', async () => {
    await disableChat()
    chatLookupFails = true
    await postUpdate(app(), { update_id: 3, message: {
      message_id: 33, date: 1700000000, from: { id: 42 }, chat: { id: -10020, type: 'supergroup' },
      message_thread_id: 30, reply_to_message: { message_id: 31 }, text: 'comment',
    } })
    await flushMicrotasks()
    expect(dispatchIncomingMessageEvent).not.toHaveBeenCalled()
  })
})


describe('[COMP:api/telegram-byo-route] group upload recording boundary', () => {
  it('keeps two installations and replayed albums out of workspace file intake and receipts', async () => {
    const { resolveRoomBinding } = await import('../../channel-room/room.js')
    const { findAssistantById } = await import('../../db/users.js')
    const { createDeliveryAudienceEnvelopeResolver } = await import('../../context-scope/delivery-authority.js')
    const { resolveLiveAccessCeilingSystem } = await import('../../context-scope/resolve-turn-scope.js')
    vi.mocked(resolveRoomBinding).mockResolvedValue({ workspaceId: 'ws_1', channelIntegrationId: 'integ_1' })
    const grants = { workspaceId: 'ws_1', userId: 'owner_1', clearance: 'internal' as const,
      compartments: [], mutationCompartments: [], projectIds: [], visibilityAssistantIds: null }
    vi.mocked(createDeliveryAudienceEnvelopeResolver).mockReturnValue(async () => ({ allowed: true, source: 'binding', ceiling: { ...grants, userId: '' } }))
    vi.mocked(resolveLiveAccessCeilingSystem).mockResolvedValue({ ...grants, clearance: 'confidential' })
    vi.mocked(findAssistantById).mockResolvedValue({ id: 'assistant_1', name: 'First', ownerUserId: 'owner_1',
      workspaceId: 'ws_1', defaultModelAlias: 'standard', kind: 'standard', clearance: 'confidential', compartments: [] } as never)
    const ingest = vi.fn(async () => ({ status: 'ingested', kind: 'document', episodeId: null, fileName: 'report.pdf', fileId: 'shared-file' } as const))
    const integrationStore = makeIntegrationStore({ requireMention: false })
    const app = createTestApp('/webhook/telegram-byo', telegramByoRoutes({ provider: {} as never,
      systemPrompt: '', tools: new Map(), memoryStore: {} as never, capabilityStore: {} as never,
      integrationStore: integrationStore as never, apiUrl: 'http://test',
      linkedAccountStore: { findByProvider: async () => ({ userId: 'owner_1' }) } as never,
      channelUserStore: {} as never,
      ingestChannelMediaRef: ingest,
    }))
    const update = { update_id: 9901, message: { message_id: 9901, date: 1700000000,
      from: { id: 42, first_name: 'Example' }, chat: { id: -100123, type: 'supergroup' },
      document: { file_id: 'bot-one-id', file_name: 'report.pdf', mime_type: 'application/pdf', file_size: 42 } } }
    const originalRoute = await mockResolveTelegramRouting('channel_1', null)
    try {
      await postUpdate(app, update)
      await vi.waitFor(() => expect(admitTelegramRecording).toHaveBeenCalledOnce())
      expect(ingest).not.toHaveBeenCalled()
      expect(adapterSendCalls.some(c => c.text?.startsWith('Saved "report.pdf"'))).toBe(false)
      // A second bot receives a different bot-local file_id for the SAME group message.
      const originalIntegration = await integrationStore.getByChannelForWebhook()
      integrationStore.getByChannelForWebhook.mockResolvedValue({ ...originalIntegration, id: 'integ_2', botUsername: 'otherbot' })
      const originalAssistant = await findAssistantById('assistant_1')
      vi.mocked(findAssistantById).mockImplementation(async id => ({ ...originalAssistant, id }) as never)
      mockResolveTelegramRouting.mockResolvedValue({ id: 'ca_2', channelId: 'channel_1', assistantId: 'assistant_2', externalSurfaceId: null, modelAlias: 'standard', createdAt: new Date() })
      await postUpdate(app, { ...update, message: { ...update.message, document: { ...update.message.document, file_id: 'bot-two-id' } } })
      await flushMicrotasks(); await flushMicrotasks()
      expect(admitTelegramRecording).toHaveBeenCalledTimes(2)
      expect(ingest).not.toHaveBeenCalled()
      expect(adapterSendCalls.filter(c => c.text?.startsWith('Saved "report.pdf"'))).toHaveLength(0)
      // Each installation can receive an album in a different order. Its
      // provider album id, rather than the selected base message, owns intake.
      const album = (id: number) => ({ update_id: id, message: { ...update.message,
        message_id: id, media_group_id: 'shared-album', document: { ...update.message.document, file_id: `album-${id}` } } })
      await postUpdate(app, album(9910))
      await postUpdate(app, album(9911))
      await vi.waitFor(() => expect(admitTelegramRecording).toHaveBeenCalledTimes(4), { timeout: 2000 })
      expect(ingest).not.toHaveBeenCalled()
      expect(adapterSendCalls.filter(c => c.text?.startsWith('Saved 2 files'))).toHaveLength(0)
      await postUpdate(app, album(9911))
      await postUpdate(app, album(9910))
      // Wait for the replayed album to reach recording admission.
      await vi.waitFor(() => expect(chatLockCalls.filter(c => c === 'tg-byo:-100123')).toHaveLength(4), { timeout: 2000 })
      await flushMicrotasks(); await flushMicrotasks()
      expect(admitTelegramRecording).toHaveBeenCalledTimes(6)
      expect(ingest).not.toHaveBeenCalled()
      expect(adapterSendCalls.some(c => c.text?.startsWith('Saved '))).toBe(false)
      expect(adapterSendCalls.filter(c => c.text?.startsWith('Saved 2 files'))).toHaveLength(0)
      vi.mocked(resolveLiveAccessCeilingSystem).mockResolvedValue({ ...grants, clearance: 'public' })
      const resolvedBeforeRefusal = mediaResolveCalls.length
      await postUpdate(app, { ...update, update_id: 9902, message: { ...update.message, message_id: 9902 } })
      await vi.waitFor(() => expect(adapterSendCalls.some(c => c.text === 'This assistant cannot read this group context.')).toBe(true))
      expect(mediaResolveCalls).toHaveLength(resolvedBeforeRefusal)
      expect(ingest).not.toHaveBeenCalled()
    } finally {
      mockResolveTelegramRouting.mockResolvedValue(originalRoute)
      vi.mocked(resolveRoomBinding).mockResolvedValue(null)
      vi.mocked(findAssistantById).mockResolvedValue({ id: 'assistant_1', name: 'Test Assistant', ownerUserId: 'owner_1', workspaceId: null, defaultModelAlias: 'gemini-flash', systemPrompt: null } as never)
    }
  })
})


describe('[COMP:api/telegram-byo-route] original media archive', () => {
  function archiveApp(
    config: Record<string, unknown> = { requireMention: true },
    extra: Partial<Parameters<typeof telegramByoRoutes>[0]> = {},
  ) {
    const storeBuffer = vi.fn(async (input: { providerMessageId: string; bytes: Buffer; mime: string; filename: string }) => ({
      assetId: `asset_${input.providerMessageId}`,
      sha256: createHash('sha256').update(input.bytes).digest('hex'),
      filename: input.filename, mime: input.mime, sizeBytes: input.bytes.length,
    }))
    const integrationStore = makeIntegrationStore(config)
    const app = createTestApp('/webhook/telegram-byo', telegramByoRoutes({
      provider: {} as never, systemPrompt: '', tools: new Map(), memoryStore: {} as never,
      capabilityStore: {} as never, apiUrl: 'https://api.example.com', integrationStore: integrationStore as never,
      archiveMedia: { storeBuffer } as never, ...extra,
    }))
    return { app, storeBuffer }
  }
  function photo(messageId: number, extra: Record<string, unknown> = {}) {
    return { update_id: messageId, message: {
      message_id: messageId, date: 1_700_000_000,
      chat: { id: -100101, type: 'supergroup', is_forum: true }, message_thread_id: 7,
      from: { id: 42, first_name: 'Example Sender' },
      photo: [{ file_id: `small_${messageId}` }, { file_id: `large_${messageId}` }],
      ...(typeof extra.caption === 'string' && extra.caption.startsWith('@testbot')
        ? { caption_entities: [{ type: 'mention', offset: 0, length: 8 }] } : {}),
      ...extra,
    } }
  }
  // Direct-message archives retain their existing guarantees. Group inputs
  // below separately assert the new owner-only recording boundary.
  function directPhoto(messageId: number, extra: Record<string, unknown> = {}) {
    return photo(messageId, { chat: { id: 101, type: 'private' }, message_thread_id: undefined, ...extra })
  }

  it('stages an addressed photo under the canonical owner and binding before append, reusing its bytes for the turn', async () => {
    const { app, storeBuffer } = archiveApp()
    await postUpdate(app, directPhoto(601, { caption: '@testbot inspect this' }))
    await vi.waitFor(() => expect(pipelineCalls).toHaveLength(1))
    expect(resolveChatArchiveInstanceId).toHaveBeenCalledWith(expect.objectContaining({
      workspaceId: 'ws_1', ownerUserId: 'archive_owner_1', source: 'telegram', conversationId: '101',
    }))
    expect(storeBuffer).toHaveBeenCalledWith(expect.objectContaining({
      workspaceId: 'ws_1', instanceId: 'archive_instance_1', ownerUserId: 'archive_owner_1',
      providerMessageId: 'telegram:v1:101:601', kind: 'image', mime: 'image/jpeg', bytes: Buffer.from('bytes-of-large_601'),
    }))
    expect(storeBuffer.mock.invocationCallOrder[0]).toBeLessThan(archiveUnroutedInbound.mock.invocationCallOrder[0])
    expect(archiveUnroutedInbound).toHaveBeenCalledWith(expect.objectContaining({
      workspaceId: 'ws_1', message: expect.objectContaining({
        messageId: '601', archiveMediaRef: expect.objectContaining({ sha256: createHash('sha256').update('bytes-of-large_601').digest('hex') }),
      }),
    }))
    expect(pipelineCalls[0].archiveInboundAlreadyPersisted).toBe(true)
    expect(mediaDownloadCalls).toEqual(['large_601'])
    const archived = archiveUnroutedInbound.mock.calls[0][0] as { message: IncomingMessage }
    const wire = normalizeInboundChatMessage({ source: 'telegram', message: archived.message })
    expect(wire.media_ref).toMatchObject({ sha256: createHash('sha256').update('bytes-of-large_601').digest('hex'), availability: 'stored' })
    expect(JSON.stringify(wire)).not.toMatch(/large_601|fake-token|file_id/)
    expect(wire.raw_provider_blob).toBeNull()
  })

  it('keeps media upload and append identities distinct when two chats share message id 1', async () => {
    const { app, storeBuffer } = archiveApp()
    await postUpdate(app, directPhoto(1))
    await postUpdate(app, directPhoto(1, { chat: { id: 202, type: 'private' }, photo: [{ file_id: 'other_chat_photo' }] }))
    await vi.waitFor(() => expect(archiveUnroutedInbound).toHaveBeenCalledTimes(2))
    const uploads = storeBuffer.mock.calls.map(([input]) => input.providerMessageId)
    const appends = archiveUnroutedInbound.mock.calls.map(([input]) => {
      const message = (input as { message: IncomingMessage }).message
      expect(message.messageId).toBe('1') // live provider identity is unchanged
      return normalizeInboundChatMessage({ source: 'telegram', message })
    })
    expect(uploads).toEqual(['telegram:v1:101:1', 'telegram:v1:202:1'])
    expect(appends.map(message => message.provider_message_id)).toEqual(uploads)
    expect(appends[0].media_ref).not.toEqual(appends[1].media_ref)
    expect(uploads[0]).toBe(archiveProviderMessageId('telegram', '101', '1'))
  })

  it('records an unaddressed group photo without archive uploads or a conversational turn', async () => {
    const { app, storeBuffer } = archiveApp()
    await postUpdate(app, photo(602))
    await vi.waitFor(() => expect(admitTelegramRecording).toHaveBeenCalledOnce())
    await flushMicrotasks()
    expect(storeBuffer).not.toHaveBeenCalled()
    expect(archiveUnroutedInbound).not.toHaveBeenCalled()
    expect(admitTelegramRecording).toHaveBeenCalledWith(expect.objectContaining({providerMessageId:'602',text:'[photo]'}))
    expect(pipelineCalls).toHaveLength(0)
    expect(adapterSendCalls).toHaveLength(0)
  })

  it('keeps each album member and reuses downloads while the model receives one merged turn', async () => {
    const { app, storeBuffer } = archiveApp()
    await postUpdate(app, directPhoto(603, { caption: '@testbot compare these', media_group_id: 'album_example' }))
    await postUpdate(app, directPhoto(604, { media_group_id: 'album_example' }))
    await vi.waitFor(() => expect(pipelineCalls).toHaveLength(1))
    expect(storeBuffer.mock.calls.map(([input]) => input.providerMessageId)).toEqual([
      'telegram:v1:101:603', 'telegram:v1:101:604',
    ])
    expect(archiveUnroutedInbound.mock.calls.map(([input]) => (input as { message: IncomingMessage }).message.messageId))
      .toEqual(['603', '604'])
    expect(pipelineCalls[0].archiveInboundAlreadyPersisted).toBe(true)
    expect(pipelineCalls[0].userContentBlocks?.filter(block => block.type === 'image')).toHaveLength(2)
    expect(mediaDownloadCalls).toEqual(['large_603', 'large_604'])
  })

  it('waits for an album member whose staging outlasts the conversational buffer', async () => {
    const { app, storeBuffer } = archiveApp()
    const original = storeBuffer.getMockImplementation()!
    let release: () => void = () => {}
    const paused = new Promise<void>(resolve => { release = resolve })
    storeBuffer.mockImplementation(async input => {
      if (input.providerMessageId === 'telegram:v1:101:610') await paused
      return original(input)
    })
    await postUpdate(app, directPhoto(609, { caption: '@testbot compare these', media_group_id: 'slow_album' }))
    await postUpdate(app, directPhoto(610, { media_group_id: 'slow_album' }))
    await vi.waitFor(() => expect(storeBuffer).toHaveBeenCalledTimes(2))
    await new Promise(resolve => setTimeout(resolve, 550))
    expect(pipelineCalls).toHaveLength(0)
    release()
    await vi.waitFor(() => expect(pipelineCalls).toHaveLength(1), { timeout: 2000 })
    expect(pipelineCalls[0].userContentBlocks?.filter(block => block.type === 'image')).toHaveLength(2)
    expect(mediaDownloadCalls).toEqual(['large_609', 'large_610'])
  })

  it('keeps a staged album member pending while workflow dispatch delays its buffer enrollment', async () => {
    const { app, storeBuffer } = archiveApp()
    const dispatch = vi.mocked(dispatchIncomingMessageEvent)
    dispatch.mockReset().mockResolvedValue(undefined)
    let release: () => void = () => {}
    const paused = new Promise<void>(resolve => { release = resolve })
    try {
      await postUpdate(app, directPhoto(613, { caption: '@testbot compare these', media_group_id: 'dispatch_album' }))
      await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(1))
      dispatch.mockImplementationOnce(async () => { await paused })
      await postUpdate(app, directPhoto(614, { media_group_id: 'dispatch_album' }))
      await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(2))
      // Both assets and archive messages are complete. Only the later routing
      // leg is waiting, which previously released the album guard too early.
      expect(storeBuffer).toHaveBeenCalledTimes(2)
      expect(archiveUnroutedInbound).toHaveBeenCalledTimes(2)
      await new Promise(resolve => setTimeout(resolve, 550))
      expect(pipelineCalls).toHaveLength(0)
      release()
      await vi.waitFor(() => expect(pipelineCalls).toHaveLength(1), { timeout: 2000 })
      expect(pipelineCalls[0].userContentBlocks?.filter(block => block.type === 'image')).toHaveLength(2)
      expect(mediaDownloadCalls).toEqual(['large_613', 'large_614'])
    } finally {
      release()
      dispatch.mockReset().mockResolvedValue(undefined)
    }
  })

  it('records a provider download failure without claiming a stored asset', async () => {
    const { app, storeBuffer } = archiveApp()
    mediaDownloadError = new Error('provider temporarily unavailable')
    await postUpdate(app, directPhoto(611))
    await vi.waitFor(() => expect(archiveUnroutedInbound).toHaveBeenCalledTimes(1))
    expect(storeBuffer).not.toHaveBeenCalled()
    const input = archiveUnroutedInbound.mock.calls[0][0] as { message: IncomingMessage }
    expect(input.message.archiveMediaAvailability).toBe('failed')
    expect(input.message.archiveMediaRef).toBeUndefined()
  })

  it.each(['single', 'album', 'voice'])('keeps reused %s download failures token-safe in live error logs', async kind => {
    const { app } = archiveApp({ requireMention: true }, kind === 'voice'
      ? { voiceTranscription: { enabled: true, apiKey: 'fake-test-key' } } : {})
    mediaDownloadError = new TelegramApiError('downloadFile', 'https://api.example.com/file/bot-secret/image', 502)
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await postUpdate(app, directPhoto(620, {
        caption: '@testbot inspect this',
        ...(kind === 'album' ? { media_group_id: 'failed_album' } : {}),
        ...(kind === 'voice' ? { photo: undefined, voice: { file_id: 'large_620', duration: 1 } } : {}),
      }))
      await vi.waitFor(() => expect(pipelineCalls).toHaveLength(1), { timeout: 2000 })
      expect(errors).toHaveBeenCalled()
      expect(JSON.stringify(errors.mock.calls)).not.toContain('bot-secret')
      expect(JSON.stringify(errors.mock.calls)).toContain('502')
      expect(mediaDownloadCalls).toEqual(['large_620'])
    } finally { errors.mockRestore() }
  })

  it('records an unavailable provider source as missing instead of inventing bytes', async () => {
    const { app, storeBuffer } = archiveApp()
    await postUpdate(app, directPhoto(612, { photo: [{}], caption: 'source missing' }))
    await vi.waitFor(() => expect(archiveUnroutedInbound).toHaveBeenCalledTimes(1))
    expect(storeBuffer).not.toHaveBeenCalled()
    const input = archiveUnroutedInbound.mock.calls[0][0] as { message: IncomingMessage }
    expect(input.message.archiveMediaAvailability).toBe('missing')
    expect(input.message.archiveMediaRef).toBeUndefined()
  })

  it('stages before no-routing and blocklist exits, retaining the account archive', async () => {
    mockResolveAnyRouting.mockResolvedValueOnce(null)
    mockResolveTelegramRouting.mockResolvedValueOnce(null)
    const first = archiveApp()
    await postUpdate(first.app, directPhoto(605))
    await vi.waitFor(() => expect(archiveUnroutedInbound).toHaveBeenCalledTimes(1))
    await flushMicrotasks()
    const second = archiveApp({ requireMention: false, userAccessMode: 'blocklist', blockedUserIds: ['42'] })
    await postUpdate(second.app, directPhoto(606))
    await vi.waitFor(() => expect(archiveUnroutedInbound).toHaveBeenCalledTimes(2))
    await flushMicrotasks()
    expect(first.storeBuffer).toHaveBeenCalledTimes(1)
    expect(second.storeBuffer).toHaveBeenCalledTimes(1)
    expect(pipelineCalls).toHaveLength(0)
  })

  it.each([{}, { requireMentionOverrides: [{ chatId: '-100101', topicId: 134 }] }])('keeps an unowned album ephemeral until invocation, then records its original members privately (%j)', async config => {
    vi.mocked(hasTelegramWorkspaceConversationBinding).mockResolvedValue(false)
    const { app, storeBuffer } = archiveApp(config)
    await postUpdate(app, photo(620, { media_group_id: 'invoked_foreign_album',
      reply_to_message: { message_id: 99, text: 'foreign context', is_automatic_forward: true } }))
    await flushMicrotasks()
    expect(storeBuffer).not.toHaveBeenCalled()
    expect(archiveUnroutedInbound).not.toHaveBeenCalled()
    expect(resolveChatArchiveInstanceId).not.toHaveBeenCalled()
    await postUpdate(app, photo(621, { media_group_id: 'invoked_foreign_album', caption: '@testbot inspect these' }))
    await vi.waitFor(() => expect(pipelineCalls).toHaveLength(1), { timeout: 2000 })
    expect(storeBuffer).not.toHaveBeenCalled()
    expect(archiveUnroutedInbound).not.toHaveBeenCalled()
    const originals = vi.mocked(admitTelegramRecording).mock.calls.map(([input]) => input)
    expect(originals.map(message => message.providerMessageId).sort()).toEqual(['620', '621'])
    expect(JSON.stringify(originals)).not.toContain('foreign context')
    expect((pipelineCalls[0].replyRaw as { reply_to_message?: unknown })?.reply_to_message).toBeUndefined()
    expect(pipelineCalls[0].archiveInboundAlreadyPersisted).toBe(false)
    expect(mediaDownloadCalls.sort()).toEqual(['large_620', 'large_621'])
  })

  it('never stages or archives uninvoked foreign album media', async () => {
    vi.mocked(hasTelegramWorkspaceConversationBinding).mockResolvedValue(false)
    const { app, storeBuffer } = archiveApp()
    await postUpdate(app, photo(622, { media_group_id: 'uninvoked_foreign_album' }))
    await new Promise(resolve => setTimeout(resolve, 650))
    expect(storeBuffer).not.toHaveBeenCalled()
    expect(archiveUnroutedInbound).not.toHaveBeenCalled()
    expect(resolveChatArchiveInstanceId).not.toHaveBeenCalled()
    expect(mediaDownloadCalls).toHaveLength(0)
    expect(pipelineCalls).toHaveLength(0)
  })

  it('records staging failure explicitly and never logs token-bearing provider failures', async () => {
    const { app, storeBuffer } = archiveApp()
    storeBuffer.mockRejectedValueOnce(new Error('https://api.example.com/file/bot-secret/image'))
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await postUpdate(app, directPhoto(607))
      await vi.waitFor(() => expect(archiveUnroutedInbound).toHaveBeenCalledTimes(1))
      const input = archiveUnroutedInbound.mock.calls[0][0] as { message: IncomingMessage }
      expect(input.message.archiveMediaRef).toBeUndefined()
      expect(input.message.archiveMediaAvailability).toBe('failed')
      expect(warning.mock.calls.flat().join(' ')).not.toContain('bot-secret')
    } finally { warning.mockRestore() }
  })

  it('does not download declared media above Telegram limits and records unavailable coverage', async () => {
    const { app, storeBuffer } = archiveApp()
    await postUpdate(app, { update_id: 608, message: {
      message_id: 608, date: 1_700_000_000, chat: { id: 101, type: 'private' },
      from: { id: 42 }, video: { file_id: 'large_video', file_size: 30 * 1024 * 1024 },
    } })
    await vi.waitFor(() => expect(archiveUnroutedInbound).toHaveBeenCalledTimes(1))
    const input = archiveUnroutedInbound.mock.calls[0][0] as { message: IncomingMessage }
    expect(input.message.archiveMediaAvailability).toBe('failed')
    expect(storeBuffer).not.toHaveBeenCalled()
    expect(mediaDownloadCalls).toHaveLength(0)
  })
})

describe('[COMP:api/telegram-byo-route] workspace ingress admission', () => {
  it.each(['shared', 'paused', 'personal'])('uses the same automatic group tier for plain and forwarded input and rechecks approval (%s)', async mode => {
    const { findAssistantById } = await import('../../db/users.js')
    const previous = await findAssistantById('assistant_1')
    vi.mocked(findAssistantById).mockResolvedValue({ ...previous, workspaceId: 'ws_1', clearance: 'internal' } as never)
    vi.mocked(telegramRecordingEnabled).mockResolvedValue(mode === 'personal')
    if (mode === 'shared') vi.mocked(findTelegramConversationContext).mockResolvedValue({ id: 'topic', workspaceId: 'ws_1' } as never)
    const inputCeiling = { workspaceId: 'ws_1', userId: '', clearance: 'internal' as const, compartments: [],
      mutationCompartments: [], projectIds: [], visibilityAssistantIds: null }
    let approvalActive = true
    vi.mocked(createDeliveryAudienceEnvelopeResolver).mockReturnValue(async () => ({
      allowed: true, source: 'binding', ceiling: { ...inputCeiling, clearance: 'confidential' },
      bindingRevision: approvalActive ? 'approved' : 'changed',
    }))
    vi.mocked(resolveLiveAccessCeilingSystem).mockResolvedValue({ ...inputCeiling, userId: 'owner_1' })
    let revokeDuringInference = false
    let revokeDuringModelLookup = false
    const stream = vi.fn(async function* () {
      if (revokeDuringInference) approvalActive = false
      yield { type: 'text_delta', text: revokeDuringInference ? 'Withheld after revocation' : 'Answered safely.' }
    })
    const instance = createTestApp('/webhook/telegram-byo', telegramByoRoutes({ provider: { stream } as never,
      resolveWorkspaceCustomLlm: async () => {
        if (revokeDuringModelLookup) approvalActive = false
        return null
      },
      systemPrompt: '', tools: new Map(), memoryStore: {} as never, capabilityStore: {} as never,
      integrationStore: makeIntegrationStore({ requireMention: false }) as never, apiUrl: 'http://test' }))
    try {
      await postUpdate(instance, { message: message({ date: 2, text: 'Please summarize' }) })
      await vi.waitFor(() => expect(mode === 'paused' ? stream.mock.calls.length : pipelineCalls.length).toBe(1))
      if (mode === 'personal') {
        expect(pipelineCalls[0]?.recording).toMatchObject({ policy: { destination: 'personal' } })
        expect(pipelineCalls[0]?.conversationContext).toBeUndefined()
      }
      await postUpdate(instance, { message: message({ date: 3, message_id: 6601, text: 'Forwarded contents', forward_date: 1 }) })
      await vi.waitFor(() => expect(mode === 'paused' ? stream.mock.calls : pipelineCalls).toHaveLength(2))
      expect(mediaDownloadCalls).toHaveLength(0)
      if (mode === 'paused') {
        revokeDuringInference = true
        const before = adapterSendCalls.length
        await postUpdate(instance, { message: message({ date: 4, message_id: 6602, text: 'Check again' }) })
        await vi.waitFor(() => expect(adapterSendCalls.length).toBeGreaterThan(before))
        expect(stream).toHaveBeenCalledTimes(3)
        expect(adapterSendCalls.some(c => c.text === 'Withheld after revocation')).toBe(false)
        approvalActive = true
        revokeDuringInference = false
        revokeDuringModelLookup = true
        const previousWrites = adapterSendCalls.length
        await postUpdate(instance, { message: message({ date: 5, message_id: 6603, text: 'Check new classification' }) })
        await vi.waitFor(() => expect(adapterSendCalls.length).toBeGreaterThan(previousWrites))
        expect(stream).toHaveBeenCalledTimes(3)
      }
    } finally {
      vi.mocked(findAssistantById).mockResolvedValue(previous)
      vi.mocked(telegramRecordingEnabled).mockResolvedValue(true)
    }
  })

  it('posts only the caption of a passive group attachment to the approved room, with both clearances', async () => {
    const { findAssistantById } = await import('../../db/users.js')
    const { postToChannelRoom } = await import('../../channel-room/room.js')
    const previous = await findAssistantById('assistant_1')
    vi.mocked(findAssistantById).mockResolvedValue({ ...previous, workspaceId: 'ws_1', clearance: 'internal' } as never)
    vi.mocked(telegramRecordingEnabled).mockResolvedValue(false)
    const room = { id: 'topic', workspaceId: 'ws_1' }
    vi.mocked(findTelegramConversationContext).mockResolvedValue(room as never)
    const ceiling = { workspaceId: 'ws_1', userId: '', clearance: 'confidential' as const, compartments: [],
      mutationCompartments: [], projectIds: [], visibilityAssistantIds: null }
    vi.mocked(createDeliveryAudienceEnvelopeResolver).mockReturnValue(async () => ({ allowed: true, source: 'binding', ceiling, bindingRevision: 'approved' }))
    const ingest = vi.fn()
    const instance = createTestApp('/webhook/telegram-byo', telegramByoRoutes({ provider: {} as never,
      systemPrompt: '', tools: new Map(), memoryStore: {} as never, capabilityStore: {} as never,
      integrationStore: makeIntegrationStore({ requireMention: true }) as never, ingestChannelMediaRef: ingest, apiUrl: 'http://test' }))
    try {
      await postUpdate(instance, { message: message({ text: undefined, caption: 'Meeting notes', document: { file_id: 'doc', file_name: 'notes.pdf' } }) })
      await vi.waitFor(() => expect(postToChannelRoom).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        room, audience: ceiling, assistantClearance: 'internal', bindingRevision: 'approved', text: 'Meeting notes',
      })))
      expect(ingest).not.toHaveBeenCalled()
      expect(admitTelegramRecording).not.toHaveBeenCalled()
      expect(pipelineCalls).toHaveLength(0)
      expect(adapterSendCalls).toHaveLength(0)
    } finally {
      vi.mocked(findAssistantById).mockResolvedValue(previous)
      vi.mocked(telegramRecordingEnabled).mockResolvedValue(true)
    }
  })

  it.each(['document','album'] as const)('interprets a context-only %s without automatic file or Brain intake',async(kind)=>{
    const { findAssistantById }=await import('../../db/users.js')
    const previous=await findAssistantById('assistant_1')
    vi.mocked(findAssistantById).mockResolvedValue({...previous,workspaceId:'ws_1'} as never)
    const context={id:'approved-topic-context',workspaceId:'ws_1',providerConversationContext:true}
    vi.mocked(findTelegramConversationContext).mockResolvedValue(context as never)
    vi.mocked(telegramRecordingEnabled).mockResolvedValue(false)
    const ingest=vi.fn(),storeBuffer=vi.fn()
    const instance=createTestApp('/webhook/telegram-byo',telegramByoRoutes({provider:{} as never,systemPrompt:'',tools:new Map(),
      memoryStore:{} as never,capabilityStore:{} as never,apiUrl:'http://test',
      integrationStore:makeIntegrationStore({requireMention:false}) as never,ingestChannelMediaRef:ingest,archiveMedia:{storeBuffer} as never}))
    try {
      const base={message_id:6701,date:1,from:{id:42},chat:{id:-100,type:'supergroup',is_forum:true},message_thread_id:898,caption:'Please review this'}
      if(kind==='document')await postUpdate(instance,{message:{...base,document:{file_id:'context-doc',file_name:'notes.pdf',mime_type:'application/pdf'}}})
      else {
        await postUpdate(instance,{message:{...base,media_group_id:'context-album',photo:[{file_id:'context-photo-1'}]}})
        await postUpdate(instance,{message:{...base,message_id:6702,media_group_id:'context-album',photo:[{file_id:'context-photo-2'}]}})
      }
      await vi.waitFor(()=>expect(pipelineCalls).toHaveLength(1),{timeout:3000})
      expect(pipelineCalls[0].conversationContext).toBe(context)
      expect(vi.mocked(findTelegramConversationContext).mock.calls[0]?.[0].expectedIdentity).toEqual({integrationId:'integ_1',botId:'999999',generation:0})
      expect(pipelineCalls[0].recording).toBeUndefined()
      expect(pipelineCalls[0].userContentBlocks).toEqual(expect.arrayContaining([expect.objectContaining({type:'image'})]))
      expect(mediaDownloadCalls.length).toBeGreaterThan(0)
      expect(ingest).not.toHaveBeenCalled()
      expect(storeBuffer).not.toHaveBeenCalled()
      expect(archiveUnroutedInbound).not.toHaveBeenCalled()
      expect(admitTelegramRecording).not.toHaveBeenCalled()
    } finally {
      vi.mocked(findAssistantById).mockResolvedValue(previous)
      vi.mocked(telegramRecordingEnabled).mockResolvedValue(true)
    }
  })

  it.each([false, true])('formats no-recording replies at the provider boundary (HTML rejected: %s)', async (rejectHtml) => {
    const { findAssistantById } = await import('../../db/users.js')
    const previous = await findAssistantById('assistant_1')
    vi.mocked(findAssistantById).mockResolvedValue({ ...previous, workspaceId: 'ws_1' } as never)
    vi.mocked(telegramRecordingEnabled).mockResolvedValue(false)
    const text = [
      '**跑鞋 A** 與 **跑鞋 B**', '',
      '| 項目 | 跑鞋 A | 跑鞋 B |', '|---|---|---|',
      '| 用途 | 日常訓練 | 速度訓練 |', '',
      '### 怎樣選', '- **日常跑**：選 A', '- **速度課**：選 B',
    ].join('\n')
    const stream = vi.fn(async function* () { yield { type: 'text_delta', text } })
    const sends: Array<Record<string, unknown>> = []
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      sends.push(body)
      return new Response(JSON.stringify(rejectHtml && body.parse_mode === 'HTML'
        ? { ok: false, error_code: 400, description: "Bad Request: can't parse entities" }
        : { ok: true, result: { message_id: 77 } }), { status: 200 })
    })
    useRealTelegramSend = true
    const instance = createTestApp('/webhook/telegram-byo', telegramByoRoutes({
      provider: { stream } as never, systemPrompt: '', tools: new Map(), memoryStore: {} as never,
      integrationStore: makeIntegrationStore({ requireMention: false }) as never,
      capabilityStore: {} as never, apiUrl: 'http://test',
    }))
    try {
      await postUpdate(instance, { message: message({ text: 'Compare two running shoes' }) })
      await vi.waitFor(() => expect(sends).toHaveLength(rejectHtml ? 2 : 1))
      expect(sends[0]).toMatchObject({ chat_id: '-100', message_thread_id: 898, parse_mode: 'HTML' })
      expect(sends[0].text).toContain('<b>跑鞋 A</b> 與 <b>跑鞋 B</b>')
      expect(sends[0].text).toContain('<b>跑鞋 A:</b> 日常訓練')
      expect(sends[0].text).toContain('<b>怎樣選</b>')
      expect(sends[0].text).toContain('• <b>日常跑</b>：選 A')
      const delivered = sends.at(-1)!
      expect(delivered.text).not.toMatch(/\*\*|###|\|/)
      if (rejectHtml) {
        expect(delivered).toMatchObject({ chat_id: '-100', message_thread_id: 898 })
        expect(delivered.parse_mode).toBeUndefined()
        expect(delivered.text).toContain('跑鞋 A: 日常訓練')
        expect(delivered.text).not.toContain('<b>')
      }
      expect(admitTelegramRecording).not.toHaveBeenCalled()
      expect(dispatchIncomingMessageEvent).not.toHaveBeenCalled()
      expect(archiveUnroutedInbound).not.toHaveBeenCalled()
      expect(pipelineCalls).toHaveLength(0)
    } finally {
      useRealTelegramSend = false
      fetch.mockRestore()
      vi.mocked(telegramRecordingEnabled).mockResolvedValue(true)
      vi.mocked(findAssistantById).mockResolvedValue(previous)
    }
  })

  it.each([
    { label: 'explicit mention', config: { requireMention: true }, text: '@testbot help', entities: [{ type: 'mention', offset: 0, length: 8 }] },
    { label: 'configured topic without mention', config: { requireMention: true, requireMentionOverrides: [{ chatId: '-100', topicId: 898 }] }, text: 'help', entities: [] },
    { label: 'configured group without mention', config: { requireMention: false }, text: 'help', entities: [] },
  ])('answers $label without a recorder and without durable content sinks', async ({ config, text, entities }) => {
    const { findAssistantById } = await import('../../db/users.js')
    const old = await findAssistantById('assistant_1')
    vi.mocked(findAssistantById).mockResolvedValue({...old,workspaceId:'ws_1'} as never)
    vi.mocked(telegramRecordingEnabled).mockResolvedValue(false)
    const stream = vi.fn(async function* () { yield {type:'text_delta',text:'A current-message reply.'} })
    const instance = createTestApp('/webhook/telegram-byo',telegramByoRoutes({provider:{stream} as never,
      systemPrompt:'Private owner instructions',tools:new Map(),memoryStore:{} as never,
      integrationStore:makeIntegrationStore(config) as never,capabilityStore:{} as never,apiUrl:'http://test'}))
    try {
      await postUpdate(instance,{message:message({text,entities})})
      await vi.waitFor(()=>expect(adapterSendCalls.some(c=>c.text==='A current-message reply.')).toBe(true))
      expect(stream).toHaveBeenCalledOnce()
      expect(JSON.stringify(stream.mock.calls)).not.toContain('Private owner instructions')
      expect(admitTelegramRecording).not.toHaveBeenCalled()
      expect(dispatchIncomingMessageEvent).not.toHaveBeenCalled()
      expect(archiveUnroutedInbound).not.toHaveBeenCalled()
      expect(pipelineCalls).toHaveLength(0)
      expect(mediaDownloadCalls).toHaveLength(0)
    } finally {
      vi.mocked(telegramRecordingEnabled).mockResolvedValue(true)
      vi.mocked(findAssistantById).mockResolvedValue(old)
    }
  })
  it('keeps unmentioned traffic passive when recording is unavailable and mentions are required', async () => {
    vi.mocked(telegramRecordingEnabled).mockResolvedValue(false)
    const stream = vi.fn(async function* () { yield {type:'text_delta',text:'Must not send'} })
    const instance = createTestApp('/webhook/telegram-byo', telegramByoRoutes({provider:{stream} as never,
      systemPrompt:'',tools:new Map(),memoryStore:{} as never,
      integrationStore:makeIntegrationStore({requireMention:true}) as never,capabilityStore:{} as never,apiUrl:'http://test'}))
    try {
      await postUpdate(instance,{message:message()})
      await vi.waitFor(()=>expect(telegramRecordingEnabled).toHaveBeenCalled())
      await flushMicrotasks()
      expect(stream).not.toHaveBeenCalled()
      expect(admitTelegramRecording).not.toHaveBeenCalled()
      expectNoCapture()
    } finally { vi.mocked(telegramRecordingEnabled).mockResolvedValue(true) }
  })
  function app(config: Record<string, unknown> = {}) {
    return createTestApp('/webhook/telegram-byo', telegramByoRoutes({
      provider: {} as never, systemPrompt: '', tools: new Map(), memoryStore: {} as never,
      integrationStore: makeIntegrationStore(config) as never, capabilityStore: {} as never, apiUrl: 'http://test',
    }))
  }
  const message = (fields: Record<string, unknown> = {}) => ({ message_id: 6600, date: 1,
    from: { id: 42 }, chat: { id: -100, type: 'supergroup', is_forum: true }, message_thread_id: 898,
    text: 'private room chatter', ...fields })
  function expectNoCapture() {
    expect(dispatchIncomingMessageEvent).not.toHaveBeenCalled()
    expect(pipelineCalls).toHaveLength(0)
    expect(mediaDownloadCalls).toHaveLength(0)
    expect(mediaResolveCalls).toHaveLength(0)
    expect(adapterSendCalls).toHaveLength(0)
  }
  beforeEach(() => vi.mocked(dispatchIncomingMessageEvent).mockClear())
  it.each([{}, { document: { file_id: 'foreign-doc', file_name: 'secret.pdf' } },
    { audio: { file_id: 'foreign-audio', duration: 120 } }])('drops foreign topic text/media before all content sinks (%j)', async fields => {
    await postUpdate(app({ requireMentionOverrides: [{ chatId: '-100', topicId: 134 }] }), { message: message(fields) })
    await flushMicrotasks(); expectNoCapture()
    expect(hasTelegramWorkspaceConversationBinding).not.toHaveBeenCalled()
  })
  it('drops unbound foreign workspace traffic regardless of matching clearance or global mention policy', async () => {
    vi.mocked(hasTelegramWorkspaceConversationBinding).mockResolvedValue(false)
    await postUpdate(app({ requireMention: false }), { message: message() })
    await flushMicrotasks(); expectNoCapture()
    expect(hasTelegramWorkspaceConversationBinding).toHaveBeenCalledWith('ws_1', '-100', '-100:topic:898', 898)
  })
  it('fails closed when ownership metadata is unavailable', async () => {
    vi.mocked(hasTelegramWorkspaceConversationBinding).mockRejectedValue(new Error('offline'))
    await postUpdate(app(), { message: message() }); await flushMicrotasks(); expectNoCapture()
  })
  it('does not save foreign broadcast posts or automatic discussion roots', async () => {
    vi.mocked(hasTelegramWorkspaceConversationBinding).mockResolvedValue(false)
    await postUpdate(app(), { channel_post: message({ chat: { id: -100, type: 'channel' }, message_thread_id: undefined }) })
    await postUpdate(app(), { message: message({ chat: { id: -100, type: 'supergroup' }, message_thread_id: undefined,
      is_automatic_forward: true }) })
    await flushMicrotasks(); expectNoCapture()
  })
  it('does not persist Personal group content as workspace workflow events when chat is disabled', async () => {
    const { getChannelForWebhook } = await import('../../db/channels-store.js')
    vi.mocked(getChannelForWebhook).mockResolvedValueOnce({ workspaceId: 'ws_1', status: 'active', enabledCapabilities: [] } as never)
    await postUpdate(app(), { message: message() }); await flushMicrotasks()
    expect(dispatchIncomingMessageEvent).not.toHaveBeenCalled()
    expect(pipelineCalls).toHaveLength(0)
  })
  it('still enforces topic ownership for events-only channels', async () => {
    const { getChannelForWebhook } = await import('../../db/channels-store.js')
    vi.mocked(getChannelForWebhook).mockResolvedValueOnce({ workspaceId: 'ws_1', status: 'active', enabledCapabilities: [] } as never)
    await postUpdate(app({ requireMentionOverrides: [{ chatId: '-100', topicId: 134 }] }), { message: message() })
    await flushMicrotasks(); expectNoCapture()
  })
  it('explicit self mention admits only that input, without importing a foreign reply snapshot', async () => {
    vi.mocked(hasTelegramWorkspaceConversationBinding).mockResolvedValue(false)
    const instance = app()
    await postUpdate(instance, { message: message({ text: '@testbot help', entities: [{ type: 'mention', offset: 0, length: 8 }],
      reply_to_message: { message_id: 99, text: 'foreign source text', is_automatic_forward: true } }) })
    await flushMicrotasks(); await flushMicrotasks()
    expect(dispatchIncomingMessageEvent).not.toHaveBeenCalled()
    expect(admitTelegramRecording).toHaveBeenCalledOnce()
    expect(pipelineCalls).toHaveLength(1)
    expect((pipelineCalls[0].replyRaw as { reply_to_message?: unknown })?.reply_to_message).toBeUndefined()
    expect(pipelineCalls[0].providerVisibleContext).toBeUndefined()
    vi.mocked(dispatchIncomingMessageEvent).mockClear(); pipelineCalls.length = 0; adapterSendCalls.length = 0
    await postUpdate(instance, { message: message() }); await flushMicrotasks(); expectNoCapture()
  })
  it('buffers foreign albums without any persistent effects unless a member explicitly invokes this bot', async () => {
    vi.mocked(hasTelegramWorkspaceConversationBinding).mockResolvedValue(false)
    await postUpdate(app(), { message: message({ media_group_id: 'foreign-album', text: undefined,
      document: { file_id: 'foreign-doc', file_name: 'secret.pdf' } }) })
    await new Promise(resolve => setTimeout(resolve, 650)); expectNoCapture()
  })
  it('preserves #432 explicit album invocation when the mention is on its second member', async () => {
    const instance = app({ requireMentionOverrides: [{ chatId: '-100', topicId: 134 }] })
    for (const [index, caption] of [[0, ''], [1, '@testbot inspect these']] as const) {
      await postUpdate(instance, { message: message({ message_id: 6700 + index, text: undefined,
        media_group_id: 'explicit-album', document: { file_id: `doc-${index}`, file_name: `part-${index}.pdf` },
        caption, caption_entities: caption ? [{ type: 'mention', offset: 0, length: 8 }] : [] }) })
    }
    await new Promise(resolve => setTimeout(resolve, 700))
    expect(pipelineCalls).toHaveLength(1)
    expect(pipelineCalls[0].incomingMessage?.files).toHaveLength(2)
  })

  it('does not treat an unqualified group command as permission to capture into a foreign workspace', async () => {
    vi.mocked(hasTelegramWorkspaceConversationBinding).mockResolvedValue(false)
    await postUpdate(app(), { message: message({ text: '/ask remember this', entities: [{ type: 'bot_command', offset: 0, length: 4 }] }) })
    await flushMicrotasks(); expectNoCapture()
  })
  it('honors a self-qualified command outside its owned topics', async () => {
    await postUpdate(app({ requireMentionOverrides: [{ chatId: '-100', topicId: 134 }] }), {
      message: message({ text: '/ask@testbot help', entities: [{ type: 'bot_command', offset: 0, length: 12 }] }) })
    await flushMicrotasks(); await flushMicrotasks()
    expect(pipelineCalls).toHaveLength(1)
    expect(dispatchIncomingMessageEvent).not.toHaveBeenCalled()
    expect(admitTelegramRecording).toHaveBeenCalledOnce()
  })
  it('valid foreign-discussion callbacks retain their choice without importing ambient discussion context', async () => {
    vi.mocked(hasTelegramWorkspaceConversationBinding).mockResolvedValue(false)
    linkedDiscussionChatId = -200
    const instance = app()
    const source = message({ chat: { id: -100, type: 'supergroup' }, message_thread_id: 30,
      text: '@testbot choose', entities: [{ type: 'mention', offset: 0, length: 8 }] })
    pipelineQuestion = { question: 'Choose', options: ['A'] }
    await postUpdate(instance, { message: source }); await flushMicrotasks(); await flushMicrotasks()
    const action = adapterSendCalls.flatMap(msg => msg.actions ?? []).find(action => 'data' in action)
    if (!action || !('data' in action)) throw new Error('Expected choice callback')
    pipelineQuestion = undefined
    await postUpdate(instance, { callback_query: { id: 'foreign-click', from: { id: 42 }, data: action.data,
      message: { ...source, text: 'Choose', from: { id: 999999, is_bot: true } } } })
    await flushMicrotasks(); await flushMicrotasks()
    expect(hasTelegramWorkspaceConversationBinding).toHaveBeenCalledTimes(2)
    expect(hasTelegramWorkspaceConversationBinding).toHaveBeenLastCalledWith('ws_1', '-100', '-100:discussion:30', undefined)
    expect(pipelineCalls).toHaveLength(2)
    expect(pipelineCalls.at(-1)?.messageText).toBe('A')
    expect(pipelineCalls.at(-1)?.providerVisibleContext).toBeUndefined()
  })

})

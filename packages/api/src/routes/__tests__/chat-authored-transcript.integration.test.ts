/**
 * What a web turn stores and shows, at the real boundary (M5 browser
 * qualification, second pass): real `chatRoutes`, `sessionRoutes` and
 * `sessionQuestionRoutes` on a disposable ordinary-owner database.
 *
 * M5Q-13: a suspended askQuestion round is stored with its question text and
 * full question payload, and the live frames, the `/pending` read and the
 * history read all carry the same question and options.
 * Spec: docs/architecture/features/chat-app.md "Durable personal conversation display";
 * docs/architecture/engine/askquestion-suspend-resume.md "Question payload contract".
 *
 * M5Q-15: an attachment-only or voice-note message is stored and shown as what
 * the user sent; the "attached files without instructions" guard reaches the
 * model only as trusted runtime context, and a voice transcript counts as the
 * instruction. Spec: docs/architecture/features/doc.md "File attachments in chat".
 */
import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import express from 'express'
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { LLMProvider, Message, SessionOptions, StopReason, StreamChunk } from '@use-brian/agent-runtime/providers/types.js'
import { CONVERSATION_CONTEXT_TOOL } from '@use-brian/agent-runtime/engine/query-loop.js'
import { DerivedScopeError } from '@use-brian/agent-runtime/security/derived-scope.js'
import { webSearchTool } from '@use-brian/core/tools/base/web-search.js'
import { AnalyticsLogger } from '@use-brian/core/analytics/logger.js'
import { createDbAnalyticsStore } from '../../db/analytics-store.js'
import { assistantRoutes } from '../assistants.js'
import { listAssistants } from '../list-assistants.js'
import { requireAuth } from '../../auth/middleware.js'
import { createTokens } from '../../auth/jwt.js'
import { askQuestionTool } from '@use-brian/agent-runtime/tools/base/ask-question.js'
import { buildTool, type Tool } from '@use-brian/agent-runtime/tools/types.js'
import { FeedCompositionError } from '@use-brian/doc-model/feed.js'
import { createInProcessRequester } from './helpers.js'
import { NativeReplyPresentation } from '../native-reply-presentation.js'

// The transcription backend is a network call; the route's handling of its result is under test.
vi.mock('@use-brian/core/media/preflight.js', async (original) => ({
  ...(await original<typeof import('@use-brian/core/media/preflight.js')>()),
  transcribeFirstAudio: vi.fn(async () => ({ text: 'Please summarise the fictional plan.', durationMs: 4000, model: 'fixture' })),
}))

const { assertLocalFixture } = await import(new URL('../../../../../scripts/crm/local-fixture.mjs', import.meta.url).href)
await assertLocalFixture()

const { chatRoutes, runSessionResume } = await import('../chat.js')
const { createSessionResumeReplay } = await import('../session-resume-replay.js')
const providerClosing = await import('../chat-provider-error.js')
const feedAdmission = await import('../../content-planning/collaboration-service.js')
const attendedAudience = await import('../../context-scope/attended-audience.js')
const { AuthorityChangedError } = await import('../../context-scope/authority-lease.js')
const { ContextVerificationUnavailableError } = await import('../../context-scope/delivery-failure.js')
const { DeliveryAudienceUnverifiedError } = await import('../../context-scope/delivery-authority.js')
const { FeedCollaborationError } = await import('../../db/feed-collaboration-store.js')
const { sessionRoutes } = await import('../sessions.js')
const { sessionQuestionRoutes } = await import('../sessions-questions.js')
const { getAppPool, getPool, withRLSTransaction, runWithAgentAccess } = await import('../../db/client.js')
const { authSessionStore } = await import('../../db/auth-session-store.js')
const { readNativeConversationHistory } = await import('../../db/chat-presentation.js')
const { createPersonalWebSession } = await import('../../db/sessions.js')
const { createDbMemoryStore } = await import('../../db/memory-store.js')
const { createDbCapabilityStore } = await import('../../db/capability-store.js')
const { createDbFileStore } = await import('../../db/file-store.js')
const { createPendingApprovalsStore } = await import('../../db/pending-approvals-store.js')
const { createDbSessionResumeStore } = await import('../../db/session-resume-store.js')
const { createDbJobStore } = await import('../../db/job-store.js')
const { persistentContextFixture } = await import('../../application-platform/__tests__/fixtures/persistent-context.js')

afterAll(async () => { await getAppPool().end(); await getPool().end() })

const usage = { inputTokens: 3, outputTokens: 3 }
const QUESTION = 'Which colour should the fictional check use?'
const OPTIONS = ['Blue', 'Green']
const GUARD = 'without instructions'

type Calls = Array<{ messages: Message[]; runtime: string }>
type ProviderRound = (call: number) => StreamChunk[] | AsyncIterable<StreamChunk>
function provider(chunks: ProviderRound, calls: Calls, background?: LLMProvider['stream']): LLMProvider {
  return { name: 'fictional-transcript', models: ['fixture'], stream: background ?? (() => { throw new Error('unexpected') }),
    createSession(options: SessionOptions) { return { send(messages: Message[]) {
      calls.push({ messages: structuredClone(messages), runtime: options.runtimeSystemContext ?? '' })
      const turn = chunks(calls.length - 1)
      return (async function* () { yield* turn })()
    } } } }
}
const text = (value: string, stopReason: StopReason = 'end_turn'): StreamChunk[] => [{ type: 'message_start', model: 'fixture' }, { type: 'text_delta', text: value },
  { type: 'message_end', stopReason, usage }]
const callTool = (id: string, name: string): StreamChunk[] => [
  { type: 'message_start', model: 'fixture' }, { type: 'tool_use_start', id, name },
  { type: 'tool_use_delta', id, input: '{}' }, { type: 'tool_use_end', id },
]
const toolRound = (id: string, name: string): StreamChunk[] => [...callTool(id, name), { type: 'message_end', stopReason: 'tool_use', usage }]
const frames = (body: string, event: string) => body.split('\n\n').filter(block => block.includes(`event: ${event}\n`))
  .map(block => JSON.parse(block.split('\n').find(line => line.startsWith('data: '))!.slice(6)) as Record<string, unknown>)

async function harness(chunks: ProviderRound, tools: Tool[] = [askQuestionTool], background?: LLMProvider['stream'], audience: 'personal' | 'workspace' = 'personal') {
  const f = await persistentContextFixture('confidential')
  await f.pool.query("UPDATE workspaces SET plan='pro' WHERE id=$1", [f.workspaceId])
  const device = (await authSessionStore.create(f.ownerId, { deviceLabel: 'Fictional browser', userAgent: null, ipAddress: null }))!
  const session = audience === 'workspace' ? f.session : await createPersonalWebSession({ assistantId: f.assistantId, userId: f.ownerId, workspaceId: f.workspaceId,
    channelType: 'web', channelId: randomUUID(), appOrigin: 'chat' },
    { actorUserId: f.ownerId, authSessionId: device.id, authVersion: device.authVersion })
  const calls: Calls = []
  const publishSessionEvent = vi.fn()
  const approvalsStore = createPendingApprovalsStore(), sessionResumeStore = createDbSessionResumeStore(), fileStore = createDbFileStore()
  const app = express(); app.use(express.json()); app.use((req, _res, next) => {
    req.userId = f.ownerId; req.authSessionId = device.id; req.authVersion = device.authVersion; next()
  })
  app.use('/chat', chatRoutes({ provider: provider(chunks, calls, background), systemPrompt: 'Fictional fixture.',
    tools: new Map(tools.map(tool => [tool.name, tool])), memoryStore: createDbMemoryStore(), capabilityStore: createDbCapabilityStore(),
    pendingApprovalsStore: approvalsStore, sessionResumeStore, fileStore, publishSessionEvent,
    voiceTranscription: { enabled: true, apiKey: 'fictional-unused' } }))
  app.use('/sessions', sessionQuestionRoutes({ approvalsStore,
    resumeDeps: { approvalsStore, sessionResumeStore, jobStore: createDbJobStore(), tryResolveLive: () => false } as never }))
  app.use('/sessions', sessionRoutes())
  const sendChat = createInProcessRequester(app)
  const send = async (body: object) => {
    const response = await sendChat('/chat', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: session.id, assistantId: f.assistantId, workspaceId: f.workspaceId,
        mode: 'default', model: 'pro', ...body }),
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    return response.text()
  }
  const stored = async () => (await f.pool.query<{ role: string; content: unknown }>(
    'SELECT role, content FROM session_messages WHERE session_id=$1 ORDER BY sequence_num', [session.id])).rows
  const follow = async () => (await sendChat(`/sessions/${session.id}/stream`)).text()
  return { f, app, session, device, calls, send, follow, stored, fileStore, sessionResumeStore, publishSessionEvent }
}

describe.sequential('[COMP:api/chat-route] native original reply publication', () => {
  it('saves a private memory once after reading a previous reply', async () => {
    const summary = 'The fictional kitten is named Willow.'
    let memoryId: string | undefined
    const h = await harness(call => {
      if (call === 0) return toolRound('initial', CONVERSATION_CONTEXT_TOOL)
      if (call === 1) return text('Willow is a lovely name.')
      if (call === 2) return toolRound('history', CONVERSATION_CONTEXT_TOOL)
      if (call === 3) return toolRound('remember', 'saveMemory').map(chunk => chunk.type === 'tool_use_delta'
        ? { ...chunk, input: JSON.stringify({ summary, scope: 'user' }) } : chunk)
      if (call === 5) return toolRound('history', CONVERSATION_CONTEXT_TOOL)
      if (call === 6) return toolRound('recall', 'getMemory').map(chunk => chunk.type === 'tool_use_delta'
        ? { ...chunk, input: JSON.stringify({ id: memoryId }) } : chunk)
      return text('Fictional response.')
    })
    try {
      await h.f.memory('Fictional index candidate.', h.f.ownerId)
      expect(frames(await h.send({ message: 'I named my kitten Willow.' }), 'done')).toHaveLength(1)
      const raw = await h.send({ message: 'Please remember her name.' })
      expect(frames(raw, 'tool_result')).toMatchObject([
        { name: CONVERSATION_CONTEXT_TOOL, isError: false }, { name: 'saveMemory', isError: false },
      ])
      expect(frames(raw, 'error')).toEqual([])
      expect(frames(raw, 'done')).toHaveLength(1)
      const saved = await h.f.pool.query(`SELECT id, user_id, summary FROM memories WHERE workspace_id=$1 AND summary=$2`, [h.f.workspaceId, summary])
      expect(saved.rows).toEqual([{ id: expect.any(String), user_id: h.f.ownerId, summary }])
      memoryId = saved.rows[0].id
      const next = await h.send({ message: 'What do you remember?' })
      expect(frames(next, 'error')).toEqual([])
      expect(frames(next, 'done')).toHaveLength(1)
      const lineage = await h.f.pool.query(`SELECT s.source_kind, s.source_version, f.type_key, f.selection
        FROM scope_derivations d JOIN scope_derivation_sources s ON s.workspace_id=d.workspace_id AND s.derivation_id=d.id
        LEFT JOIN application_field_resources f ON f.workspace_id=s.workspace_id AND f.id=s.source_id
        WHERE d.workspace_id=$1 AND d.resource_kind='memory' AND d.resource_id=$2 AND d.producer='tool:saveMemory:create'
        ORDER BY s.source_kind,f.selection`, [h.f.workspaceId, memoryId])
      const domain = { source_kind: 'application_field', source_version: expect.stringMatching(/^[a-f0-9]{64}$/), type_key: 'memory', selection: 'query_domain' }
      const record = { source_kind: 'conversation_record', source_version: '1', type_key: null, selection: null }
      const candidate = { ...domain, selection: 'query' }
      expect(lineage.rows).toEqual([candidate, candidate, domain, domain, record, record, record, { ...record, source_kind: 'memory' }])
      expect(frames(next, 'tool_result')).toMatchObject([{ isError: false }, { name: 'getMemory', isError: false, output: expect.stringContaining(summary) }])
      const read = async (actor: typeof h.f.ownerId) => {
        const { security } = await h.f.execution(actor)
        return runWithAgentAccess({ ...security.access, sharedAudience: false }, () => withRLSTransaction(actor, client =>
          client.query('SELECT id FROM memories WHERE id=$1', [memoryId]), h.f.assistantId))
      }
      expect((await read(h.f.ownerId)).rowCount).toBe(1)
      expect((await read(h.f.firstId)).rowCount).toBe(0)
      // The virtual query domain is not a native row. Its exact field snapshot
      // must still be checked even when all selected dialogue remains readable.
      const added = await h.f.memory('Fictional independent candidate.', h.f.ownerId)
      expect((await read(h.f.ownerId)).rowCount).toBe(0)
      await h.f.pool.query('UPDATE memories SET scope_held=true WHERE id=$1', [added.id])
      expect((await read(h.f.ownerId)).rowCount).toBe(1)
      const held = await h.f.pool.query('UPDATE session_messages SET scope_held=true WHERE session_id=$1 AND sequence_num=1', [h.session.id])
      expect(held.rowCount).toBe(1)
      expect((await read(h.f.ownerId)).rowCount).toBe(0)
    } finally { await h.f.cleanup() }
  })

  it('preserves a confirmed answer when the title lookup loses its source', async () => {
    const titles = await import('../attended-session-title.js')
    const answer = 'The fictional plan is ready.'
    const h = await harness(() => text(answer))
    const lookup = vi.spyOn(titles, 'prepareAttendedRecordTitle').mockRejectedValueOnce(new DerivedScopeError('scope_source_changed'))
    try {
      const raw = await h.send({ message: 'Check the fictional plan.' })
      expect(lookup).toHaveBeenCalledOnce()
      expect((await h.stored()).map(row => row.role)).toEqual(['user', 'assistant'])
      expect(frames(raw, 'assistant_message_saved')).toHaveLength(1)
      expect(frames(raw, 'error')).toEqual([])
      expect(frames(raw, 'notice')).toContainEqual(expect.objectContaining({ code: 'post_reply_authority_changed' }))
      expect(frames(raw, 'done')).toHaveLength(1)
      expect(raw.indexOf('event: assistant_message_saved')).toBeLessThan(raw.indexOf('event: notice'))
    } finally { lookup.mockRestore(); await h.f.cleanup() }
  })

  it.each([true, false])('private original reply after a governed connector read (may retain=%s)', async mayRetain => {
    const { persistentSourceFixture } = await import('../../application-platform/__tests__/fixtures/persistent-source.js')
    const { configureConnectorSourceRuntimeFactory } = await import('../../application-platform/source-runtime.js')
    let source: Awaited<ReturnType<typeof persistentSourceFixture>> | undefined
    const read = buildTool({ name: 'readPurchase', description: 'Read a fictional purchase.', isReadOnly: true,
      inputSchema: z.object({}), execute: async (_input, context) => {
        if (!source || !context.executionContext || !context.scopeAccumulator) throw new Error('Missing connector context')
        return { data: await source.readRecord(context.executionContext, context.scopeAccumulator) }
      } })
    const answer = 'The fictional purchase is ready.'
    const background = vi.fn(async function* (_options: Parameters<LLMProvider['stream']>[0]) { yield* text('Fixture title') })
    const h = await harness(round => round === 0 ? toolRound('read_current', CONVERSATION_CONTEXT_TOOL)
      : round === 1 ? toolRound('read_purchase', read.name) : (async function* () {
        if (!mayRetain) await source!.pool.query("UPDATE grants SET actions=array_remove(actions,'retain')")
        yield* text(answer)
      })(), [read], background)
    try {
      source = await persistentSourceFixture(h.f)
      configureConnectorSourceRuntimeFactory(source.factory, { instances: source.instances })
      const raw = await h.send({ message: 'Check the fictional purchase.' })
      expect(JSON.stringify(h.calls.at(-1)?.messages)).toContain('Fictional independent obligation')
      if (!mayRetain) {
        expect(frames(raw, 'error')).toMatchObject([{ code: 'scope_source_changed', retrySafe: false }])
        expect(frames(raw, 'assistant_message_saved')).toEqual([])
        expect((await h.stored()).map(row => row.role)).toEqual(['user'])
        expect(background.mock.calls.some(([options]) => options.systemPrompt?.startsWith('Answer the user'))).toBe(false)
        return
      }
      expect(frames(raw, 'error')).toEqual([])
      expect(frames(raw, 'done')).toHaveLength(1)
      expect(frames(raw, 'assistant_message_saved').length).toBeGreaterThan(0)
      expect((await h.stored()).at(-1)).toMatchObject({ role: 'assistant', content: [{ type: 'text', text: answer }] })
    } finally {
      configureConnectorSourceRuntimeFactory(undefined)
      await source?.cleanup()
      await h.f.cleanup()
    }
  }, 45_000)

  it.each(['checkout timeout', 'revoked authority'] as const)('releases pre-admitted frames without another context read despite a later %s', async kind => {
    const staged = 'Fictional text awaiting verification.'
    const later = 'Fictional text after failed verification.'
    const verification = new ContextVerificationUnavailableError(
      'pool_timeout', new Error('timeout exceeded when trying to connect'), 'pool_checkout',
    )
    const failure = kind === 'checkout timeout'
      ? new DeliveryAudienceUnverifiedError(undefined, 'verification_error', verification)
      : new AuthorityChangedError()
    let finishCheck!: () => void
    const checked = new Promise<void>(resolve => { finishCheck = resolve })
    const start = NativeReplyPresentation.prototype.start
    let armed = false
    const presentation = vi.spyOn(NativeReplyPresentation.prototype, 'start').mockImplementation(function (this: NativeReplyPresentation, authorize) {
      start.call(this, async () => {
        if (!armed) return authorize()
        armed = false
        const admission = vi.spyOn(attendedAudience, 'admitAttendedAudienceEvidence').mockRejectedValueOnce(failure)
        try {
          await authorize()
          expect(admission).not.toHaveBeenCalled()
        } finally {
          admission.mockRestore()
          finishCheck()
        }
      })
    })
    const h = await harness(() => (async function* (): AsyncGenerator<StreamChunk> {
      yield { type: 'message_start', model: 'fixture' }
      yield { type: 'text_delta', text: staged }
      // Suspend the producer while the timed batch reuses the input admission.
      armed = true
      await Promise.race([checked, wait(3000, undefined, { ref: false }).then(() => {
        throw new Error('The presentation batch did not check its audience.')
      })])
      yield { type: 'text_delta', text: later }
      yield { type: 'message_end', stopReason: 'end_turn', usage }
    })())
    try {
      const raw = await h.send({ message: 'Review the fictional notes.' })
      expect(frames(raw, 'error')).toEqual([])
      expect(raw).not.toContain('timeout exceeded when trying to connect')
      expect(frames(raw, 'text_delta').map(value => value.text).join('')).toBe(staged + later)
      expect(frames(raw, 'assistant_message_saved')).toHaveLength(1)
      expect(JSON.stringify(h.publishSessionEvent.mock.calls)).toContain(staged)
      expect((await h.stored()).map(row => row.role)).toEqual(['user', 'assistant'])
    } finally {
      presentation.mockRestore()
      await h.f.cleanup()
    }
  })

  it('delivers tool results, reasoning, citations and the accepted goal in order before the committed answer', async () => {
    const { createGoal } = await import('../../db/goals.js')
    const { goalAcceptedMeta } = await import('../../goals/acknowledgement.js')
    const citation = { url: 'https://example.org/field-notes', title: 'Fictional field notes' }
    let goalId: string
    const tool = buildTool({ name: 'workTask', description: 'Accept a fictional goal.',
      inputSchema: z.object({}), execute: async () => ({ data: 'Goal started.', meta: goalAcceptedMeta(goalId) }) })
    const h = await harness(round => round === 0 ? toolRound('read_current', CONVERSATION_CONTEXT_TOOL)
      : round === 1 ? [{ type: 'message_start', model: 'fixture' }, { type: 'text_delta', text: 'Starting the field review.' },
        ...toolRound('accept_goal', 'workTask').slice(1)]
        : [{ type: 'message_start', model: 'fixture' }, { type: 'thinking_delta', text: 'Checking fictional notes.' },
          { type: 'grounding_metadata', sources: [citation] }, { type: 'text_delta', text: 'The field notes are ready.' },
          { type: 'message_end', stopReason: 'end_turn', usage }], [tool])
    try {
      const goal = await createGoal({ workspaceId: h.f.workspaceId, createdByUserId: h.f.ownerId,
        outcome: 'Review fictional field notes', confirmed: false, doneWhen: { kind: 'verify' } })
      goalId = goal.id
      const raw = await h.send({ message: 'Start the fictional review.' })
      expect(frames(raw, 'tool_result').map(result => result.name)).toContain('workTask')
      expect(frames(raw, 'goal_accepted')).toEqual([{ goalId, outcome: goal.outcome, sessionId: h.session.id }])
      expect(frames(raw, 'reasoning').map(frame => frame.text).join('')).toBe('Checking fictional notes.')
      expect(frames(raw, 'citation')).toEqual([{ sources: [citation] }])
      expect(frames(raw, 'text_delta').map(value => value.text)).toEqual(['Starting the field review.', 'The field notes are ready.'])
      expect(raw.indexOf('Starting the field review.')).toBeLessThan(raw.indexOf('accept_goal'))
      expect(raw.indexOf('event: goal_accepted')).toBeLessThan(raw.indexOf('event: citation'))
      expect(raw.indexOf('event: citation')).toBeLessThan(raw.lastIndexOf('event: text_delta'))
    } finally { await h.f.cleanup() }
  })

  it('finishes the previous text segment before acknowledging a steer on the open chat', async () => {
    const first = 'First fictional observation.'
    const revised = 'Second fictional observation.'
    const inputId = randomUUID()
    let steer!: () => Promise<void>
    const h = await harness(round => round === 0 ? (async function* (): AsyncGenerator<StreamChunk> {
      yield { type: 'message_start', model: 'fixture' }
      yield { type: 'text_delta', text: first }
      await steer()
      yield { type: 'message_end', stopReason: 'end_turn', usage }
    })() : text(revised))
    steer = async () => {
      const response = await h.send({ midTurn: true, steer: true, inputId, message: 'Now use the second observation.' })
      expect(frames(response, 'input_queued')).toEqual([expect.objectContaining({ inputId, delivered: true })])
    }
    try {
      const raw = await h.send({ message: 'Read the first observation.' })
      const applied = raw.indexOf('event: input_applied')
      expect(applied).toBeGreaterThan(raw.indexOf(first))
      expect(raw.indexOf(first)).toBeGreaterThanOrEqual(0)
      expect(raw.lastIndexOf(revised)).toBeGreaterThan(applied)
      expect(frames(raw, 'text_delta').map(frame => frame.text)).toEqual([first, revised])
      expect(frames(raw, 'input_applied')).toEqual([expect.objectContaining({ inputId, mode: 'steer' })])
    } finally { await h.f.cleanup() }
  })

  it.each([false, true])('releases and saves admitted private text without rechecking the device (revoke=%s)', async revoke => {
    const first = 'Fictional uncommitted cobalt text.'
    const last = ' Fictional final blue text.'
    let beforeFinal!: () => Promise<void>
    const h = await harness(() => (async function* (): AsyncGenerator<StreamChunk> {
      yield { type: 'message_start', model: 'fixture' }
      yield { type: 'text_delta', text: first }
      await beforeFinal()
      yield { type: 'text_delta', text: last }
      yield { type: 'message_end', stopReason: 'end_turn', usage }
    })())
    let observed = false
    beforeFinal = async () => {
      observed = true
      expect(JSON.stringify(h.publishSessionEvent.mock.calls)).not.toContain(first)
      expect((await h.stored()).filter(row => row.role === 'assistant')).toHaveLength(0)
      if (revoke) expect(await authSessionStore.revokeForUser(h.f.ownerId, h.device.id)).toBe(true)
    }
    try {
      const raw = await h.send({ message: 'Check the fictional notebook.' })
      expect(observed).toBe(true)
      const streamed = frames(raw, 'text_delta').map(value => value.text)
      const assistant = (await h.stored()).filter(row => row.role === 'assistant')
      expect(streamed.join('')).toBe(first + last)
      expect(JSON.stringify(assistant)).toContain(first + last)
      expect(JSON.stringify(h.publishSessionEvent.mock.calls)).toContain(first + last)
      expect(frames(raw, 'assistant_message_saved')).toHaveLength(1)
      if (revoke) {
        // Independent title/follow-up work may still refuse after the reply
        // committed, but cannot prevent or undo this admitted transcript save.
        expect(frames(raw, 'error')).toEqual([])
        expect(frames(raw, 'notice')).toContainEqual(expect.objectContaining({ code: 'post_reply_authority_changed' }))
        expect(frames(raw, 'done')).toHaveLength(1)
        await expect(readNativeConversationHistory({ userId:h.f.ownerId, authSessionId:h.device.id,
          authVersion:h.device.authVersion }, h.session.id)).rejects.toBeTruthy()
      } else expect(frames(raw, 'error')).toEqual([])
    } finally { await h.f.cleanup() }
  })
})

describe.sequential('[COMP:api/chat-route] direct SSE error copy', () => {
  const privateMarker = 'Fictional private upstream response from restricted.example'

  it('explains a refused first personal chat and delivers the greeting with a permitted assistant', async () => {
    const f = await persistentContextFixture()
    const member = f.firstId
    const permitted = randomUUID()
    const calls: Calls = []
    const analytics = new AnalyticsLogger(createDbAnalyticsStore())
    const reply = 'Hello from the fictional help desk.'
    const title = vi.fn(async function* () { yield* text('Help desk greeting') })
    try {
      await f.pool.query("UPDATE workspaces SET plan='pro', department_read_v2=true WHERE id=$1", [f.workspaceId])
      await f.pool.query("INSERT INTO assistants(id,name,workspace_id,kind,clearance) VALUES($1,'Help desk',$2,'standard','internal')", [permitted, f.workspaceId])
      const device = (await authSessionStore.create(member, { deviceLabel: 'Fixture browser', userAgent: null, ipAddress: null }))!
      const secret = 'fixture-personal-chat-secret'
      const token = createTokens(member, secret, device).accessToken
      const app = express()
      app.use(express.json(), requireAuth(secret))
      app.get('/api/assistants', listAssistants)
      app.use('/api/assistants', assistantRoutes({ capabilityStore: createDbCapabilityStore() }))
      app.use('/api/chat', chatRoutes({ provider: provider(() => text(reply), calls, title),
        memoryStore: createDbMemoryStore(), capabilityStore: createDbCapabilityStore(), analytics,
        systemPrompt: 'Fictional help desk.', tools: new Map(), pendingApprovalsStore: createPendingApprovalsStore() }))
      app.use('/api/sessions', sessionRoutes())
      const send = createInProcessRequester(app)
      const post = (path: string, body: object) => send(path, { method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      const list = (url: string) => send(url, { headers: { Authorization: `Bearer ${token}` } })
      const directory = `/api/assistants?workspaceId=${f.workspaceId}`
      const discover = directory + '&purpose=chat'
      const otherWorkspace = randomUUID()
      await f.pool.query("INSERT INTO workspaces(id,name,owner_user_id) VALUES($1,'Other directory',$2)", [otherWorkspace, f.ownerId])
      try {
        expect((await list(`/api/assistants?purpose=chat&workspaceId=${otherWorkspace}`)).status).toBe(404)
        expect((await list(`/api/assistants?workspaceId=${otherWorkspace}`)).status).toBe(404)
      } finally { await f.pool.query('DELETE FROM workspaces WHERE id=$1', [otherWorkspace]) }
      const blocked = randomUUID()
      await f.pool.query(`INSERT INTO assistants(id,name,workspace_id,kind,clearance,blocked_user_ids)
        VALUES($1,'Private helper',$2,'standard','internal',ARRAY[$3::uuid])`, [blocked, f.workspaceId, member])
      for (const path of [directory + '&workspaceId=' + f.workspaceId, '/api/assistants?workspaceId=']) {
        expect((await list(path)).status).toBe(400)
      }
      const discovery = await list(discover)
      expect(discovery.status).toBe(200)
      expect(await discovery.json()).toEqual({ purpose: 'chat', eligibility: 'creation', workspaceId:f.workspaceId, contextGroupId:null, contextProjectId:null, audience: 'personal', assistants: [
        { id: permitted, name: 'Help desk', kind: 'standard', appType: null, iconSeed: expect.any(Number) },
      ] })
      for (const path of [directory, '/api/assistants']) {
        const result = await list(path)
        expect(result.status).toBe(200)
        expect(await result.json()).toMatchObject({ purpose: 'directory', assistants: [{ id: permitted, name: 'Help desk' }] })
      }
      for (const id of [blocked, f.assistantId, randomUUID()]) {
        expect((await list('/api/assistants/' + id)).status).toBe(403)
      }
      expect(await (await list('/api/assistants/' + permitted)).json()).toMatchObject({ id: permitted, name: 'Help desk' })
      const projectId = randomUUID()
      await f.pool.query(`INSERT INTO workspace_projects(id,workspace_id,name,normalized_name,created_by)
        VALUES($1,$2,'Operations','operations',$3)`, [projectId, f.workspaceId, f.ownerId])
      const inProject = discover + '&contextProjectId=' + projectId
      expect(await (await list(inProject)).json()).toEqual({ purpose: 'chat', eligibility: 'creation', workspaceId:f.workspaceId, contextGroupId:null, contextProjectId:projectId, audience: 'personal', assistants: [] })
      await f.pool.query('INSERT INTO workspace_project_members(project_id,user_id) VALUES($1,$2)', [projectId, member])
      expect(await (await list(inProject)).json()).toMatchObject({ assistants: [{ id: permitted }] })
      const rooms = await list(`/api/sessions/workspace?workspaceId=${f.workspaceId}`)
      expect(rooms.status).toBe(200)
      expect(await rooms.json()).toContainEqual(expect.objectContaining({ id: f.session.id, assistantId: null }))
      const room = await list(`/api/sessions/${f.session.id}`)
      expect(room.status).toBe(200)
      expect(await room.json()).toMatchObject({ id: f.session.id, assistantId: null })
      const visibleRoom = await list(`/api/sessions/${f.session.id}/mentionable`)
      expect(visibleRoom.status).toBe(200)
      expect(await visibleRoom.json()).toMatchObject({ purpose: 'chat', assistants: [{ id: permitted, name: 'Help desk' }] })
      expect((await list('/api/assistants?purpose=chat')).status).toBe(400)
      expect((await list(discover + '&contextGroupId=invalid')).status).toBe(400)
      await f.pool.query('UPDATE assistants SET blocked_user_ids=ARRAY[$2::uuid] WHERE id=$1', [permitted, member])
      expect(await (await list(discover)).json()).toEqual({ purpose: 'chat', eligibility: 'creation', workspaceId:f.workspaceId, contextGroupId:null, contextProjectId:null, audience: 'personal', assistants: [] })
      expect(await (await list(directory)).json()).toEqual({ purpose: 'directory', assistants: [] })
      await f.pool.query("UPDATE assistants SET blocked_user_ids='{}' WHERE id=$1", [permitted])
      const greeting = { workspaceId: f.workspaceId, sessionAudience: 'personal', appOrigin: 'chat', message: 'Hi' }
      const refused = await (await post('/api/chat', { ...greeting, assistantId: f.assistantId })).text()
      const error = { code: 'personal_chat_access_denied', error: expect.stringMatching(/choose another assistant or context/i) }
      expect(frames(refused, 'error')).toEqual([{ ...error, turnId: null }])
      expect(calls).toHaveLength(0)
      expect(title).not.toHaveBeenCalled()
      await analytics.flush()
      const events = await f.pool.query(`SELECT event_name, metadata->>'reason' AS reason, session_id
        FROM analytics_events WHERE user_id=$1
          AND event_name IN ('chat_turn_refused','chat_route_error')`, [member])
      expect(events.rows).toEqual([{ event_name: 'chat_turn_refused', reason: error.code, session_id: null }])

      const precreate = await post('/api/sessions/personal', { workspaceId: f.workspaceId, assistantId: f.assistantId, channelId: randomUUID() })
      expect(precreate.status).toBe(404)
      expect(await precreate.json()).toMatchObject({ error: 'context_not_available', code: error.code, message: error.error })
      expect((await f.pool.query('SELECT id FROM sessions WHERE workspace_id=$1 AND user_id=$2', [f.workspaceId, member])).rows).toEqual([])

      const channelId = randomUUID()
      const bound = await post('/api/sessions/personal', { assistantId: permitted, workspaceId: f.workspaceId, channelId, contextProjectId: projectId })
      expect(bound.status).toBe(201)
      const locked = await f.pool.query('UPDATE sessions SET context_locked_at=now() WHERE channel_id=$1 RETURNING id', [channelId])
      await f.pool.query("UPDATE workspace_projects SET status='archived' WHERE id=$1", [projectId])
      expect(await (await list(inProject)).json()).toMatchObject({ assistants: [] })
      expect(await (await list(`/api/sessions/${locked.rows[0].id}/mentionable`)).json()).toMatchObject({
        purpose: 'chat', assistants: [{ id: permitted, name: 'Help desk' }],
      })

      const department = randomUUID(), privateAssistant = randomUUID()
      await f.pool.query(`INSERT INTO workspace_groups(id,workspace_id,name,created_by,kind,key,compartment_key)
        VALUES($1,$2,'Local team',$3,'team',$1::uuid::text,'team:'||$1::uuid::text)`, [department, f.workspaceId, f.ownerId])
      await f.pool.query(`INSERT INTO department_edges(workspace_id,department_id,principal_kind,user_id,clearance,origin)
        VALUES($1,$2,'user',$3,'internal','store')`, [f.workspaceId, department, member])
      await f.pool.query(`INSERT INTO assistants(id,name,workspace_id,kind,clearance,placement_department_id)
        VALUES($1,'Team helper',$2,'standard','internal',$3)`, [privateAssistant, f.workspaceId, department])
      expect(await (await list(discover)).json()).toMatchObject({
        assistants: expect.arrayContaining([expect.objectContaining({ id: privateAssistant })]),
      })
      expect(await (await list(discover + '&audience=workspace')).json()).toMatchObject({
        purpose: 'chat', audience: 'workspace', assistants: [{ id: permitted }],
      })

      const privateRoster = () => list(`/api/sessions/${locked.rows[0].id}/mentionable`)
      const publicAssistant = randomUUID()
      await f.pool.query("INSERT INTO assistants(id,name,workspace_id,clearance) VALUES($1,'General help',$2,'public')", [publicAssistant, f.workspaceId])
      expect(await (await privateRoster()).json()).toMatchObject({ assistants: expect.arrayContaining([
        expect.objectContaining({ id: privateAssistant }), expect.objectContaining({ id: publicAssistant }),
      ]) })
      expect(await (await list(`/api/sessions/${f.session.id}/mentionable`)).json()).toMatchObject({ assistants: [{ id: permitted }] })

      const accepted = await (await post('/api/chat', { ...greeting, assistantId: permitted })).text()
      expect(frames(accepted, 'error')).toEqual([])
      expect(frames(accepted, 'text_delta').map(delta => delta.text).join('')).toBe(reply)
      expect(calls.length).toBeGreaterThan(0)
      const saved = await f.pool.query(`SELECT m.role,m.content FROM session_messages m
        JOIN sessions s ON s.id=m.session_id WHERE s.workspace_id=$1 AND s.user_id=$2 AND s.assistant_id=$3
        ORDER BY m.sequence_num`, [f.workspaceId, member, permitted])
      expect(saved.rows).toEqual(expect.arrayContaining([
        expect.objectContaining({ role: 'user', content: expect.arrayContaining([expect.objectContaining({ text: greeting.message })]) }),
        expect.objectContaining({ role: 'assistant', content: expect.arrayContaining([expect.objectContaining({ text: reply })]) }),
      ]))
      await f.pool.query('UPDATE assistants SET blocked_user_ids=ARRAY[$2::uuid] WHERE id=$1', [permitted, member])
      const retained = await list(`/api/sessions?scope=workspace&channels=all&workspaceId=${f.workspaceId}`)
      expect(retained.status).toBe(200)
      expect(await retained.json()).toContainEqual(expect.objectContaining({ assistantId: null }))

    } finally { await analytics.shutdown(); await f.cleanup() }
  })

  it.each([
    { error: new Error(privateMarker), expected: { error: 'Something went wrong' } },
    { error: Object.assign(new Error(privateMarker), { code: 'ENOTFOUND' }),
      expected: { code: 'upstream_unreachable', error: 'The model endpoint could not be reached.', customEndpoint: false } },
    { error: Object.assign(new Error(privateMarker), { reason: 'delivery_audience_unverified' }),
      expected: { code: 'delivery_audience_unverified', error: 'The current destination is not authorized for this response.' } },
  ])('keeps provider details private when there is no closing reply', async ({ error, expected }) => {
    const h = await harness(() => { throw error })
    // Let the provider error reach the real query loop and route. Force only the
    // no-closing branch so we can observe the terminal frame it writes to HTTP.
    const closing = vi.spyOn(providerClosing, 'closeProviderError').mockResolvedValue(false)
    try {
      const raw = await h.send({ message: 'Summarize the fictional notes.' })
      expect(closing).toHaveBeenCalledWith(expect.objectContaining({ error }))
      expect(frames(raw, 'error')).toEqual([expect.objectContaining(expected)])
      expect(raw.trimEnd().split('\n\n').at(-1)).toMatch(/^event: error\n/)
      expect(raw).not.toContain(privateMarker)
      const resumed = await h.follow()
      expect(frames(resumed, 'status')).toEqual([expect.objectContaining({ status: 'failed', turnEndReason: 'failed' })])
      expect(resumed).not.toContain(privateMarker)
    } finally { closing.mockRestore(); await h.f.cleanup() }
  })

  it('keeps reason-only authority exceptions private when they are thrown out of the loop', async () => {
    const h = await harness(() => {
      throw Object.assign(new Error(privateMarker), { reason: 'authority_changed', operationMayHaveExecuted: privateMarker })
    })
    try {
      const raw = await h.send({ message: 'Summarize the fictional notes.' })
      expect(h.calls).toHaveLength(1)
      expect(frames(raw, 'error')).toEqual([expect.objectContaining({ code: 'authority_changed',
        error: 'Access changed. Start a new request with the current permissions.', operationMayHaveExecuted: false,
      })])
      expect(raw).not.toContain(privateMarker)
    } finally { await h.f.cleanup() }
  })

  it('asks the user to check the action after an eager tool runs before a provider reset', async () => {
    let markStarted!: () => void
    const actionStarted = new Promise<void>(resolve => { markStarted = resolve })
    const execute = vi.fn(async () => {
      markStarted()
      return { data: 'Fictional change made.' }
    })
    const action = buildTool({ name: 'recordFictionalAction', description: 'Record a fictional change.',
      inputSchema: z.object({}), execute })
    const failure = Object.assign(new Error(privateMarker), { code: 'ECONNRESET' })
    async function* incompleteRound(): AsyncGenerator<StreamChunk> {
      yield* callTool('fictional_write', action.name)
      await Promise.race([actionStarted, wait(5_000, undefined, { ref: false }).then(() => { throw new Error('The fixture action did not run.') })])
      throw failure
    }
    const h = await harness(round => round === 0
      ? toolRound('read_fictional_history', CONVERSATION_CONTEXT_TOOL)
      : incompleteRound(), [action])
    const closing = vi.spyOn(providerClosing, 'closeProviderError').mockResolvedValue(false)
    try {
      const raw = await h.send({ message: 'Record the fictional change.' })
      expect(execute).toHaveBeenCalledOnce()
      expect(closing).toHaveBeenCalledWith(expect.objectContaining({ error: failure, operationMayHaveExecuted: true }))
      expect(JSON.stringify(closing.mock.calls[0]![0].turns)).not.toContain('fictional_write')
      expect(frames(raw, 'error')).toEqual([expect.objectContaining({
        code: 'turn_effects_unverified', operationMayHaveExecuted: true,
        error: 'I could not finish this reply. If you asked me to take an action, check whether it went through before asking again.',
      })])
      expect(raw).not.toMatch(/Please try again|restricted\.example/)
    } finally { closing.mockRestore(); await h.f.cleanup() }
  })

  it.each(['throws', 'throws after device revocation', 'truncates twice'])('answers from confirmed tool receipts when the main provider %s', async (failure) => {
    const receipt = 'The fictional project is green.'
    const execute = vi.fn(async () => ({ data: receipt }))
    const read = buildTool({ name: 'readFictionalProject', description: 'Read the fictional project status.',
      inputSchema: z.object({}), isReadOnly: true, execute })
    const recover = vi.fn(async function* (options: Parameters<LLMProvider['stream']>[0]) {
      if (!options.systemPrompt?.startsWith('Answer the user')) return
      expect(JSON.stringify(options.messages)).toContain(receipt)
      yield* text(receipt)
    })
    let revokeDevice!: () => Promise<boolean>
    let revoked = false
    const h = await harness(round => {
      if (round === 0) return toolRound('read_fictional_history', CONVERSATION_CONTEXT_TOOL)
      if (round === 1) return toolRound('read_fictional_project', read.name)
      if (failure === 'throws after device revocation') return (async function* (): AsyncGenerator<StreamChunk> {
        if (!revoked) revoked = await revokeDevice()
        throw new Error(privateMarker)
      })()
      if (failure === 'truncates twice') {
        if (round === 2) return text('First draft stops halfway', 'incomplete')
        if (round === 3) return toolRound('read_fictional_project_again', read.name)
        if (round === 4) return text('Second draft stops halfway', 'incomplete')
      }
      throw new Error(privateMarker)
    }, [read], recover)
    revokeDevice = () => authSessionStore.revokeForUser(h.f.ownerId, h.device.id)
    const fallback = vi.spyOn(providerClosing, 'closeProviderError')
    try {
      const raw = await h.send({ message: 'Check the fictional project status.', appOrigin: 'chat' })
      expect(revoked).toBe(failure === 'throws after device revocation')
      expect(execute).toHaveBeenCalledTimes(failure === 'truncates twice' ? 2 : 1)
      expect(recover.mock.calls.filter(([options]) => options.systemPrompt?.startsWith('Answer the user'))).toHaveLength(1)
      expect(fallback).not.toHaveBeenCalled()
      expect(frames(raw, 'error')).toEqual([])
      expect(frames(raw, 'done')).toHaveLength(1)
      expect(frames(raw, 'notice').some(frame => frame.code === 'provider_retry_available')).toBe(false)
      expect(frames(raw, 'reply_complete')).toEqual([])
      expect(frames(raw, 'text_delta').at(-1)?.text).toContain(receipt)
      expect(raw.lastIndexOf('event: text_delta')).toBeLessThan(raw.lastIndexOf('event: assistant_message_saved'))
      const rows = await h.stored()
      expect(rows.filter(row => row.role === 'assistant' && JSON.stringify(row.content).includes(receipt))).toHaveLength(1)
      const completed = await h.f.pool.query('SELECT 1 FROM native_turn_completions WHERE session_id=$1 AND published_reply', [h.session.id])
      expect(completed.rowCount).toBe(0)
      expect(raw).not.toContain(privateMarker)
    } finally { fallback.mockRestore(); await h.f.cleanup() }
  })

  it('stores and shows a single safe closing when no tool receipt supports an answer', async () => {
    const h = await harness(() => { throw new Error(privateMarker) })
    try {
      const raw = await h.send({ message: 'Summarize the fictional notes.', appOrigin: 'chat' })
      const message = 'The model connection failed before it could compose a final response. The response may be incomplete. Please try again.'
      expect(frames(raw, 'text_delta').map(frame => frame.text)).toEqual([message])
      expect(frames(raw, 'error')).toEqual([])
      expect(frames(raw, 'done')).toHaveLength(1)
      expect(frames(raw, 'notice')).toContainEqual({
        code: 'provider_retry_available',
        turnId: frames(raw, 'done')[0]!.turnId,
        sourceMessageId: frames(raw, 'user_message_saved')[0]!.id,
      })
      expect((await h.stored()).filter(row => row.role === 'assistant')).toEqual([
        { role: 'assistant', content: [{ type: 'text', text: message }] },
      ])
      expect(raw).not.toContain(privateMarker)
    } finally { await h.f.cleanup() }
  })

  it('resends the original attachment and rejects a retry of a superseded turn', async () => {
    const h = await harness(round => {
      if (round === 0) throw new Error(privateMarker)
      return text('The fictional notes are ready.')
    })
    try {
      const file = await h.fileStore.cache({ sessionId: h.session.id, workspaceId: h.f.workspaceId, userId: h.f.ownerId,
        fileName: 'notes.txt', mimeType: 'text/plain', content: 'Fictional notes body.', sizeBytes: 21 })
      const send = { message: 'Summarize these notes.', appOrigin: 'chat', fileIds: [file.id] }
      const failed = await h.send(send)
      const retryOfTurnId = frames(failed, 'notice').find(frame => frame.code === 'provider_retry_available')?.turnId
      expect(retryOfTurnId).toMatch(/^[a-f0-9]{64}$/)
      const firstRows = await h.stored()
      const retried = await h.send({ ...send, retryOfTurnId })
      expect(frames(retried, 'text_delta')).toContainEqual({ text: 'The fictional notes are ready.' })
      const rows = await h.stored()
      expect(rows.slice(0, firstRows.length)).toEqual(firstRows)
      expect(rows.filter(row => row.role === 'user')).toEqual([firstRows[0], firstRows[0]])
      expect(JSON.stringify(h.calls.at(-1)?.messages.at(-1))).toContain('Fictional notes body.')
      const stale = await h.send({ ...send, retryOfTurnId })
      expect(frames(stale, 'error')[0]?.code).toBe('stale_turn_retry')
      expect(await h.stored()).toEqual(rows)
    } finally { await h.f.cleanup() }
  })

  it('rejects a retry with an unavailable file before saving any new input', async () => {
    const h = await harness(() => { throw new Error(privateMarker) })
    try {
      const failed = await h.send({ message: 'Summarize these notes.', appOrigin: 'chat' })
      const retryOfTurnId = frames(failed, 'notice').find(frame => frame.code === 'provider_retry_available')?.turnId
      expect(retryOfTurnId).toMatch(/^[a-f0-9]{64}$/)
      const before = await h.stored()
      const retry = await h.send({ message: 'Summarize these notes.', appOrigin: 'chat', retryOfTurnId, fileIds: [randomUUID()] })
      expect(frames(retry, 'error')[0]?.code).toBe('retry_attachments_unavailable')
      expect(frames(retry, 'user_message_saved')).toEqual([])
      expect(await h.stored()).toEqual(before)
    } finally { await h.f.cleanup() }
  })

  it('uses safe recovery copy for an expected Feed refusal and hides unexpected storage diagnostics', async () => {
    const h = await harness(() => text('Unexpected reply'))
    const expectedRefusal = new FeedCollaborationError(409, 'revision_conflict')
    const admission = vi.spyOn(feedAdmission, 'admitFeedTurnContext')
      .mockRejectedValueOnce(expectedRefusal)
      .mockRejectedValueOnce(new Error(privateMarker))
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const known = await h.send({ message: 'Discuss the draft.' })
      const unknown = await h.send({ message: 'Discuss the draft.' })
      expect(frames(known, 'error')).toEqual([expect.objectContaining({
        code: 'feed_context_invalid', error: 'The draft has changed. Reload it and send your message again.',
      })])
      expect(frames(unknown, 'error')).toEqual([expect.objectContaining({
        code: 'feed_context_invalid', error: 'Could not load the draft context.',
      })])
      expect(unknown).not.toContain(privateMarker)
      expect(errorLog).toHaveBeenCalledWith('[chat] Feed context admission failed:', expect.objectContaining({ message: privateMarker }))
      expect(h.calls).toHaveLength(0)
      expect(await h.stored()).toEqual([])
    } finally { admission.mockRestore(); errorLog.mockRestore(); await h.f.cleanup() }
  })

  it('explains an invalid Feed selection after authorized draft discovery without forwarding diagnostics', async () => {
    const h = await harness(() => toolRound('draft_context', CONVERSATION_CONTEXT_TOOL))
    const admission = vi.spyOn(feedAdmission, 'admitFeedTurnContext').mockResolvedValueOnce(async () => {
      throw Object.assign(new FeedCompositionError('invalid_target'), { message: privateMarker })
    })
    try {
      const raw = await h.send({ message: 'Discuss the selected draft paragraph.' })
      expect(frames(raw, 'error')).toEqual([expect.objectContaining({
        code: 'feed_context_invalid', error: 'The selected part of the draft is unavailable. Reopen the draft and select it again.',
      })])
      expect(raw).not.toContain(privateMarker)
    } finally { admission.mockRestore(); await h.f.cleanup() }
  })
})

describe.sequential('[COMP:api/session-display-history] a suspended question survives publication and reload (M5Q-13)', () => {
  it('checkpoints the remaining searches and atomically charges workers before an interrupted replay', async () => {
    const h = await harness(round => {
      const search = round === 0
      const id = search ? 'fictional_lookup' : 'fictional_clarification'
      const input = search ? { query: 'fictional colour reference', provider: 'serper' } : { question: QUESTION }
      return [{ type: 'message_start', model: 'fixture' }, { type: 'tool_use_start', id, name: search ? 'webSearch' : 'askQuestion' },
        { type: 'tool_use_delta', id, input: JSON.stringify(input) }, { type: 'tool_use_end', id },
        { type: 'message_end', stopReason: 'tool_use', usage }]
    }, [webSearchTool, askQuestionTool], undefined, 'workspace')
    vi.stubEnv('SERPER_API_KEY', 'fictional-test-key')
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({
      organic: [{ title: 'Fictional reference', link: 'https://example.org/colours', snippet: 'Colours' }],
    }))
    try {
      await h.send({ message: 'Look up the fictional colour and ask me which one to use.' })
      const point = await h.sessionResumeStore.getBySessionId(h.session.id)
      expect(fetch).toHaveBeenCalled()
      expect(point).toMatchObject({ suspendedToolName: 'askQuestion', webSearchAllowance: 3 })
      const reserve = (n: number) => h.sessionResumeStore.reserveWebSearchQueries(h.session.id, point!.approvalId, n)
      expect(await h.sessionResumeStore.reserveWebSearchQueries(h.session.id, randomUUID(), 1)).toBe(false)
      // Independent processes racing two-query panels can spend the balance just once.
      expect((await Promise.all([reserve(2), reserve(2)])).sort()).toEqual([false, true])
      // A process that loses its provider response already spent the reservation.
      const reopened = createDbSessionResumeStore()
      expect(await reopened.getByApprovalId(point!.approvalId)).toMatchObject({ webSearchAllowance: 1 })
      const beforeReplay = fetch.mock.calls.length
      const answer = await request(h.app).post(`/sessions/${h.session.id}/answer/${point!.approvalId}`).send({ answer: 'Blue' }).expect(200)
      expect(answer.body.resume.kind).toBe('enqueued')
      const replayCalls: Calls = []
      const replay = createSessionResumeReplay({ sessionResumeStore: reopened, provider: provider(round => round < 2 ? [
        { type: 'message_start', model: 'fixture' }, { type: 'tool_use_start', id: `resume_${round}`, name: 'webSearch' },
        { type: 'tool_use_delta', id: `resume_${round}`, input: JSON.stringify({ query: `fictional colour reference ${round + 1}`, provider: 'serper' }) },
        { type: 'tool_use_end', id: `resume_${round}` }, { type: 'message_end', stopReason: 'tool_use', usage },
      ] : text('Blue fits the fictional reference.'), replayCalls), tools: new Map([['webSearch', webSearchTool]]),
        systemPrompt: 'Fictional fixture.', resolveWorkspaceCustomLlm: null, resolveWorkspaceByoGeminiKey: null, buildWorkspaceProvider: null })
      expect(await runSessionResume({ sessionResumeStore: reopened, pendingApprovalsStore: createPendingApprovalsStore(), replay },
        { sessionId: h.session.id, approvalId: point!.approvalId })).toMatchObject({ status: 'completed' })
      expect(JSON.stringify(replayCalls[2]?.messages)).toContain('web_search_budget_exhausted')
      expect(fetch.mock.calls.length).toBe(beforeReplay + 1)
      expect(JSON.stringify(await h.stored())).toContain('Blue fits the fictional reference.')
    } finally { fetch.mockRestore(); vi.unstubAllEnvs(); await h.f.cleanup() }
  })

  it('stores the question round with its text and payload; live frames, /pending and history agree', async () => {
    const h = await harness(round => round === 0
      ? toolRound('read_question_context', CONVERSATION_CONTEXT_TOOL)
      : [{ type: 'message_start', model: 'fixture' },
        { type: 'tool_use_start', id: 'call_fictional_ask', name: 'askQuestion' },
        { type: 'tool_use_delta', id: 'call_fictional_ask', input: JSON.stringify({ question: QUESTION, options: OPTIONS }) },
        { type: 'tool_use_end', id: 'call_fictional_ask' }, { type: 'message_end', stopReason: 'tool_use', usage }])
    const questionRound = (rows: Array<{ role: string; content: unknown }>) => rows
      .filter(row => row.role === 'assistant' && Array.isArray(row.content))
      .map(row => row.content as Array<Record<string, unknown>>)
      .find(blocks => blocks.some(block => block.type === 'tool_use' && block.name === 'askQuestion')) ?? []
    try {
      const raw = await h.send({ message: 'Run the fictional colour check.' })
      // Live: the question streams as text and the confirmation frame carries the payload.
      expect(frames(raw, 'text_delta').map(frame => frame.text).join('')).toContain(QUESTION)
      const confirmation = frames(raw, 'tool_confirmation_required').find(frame => frame.toolName === 'askQuestion')
      expect(confirmation?.input).toEqual({ question: QUESTION, options: OPTIONS })

      // Stored: the suspended round keeps its text block and the full tool input.
      const round = questionRound(await h.stored())
      expect(round).toEqual(expect.arrayContaining([{ type: 'text', text: QUESTION },
        expect.objectContaining({ type: 'tool_use', id: 'call_fictional_ask', name: 'askQuestion', input: { question: QUESTION, options: OPTIONS } })]))

      // /pending read.
      const pending = (await request(h.app).get(`/sessions/${h.session.id}/pending`).expect(200)).body.pending
      expect(pending).toMatchObject({ question: QUESTION, options: OPTIONS })

      // History read (the private presentation the page reloads after `done`).
      const history = (await request(h.app).get(`/sessions/${h.session.id}/messages`).expect(200)).body as Array<{ role: string; content: Array<Record<string, unknown>> }>
      const shown = questionRound(history)
      expect(shown.filter(block => block.type === 'text').map(block => block.text)).toEqual([QUESTION])
      expect(shown.find(block => block.type === 'tool_use')).toMatchObject({ name: 'askQuestion', input: { question: QUESTION, options: OPTIONS } })
    } finally { await h.f.cleanup() }
  })
})

describe.sequential('[COMP:api/chat-route] attachment-only input is stored as sent (M5Q-15)', () => {
  it('keeps the file-intent guard out of the stored and displayed row and gives it to the model as runtime context', async () => {
    const h = await harness(() => text('What would you like me to do with the fictional notes?'))
    try {
      const file = await h.fileStore.cache({ sessionId: h.session.id, workspaceId: h.f.workspaceId, userId: h.f.ownerId,
        fileName: 'notes.txt', mimeType: 'text/plain', content: 'Fictional notes body.', sizeBytes: 21 })
      await h.send({ message: '', fileIds: [file.id] })
      const user = (await h.stored()).find(row => row.role === 'user')!
      expect(JSON.stringify(user.content)).toContain('<attached_file')
      expect(JSON.stringify(user.content)).not.toContain(GUARD)
      const history = (await request(h.app).get(`/sessions/${h.session.id}/messages`).expect(200)).body as Array<{ role: string; content: unknown }>
      expect(JSON.stringify(history.find(row => row.role === 'user')!.content)).not.toContain(GUARD)
      // The model still receives the guard, as trusted runtime context only.
      expect(h.calls[0]!.runtime).toContain(GUARD)
      expect(JSON.stringify(h.calls[0]!.messages)).not.toContain(GUARD)
    } finally { await h.f.cleanup() }
  })

  it('stores a voice note as its transcript and treats the transcript as the instruction', async () => {
    const h = await harness(() => text('Here is the fictional summary.'))
    try {
      const audio = `data:audio/webm;base64,${Buffer.from('fictional audio').toString('base64')}`
      const file = await h.fileStore.cache({ sessionId: h.session.id, workspaceId: h.f.workspaceId, userId: h.f.ownerId,
        fileName: 'voice-note.webm', mimeType: 'audio/webm', content: audio, sizeBytes: 15 })
      await h.send({ message: '', fileIds: [file.id] })
      const user = (await h.stored()).find(row => row.role === 'user')!
      const words = (user.content as Array<{ type: string; text?: string }>).filter(block => block.type === 'text').map(block => block.text).join('')
      expect(words.trim()).toBe('[voice] Please summarise the fictional plan.')
      const history = (await request(h.app).get(`/sessions/${h.session.id}/messages`).expect(200)).body as Array<{ role: string; content: Array<{ type: string; text?: string }> }>
      expect(history.find(row => row.role === 'user')!.content.map(block => block.text).join('').trim()).toBe('[voice] Please summarise the fictional plan.')
      expect(h.calls[0]!.runtime).not.toContain(GUARD)
      expect(JSON.stringify(h.calls[0]!.messages)).not.toContain(GUARD)
    } finally { await h.f.cleanup() }
  })
})

describe.sequential('[COMP:api/chat-route] bound private responder below the conversation cap', () => {
  it.each(['internal', 'public'])('delivers and persists replies from the bound %s assistant', async clearance => {
    const { initializeConversationVisibility, conversationReadersActive, promptMemorySectionsActive } = await import('../../db/conversation-visibility.js')
    await initializeConversationVisibility()
    expect(conversationReadersActive()).toBe(true)
    expect(promptMemorySectionsActive()).toBe(true)

    const firstMessage = 'The east gallery opens tomorrow.'
    const firstReply = 'I will remember the gallery opening.'
    const followUp = 'Which gallery opens tomorrow?'
    const followUpReply = 'The east gallery opens tomorrow.'
    const title = 'East Gallery Opening'
    const h = await harness(round => round === 0 ? toolRound('read_gallery_context', CONVERSATION_CONTEXT_TOOL)
      : text(round === 1 ? firstReply : followUpReply), [], async function* (options) {
      if (options.systemPrompt?.startsWith('Summarize this conversation')) yield* text(title)
    })
    const { pool, workspaceId } = h.f
    const assistantId = randomUUID()
    try {
      await pool.query(`INSERT INTO assistants(id, name, workspace_id, clearance, kind)
        VALUES($1, 'Gallery helper', $2, $3, 'standard')`, [assistantId, workspaceId, clearance])
      const created = await request(h.app).post('/sessions/personal').send({ workspaceId, assistantId, channelId: randomUUID() }).expect(201)
      const sessionId = created.body.session.id as string
      const cap = async () => (await pool.query('SELECT cap FROM conversation_envelopes WHERE session_id=$1', [sessionId])).rows
      expect(await cap()).toEqual([{ cap: 'confidential' }])

      for (const [message, reply] of [[firstMessage, firstReply], [followUp, followUpReply]]) {
        const turn = await h.send({ sessionId, assistantId, message })
        expect(frames(turn, 'error')).toEqual([])
        expect(frames(turn, 'text_delta').map(frame => frame.text).join('')).toBe(reply)
        expect(frames(turn, 'done')).toHaveLength(1)
        if (message === firstMessage) expect(frames(turn, 'title_update')).toEqual([{ sessionId, title }])
      }

      expect(JSON.stringify(h.calls.at(-1)?.messages)).toContain(firstReply)
      const history = await request(h.app).get(`/sessions/${sessionId}/messages`).expect(200)
      const dialogue = history.body.flatMap((row: { role: string; content: Array<{ type: string; text?: string }> }) =>
        row.content.filter(block => block.type === 'text').map(block => [row.role, block.text]))
      expect(dialogue).toEqual([
        ['user', firstMessage], ['assistant', firstReply],
        ['user', followUp], ['assistant', followUpReply],
      ])
      expect(await cap()).toEqual([{ cap: 'confidential' }])
    } finally { await h.f.cleanup() }
  })
})

describe.sequential('[COMP:api/chat-route] selected shared Project responder', () => {
  it('delivers and persists a reply with the selected eligible Project participant', async () => {
    const { initializeConversationVisibility } = await import('../../db/conversation-visibility.js')
    await initializeConversationVisibility()
    const reply = 'The shared review is ready.'
    const h = await harness(() => text(reply), [], undefined, 'workspace')
    const { pool, workspaceId, ownerId, assistantId } = h.f
    const project = randomUUID(), peer = randomUUID()
    try {
      await pool.query('UPDATE workspaces SET department_read_v2=true,project_shared_spaces=true WHERE id=$1',[workspaceId])
      await pool.query("INSERT INTO assistants(id,name,workspace_id,clearance,kind) VALUES($1,'Review helper',$2,'confidential','standard')",[peer,workspaceId])
      await pool.query("INSERT INTO workspace_projects(id,workspace_id,name,normalized_name,created_by) VALUES($1,$2,'Shared Review','shared review',$3)",[project,workspaceId,ownerId])
      await pool.query("INSERT INTO project_shared_scopes(project_id,workspace_id,origin,created_by) VALUES($1,$2,'created',$3)",[project,workspaceId,ownerId])
      await pool.query("INSERT INTO project_shared_owners(workspace_id,project_id,user_id) VALUES($1,$2,$3)",[workspaceId,project,ownerId])
      for (const id of [assistantId,peer]) await pool.query("INSERT INTO project_shared_members(workspace_id,project_id,principal_kind,assistant_id,origin) VALUES($1,$2,'assistant',$3,'invited')",[workspaceId,project,id])
      const sessionId = (await request(h.app).post('/sessions/workspace').send({workspaceId,assistantId,contextProjectId:project}).expect(201)).body.id
      const roster = await request(h.app).get(`/sessions/${sessionId}/mentionable`).expect(200)
      expect(roster.body.assistants).toContainEqual(expect.objectContaining({id:peer}))
      await request(h.app).patch(`/sessions/${sessionId}/assistant`).send({assistantId:peer}).expect(200)
      const turn = await h.send({sessionId,assistantId:peer,message:'Review the shared plan.'})
      expect(frames(turn,'error')).toEqual([])
      expect(frames(turn,'text_delta').map(frame => frame.text).join('')).toBe(reply)
      expect(frames(turn,'done')).toHaveLength(1)
      const rows = (await pool.query("SELECT content FROM session_messages WHERE session_id=$1 AND role='assistant'",[sessionId])).rows
      expect(rows).toEqual([{content:expect.arrayContaining([expect.objectContaining({text:reply})])}])
      await pool.query("DELETE FROM project_shared_members WHERE project_id=$1 AND assistant_id=$2",[project,peer])
      const denied = await h.send({sessionId,assistantId:peer,message:'Continue the review.'})
      expect(frames(denied,'error')).toContainEqual(expect.objectContaining({code:'context_not_available'}))
      expect(frames(denied,'text_delta')).toEqual([])
    } finally {
      await pool.query('DELETE FROM project_shared_scopes WHERE project_id=$1',[project])
      await h.f.cleanup()
    }
  })
})

// Boot switches conversation visibility for the process. Run these production-mode replays last.
describe.sequential('[COMP:api/chat-route] native project transcript', () => {
  beforeAll(async () => {
    const { initializeConversationVisibility, conversationReadersActive } = await import('../../db/conversation-visibility.js')
    await initializeConversationVisibility()
    expect(conversationReadersActive()).toBe(true)
  })

  async function createProjectRoom(h: Awaited<ReturnType<typeof harness>>) {
    const { pool, workspaceId, ownerId, assistantId } = h.f
    const projectId = randomUUID()
    await pool.query('UPDATE workspaces SET department_read_v2=true, project_shared_spaces=false WHERE id=$1', [workspaceId])
    await pool.query(`INSERT INTO workspace_projects(id,workspace_id,name,normalized_name,created_by)
      VALUES($1,$2,'Field Review','field review',$3)`, [projectId, workspaceId, ownerId])
    await pool.query("INSERT INTO workspace_project_members(project_id,user_id,role) VALUES($1,$2,'lead')", [projectId, ownerId])
    const create = await request(h.app).post('/sessions/workspace').send({ workspaceId, assistantId, contextProjectId: projectId })
    expect(create.status, JSON.stringify(create.body)).toBe(201)
    expect(create.body.contextProjectId).toBe(projectId)
    return { sessionId: create.body.id as string, projectId }
  }

  it('delivers and saves a reply in a project-bound workspace chat', async () => {
    const note = 'The field review is scheduled.'
    const message = 'Summarise our field review.'
    const reply = 'The field review is ready.'
    const h = await harness(() => text(reply), [], undefined, 'workspace')
    const { pool, workspaceId } = h.f
    try {
      const { sessionId, projectId } = await createProjectRoom(h)
      const { addSessionMessage } = await import('../../db/sessions.js')
      const withheldText = 'Earlier restricted field notes.'
      const prior = await addSessionMessage({
        sessionId, role: 'user', content: [{ type: 'text', text: withheldText }], senderUserId: h.f.ownerId,
        scope: { ...h.f.envelope, projectIds: [projectId] },
      })
      const quarantined = await pool.query('SELECT reason FROM conversation_message_quarantine WHERE message_id=$1', [prior.id])
      expect(quarantined.rows).toEqual([{ reason: 'outside_boundary' }])

      const limitedAssistant = randomUUID()
      await pool.query(`INSERT INTO assistants(id,workspace_id,name,clearance) VALUES($1,$2,'Field helper','internal')`,
        [limitedAssistant, workspaceId])
      await pool.query('INSERT INTO assistant_project_grants(assistant_id,project_id) VALUES($1,$2)', [limitedAssistant, projectId])
      const refused = await h.send({ sessionId, assistantId: limitedAssistant, message })
      expect(frames(refused, 'error')).toMatchObject([{ code: 'assistant_clearance_below_conversation' }])
      expect(h.calls).toHaveLength(0)

      const raw = await h.send({ sessionId, message })
      expect(frames(raw, 'error')).toEqual([])
      expect(frames(raw, 'text_delta').map(delta => delta.text).join('')).toBe(reply)
      const posted = await request(h.app).post(`/sessions/${sessionId}/messages`).send({ message: note })
      expect(posted.status, JSON.stringify(posted.body)).toBe(201)
      const history = await request(h.app).get(`/sessions/${sessionId}/messages`)
      expect(history.status).toBe(200)
      expect(JSON.stringify(h.calls)).not.toContain(withheldText)
      expect(JSON.stringify(history.body)).not.toContain(withheldText)
      expect(history.body).toEqual(expect.arrayContaining([
        expect.objectContaining({ role: 'user', content: [{ type: 'text', text: message }] }),
        expect.objectContaining({ role: 'assistant', content: [{ type: 'text', text: reply }] }),
        expect.objectContaining({ role: 'user', content: [{ type: 'text', text: note }] }),
      ]))
      const saved = await pool.query(`SELECT role,content,project_ids FROM session_messages
        WHERE session_id=$1 ORDER BY sequence_num`, [sessionId])
      expect(saved.rows).toMatchObject([
        { role: 'user', content: [{ type: 'text', text: withheldText }], project_ids: [projectId] },
        { role: 'user', content: [{ type: 'text', text: message }], project_ids: [] },
        { role: 'assistant', content: [{ type: 'text', text: reply }], project_ids: [] },
        { role: 'user', content: [{ type: 'text', text: note }], project_ids: [] },
      ])
    } finally { await h.f.cleanup() }
  })

  it('delivers the resumed reply in a project-bound workspace chat', async () => {
    const h = await harness(() => [
      { type: 'message_start', model: 'fixture' },
      { type: 'tool_use_start', id: 'confirm_colour', name: 'askQuestion' },
      { type: 'tool_use_delta', id: 'confirm_colour', input: JSON.stringify({ question: QUESTION, options: OPTIONS }) },
      { type: 'tool_use_end', id: 'confirm_colour' },
      { type: 'message_end', stopReason: 'tool_use', usage },
    ], [askQuestionTool], undefined, 'workspace')
    try {
      const { sessionId } = await createProjectRoom(h)
      const raw = await h.send({ sessionId, message: 'Ask which colour to use for the field review.' })
      expect(frames(raw, 'error')).toEqual([])
      expect(frames(raw, 'tool_confirmation_required')).toMatchObject([{ toolName: 'askQuestion' }])

      const store = createDbSessionResumeStore()
      const checkpoint = await store.getBySessionId(sessionId)
      expect(checkpoint).toMatchObject({ suspendedToolName: 'askQuestion' })
      const approvalId = checkpoint!.approvalId
      const answer = await request(h.app).post(`/sessions/${sessionId}/answer/${approvalId}`).send({ answer: 'Blue' })
      expect(answer.status, JSON.stringify(answer.body)).toBe(200)
      expect(answer.body.resume.kind).toBe('enqueued')

      const reply = 'Blue is selected for the field review.'
      const replay = createSessionResumeReplay({ sessionResumeStore: store, provider: provider(() => text(reply), []),
        tools: new Map(), systemPrompt: 'Fictional field review.', resolveWorkspaceCustomLlm: null,
        resolveWorkspaceByoGeminiKey: null, buildWorkspaceProvider: null })
      const result = await runSessionResume({ sessionResumeStore: store, pendingApprovalsStore: createPendingApprovalsStore(), replay },
        { sessionId, approvalId })
      expect(result).toMatchObject({ status: 'completed' })
      const history = await request(h.app).get(`/sessions/${sessionId}/messages`).expect(200)
      expect(history.body).toContainEqual(expect.objectContaining({
        role: 'assistant', content: expect.arrayContaining([{ type: 'text', text: reply }]),
      }))
    } finally { await h.f.cleanup() }
  })
})

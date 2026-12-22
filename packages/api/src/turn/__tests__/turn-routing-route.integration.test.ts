/**
 * [COMP:api/turn-kernel] Turn routing through the real web and channel routes (M3 T6).
 *
 * Drives fixed turns through `chatRoutes` and `processChannelMessage` on the
 * disposable ordinary-owner PostgreSQL fixture and counts the background model
 * calls the turn actually made, by classifier, at the provider boundary (the
 * research, topic and split classifiers each send their own system prompt).
 * Web turns also report the runtime `turnTiming` counters from the turn-end
 * log line (`research_classify_count`, `topic_classify_count`,
 * `split_classify_count`), which the routing cutover times once per routed
 * port invocation. The expected per-turn budget is the one in
 * docs/architecture/features/research.md "Preparation port" (receipt
 * m3-adapter-routing-cutover.md). Nothing about routing is mocked: the
 * provider is deterministic, and its classifier answers are fixed per turn.
 *
 * Output: `BRIAN_TURN_ROUTING_OUTPUT` (JSON; default `$TMPDIR/brian-turn-routing.json`)
 * plus one `turn-routing` console line per fixed turn.
 */
import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import express from 'express'
import request from 'supertest'
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { LLMProvider, StreamChunk } from '@use-brian/agent-runtime/providers/types.js'
import { askQuestionTool } from '@use-brian/agent-runtime/tools/base/ask-question.js'
import { webSearchTool } from '@use-brian/core/tools/base/web-search.js'

const { assertLocalFixture } = await import(new URL('../../../../../scripts/crm/local-fixture.mjs', import.meta.url).href)
await assertLocalFixture()

const { chatRoutes } = await import('../../routes/chat.js')
const { readAttendedSessionHistory } = await import('../../routes/attended-session-context.js')
const { resolveSessionTitleAuthority } = await import('../../routes/session-title-authority.js')
const { processChannelMessage } = await import('../../routes/channel-pipeline.js')
const { getAppPool, getPool } = await import('../../db/client.js')
const { authSessionStore } = await import('../../db/auth-session-store.js')
const { initializeConversationVisibility } = await import('../../db/conversation-visibility.js')
const { createPersonalWebSession, addSessionMessage } = await import('../../db/sessions.js')
const { findAssistantById } = await import('../../db/users.js')
const { createDbMemoryStore } = await import('../../db/memory-store.js')
const { createDbCapabilityStore } = await import('../../db/capability-store.js')
const { createPendingApprovalsStore } = await import('../../db/pending-approvals-store.js')
const { persistentContextFixture } = await import('../../application-platform/__tests__/fixtures/persistent-context.js')

type Lane = 'research' | 'topic' | 'split'
const LANES: Lane[] = ['research', 'topic', 'split']
/** Each core classifier sends its own fixed system prompt. */
function laneOf(options: Parameters<LLMProvider['stream']>[0]): Lane | 'other' {
  const prompt = options.systemPrompt ?? ''
  if (prompt.startsWith('You are an isolated research-assessment worker')) return 'research'
  if (prompt.startsWith('You are a topic classifier')) return 'topic'
  if (prompt.startsWith('You decide if a user message requires parallel independent research')) return 'split'
  return 'other'
}

const LONG = 'Compare pricing of three fictional project tools for a ten person team in detail'
const SHORT = 'what is the latest policy rate?'
const OPERATE = 'browse lu.ma for me and list the fictional events happening this weekend'

type Fixed = {
  turn: string
  surface: 'web' | 'channel'
  message: string
  verdict?: 'research'
  body?: Record<string, unknown>
  reply?: boolean
  priorAssistant?: string
  /** The split classifier returns two tasks, so preflight or the coordinator takes the routed split. */
  splitTasks?: boolean
  /** A fragment the response must carry (the consumer of the routed split). */
  expectBody?: string
  expected: Record<Lane, number>
}
/** The fixed turns of the receipt table: expected classifier calls per lane. */
const FIXED: Fixed[] = [
  { turn: 'web Standard trivial', surface: 'web', message: 'thanks', body: { model: 'standard' }, expected: { research: 0, topic: 0, split: 0 } },
  { turn: 'web immediate follow-up', surface: 'web', message: 'Use that title.', priorAssistant: 'The suggested title is Juniper.', expectBody: 'Fictional routed reply.',
    body: { model: 'standard' }, expected: { research: 0, topic: 0, split: 0 } },
  { turn: 'web Standard trivial reply', surface: 'web', message: 'thanks', reply: true, body: { model: 'standard' }, expected: { research: 0, topic: 1, split: 0 } },
  { turn: 'web Standard short question', surface: 'web', message: SHORT, body: { model: 'standard' }, expected: { research: 1, topic: 1, split: 0 } },
  { turn: 'web Standard long ordinary', surface: 'web', message: LONG, body: { model: 'standard' }, expected: { research: 1, topic: 1, split: 1 } },
  { turn: 'web Standard long, research verdict', surface: 'web', message: LONG, verdict: 'research', body: { model: 'standard' }, expected: { research: 1, topic: 1, split: 1 } },
  { turn: 'web Standard operate-site', surface: 'web', message: OPERATE, body: { model: 'standard' }, expected: { research: 0, topic: 1, split: 0 } },
  { turn: 'web explicit research', surface: 'web', message: LONG, body: { mode: 'research' }, expected: { research: 0, topic: 1, split: 0 } },
  { turn: 'web Pro/Max long ordinary', surface: 'web', message: LONG, body: { model: 'pro' }, expected: { research: 1, topic: 1, split: 1 } },
  { turn: 'web Pro/Max long, research verdict', surface: 'web', message: LONG, verdict: 'research', body: { model: 'pro' }, expected: { research: 1, topic: 1, split: 0 } },
  { turn: 'web Standard long, routed split to preflight', surface: 'web', message: LONG, splitTasks: true, body: { model: 'standard' },
    expectBody: 'Researching in parallel', expected: { research: 1, topic: 1, split: 1 } },
  { turn: 'web Pro/Max long, routed split to coordinator', surface: 'web', message: LONG, splitTasks: true, body: { model: 'pro' },
    expectBody: 'research_parallel', expected: { research: 1, topic: 1, split: 1 } },
  { turn: 'channel paid long ordinary', surface: 'channel', message: LONG, expected: { research: 1, topic: 1, split: 1 } },
  { turn: 'channel trivial', surface: 'channel', message: 'thanks', expected: { research: 0, topic: 0, split: 0 } },
]

const results: unknown[] = []
const usage = { inputTokens: 10, outputTokens: 2 }
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

function toolCall(name: string, id: string, input: Record<string, unknown>): StreamChunk[] {
  return [
    { type: 'message_start', model: 'fixture' },
    { type: 'tool_use_start', id, name },
    { type: 'tool_use_delta', id, input: JSON.stringify(input) },
    { type: 'tool_use_end', id },
    { type: 'message_end', stopReason: 'tool_use', usage },
  ]
}

function provider(fixed: Fixed, calls: Record<Lane | 'other' | 'main', number>, observePrompt?: (prompt: string) => void, seeded = false): LLMProvider {
  const reply = 'Fictional routed reply.'
  const text = (value: string): StreamChunk[] => [{ type: 'message_start', model: 'fixture' }, { type: 'text_delta', text: value },
    { type: 'message_end', stopReason: 'end_turn', usage }]
  return {
    name: 'fictional-routing', models: ['fixture'],
    async *stream(options) {
      const lane = laneOf(options)
      if (lane !== 'other') expect(calls.main).toBeGreaterThan(0)
      calls[lane]++
      if (lane === 'research') {
        // A late verdict lets the speculative split reach the provider first,
        // so a verdict-discarded split is counted deterministically.
        await delay(60)
        yield* text(fixed.verdict === 'research' ? '{"research":true,"effort":"focused","reason":"fictional comparison"}' : '{"research":false}')
        return
      }
      if (lane === 'topic') { yield* text('{"topic_label":"fictional tools","state":"continue","confidence":0.9}'); return }
      if (lane === 'split') {
        yield* text(fixed.splitTasks ? '{"split":true,"tasks":["Search for fictional tool one pricing.","Search for fictional tool two pricing."]}' : '{"split":false}')
        return
      }
      yield* text('Fictional title')
    },
    createSession(options) {
      return { async *send(messages) {
        calls.main++
        observePrompt?.(options.systemPrompt + '\n' + (options.runtimeSystemContext ?? ''))
        if (options.tools?.some(tool => tool.name === 'readChatHistory')) {
          expect(options.tools.map(tool => tool.name)).toEqual(fixed.surface === 'channel'
            ? ['readChatHistory', 'discoverAvailableTools'] : ['readChatHistory'])
          if (seeded && fixed.surface === 'web') {
            expect(JSON.stringify(messages.slice(0, -1))).toContain('Earlier fictional question about tools.')
            expect(JSON.stringify(messages.at(-1))).toContain(fixed.message)
            if (fixed.priorAssistant) {
              expect(messages.at(-2)).toMatchObject({ role: 'assistant', content: fixed.priorAssistant })
            }
          } else if (fixed.surface === 'channel') expect(messages).toHaveLength(1) // First message in a fresh channel session.
          if (!fixed.priorAssistant && (fixed.reply || fixed.message !== 'thanks')) {
            yield* toolCall('readChatHistory', 'fixture-context', fixed.surface === 'channel'
              ? { need: 'missing_tool', target: 'Search for current pricing of the fictional tools.' } : {})
            return
          }
        }
        yield* text(reply)
      } }
    },
  }
}

describe.sequential('[COMP:api/turn-kernel] turn routing through the real routes', () => {
  afterAll(async () => {
    await writeFile(process.env.BRIAN_TURN_ROUTING_OUTPUT ?? join(tmpdir(), 'brian-turn-routing.json'), JSON.stringify({
      node: process.version, provider: 'deterministic classifier answers, zero network latency',
      measurement: 'Classifier calls counted at the provider boundary by system prompt; web turnTiming counters from the turn-end log line.',
      results,
    }, null, 2))
    await getAppPool().end(); await getPool().end()
  })

  it('isolates encrypted personal Coding Plan credentials under app_user and cascades membership removal', async () => {
    const { createCodingPlanStore } = await import('../../db/personal-qwen-coding-plan.js')
    const { queryWithRLS } = await import('../../db/client.js')
    const f = await persistentContextFixture('confidential')
    const store = createCodingPlanStore(Buffer.alloc(32, 42))
    const subscriber = { workspaceId: f.workspaceId, userId: f.firstId }
    const key = 'sk-sp-fictional'
    try {
      await store.save(subscriber, key)
      expect(await store.load(subscriber)).toBe(key)
      expect(await store.load({ ...subscriber, workspaceId: randomUUID() })).toBeNull()
      expect(await store.load({ ...subscriber, userId: f.ownerId })).toBeNull()
      const sql = 'SELECT current_user,api_key_encrypted FROM personal_qwen_coding_plan WHERE workspace_id=$1'
      const { rows: [row] } = await queryWithRLS(f.firstId, sql, [f.workspaceId])
      expect(row.current_user).toBe('app_user')
      expect(row.api_key_encrypted.includes(key)).toBe(false)
      expect((await queryWithRLS(f.ownerId, sql, [f.workspaceId])).rows).toEqual([])
      const token = createCodingPlanStore(Buffer.alloc(32, 42), 'aliyun-token-plan')
      expect(await token.load(subscriber)).toBeNull()
      await token.save(subscriber, key + '-beijing')
      expect(await store.load(subscriber)).toBe(key)
      await store.remove(subscriber)
      expect(await token.load(subscriber)).toBe(key + '-beijing')
      await expect(queryWithRLS(f.ownerId, 'INSERT INTO personal_qwen_coding_plan VALUES ($1,$2,$3,$4)',
        [f.workspaceId, f.secondId, row.api_key_encrypted, token.plan])).rejects.toMatchObject({ code: '42501' })
      await store.save(subscriber, key + '-new')
      expect(await store.load(subscriber)).toBe(key + '-new')
      await f.pool.query('DELETE FROM workspace_members WHERE workspace_id=$1 AND user_id=$2', [f.workspaceId, f.firstId])
      expect(await store.connected(subscriber)).toBe(false)
      expect(await token.connected(subscriber)).toBe(false)
    } finally { await f.cleanup() }
  })

  it('connects personal Coding Plan and workspace Token Plan, routes an ordinary tier, then disconnects independently', async () => {
    const { createCodingPlanStore } = await import('../../db/personal-qwen-coding-plan.js')
    const { createCodingPlan, createWorkspaceTokenPlan } = await import('../../qwen-coding-plan.js')
    const { createWorkspaceTokenPlanStore } = await import('../../db/workspace-aliyun-token-plan.js')
    const { createDbWorkspaceCustomLlmEndpointStore } = await import('../../db/workspace-custom-llm-endpoints.js')
    const { createWorkspaceCustomLlmResolver } = await import('../../custom-llm-runtime.js')
    const { modelMenuRoutes } = await import('../../routes/model-menu.js')
    const { createWorkspaceStore } = await import('../../db/workspace-store.js')
    const { createMeteredProfileStore } = await import('../../db/metered-profile-store.js')
    const { createWorkspaceModelDefaultsStore } = await import('../../db/workspace-model-defaults-store.js')
    const f = await persistentContextFixture('confidential')
    try {
      const device = (await authSessionStore.create(f.ownerId, { deviceLabel: 'Browser', userAgent: null, ipAddress: null }))!
      vi.stubEnv('USEBRIAN_EDITION', 'oss') // hosted free plans clamp Pro to Standard
      const requests: Array<{ url: string; bearer: string | null; model: string }> = []
      const fetchFn: typeof fetch = async (url, init) => {
        const body = JSON.parse(String(init?.body))
        const bearer = new Headers(init?.headers).get('authorization')
        requests.push({ url: String(url), bearer, model: body.model })
        const probe = body.tools?.[0]?.function?.name === 'connectionCheck'
        const delta = probe ? { tool_calls: [{ index: 0, id: 'probe', function: { name: 'connectionCheck', arguments: '{"ok":true}' } }] }
          : { content: 'Reply from the private subscription.' }
        const frame = { choices: [{ delta, finish_reason: probe ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } }
        return new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
      }
      const key = Buffer.alloc(32, 42)
      const codingPlan = createCodingPlan(createCodingPlanStore(key), { fetchFn })
      const workspaceStore = createWorkspaceTokenPlanStore(key)
      const tokenPlan = createWorkspaceTokenPlan(workspaceStore, { fetchFn })
      const customLlmEndpointStore = createDbWorkspaceCustomLlmEndpointStore(key)
      const resolveWorkspaceCustomLlm = createWorkspaceCustomLlmResolver(customLlmEndpointStore, { resolveTokenPlan: tokenPlan.resolve })
      const app = express(); app.use(express.json()); app.use((req, _res, next) => {
        req.userId = f.ownerId; req.authSessionId = device.id; req.authVersion = device.authVersion; next()
      })
      app.use('/api', modelMenuRoutes({ codingPlan, tokenPlan, customLlmEndpointStore, workspaceStore: createWorkspaceStore(),
        meteredProfileStore: createMeteredProfileStore(), modelDefaultsStore: createWorkspaceModelDefaultsStore(), configuredProviders: new Set() }))
      const calls = { research: 0, topic: 0, split: 0, other: 0, main: 0 }
      app.use('/api/chat', chatRoutes({ provider: provider(FIXED[0]!, calls), systemPrompt: 'Answer.', tools: new Map(),
        resolveCodingPlan: codingPlan.resolve, resolveWorkspaceCustomLlm, memoryStore: createDbMemoryStore(),
        capabilityStore: createDbCapabilityStore(), pendingApprovalsStore: createPendingApprovalsStore() }))
      const products = [['qwen-coding-plan', 'https://coding-intl.dashscope.aliyuncs.com/v1'],
        ['aliyun-token-plan', 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1']] as const
      const path = (plan: string) => `/api/workspaces/${f.workspaceId}/${plan === 'qwen-coding-plan' ? 'me/' : ''}${plan}?viewerId=${f.ownerId}`
      const menu = `/api/models/menu?workspaceId=${f.workspaceId}`
      const modelAlias = 'aliyun-token-plan:qwen3.7-max'
      const pro = `/api/workspaces/${f.workspaceId}/model-routes/pro`
      await request(app).put(pro).send({ modelAlias }).expect(400)
      for (const [plan] of products) {
        await request(app).put(path(plan)).send({ apiKey: `sk-sp-fictional-${plan}` }).expect(200, { enabled: true, connected: true })
      }
      const { queryWithRLS } = await import('../../db/client.js')
      const sql = 'SELECT api_key_encrypted FROM workspace_aliyun_token_plan WHERE workspace_id=$1'
      expect((await queryWithRLS(f.ownerId, sql, [f.workspaceId])).rows[0].api_key_encrypted.includes('sk-sp-')).toBe(false)
      expect((await queryWithRLS(f.firstId, sql, [f.workspaceId])).rows).toEqual([])
      expect(await workspaceStore.load(randomUUID())).toBeNull()
      await expect(workspaceStore.save({ workspaceId: f.workspaceId, userId: f.firstId }, 'sk-sp-fictional')).rejects.toThrow()
      expect((await request(app).get(menu)).body.managedRouteModels.pro).toContainEqual(expect.objectContaining({ alias: modelAlias }))
      await request(app).put(pro).send({ modelAlias }).expect(200)
      expect((await request(app).get(menu)).body.modelRoutes).toContainEqual(expect.objectContaining({ tier: 'pro', modelAlias }))
      expect(await resolveWorkspaceCustomLlm({ workspaceId: f.workspaceId, requestedTier: 'pro', allowManagedRoutes: false })).toBeNull()
      for (const [plan, url] of products) {
        const beijing = plan === 'aliyun-token-plan'
        await request(app).get(path(plan)).expect(200, { enabled: true, connected: true })
        const turn = await request(app).post('/api/chat').send({ workspaceId: f.workspaceId, assistantId: f.assistantId,
          channelId: randomUUID(), sessionAudience: 'personal', appOrigin: 'chat', message: 'thanks',
          ...(beijing ? { model: 'pro' } : { model: plan, codingPlanViewerId: f.ownerId }) })
          .buffer(true).parse((res, done) => { let text = ''; res.on('data', data => { text += data }); res.on('end', () => done(null, text)) })
        expect(turn.body).toContain('Reply from the private subscription.')
        expect(turn.body).not.toContain('sk-sp-')
        expect(requests.at(-1)).toEqual({ url: `${url}/chat/completions`, bearer: `Bearer sk-sp-fictional-${plan}`, model: beijing ? 'qwen3.7-max' : 'qwen3.7-plus' })
        await request(app).delete(path(plan)).expect(200, { enabled: true, connected: false })
        await request(app).get(path(plan)).expect(200, { enabled: true, connected: false })
      }
      expect((await request(app).get(menu)).body.managedRouteModels.pro).toEqual([])
      await expect(resolveWorkspaceCustomLlm({ workspaceId: f.workspaceId, requestedTier: 'pro' })).rejects.toThrow('disconnected')
      expect(requests).toHaveLength(4)
      expect(calls.main).toBe(0)
    } finally { vi.unstubAllEnvs(); await f.cleanup() }
  })

  it.each(['qwen-coding-plan', 'aliyun-token-plan'])('allows only native personal Coding Plan turns (%s) and never substitutes the deployment provider', async (selector) => {
    const f = await persistentContextFixture('confidential')
    try {
      const device = (await authSessionStore.create(f.ownerId, { deviceLabel: 'Fictional browser', userAgent: null, ipAddress: null }))!
      const session = await createPersonalWebSession({ assistantId: f.assistantId, userId: f.ownerId,
        workspaceId: f.workspaceId, channelType: 'web', channelId: randomUUID(), appOrigin: 'chat' },
        { actorUserId: f.ownerId, authSessionId: device.id, authVersion: device.authVersion })
      const calls = { research: 0, topic: 0, split: 0, other: 0, main: 0 }
      const personal = { ...calls }
      const { createDbFileStore } = await import('../../db/file-store.js')
      const fileStore = createDbFileStore()
      const personalLlm = provider(FIXED[0]!, personal)
      const resolveCodingPlan = vi.fn(async (): Promise<LLMProvider | null> => personalLlm)
      const workspace = vi.fn(async () => null)
      const app = express(); app.use(express.json()); app.use((req, _res, next) => {
        req.userId = f.ownerId; req.authSessionId = device.id; req.authVersion = device.authVersion; next()
      })
      const other = vi.fn(async () => null)
      const capabilityStore = createDbCapabilityStore()
      app.use('/chat', chatRoutes({ provider: provider(FIXED[0]!, calls),
        resolveCodingPlan: selector === 'qwen-coding-plan' ? resolveCodingPlan : other,
        resolveTokenPlan: selector === 'aliyun-token-plan' ? resolveCodingPlan : other,
        resolveWorkspaceCustomLlm: workspace, fileStore,
        systemPrompt: 'Answer the question.', tools: new Map(), memoryStore: createDbMemoryStore(),
        capabilityStore, pendingApprovalsStore: createPendingApprovalsStore() }))
      const send = async (overrides: object = {}) => request(app).post('/chat').send({ sessionId: session.id,
        assistantId: f.assistantId, workspaceId: f.workspaceId, message: 'thanks', model: selector, appOrigin: 'chat',
        codingPlanViewerId: f.ownerId, sessionAudience: 'personal', ...overrides }).buffer(true).parse((response, done) => {
          let text = ''; response.on('data', (chunk: Buffer) => { text += chunk.toString() }); response.on('end', () => done(null, text))
        })
      for (const invalid of [{ mode: 'research' }, { midTurn: true }, { sessionAudience: undefined }, { codingPlanViewerId: f.firstId },
        { appOrigin: 'doc' }, { roomResponseGroup: {} }, { retryOfTurnId: 'a'.repeat(64) }, { truncateFromMessageId: randomUUID() }]) {
        expect((await send(invalid)).status).toBe(400)
      }
      expect((await send({ sessionId: f.session.id })).body).toContain('personal_session_required')
      expect(resolveCodingPlan).not.toHaveBeenCalled()
      resolveCodingPlan.mockResolvedValueOnce(null)
      const missing = await send()
      expect(missing.body).toContain('coding_plan_unavailable')
      expect(missing.body).not.toContain('user_message_saved')
      const scope = { sessionId: session.id, workspaceId: f.workspaceId, userId: f.ownerId }
      const image = await fileStore.cache({ ...scope, fileName: 'image.png', mimeType: 'image/png', content: 'data:image/png;base64,YQ==', sizeBytes: 1 })
      const text = await fileStore.cache({ ...scope, fileName: 'notes.txt', mimeType: 'text/plain', content: 'Fictional notes.', sizeBytes: 16 })
      for (const [body, code] of [
        [{ fileIds: [image.id] }, 'coding_plan_image_unsupported'],
        [{ fileIds: [text.id, randomUUID()] }, 'retry_attachments_unavailable'],
        [{ attachedRecordingIds: [randomUUID()] }, 'retry_attachments_unavailable'],
      ] as const) {
        const refused = await send(body)
        expect(refused.body).toContain(code)
        expect(refused.body).not.toContain('user_message_saved')
      }
      expect(personal.main).toBe(0)
      const success = await send({ fileIds: [text.id] })
      expect(success.body.match(/event: user_message_saved/g)).toHaveLength(1)
      expect(success.body).toContain('Fictional routed reply.')
      expect(resolveCodingPlan).toHaveBeenLastCalledWith({ userId: f.ownerId, workspaceId: f.workspaceId })
      expect(personal.main).toBe(1)
      resolveCodingPlan.mockResolvedValueOnce({ ...personalLlm, createSession() {
        return { async *send() { throw Object.assign(new Error('Subscription quota exhausted'), { status: 403 }) } }
      } })
      const failure = await send()
      expect(failure.body).not.toContain('Fictional routed reply.')
      expect(failure.body).not.toContain('provider_retry_available')
      expect(failure.body.match(/event: user_message_saved/g)).toHaveLength(1)
      const prior = (await f.pool.query('SELECT id FROM session_messages WHERE session_id=$1 ORDER BY sequence_num LIMIT 1', [session.id])).rows[0]
      vi.spyOn(capabilityStore, 'listActive').mockRejectedValueOnce(new Error('Fictional capability read failure'))
      const interrupted = await send({ message: 'Follow-up', replyTo: { id: prior.id, text: 'Quoted excerpt' } })
      expect(interrupted.body.match(/event: user_message_saved/g)).toHaveLength(1)
      expect(interrupted.body.indexOf('event: user_message_saved')).toBeLessThan(interrupted.body.indexOf('event: error'))
      const saved = (await f.pool.query('SELECT id FROM session_messages WHERE session_id=$1 AND reply_to_text=$2', [session.id, 'Quoted excerpt'])).rows
      expect(saved).toHaveLength(1)
      expect(interrupted.body).toContain(saved[0].id)
      expect(personal.main).toBe(1)
      expect(other).not.toHaveBeenCalled()
      expect(calls.main).toBe(0)
      expect(workspace).not.toHaveBeenCalledWith(expect.objectContaining({ allowFailureFallback: true }))
    } finally { await f.cleanup() }
  })

  it.each(FIXED)('$turn', async (fixed) => {
    const f = await persistentContextFixture('confidential')
    try {
      await f.pool.query("UPDATE workspaces SET plan='pro' WHERE id=$1", [f.workspaceId])
      const calls = { research: 0, topic: 0, split: 0, other: 0, main: 0 }
      const llm = provider(fixed, calls, undefined, true)
      const turnTimings: Record<string, number> = {}
      let status = 0, body = ''
      if (fixed.surface === 'web') {
        const device = (await authSessionStore.create(f.ownerId, { deviceLabel: 'Fictional routing browser', userAgent: null, ipAddress: null }))!
        const session = await createPersonalWebSession({
          assistantId: f.assistantId, userId: f.ownerId, workspaceId: f.workspaceId, channelType: 'web', channelId: randomUUID(), appOrigin: 'chat',
        }, { actorUserId: f.ownerId, authSessionId: device.id, authVersion: device.authVersion })
        const earlier = await addSessionMessage({ sessionId: session.id, role: 'user', content: [{ type: 'text', text: 'Earlier fictional question about tools.' }],
          senderUserId: f.ownerId, scope: { ...f.envelope, userId: f.ownerId } })
        if (fixed.priorAssistant) {
          for (let i = 0; i < 9; i++) {
            await addSessionMessage({ sessionId: session.id, role: i % 2 ? 'assistant' : 'user',
              content: [{ type: 'text', text: 'Fictional title discussion ' + i }], scope: { ...f.envelope, userId: f.ownerId } })
          }
          await addSessionMessage({ sessionId: session.id, role: 'assistant', content: [{ type: 'text', text: fixed.priorAssistant }],
            senderAssistantId: f.assistantId, scope: { ...f.envelope, userId: f.ownerId } })
        }
        const app = express(); app.use(express.json()); app.use((req, _res, next) => {
          req.userId = f.ownerId; req.authSessionId = device.id; req.authVersion = device.authVersion; next()
        })
        app.use('/chat', chatRoutes({ provider: llm, systemPrompt: 'Continue the fictional conversation.', tools: new Map(),
          memoryStore: createDbMemoryStore(), capabilityStore: createDbCapabilityStore(), pendingApprovalsStore: createPendingApprovalsStore() }))
        const originalLog = console.log.bind(console)
        const timingSpy = vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => {
          for (const value of values) if (typeof value === 'string' && value.startsWith(`[chat] turn timings session ${session.id} `)) {
            for (const match of value.matchAll(/\b([a-z_]+)=(\d+(?:\.\d+)?)/g)) turnTimings[match[1]!] = Number(match[2])
          } else originalLog(value)
        })
        try {
          const response = await request(app).post('/chat').send({ sessionId: session.id, assistantId: f.assistantId, workspaceId: f.workspaceId,
            message: fixed.message, ...(fixed.reply ? { replyTo: { id: earlier.id, text: 'Earlier fictional question about tools.' } } : {}), ...fixed.body })
            .buffer(true).parse((res, done) => {
              let text = ''; res.on('data', (chunk: Buffer) => { text += chunk.toString() }); res.on('end', () => done(null, text)); res.on('error', done)
            })
          status = response.status; body = String(response.body)
        } finally { timingSpy.mockRestore() }
      } else {
        const assistant = await findAssistantById(f.assistantId)
        if (!assistant) throw new Error('Missing fixture assistant')
        const responses: string[] = [], errors: Error[] = []
        await processChannelMessage({ userId: f.ownerId, ownerId: f.ownerId, assistant, isIdentified: true, channelType: 'telegram', channelId: `1555${Date.now()}`,
          isGroupChat: false, senderUserId: f.ownerId, messageText: fixed.message, userContentBlocks: [{ type: 'text', text: fixed.message }],
          modelAlias: undefined, adaptiveResearchEnabled: true, abortController: new AbortController(), provider: llm,
          systemPrompt: 'Fictional local channel fixture', tools: new Map(), memoryStore: createDbMemoryStore(), capabilityStore: createDbCapabilityStore(),
          hooks: { async onConfirmationRequired() { throw new Error('Unexpected fixture confirmation') },
            async sendResponse(text) { responses.push(text) }, async sendError(error) { errors.push(error) } } })
        status = errors.length ? 500 : 200; body = responses.join(' ')
        if (errors.length) throw errors[0]
      }
      const timed = { research: turnTimings.research_classify_count ?? 0, topic: turnTimings.topic_classify_count ?? 0, split: turnTimings.split_classify_count ?? 0 }
      const modelCalls = LANES.reduce((n, lane) => n + calls[lane], 0)
      const metrics = { turn: fixed.turn, surface: fixed.surface, status, calls, modelCalls,
        expected: LANES.reduce((n, lane) => n + fixed.expected[lane], 0), ...(fixed.surface === 'web' ? { timed } : {}) }
      results.push(metrics)
      console.info('turn-routing', JSON.stringify(metrics))
      expect(status).toBe(200)
      expect(body).not.toContain('event: error')
      expect(calls.main).toBeGreaterThan(0)
      if (fixed.expectBody) expect(body).toContain(fixed.expectBody)
      expect({ research: calls.research, topic: calls.topic, split: calls.split }).toEqual(fixed.expected)
      // Runtime counters time each routed classifier invocation exactly once.
      if (fixed.surface === 'web') expect(timed).toEqual(fixed.expected)
    } finally { await f.cleanup() }
  }, 120_000)

  it('returns a sourced reply after parallel ordinary web searches reach their shared limit', async () => {
    const f = await persistentContextFixture('internal')
    const search = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      expect(new URL(String(input)).hostname).toBe('api.search.brave.com')
      return Response.json({ web: { results: [{ title: 'Fictional programme', url: 'https://example.org/programme',
        description: 'The programme names the workshop Fern.' }] } })
    })
    vi.stubEnv('BRAVE_SEARCH_API_KEY', 'fixture-search-key')
    try {
      await f.pool.query("UPDATE workspaces SET plan='pro' WHERE id=$1", [f.workspaceId])
      const device = (await authSessionStore.create(f.ownerId, { deviceLabel: 'Fictional browser', userAgent: null, ipAddress: null }))!
      const session = await createPersonalWebSession({
        assistantId: f.assistantId, userId: f.ownerId, workspaceId: f.workspaceId, channelType: 'web', channelId: randomUUID(), appOrigin: 'chat',
      }, { actorUserId: f.ownerId, authSessionId: device.id, authVersion: device.authVersion })
      const counts = { main: 0, other: 0, research: 0, topic: 0, split: 0 }
      const llm = provider(FIXED[0]!, counts)
      const answer = 'The programme names the workshop Fern. https://example.org/programme'
      let requested = false
      llm.createSession = options => ({ async *send(messages) {
        counts.main++
        if (options.tools?.some(tool => tool.name === 'readChatHistory') && !options.tools.some(tool => tool.name === 'webSearch')) {
          yield* toolCall('readChatHistory', 'programme-history', { mode: 'full' })
          return
        }
        if (!requested) {
          requested = true
          expect(options.tools?.some(tool => tool.name === 'webSearch')).toBe(true)
          yield { type: 'message_start', model: 'fixture' }
          const queries = ['programme', 'programme', 'workshop agenda', 'schedule', 'event list',
            'organizer listing', 'speaker list', 'workshop event', 'workshop page', 'published agenda', 'archived programme', 'workshop flyer']
          for (const [i, query] of queries.entries()) {
            yield* toolCall('webSearch', `programme-search-${i}`, { query }).slice(1, -1)
          }
          yield { type: 'message_end', stopReason: 'tool_use', usage }
          return
        }
        const evidence = JSON.stringify(messages)
        for (const result of ['The programme names the workshop Fern', 'web_search_duplicate', 'web_search_budget_exhausted']) expect(evidence).toContain(result)
        yield { type: 'message_start', model: 'fixture' }
        yield { type: 'text_delta', text: answer }
        yield { type: 'message_end', stopReason: 'end_turn', usage }
      } })
      const app = express()
      app.use(express.json(), (req, _res, next) => {
        req.userId = f.ownerId; req.authSessionId = device.id; req.authVersion = device.authVersion; next()
      })
      app.use('/chat', chatRoutes({ provider: llm, tools: new Map([[webSearchTool.name, webSearchTool]]), systemPrompt: 'Answer the question.',
        memoryStore: createDbMemoryStore(), capabilityStore: createDbCapabilityStore(), pendingApprovalsStore: createPendingApprovalsStore() }))
      const response = await request(app).post('/chat').send({ sessionId: session.id, assistantId: f.assistantId, workspaceId: f.workspaceId,
        model: 'pro', message: 'Find the programme for the fictional workshop.' })
      expect(response.status).toBe(200)
      expect(response.text).not.toContain('event: error')
      expect(response.text).toContain(answer)
      expect(search).toHaveBeenCalledTimes(4)
    } finally {
      search.mockRestore()
      vi.unstubAllEnvs()
      await f.cleanup()
    }
  }, 120_000)

  it('resolves an unthreaded Telegram question answer through the first model dispatch and discovery', async () => {
    const f = await persistentContextFixture('internal')
    try {
      const assistant = await findAssistantById(f.assistantId)
      if (!assistant) throw new Error('Missing fixture assistant')
      const channelId = `1555${Date.now()}`
      const interactionScope = { channelType: 'telegram', integrationId: randomUUID(), conversationId: channelId, senderId: 'fixture-sender' }
      const question = 'Which fictional badge color should the sample use?'
      const reply = 'The sample badge will be blue.'
      const responses: string[] = [], errors: Error[] = []
      const calls = { research: 0, topic: 0, split: 0, other: 0, main: 0 }
      const llm = provider(FIXED[0]!, calls)
      const frames: Array<{ messages: string; prompt: string }> = []
      let answering = false
      llm.createSession = options => ({ async *send(messages) {
        calls.main++
        const prompt = [options.systemPrompt, options.runtimeSystemContext].join('\n')
        if (answering) frames.push({ messages: JSON.stringify(messages), prompt })
        if (options.tools?.some(tool => tool.name === 'readChatHistory')) {
          yield* toolCall('readChatHistory', answering ? 'answer-context' : 'question-context', answering
            ? { need: 'referenced_material', target: 'The pending question that the color answer refers to.' }
            : { need: 'missing_tool', target: 'Ask the user to choose a sample color.' })
        } else if (!answering) {
          yield* toolCall('askQuestion', 'fixture-badge-question', { question, options: ['Blue', 'Green'] })
        } else {
          yield { type: 'message_start', model: 'fixture' }
          yield { type: 'text_delta', text: reply }
          yield { type: 'message_end', stopReason: 'end_turn', usage }
        }
      } })
      const send = (text: string) => processChannelMessage({
        userId: f.ownerId, ownerId: f.ownerId, assistant, isIdentified: true, channelType: 'telegram', channelId,
        senderUserId: f.ownerId, isGroupChat: false, messageText: text, userContentBlocks: [{ type: 'text', text }],
        incomingMessage: { channelId, userId: interactionScope.senderId, text, isGroupChat: false, timestamp: Date.now(), raw: {} },
        interactionScope, modelAlias: undefined, abortController: new AbortController(), provider: llm, systemPrompt: 'Continue the fictional conversation.',
        tools: new Map([['askQuestion', askQuestionTool]]), memoryStore: createDbMemoryStore(), capabilityStore: createDbCapabilityStore(),
        hooks: { async onConfirmationRequired() { throw new Error('Unexpected fixture confirmation') },
          async sendResponse(content) { responses.push(content) }, async sendError(error) { errors.push(error) } },
      })
      await send('Ask me to choose a color for the sample.')
      expect(responses.at(-1)).toContain(question)
      answering = true
      await send('blue')
      expect(errors).toEqual([])
      expect(frames).toHaveLength(2)
      expect(frames[0]?.prompt).toContain('Call readChatHistory with need referenced_material')
      expect(frames[0]?.messages).toContain('Blue')
      expect(frames[0]?.messages).not.toContain(question)
      expect(frames[1]?.messages).toContain(question)
      expect(responses.at(-1)).toBe(reply)
    } finally { await f.cleanup() }
  }, 120_000)

  it('defers ambient indexes for a bare Pro greeting while the charter can retrieve Memory', async () => {
    await initializeConversationVisibility()
    const f = await persistentContextFixture('internal')
    try {
      const memoryStore = createDbMemoryStore()
      const createMemory = (summary: string) => memoryStore.create({ workspaceId: f.workspaceId, assistantId: f.assistantId,
        userId: f.ownerId, createdByUserId: f.ownerId, sensitivity: 'internal', summary, confidence: 0.9 })
      const requested = await createMemory('Fictional charter retrieval fact')
      const ambient = await createMemory('Fictional ambient index fact')
      const charter = `When I say hi, use getMemory with id ${requested.id} before replying.`
      await f.pool.query("UPDATE workspaces SET plan='pro' WHERE id=$1", [f.workspaceId])
      await f.pool.query('UPDATE assistants SET charter=$2::jsonb WHERE id=$1', [f.assistantId, JSON.stringify({ instructions: charter })])
      const device = (await authSessionStore.create(f.ownerId, { deviceLabel: 'Fictional greeting browser', userAgent: null, ipAddress: null }))!
      const session = await createPersonalWebSession({ assistantId: f.assistantId, userId: f.ownerId, workspaceId: f.workspaceId,
        channelType: 'web', channelId: randomUUID(), appOrigin: 'chat' },
      { actorUserId: f.ownerId, authSessionId: device.id, authVersion: device.authVersion })
      const earlier = await addSessionMessage({ sessionId: session.id, role: 'user',
        content: [{ type: 'text', text: 'Fictional retained conversation input.' }], senderUserId: f.ownerId,
        scope: { ...f.envelope, userId: f.ownerId } })
      const main: Array<{ system: string; messages: string; tools: string[] }> = []
      const llm = provider(FIXED[0]!, { research: 0, topic: 0, split: 0, other: 0, main: 0 })
      llm.createSession = options => ({ send(messages) {
        main.push({ system: `${options.systemPrompt}\n${options.runtimeSystemContext ?? ''}`, messages: JSON.stringify(messages),
          tools: (options.tools ?? []).map(tool => tool.name) })
        return (async function* () {
          if (options.tools?.some(tool => tool.name === 'readChatHistory')) {
            yield* toolCall('readChatHistory', 'fictional-context-call', {})
            return
          }
          yield { type: 'message_start', model: 'fixture' }
          if (main.length === 2) {
            yield { type: 'tool_use_start', id: 'fictional-memory-call', name: 'getMemory' }
            yield { type: 'tool_use_delta', id: 'fictional-memory-call', input: JSON.stringify({ id: requested.id }) }
            yield { type: 'tool_use_end', id: 'fictional-memory-call' }
            yield { type: 'message_end', stopReason: 'tool_use', usage }
          } else {
            yield { type: 'text_delta', text: 'Fictional greeting reply.' }
            yield { type: 'message_end', stopReason: 'end_turn', usage }
          }
        })()
      } })
      const app = express()
      app.use(express.json()); app.use((req, _res, next) => {
        req.userId = f.ownerId; req.authSessionId = device.id; req.authVersion = device.authVersion; next()
      })
      app.use('/chat', chatRoutes({ provider: llm, systemPrompt: 'Continue the fictional conversation.', tools: new Map(),
        memoryStore, capabilityStore: createDbCapabilityStore(), pendingApprovalsStore: createPendingApprovalsStore() }))
      const post = async (body: object) => String((await request(app).post('/chat').send({ sessionId: session.id, assistantId: f.assistantId,
        workspaceId: f.workspaceId, appOrigin: 'chat', model: 'pro', ...body }).buffer(true).parse((response, done) => {
        let text = ''; response.on('data', chunk => { text += String(chunk) }); response.on('end', () => done(null, text)); response.on('error', done)
      }).expect(200)).body)
      const directFloor = async () => (await f.pool.query<{ source_kind: string; source_id: string; type_key: string | null; field_resource_id: string | null; selection: string | null }>(`
        SELECT ds.source_kind,ds.source_id,f.type_key,f.resource_id AS field_resource_id,f.selection
        FROM session_context_scope_revisions r JOIN scope_derivations d ON d.workspace_id=r.workspace_id
         AND d.resource_kind='session_context_revision' AND d.resource_id=r.id
        JOIN scope_derivation_sources ds ON ds.workspace_id=d.workspace_id AND ds.derivation_id=d.id
        LEFT JOIN application_field_resources f ON f.workspace_id=d.workspace_id AND ds.source_kind='application_field' AND f.id=ds.source_id
        WHERE r.workspace_id=$1 AND r.session_id=$2 AND d.producer='turn:web'`, [f.workspaceId, session.id])).rows
      const greeting = await post({ message: 'hi' })
      expect(greeting).not.toContain('event: error')
      expect(greeting).toContain('Fictional greeting reply.')
      expect(main[0]?.system).toContain(charter)
      expect(main[0]?.tools).toEqual(['readChatHistory'])
      expect(main[0]?.messages).toContain('Fictional retained conversation input.')
      expect(main[1]?.system).toContain('Use getMemory to read a known memory ID')
      expect(main[1]?.tools).toContain('getMemory')
      expect(main[1]?.messages).toContain('Fictional retained conversation input.')
      expect(main[1]?.messages).toContain('fictional-context-call')
      expect(main[0]?.system).not.toContain(ambient.summary)
      expect(main[2]?.messages).toContain(requested.summary)
      const greetingFloor = await directFloor()
      expect(greetingFloor.some(row => row.source_kind === 'conversation_record')).toBe(true)
      expect(greetingFloor.some(row => row.type_key === 'memory' && row.selection === 'query_domain')).toBe(false)
      expect(greetingFloor.some(row => row.source_kind === 'memory' && row.source_id === requested.id
        || row.type_key === 'memory' && row.field_resource_id === requested.id)).toBe(true)

      expect(await post({ message: 'hi', replyTo: { id: earlier.id } })).not.toContain('event: error')
      expect(main.at(-1)?.system).toContain(ambient.summary)
      expect((await directFloor()).some(row => row.type_key === 'memory' && row.selection === 'query_domain')).toBe(true)
    } finally { await f.cleanup() }
  })

  it('blocks authored input on the current question, then accepts one replacement on retry', async () => {
    await initializeConversationVisibility()
    const f = await persistentContextFixture('internal')
    try {
      const device = (await authSessionStore.create(f.ownerId, { deviceLabel: 'Fictional question browser', userAgent: null, ipAddress: null }))!
      const channelId = randomUUID()
      const session = await createPersonalWebSession({ assistantId: f.assistantId, userId: f.ownerId,
        workspaceId: f.workspaceId, channelType: 'web', channelId, appOrigin: 'chat' },
      { actorUserId: f.ownerId, authSessionId: device.id, authVersion: device.authVersion })
      const approvals = createPendingApprovalsStore()
      const question = await approvals.createQuestion({ workspaceId: f.workspaceId, blockingSessionId: session.id,
        originatingAssistantId: f.assistantId, approverUserId: f.ownerId, deliveryChannelType: 'web',
        question: 'Which fictional color?', toolUseId: 'fixture-blocks-input' })
      const calls = { research: 0, topic: 0, split: 0, other: 0, main: 0 }
      const modelPrompts: string[] = []
      const app = express()
      app.use(express.json()); app.use((req, _res, next) => {
        req.userId = f.ownerId; req.authSessionId = device.id; req.authVersion = device.authVersion; next()
      })
      app.use('/chat', chatRoutes({ provider: provider(FIXED[0]!, calls, prompt => modelPrompts.push(prompt)), systemPrompt: 'Continue the fictional conversation.',
        tools: new Map(), memoryStore: createDbMemoryStore(), capabilityStore: createDbCapabilityStore(), pendingApprovalsStore: approvals }))
      const send = async (message: string, replay?: string) => String((await request(app).post('/chat').send({
        sessionId: replay ? session.id : channelId, assistantId: f.assistantId, workspaceId: f.workspaceId,
        appOrigin: 'chat', model: 'standard', message, ...(replay ? { truncateFromMessageId: replay } : {}),
      }).buffer(true).parse((response, done) => {
        let body = ''; response.on('data', chunk => { body += String(chunk) }); response.on('end', () => done(null, body)); response.on('error', done)
      }).expect(200)).body)
      const history = async () => (await f.pool.query(`SELECT id,role,content FROM session_messages
        WHERE session_id=$1 ORDER BY sequence_num`, [session.id])).rows
      const blocked = await send('This fictional input must remain unsaved.')
      expect(blocked).toContain('pending_question_exists')
      expect(blocked).toContain(question.id)
      expect(blocked).toContain(question.approvalPayload.question)
      expect(await history()).toEqual([])
      expect(calls.main).toBe(0)
      expect((await approvals.recordAnswer(question.id, 'Blue', f.ownerId))?.status).toBe('approved')
      const firstReply = await send('thanks')
      expect(firstReply).toContain('Fictional routed reply.')
      expect(firstReply).toContain('event: assistant_message_saved')
      const original = (await history()).find(row => row.role === 'user')
      expect(original?.content).toEqual([{ type: 'text', text: 'thanks' }])
      const retried = await send('thank you', original!.id)
      expect(retried).not.toContain('event: error')
      expect(retried).toContain('Fictional routed reply.')
      expect(retried).toContain('event: assistant_message_saved')
      const final = await history()
      expect(final.filter(row => row.role === 'user')).toEqual([expect.objectContaining({ content: [{ type: 'text', text: 'thank you' }] })])
      expect(final.filter(row => row.role === 'assistant')).toEqual([
        expect.objectContaining({ content: [{ type: 'text', text: 'Fictional routed reply.' }] }),
      ])
      expect(final.some(row => row.id === original!.id)).toBe(false)
      const reopened = await readAttendedSessionHistory(await resolveSessionTitleAuthority({
        claims: { userId: f.ownerId, sessionId: device.id, authVersion: device.authVersion },
        sessionId: session.id, readOnly: true,
      }), session.id)
      expect(reopened.messages.map(row => ({ role: row.role, content: row.content }))).toEqual([
        { role: 'user', content: [{ type: 'text', text: 'thank you' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'Fictional routed reply.' }] },
      ])
      expect(modelPrompts[0]).not.toContain('the user edited their previous message')
      expect(modelPrompts[1]?.match(/the user edited their previous message/g)).toHaveLength(1)
      expect(calls.main).toBe(2)
      const repeated = await send('thank you', final.find(row => row.role === 'user')!.id)
      expect(repeated).toContain('event: assistant_message_saved')
      expect(modelPrompts[2]?.match(/the user retried this message/g)).toHaveLength(1)
    } finally { await f.cleanup() }
  }, 120_000)
})

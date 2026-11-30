/**
 * Worker persistence — Phase 3 of askQuestion suspend-resume.
 *
 * Component tag: [COMP:core/worker-manager-persist].
 * Spec: docs/architecture/engine/askquestion-suspend-resume.md.
 *
 * Covers the WorkerManager's persistence wiring:
 *   - setPersistence + spawn → recordSpawn fires with the right fields
 *   - per-turn boundary → recordTurn fires with the history snapshot
 *   - completion → recordCompletion fires with status + result
 *   - reset() clears the persistence bindings (no writes after reset)
 *   - rehydrate(sessionId) loads completed rows into notifications and
 *     respawns running rows from their saved history
 */

import { describe, it, expect, vi } from 'vitest'
import { createOrdinaryWebSearchBudget, webSearchTool } from '../../tools/base/web-search.js'
import { createWorkerManager } from '../worker.js'
import type { WorkerRunsStore } from '../worker.js'
import type {
  LLMProvider,
  ProviderSession,
  SessionOptions,
  StreamChunk,
  Message,
  ProviderRequest,
} from '@use-brian/agent-runtime/providers/types.js'

function makeFakeProvider(responseText: string, seenModels?: string[]): LLMProvider {
  function* chunks(): Generator<StreamChunk> {
    yield { type: 'message_start', model: 'gemini-flash' }
    yield { type: 'text_delta', text: responseText }
    yield {
      type: 'message_end',
      stopReason: 'end_turn',
      usage: { inputTokens: 5, outputTokens: 5 },
    }
  }
  return {
    name: 'fake',
    models: ['gemini-flash'],
    async *stream(req: ProviderRequest) {
      seenModels?.push(req.model)
      yield* chunks()
    },
    createSession(o: SessionOptions): ProviderSession {
      seenModels?.push(o.model)
      return {
        send(_messages: Message[]): AsyncIterable<StreamChunk> {
          return (async function* () { yield* chunks() })()
        },
      }
    },
  }
}

const ctx = {
  assistantId: 'a1',
  userId: 'u1',
  sessionId: 's1',
  appId: 'Use Brian',
  channelType: 'web' as const,
  channelId: 'c1',
  abortSignal: new AbortController().signal,
}

function makeStore(): WorkerRunsStore & {
  spawns: Array<Parameters<WorkerRunsStore['recordSpawn']>[0]>
  turns: Array<Parameters<WorkerRunsStore['recordTurn']>[0]>
  completions: Array<Parameters<WorkerRunsStore['recordCompletion']>[0]>
  loadResult: Awaited<ReturnType<WorkerRunsStore['loadForSession']>>
} {
  const spawns: Array<Parameters<WorkerRunsStore['recordSpawn']>[0]> = []
  const turns: Array<Parameters<WorkerRunsStore['recordTurn']>[0]> = []
  const completions: Array<Parameters<WorkerRunsStore['recordCompletion']>[0]> = []
  const loadResult: Awaited<ReturnType<WorkerRunsStore['loadForSession']>> = []
  return {
    spawns,
    turns,
    completions,
    loadResult,
    async recordSpawn(params) { spawns.push(params) },
    async recordTurn(params) { turns.push(params) },
    async recordCompletion(params) { completions.push(params) },
    async loadForSession(_sessionId, runIds) {
      if (!runIds) return loadResult
      const selected = new Set(runIds)
      return loadResult.filter((row) => selected.has(row.runId))
    },
    async deleteTerminalOlderThan() { return 0 },
    async listRecentForWorkspace() { return [] },
  }
}

describe('[COMP:core/worker-manager-persist] setPersistence + spawn lifecycle', () => {
  it('records spawn → turn → completion on the happy path', async () => {
    const store = makeStore()
    const manager = createWorkerManager({
      provider: makeFakeProvider('found it'),
      model: 'gemini-flash',
      tools: new Map(),
    })
    manager.setPersistence({ store, sessionId: 's1', workspaceId: 'ws1' })

    const { workerId } = manager.spawn('what time is it?', ctx)!
    await manager.waitForNext()
    // Persistence is fire-and-forget — give the microtask queue a turn
    // so the recordCompletion promise settles.
    await new Promise((r) => setImmediate(r))

    expect(workerId).toBe('worker_1')
    expect(store.spawns).toHaveLength(1)
    expect(store.spawns[0]).toMatchObject({
      sessionId: 's1',
      workspaceId: 'ws1',
      workerId: 'worker_1',
      prompt: 'what time is it?',
      researchMode: false,
    })
    // Each spawn mints a UUID runId that threads through the later
    // recordTurn / recordCompletion calls — they all target the same row.
    const runId = store.spawns[0].runId
    expect(runId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    // One turn boundary fired for the one-turn worker.
    expect(store.turns.length).toBeGreaterThanOrEqual(1)
    expect(store.turns[0]).toMatchObject({
      runId,
      sessionId: 's1',
      workerId: 'worker_1',
      turnCount: 1,
    })
    expect(Array.isArray(store.turns[0].history)).toBe(true)
    // Completion fired with the final result.
    expect(store.completions).toHaveLength(1)
    expect(store.completions[0]).toMatchObject({
      runId,
      sessionId: 's1',
      workerId: 'worker_1',
      status: 'completed',
      result: 'found it',
    })
  })

  it('runs in legacy in-memory-only mode when setPersistence is not called', async () => {
    const store = makeStore()
    const manager = createWorkerManager({
      provider: makeFakeProvider('hi'),
      model: 'gemini-flash',
      tools: new Map(),
    })
    // Intentionally do NOT call setPersistence.
    manager.spawn('hi', ctx)!
    await manager.waitForNext()
    await new Promise((r) => setImmediate(r))

    expect(store.spawns).toHaveLength(0)
    expect(store.turns).toHaveLength(0)
    expect(store.completions).toHaveLength(0)
  })

  it('discards settled manager entries when their notifications are drained', async () => {
    const manager = createWorkerManager({
      provider: makeFakeProvider('done'),
      model: 'gemini-flash',
      tools: new Map(),
    })
    const { workerId } = manager.spawn('finish this', ctx)!
    await manager.waitForNext('s1')

    expect(manager.getStatus(workerId, 's1')).toBe('completed')
    expect(manager.drainNotifications('s1')).toHaveLength(1)
    manager.releaseSession('s1')
    expect(manager.getStatus(workerId, 's1')).toBeNull()
    expect(manager.getResult(workerId, 's1')).toBeNull()
  })

  it('does not resurrect a cancelled worker when release races its abort', async () => {
    let started!: () => void
    const streamStarted = new Promise<void>((resolve) => { started = resolve })
    const provider: LLMProvider = {
      name: 'abort-race',
      models: ['gemini-flash'],
      async *stream(req: ProviderRequest) {
        started()
        await new Promise<void>((_resolve, reject) => {
          req.signal?.addEventListener('abort', () => {
            const error = new Error('Aborted')
            error.name = 'AbortError'
            reject(error)
          }, { once: true })
        })
      },
      createSession(): ProviderSession {
        throw new Error('stateless worker should use provider.stream')
      },
    }
    const manager = createWorkerManager({ provider, model: 'gemini-flash', tools: new Map() })
    const { workerId } = manager.spawn('wait forever', ctx)!
    await streamStarted

    expect(manager.cancelForSession('s1')).toBe(1)
    manager.releaseSession('s1')
    await new Promise((resolve) => setImmediate(resolve))

    expect(manager.hasNotificationsFor('s1')).toBe(false)
    expect(manager.getStatus(workerId, 's1')).toBeNull()
  })

  it('reset() clears persistence — no writes for subsequent spawns', async () => {
    const store = makeStore()
    const manager = createWorkerManager({
      provider: makeFakeProvider('hi'),
      model: 'gemini-flash',
      tools: new Map(),
    })
    manager.setPersistence({ store, sessionId: 's1', workspaceId: 'ws1' })
    manager.reset()

    manager.spawn('hi', ctx)!
    await manager.waitForNext()
    await new Promise((r) => setImmediate(r))

    expect(store.spawns).toHaveLength(0)
  })

  it('persists the logical research model rather than a serving-provider alias', async () => {
    const store = makeStore()
    const manager = createWorkerManager({
      provider: makeFakeProvider('done'),
      model: 'gemini-3.5-flash-lite',
      tools: new Map(),
    })
    manager.setPersistence({ store, sessionId: 's1', workspaceId: 'ws1' })
    manager.setResearchMode(true)
    manager.setResearchModel('gemini-4-argon-research')

    manager.spawn('research this', { ...ctx, workspaceId: 'ws1' })
    await manager.waitForNext()
    await new Promise((resolve) => setImmediate(resolve))

    expect(store.spawns[0]).toMatchObject({
      researchMode: true,
      model: 'gemini-4-argon-research',
    })
  })
})

describe('[COMP:core/worker-manager-persist] rehydrate', () => {
  it('pushes completed rows into the notifications queue', async () => {
    const store = makeStore()
    store.loadResult.push({
      runId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      workerId: 'worker_3',
      status: 'completed',
      description: 'check pricing',
      prompt: 'find their pricing',
      researchMode: true,
      model: 'gemini-3.1-pro-preview',
      turnCount: 4,
      result: 'pricing is $X/month',
      history: [],
    })
    store.loadResult.push({
      runId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
      workerId: 'worker_4',
      status: 'failed',
      description: 'check competitors',
      prompt: 'who competes',
      researchMode: true,
      model: 'gemini-3.1-pro-preview',
      turnCount: 1,
      result: 'protocol violation',
      history: [],
    })
    const manager = createWorkerManager({
      provider: makeFakeProvider('unused'),
      model: 'gemini-flash',
      tools: new Map(),
    })
    manager.setPersistence({ store, sessionId: 's1', workspaceId: 'ws1' })

    const { respawned, notificationsReady } = await manager.rehydrate('s1', ctx)

    expect(respawned).toBe(0)
    expect(notificationsReady).toBe(2)
    expect(manager.hasNotifications).toBe(true)
    const notifications = manager.drainNotifications()
    expect(notifications).toHaveLength(2)
    expect(notifications.find((n) => n.workerId === 'worker_3')?.status).toBe('completed')
    expect(notifications.find((n) => n.workerId === 'worker_4')?.status).toBe('failed')
  })

  it('respawns running rows seeded with their saved history', async () => {
    const store = makeStore()
    // The provider yields a final text turn — the seeded history is the
    // worker's prior conversational state; we only check that respawn
    // produces a `completed` notification, indicating the worker ran.
    store.loadResult.push({
      runId: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
      workerId: 'worker_7',
      status: 'running',
      description: 'in-flight work',
      prompt: 'original prompt',
      researchMode: false,
      model: 'gemini-flash',
      turnCount: 2,
      result: null,
      history: [
        { role: 'user', content: 'original prompt' },
        { role: 'assistant', content: [{ type: 'text', text: 'midway' }] },
      ],
    })
    const manager = createWorkerManager({
      provider: makeFakeProvider('finished from rehydrate'),
      model: 'gemini-flash',
      tools: new Map(),
    })
    manager.setPersistence({ store, sessionId: 's1', workspaceId: 'ws1' })

    const { respawned, notificationsReady } = await manager.rehydrate('s1', ctx)
    expect(respawned).toBe(1)
    expect(notificationsReady).toBe(0)

    // Wait for the respawned worker to settle.
    await manager.waitForNext()
    await new Promise((r) => setImmediate(r))
    const notifications = manager.drainNotifications()
    expect(notifications).toHaveLength(1)
    expect(notifications[0].workerId).toBe('worker_7')
    expect(notifications[0].status).toBe('completed')
    expect(notifications[0].result).toBe('finished from rehydrate')

    // The respawned worker writes recordCompletion against the
    // pre-existing row's runId (loaded from loadForSession) — never
    // mints a new one. This is what makes resume idempotent.
    expect(store.completions).toHaveLength(1)
    expect(store.completions[0].runId).toBe('cccccccc-cccc-cccc-cccc-cccccccccccc')
    expect(store.completions[0].workerId).toBe('worker_7')
  })

  it('shares the resumed ordinary search balance across owned sibling workers', async () => {
    const store = makeStore()
    const runIds = [1, 2, 3].map(i => `${i}`.repeat(8) + '-1111-4111-8111-111111111111')
    runIds.forEach((runId, i) => store.loadResult.push({
      runId, workerId: `worker_${i + 1}`, status: 'running', description: 'source lookup', prompt: 'lookup',
      researchMode: false, model: 'gemini-flash', turnCount: 1, result: null,
      history: [{ role: 'user', content: 'Find the fictional source' }],
    }))
    const responses: string[] = []
    const provider = makeFakeProvider('finished')
    let workerCount = 0
    provider.stream = async function* ({ messages }) {
      yield { type: 'message_start', model: 'gemini-flash' }
      if (messages.some(row => Array.isArray(row.content) && row.content.some(block => block.type === 'tool_result'))) {
        responses.push(JSON.stringify(messages))
        yield { type: 'text_delta', text: 'Finished the lookup.' }
        yield { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } }
      } else {
        const id = `lookup_${++workerCount}`
        yield { type: 'tool_use_start', id, name: 'webSearch' }
        yield { type: 'tool_use_delta', id, input: JSON.stringify({ query: `fictional ${id}`, provider: 'serper' }) }
        yield { type: 'tool_use_end', id }
        yield { type: 'message_end', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } }
      }
    }
    const tools = new Map([['webSearch', webSearchTool]])
    const manager = createWorkerManager({ provider, model: 'gemini-flash', tools })
    manager.setPersistence({ store, sessionId: 's1', workspaceId: 'ws1' })
    vi.stubEnv('SERPER_API_KEY', 'fictional-test-key')
    const outbound = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
      organic: [{ title: 'Fictional reference', link: 'https://example.org/references', snippet: 'Reference' }],
    }))
    try {
      const budget = createOrdinaryWebSearchBudget(undefined, 1)
      const reserve = vi.fn(async () => true)
      budget.setCheckpointReservation(reserve)
      expect(await manager.rehydrate('s1', { ...ctx, ordinaryWebSearchBudget: budget }, tools, runIds.slice(0, 2)))
        .toMatchObject({ respawned: 2 })
      await vi.waitFor(() => expect(store.completions).toHaveLength(2))
      expect(outbound).toHaveBeenCalledTimes(1)
      expect(reserve).toHaveBeenCalledExactlyOnceWith(1)
      expect(responses.filter(response => response.includes('web_search_budget_exhausted'))).toHaveLength(1)
    } finally { outbound.mockRestore(); vi.unstubAllEnvs() }
  })

  it('keeps each running row on its persisted model during runtime rehydration', async () => {
    const store = makeStore()
    for (const [index, model] of ['custom:standard-profile', 'custom:research-profile'].entries()) {
      store.loadResult.push({
        runId: `${index + 1}`.repeat(8) + '-1111-4111-8111-111111111111',
        workerId: `worker_${index + 1}`,
        status: 'running',
        description: `worker ${index + 1}`,
        prompt: `prompt ${index + 1}`,
        researchMode: index === 1,
        model,
        turnCount: 1,
        result: null,
        history: [{ role: 'user', content: `prompt ${index + 1}` }],
      })
    }
    const seenModels: string[] = []
    const runtimeProvider = makeFakeProvider('done', seenModels)
    const manager = createWorkerManager({ provider: runtimeProvider, model: 'boot-model', tools: new Map() })
    manager.setPersistence({ store, sessionId: 's1', workspaceId: 'ws1' })

    await manager.rehydrate('s1', {
      ...ctx,
      workerRuntime: {
        provider: runtimeProvider,
        model: 'custom:one-pro-runtime-for-all',
        modelTier: 'pro',
        providerKeySource: 'user',
        inputTokenLimit: 32000,
        maxTokens: 4000,
      },
    })
    await manager.waitForNext()
    await new Promise((resolve) => setImmediate(resolve))

    expect(seenModels).toEqual(expect.arrayContaining([
      'custom:standard-profile',
      'custom:research-profile',
    ]))
    expect(seenModels).not.toContain('custom:one-pro-runtime-for-all')
  })

  it('bumps the workerCounter past existing rows so subsequent spawns do not collide', async () => {
    const store = makeStore()
    store.loadResult.push({
      runId: 'dddddddd-dddd-dddd-dddd-dddddddddddd',
      workerId: 'worker_5',
      status: 'completed',
      description: 'd',
      prompt: 'p',
      researchMode: false,
      model: 'gemini-flash',
      turnCount: 1,
      result: 'r',
      history: [],
    })
    const manager = createWorkerManager({
      provider: makeFakeProvider('next'),
      model: 'gemini-flash',
      tools: new Map(),
    })
    manager.setPersistence({ store, sessionId: 's1', workspaceId: 'ws1' })
    await manager.rehydrate('s1', ctx)
    // Drain so the rehydrated row doesn't pre-resolve waitForNext for the
    // fresh worker below.
    manager.drainNotifications()

    const fresh = manager.spawn('new gap', ctx)!
    // Should not collide with worker_5 — counter must be >5.
    expect(fresh.workerId).toBe('worker_6')
  })

  it('remaps duplicate persisted worker ids across concurrent sessions', async () => {
    const storeA = makeStore()
    const storeB = makeStore()
    storeA.loadResult.push({
      runId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      workerId: 'worker_1',
      status: 'completed',
      description: 'session A research',
      prompt: 'A',
      researchMode: false,
      model: 'gemini-flash',
      turnCount: 1,
      result: 'result A',
      history: [],
    })
    storeB.loadResult.push({
      runId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      workerId: 'worker_1',
      status: 'completed',
      description: 'session B research',
      prompt: 'B',
      researchMode: false,
      model: 'gemini-flash',
      turnCount: 1,
      result: 'result B',
      history: [],
    })
    const manager = createWorkerManager({
      provider: makeFakeProvider('unused'),
      model: 'gemini-flash',
      tools: new Map(),
    })
    const ctxA = { ...ctx, sessionId: 'session-A' }
    const ctxB = { ...ctx, sessionId: 'session-B' }
    manager.setPersistence({ store: storeA, sessionId: 'session-A', workspaceId: 'ws1' })
    manager.setPersistence({ store: storeB, sessionId: 'session-B', workspaceId: 'ws1' })

    await manager.rehydrate('session-A', ctxA)
    await manager.rehydrate('session-B', ctxB)

    const [resultA] = manager.drainNotifications('session-A')
    const [resultB] = manager.drainNotifications('session-B')
    expect(resultA.result).toBe('result A')
    expect(resultB.result).toBe('result B')
    expect(resultA.workerId).toBe('worker_1')
    expect(resultB.workerId).not.toBe(resultA.workerId)
  })

  it('does not duplicate a persisted run that is already queued in memory', async () => {
    const store = makeStore()
    const manager = createWorkerManager({
      provider: makeFakeProvider('same-process result'),
      model: 'gemini-flash',
      tools: new Map(),
    })
    manager.setPersistence({ store, sessionId: 's1', workspaceId: 'ws1' })
    const { workerId } = manager.spawn('existing run', ctx)!
    await manager.waitForNext('s1')
    await new Promise((resolve) => setImmediate(resolve))
    const runId = store.spawns[0].runId
    store.loadResult.push({
      runId,
      workerId,
      status: 'completed',
      description: 'existing run',
      prompt: 'existing run',
      researchMode: false,
      model: 'gemini-flash',
      turnCount: 1,
      result: 'same-process result',
      history: [],
    })

    await expect(manager.rehydrate('s1', ctx)).resolves.toEqual({
      respawned: 0,
      notificationsReady: 0,
    })
    expect(manager.drainNotifications('s1')).toHaveLength(1)
  })

  it('does not replay a delivered result in a later suspension for the same session', async () => {
    const store = makeStore()
    store.loadResult.push(
      {
        runId: '11111111-1111-4111-8111-111111111111',
        workerId: 'worker_1',
        status: 'completed',
        description: 'first suspension research',
        prompt: 'first',
        researchMode: false,
        model: 'gemini-flash',
        turnCount: 1,
        result: 'first result',
        history: [],
      },
      {
        runId: '22222222-2222-4222-8222-222222222222',
        workerId: 'worker_2',
        status: 'completed',
        description: 'second suspension research',
        prompt: 'second',
        researchMode: false,
        model: 'gemini-flash',
        turnCount: 1,
        result: 'second result',
        history: [],
      },
    )
    const manager = createWorkerManager({
      provider: makeFakeProvider('unused'),
      model: 'gemini-flash',
      tools: new Map(),
    })
    manager.setPersistence({ store, sessionId: 's1', workspaceId: 'ws1' })

    await manager.rehydrate('s1', ctx, undefined, [
      '11111111-1111-4111-8111-111111111111',
    ])
    expect(manager.drainNotifications('s1').map((result) => result.result)).toEqual([
      'first result',
    ])
    manager.releaseSession('s1')

    manager.setPersistence({ store, sessionId: 's1', workspaceId: 'ws1' })
    await manager.rehydrate('s1', ctx, undefined, [
      '22222222-2222-4222-8222-222222222222',
    ])
    expect(manager.drainNotifications('s1').map((result) => result.result)).toEqual([
      'second result',
    ])
  })

  it('omits an already-drained terminal run from the next suspension snapshot', async () => {
    const store = makeStore()
    const manager = createWorkerManager({
      provider: makeFakeProvider('delivered result'),
      model: 'gemini-flash',
      tools: new Map(),
    })
    manager.setPersistence({ store, sessionId: 's1', workspaceId: 'ws1' })
    manager.spawn('first cycle', ctx)
    await manager.waitForNext('s1')
    await new Promise((resolve) => setImmediate(resolve))

    const [runId] = manager.runIdsForSession('s1')
    expect(runId).toBe(store.spawns[0].runId)
    expect(manager.drainNotifications('s1')).toHaveLength(1)
    expect(manager.runIdsForSession('s1')).toEqual([])

    store.loadResult.push({
      runId,
      workerId: store.spawns[0].workerId,
      status: 'completed',
      description: 'first cycle',
      prompt: 'first cycle',
      researchMode: false,
      model: 'gemini-flash',
      turnCount: 1,
      result: 'delivered result',
      history: [],
    })
    manager.releaseSession('s1')
    manager.setPersistence({ store, sessionId: 's1', workspaceId: 'ws1' })

    await expect(manager.rehydrate('s1', ctx, undefined, [])).resolves.toEqual({
      respawned: 0,
      notificationsReady: 0,
    })
    expect(manager.drainNotifications('s1')).toEqual([])
  })

  it('is a no-op when no persistence store is set', async () => {
    const manager = createWorkerManager({
      provider: makeFakeProvider('unused'),
      model: 'gemini-flash',
      tools: new Map(),
    })
    const result = await manager.rehydrate('s1', ctx)
    expect(result).toEqual({ respawned: 0, notificationsReady: 0 })
  })
})

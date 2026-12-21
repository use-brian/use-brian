/**
 * Unit tests for the pre-flight parallel-research runner.
 * Component tag: [COMP:workers/preflight].
 *
 * Mocks the splitter (classifier) + the worker manager so the test exercises
 * runPreflight's wiring — not the worker LLM loop. Covers the workflow
 * research-step additions: the `forceResearch` single-worker fallback when the
 * splitter declines, and that `persistence` / `researchMode` / `maxConcurrent`
 * are wired onto the manager (and left untouched for the chat preflight path).
 * See docs/architecture/features/workflow.md → "assistant_call research fan-out".
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ToolContext } from '@use-brian/agent-runtime/tools/types.js'

const mockClassify = vi.fn()
vi.mock('../splitter.js', () => ({
  classifySplit: (...a: unknown[]) => mockClassify(...a),
}))

const mockCreate = vi.fn()
vi.mock('../worker.js', () => ({
  createWorkerManager: (...a: unknown[]) => mockCreate(...a),
}))

import { runPreflight } from '../preflight.js'

function makeManager() {
  return {
    setPersistence: vi.fn(),
    setResearchMode: vi.fn(),
    setMaxConcurrent: vi.fn(),
    setOnEvent: vi.fn(),
    spawn: vi.fn(),
    waitAll: vi.fn().mockResolvedValue(undefined),
    drainNotifications: vi.fn().mockReturnValue([{ workerId: 'w1' }]),
    formatNotification: vi.fn().mockReturnValue('FINDING'),
    getDescription: vi.fn().mockReturnValue('desc'),
  }
}

const ctx = {
  userId: 'u',
  assistantId: 'a',
  sessionId: 's',
  appId: 'Use Brian',
  channelType: 'assistant-call',
  channelId: 'c',
  workspaceId: 'ws',
  abortSignal: new AbortController().signal,
} as unknown as ToolContext

const base = { provider: {} as never, model: 'gemini-3-pro-research', message: 'research HK SME AI adoption', tools: new Map() }

beforeEach(() => vi.clearAllMocks())

describe('[COMP:workers/preflight] runPreflight', () => {
  it('passes through (no workers) when the splitter declines and forceResearch is off', async () => {
    mockClassify.mockResolvedValue({ tasks: null, usage: null, model: null })
    const mgr = makeManager()
    mockCreate.mockReturnValue(mgr)
    const res = await runPreflight({ ...base, context: ctx })
    expect(res.type).toBe('passthrough')
    expect(mgr.spawn).not.toHaveBeenCalled()
  })

  it('forceResearch runs one worker on the whole prompt when the splitter declines', async () => {
    mockClassify.mockResolvedValue({ tasks: null, usage: null, model: null })
    const mgr = makeManager()
    mockCreate.mockReturnValue(mgr)
    const res = await runPreflight({ ...base, context: ctx, forceResearch: true })
    expect(mgr.spawn).toHaveBeenCalledTimes(1)
    expect(mgr.spawn.mock.calls[0][0]).toBe('research HK SME AI adoption')
    expect(res.type).toBe('researched')
  })

  it('drains each wave before spawning excess tasks, without dropping any', async () => {
    mockClassify.mockResolvedValue({ tasks: ['a', 'b', 'c'], usage: null, model: null })
    const mgr = makeManager()
    mockCreate.mockReturnValue(mgr)
    await runPreflight({ ...base, context: ctx, maxConcurrent: 2 })
    expect(mgr.spawn.mock.calls.map(([prompt]) => prompt)).toEqual(['a', 'b', 'c'])
    expect(mgr.waitAll).toHaveBeenCalledTimes(2)
    expect(mgr.waitAll.mock.invocationCallOrder[0]).toBeLessThan(mgr.spawn.mock.invocationCallOrder[2])
  })

  it('wires persistence + research mode + maxConcurrent onto the manager', async () => {
    mockClassify.mockResolvedValue({ tasks: ['q1', 'q2'], usage: null, model: null })
    const mgr = makeManager()
    mockCreate.mockReturnValue(mgr)
    const store = { recordSpawn: vi.fn() } as never
    await runPreflight({
      ...base,
      context: ctx,
      persistence: { store, sessionId: 's', workspaceId: 'ws' },
      researchMode: true,
      maxConcurrent: 5,
    })
    expect(mgr.setPersistence).toHaveBeenCalledWith({ store, sessionId: 's', workspaceId: 'ws' })
    expect(mgr.setResearchMode).toHaveBeenCalledWith(true)
    expect(mgr.setMaxConcurrent).toHaveBeenCalledWith(5)
    expect(mgr.spawn).toHaveBeenCalledTimes(2)
  })

  it('leaves persistence/research/maxConcurrent untouched when unset (chat preflight unchanged)', async () => {
    mockClassify.mockResolvedValue({ tasks: ['q1'], usage: null, model: null })
    const mgr = makeManager()
    mockCreate.mockReturnValue(mgr)
    await runPreflight({ ...base, context: ctx })
    expect(mgr.setPersistence).not.toHaveBeenCalled()
    expect(mgr.setResearchMode).not.toHaveBeenCalled()
    expect(mgr.setMaxConcurrent).not.toHaveBeenCalled()
  })
})

describe('host-only preclassified reuse', () => {
  it('reuses a negative split without an LLM or workers', async () => {
    const classify = vi.fn(async () => ({ tasks: null, usage: { inputTokens: 2, outputTokens: 1 }, model: 'early-model' }))
    expect(await runPreflight({ ...base, context: ctx, classify })).toEqual({ type: 'passthrough', usage: { inputTokens: 2, outputTokens: 1 }, model: 'early-model' })
    expect(classify).toHaveBeenCalledOnce()
    expect(mockClassify).not.toHaveBeenCalled()
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it('reuses a positive split preserving worker context, read-only tools, and events', async () => {
    const mgr = makeManager(); mockCreate.mockReturnValue(mgr)
    const read = { isReadOnly: true }, write = { isReadOnly: false }
    const tools = new Map([['read', read], ['write', write]]) as never
    const onEvent = vi.fn(), onStatus = vi.fn()
    const classify = vi.fn(async () => ({ tasks: ['first', 'second'], usage: null, model: 'early-model' }))
    const result = await runPreflight({ ...base, context: ctx, tools, classify, onEvent, onStatus })
    expect(result).toEqual({ type: 'researched', context: 'FINDING', usage: null, model: 'early-model' })
    expect(mockClassify).not.toHaveBeenCalled()
    expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ provider: base.provider, model: base.model,
      tools: new Map([['read', read]]), preserveExecutionContext: true, maxTurns: 2 }))
    expect(mgr.spawn.mock.calls).toEqual([['first', ctx, tools], ['second', ctx, tools]])
    expect(mgr.waitAll).toHaveBeenCalledOnce()
    expect(onStatus).toHaveBeenCalledWith('Researching in parallel...')
    mgr.setOnEvent.mock.calls[0][0]('w1', { type: 'fixture' })
    expect(onEvent).toHaveBeenCalledWith({ type: 'fixture' }, 'w1', 'desc')
  })

  it('propagates host authority refusal without classification retry or workers', async () => {
    const error = Object.assign(new Error('authority revoked'), { reason: 'authority_changed' })
    await expect(runPreflight({ ...base, context: ctx, classify: async () => { throw error } })).rejects.toBe(error)
    expect(mockClassify).not.toHaveBeenCalled()
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it('keeps default standard classification free of model/runtime overrides', async () => {
    mockClassify.mockResolvedValue({ tasks: null, usage: null, model: null })
    await runPreflight({ ...base, context: ctx })
    expect(mockClassify).toHaveBeenCalledExactlyOnceWith({ provider: base.provider, message: base.message, signal: ctx.abortSignal })
  })
})


it('[COMP:workers/preflight] forwards the original asynchronous worker accounting callback', async () => {
  mockClassify.mockResolvedValue({ tasks: ['first', 'second'], usage: { inputTokens: 2, outputTokens: 1 }, model: 'classifier' })
  const manager = makeManager()
  mockCreate.mockReturnValue(manager)
  const onUsage = vi.fn(async () => {})
  await runPreflight({ ...base, context: ctx, onUsage })
  expect(mockCreate).toHaveBeenLastCalledWith(expect.objectContaining({ onUsage }))
})

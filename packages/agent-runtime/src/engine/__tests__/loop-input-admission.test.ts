import { describe, expect, it, vi } from 'vitest'
import type { ToolContext } from '../../tools/types.js'
import { ContextScopeAccumulator } from '../../security/context-scope.js'
import { createLoopInputAdmission, isLoopInputAdmission } from '../loop-input-admission.js'

function context(admitModelInput: NonNullable<ToolContext['admitModelInput']>): ToolContext {
  return { userId: 'user', assistantId: 'assistant', sessionId: 'session', appId: 'fixture',
    channelType: 'web', channelId: 'fixture', abortSignal: new AbortController().signal,
    scopeAccumulator: new ContextScopeAccumulator(), admitModelInput }
}

describe('trusted loop input admission', () => {
  it.each([false, true])('shares one pending proof and retains its outcome (refused=%s)', async refused => {
    let finish!: () => void
    const wait = new Promise<void>(resolve => { finish = resolve })
    const proof = vi.fn(async () => { await wait; if (refused) throw new Error('Denied') })
    const bound = vi.fn(), admission = createLoopInputAdmission(proof, bound), ctx = context(admission)
    const outcomes = Promise.allSettled([admission(ctx), admission(ctx)])
    await Promise.resolve()
    expect(proof).toHaveBeenCalledTimes(1)
    finish()
    expect((await outcomes).map(result => result.status)).toEqual(refused ? ['rejected', 'rejected'] : ['fulfilled', 'fulfilled'])
    if (refused) await expect(admission(ctx)).rejects.toThrow()
    else {
      await admission(ctx)
      expect(bound).toHaveBeenCalledTimes(7) // pre/post each call plus pre-proof fence
    }
    expect(proof).toHaveBeenCalledTimes(1)
    expect(isLoopInputAdmission(admission)).toBe(true)
    expect(isLoopInputAdmission(proof)).toBe(false)
    expect(isLoopInputAdmission(Object.assign(async () => {}, { loopInputAdmission: true }))).toBe(false)
  })

  it.each(['executionContext', 'authority', 'scopeAccumulator', 'admitModelInput'] as const)(
    'refuses replacement of %s and cannot revive', async key => {
      const proof = vi.fn(async () => {}), admission = createLoopInputAdmission(proof), ctx = context(admission)
      await admission(ctx)
      const original = ctx[key]
      Object.assign(ctx, { [key]: {} })
      await expect(admission(ctx)).rejects.toThrow()
      Object.assign(ctx, { [key]: original })
      await expect(admission(ctx)).rejects.toThrow()
      expect(proof).toHaveBeenCalledTimes(1)
    },
  )

  it('accepts a watchdog signal but cannot replace an aborted original signal', async () => {
    const stop = new AbortController(), proof = vi.fn(async () => {})
    const admission = createLoopInputAdmission(proof), ctx = { ...context(admission), abortSignal: stop.signal }
    await admission(ctx)
    const narrowed = { ...ctx, abortSignal: AbortSignal.any([stop.signal, new AbortController().signal]) }
    await admission(narrowed)
    stop.abort()
    await expect(admission({ ...narrowed, abortSignal: new AbortController().signal })).rejects.toThrow()
    expect(proof).toHaveBeenCalledOnce()
  })

  it('checks local cancellation and binding after an awaited proof', async () => {
    const stop = new AbortController()
    const proof = vi.fn(async () => { stop.abort() })
    const admission = createLoopInputAdmission(proof), ctx = { ...context(admission), abortSignal: stop.signal }
    await expect(admission(ctx)).rejects.toThrow()
    await expect(admission(ctx)).rejects.toThrow()
    expect(proof).toHaveBeenCalledTimes(1)
  })

  it('keeps local host binding checks live without repeating remote permission checks', async () => {
    let revoked = false, bound = true
    const lease = vi.fn(async () => { if (revoked) throw new Error('Revoked') })
    const admission = createLoopInputAdmission(lease, () => { if (!bound) throw new Error('Stopped') })
    const ctx = context(admission)
    await admission(ctx)
    revoked = true
    await admission(ctx)
    expect(lease).toHaveBeenCalledTimes(1)
    bound = false
    await expect(admission(ctx)).rejects.toThrow('Stopped')
    bound = true
    await expect(admission(ctx)).rejects.toThrow()
  })
})

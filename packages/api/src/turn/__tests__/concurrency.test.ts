import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTurnLane } from '../concurrency.js'

describe('interactive turn concurrency', () => {
  afterEach(() => { vi.unstubAllEnvs() })

  it.each(['CHANNEL_MESSAGE_CONCURRENCY', 'CHAT_TURN_CONCURRENCY'] as const)('%s is opt-in, FIFO and cancellable', async key => {
    vi.stubEnv(key, undefined)
    const acquire = createTurnLane(key)
    const signal = new AbortController().signal
    expect(acquire(signal)).toBeUndefined()
    vi.stubEnv(key, '1')
    const release = await acquire(signal)!
    const stop = new AbortController()
    const cancelled = acquire(stop.signal)!
    const second = acquire(signal)!
    stop.abort(new Error('stopped'))
    await expect(cancelled).rejects.toThrow('stopped')
    release()
    const admitted = vi.fn()
    const third = acquire(signal)!.then(done => { admitted(); done() })
    const done = await second
    expect(admitted).not.toHaveBeenCalled()
    done()
    await third
    expect(admitted).toHaveBeenCalledOnce()
  })
})

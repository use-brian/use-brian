import { concurrencyLimit } from '@use-brian/core/concurrency.js'

/** Process-local FIFO for independent conversations. Not a replacement for
 * the per-chat locks or durable session lease. Stop must work while queued. */
export function createTurnLane(key: 'CHANNEL_MESSAGE_CONCURRENCY' | 'CHAT_TURN_CONCURRENCY') {
  let active = 0
  const waiting = new Set<() => void>()

  function release() {
    const next = waiting.values().next().value
    if (next) next() // transfer the slot directly; no gap for a new arrival
    else active--
  }

  return function acquire(signal: AbortSignal): Promise<() => void> | undefined {
    const limit = concurrencyLimit(key)
    if (limit === Infinity) return undefined
    signal.throwIfAborted()
    if (active < limit) {
      active++
      return Promise.resolve(release)
    }
    return new Promise((resolve, reject) => {
      const admit = () => {
        waiting.delete(admit)
        signal.removeEventListener('abort', cancel)
        resolve(release)
      }
      const cancel = () => {
        waiting.delete(admit)
        reject(signal.reason)
      }
      waiting.add(admit)
      signal.addEventListener('abort', cancel, { once: true })
    })
  }
}

export const acquireChannelSlot = createTurnLane('CHANNEL_MESSAGE_CONCURRENCY')
export const acquireChatSlot = createTurnLane('CHAT_TURN_CONCURRENCY')

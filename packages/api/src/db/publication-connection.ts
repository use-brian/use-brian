import { getPool } from './client.js'

// A governed publication holds one connection while authority readers use the system pool.
// Reserve at least one reader slot instead of deadlocking a small self-host pool.
let activeLocks = 0
const lockWaiters: Array<() => void> = []
export async function reservePublicationConnection(): Promise<() => void> {
  const capacity = (getPool().options.max ?? 4) - 1
  if (capacity < 1) throw new Error('Governed publication requires at least two system pool connections')
  if (activeLocks >= capacity) await new Promise<void>(resolve => lockWaiters.push(resolve))
  else activeLocks++
  return () => {
    const next = lockWaiters.shift()
    if (next) next()
    else activeLocks--
  }
}

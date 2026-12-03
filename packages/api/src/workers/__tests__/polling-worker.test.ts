import { afterEach, expect, it, vi } from 'vitest'
import { createFileIngestWorker } from '../../files/file-ingest-worker.js'
import { createPollingWorker } from '../polling-worker.js'

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it('installs one referenced interval before the eager tick and exposes the original callbacks', () => {
  vi.useFakeTimers()
  const schedule = vi.spyOn(globalThis, 'setInterval')
  const timerCounts: number[] = []
  const tick = async () => { timerCounts.push(vi.getTimerCount()) }
  const isRunning = () => false
  const worker = createPollingWorker(25, tick, isRunning)
  expect(worker.tick).toBe(tick)
  expect(worker.isRunning).toBe(isRunning)
  worker.start()
  worker.start()
  expect(schedule.mock.results[0].value.hasRef()).toBe(true)
  vi.advanceTimersByTime(24)
  expect(timerCounts).toEqual([1])
  vi.advanceTimersByTime(1)
  worker.stop()
  worker.stop()
  vi.advanceTimersByTime(25)
  expect(timerCounts).toEqual([1, 1])
  expect(vi.getTimerCount()).toBe(0)
})

it('preserves a pending adapter tick across restart and retries on the next interval after rejection', async () => {
  vi.useFakeTimers()
  let failClaim!: (err: Error) => void
  const claim = vi.fn<() => Promise<null>>().mockResolvedValue(null)
    .mockImplementationOnce(() => new Promise((_, reject) => { failClaim = reject }))
  const worker = createFileIngestWorker({
    intervalMs: 10, claim, filesApi: { readBytes: vi.fn() }, markDone: vi.fn(), markFailed: vi.fn(),
  })
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  worker.start()
  worker.stop()
  expect(worker.isRunning()).toBe(true)
  worker.start()
  vi.advanceTimersByTime(10)
  await worker.tick()
  expect(claim).toHaveBeenCalledTimes(1)
  const error = new Error('db offline')
  failClaim(error)
  await Promise.resolve()
  expect(log).toHaveBeenCalledWith('[file-ingest-worker] tick error:', error)
  expect(worker.isRunning()).toBe(false)
  vi.advanceTimersByTime(10)
  expect(claim).toHaveBeenCalledTimes(2)
  worker.stop()
})

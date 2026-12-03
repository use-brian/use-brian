/** Owns the polling timer only. The supplied tick owns its in-flight state. */
export function createPollingWorker(intervalMs: number, tick: () => Promise<void>, isRunning: () => boolean) {
  let timer: ReturnType<typeof setInterval> | undefined
  return {
    start() {
      if (timer) return
      timer = setInterval(() => void tick(), intervalMs)
      void tick()
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = undefined
    },
    tick,
    isRunning,
  }
}

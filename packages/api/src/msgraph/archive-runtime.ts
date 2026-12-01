import type { Pool } from 'pg'
import {
  startJitteredInterval, stopJitteredInterval,
  type JitteredIntervalHandle,
} from '@use-brian/core/scheduling/jitter.js'
import type { IngestSinkStore } from '../db/ingest-sink-store.js'
import type { IngestOutboxStore } from '../db/ingest-outbox-store.js'
import { createTeamsArchiveAccountResolver } from './archive-account.js'
import { createTeamsArchiveSync } from './archive-sync.js'
import { reconcileTeamsArchiveSubscriptions } from './archive-subscriptions.js'

export function createTeamsArchiveWorker(options: {
  pool: Pool; credentialKey: Buffer; endpointUrl: string; secret: string
  sinks: IngestSinkStore; outbox: IngestOutboxStore; apiUrl: string
}) {
  const resolve = createTeamsArchiveAccountResolver(options.pool, options.credentialKey)
  const sync = createTeamsArchiveSync({
    ...options,
    async readPage(scope, page) {
      const { graph } = await resolve(scope, scope)
      return graph.readPage(scope.chatId, page)
    },
    async readOne(scope, messageId) {
      const { graph } = await resolve(scope, scope)
      return graph.readOne(scope.chatId, messageId)
    },
  })
  const callback = new URL('/webhook/msgraph/archive', options.apiUrl)
  let timers: JitteredIntervalHandle[] = []
  const active = new Set<Promise<void>>()
  function schedule(work: () => Promise<void>, interval: number) {
    timers.push(startJitteredInterval(async () => {
      if (!timers.length) return
      const running = work()
      active.add(running)
      try { await running }
      catch (err) { console.warn('[teams-archive] worker tick failed', err instanceof Error ? err.name : 'Unknown error') }
      finally { active.delete(running) }
    }, interval))
  }
  return {
    start() {
      if (timers.length) return
      schedule(async () => {
        // Bound each tick so other work can acquire a background lane.
        for (let page = 0; timers.length && page < 8; page++) {
          if (!await sync.runOnce()) break
        }
      }, 10_000)
      if (callback.protocol === 'https:') {
        schedule(() => reconcileTeamsArchiveSubscriptions({
          notificationUrl: callback.href, credentialKey: options.credentialKey,
          getAccessToken: async scope => (await resolve(scope, scope)).token,
        }), 60_000)
      }
    },
    async stop() {
      for (const timer of timers) stopJitteredInterval(timer)
      timers = []
      await Promise.allSettled(active)
    },
  }
}

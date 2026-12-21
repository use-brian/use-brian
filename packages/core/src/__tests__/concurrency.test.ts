import { afterEach, describe, expect, it, vi } from 'vitest'
import { concurrencyLimit } from '../concurrency.js'

describe('runtime concurrency limits', () => {
  afterEach(() => { vi.unstubAllEnvs() })

  it.each([undefined, '', ' ', '0', '-1', '2.5', '4x', '1e3', '2147483648'])('falls back for %s', raw => {
    vi.stubEnv('ORDINARY_WORKER_CONCURRENCY', raw)
    vi.stubEnv('CHANNEL_MESSAGE_CONCURRENCY', raw)
    expect(concurrencyLimit('ORDINARY_WORKER_CONCURRENCY')).toBe(4)
    expect(concurrencyLimit('CHANNEL_MESSAGE_CONCURRENCY')).toBe(Infinity)
  })

  it('accepts only whole positive values and keeps limits independent', () => {
    vi.stubEnv('WORKFLOW_RUN_CONCURRENCY', ' 12 ')
    vi.stubEnv('WORKFLOW_WORKSPACE_CONCURRENCY', '1')
    expect(concurrencyLimit('WORKFLOW_RUN_CONCURRENCY')).toBe(12)
    expect(concurrencyLimit('WORKFLOW_WORKSPACE_CONCURRENCY')).toBe(1)
  })
})

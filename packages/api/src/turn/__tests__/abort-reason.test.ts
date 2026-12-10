import { describe, expect, it, vi } from 'vitest'

const databaseImport = vi.hoisted(() => vi.fn())
vi.mock('../../db/client.js', () => {
  databaseImport('client')
  throw new Error('Cancellation classification must not load the database client')
})
vi.mock('../../db/sessions.js', () => {
  databaseImport('sessions')
  throw new Error('Cancellation classification must not load the session store')
})

import { TurnLeaseLostError, TurnStoppedError, turnAbortKind } from '../abort-reason.js'

describe('[COMP:api/turn-kernel] dependency-free cancellation identity', () => {
  it('classifies an active signal without loading database owners', () => {
    expect(turnAbortKind(new AbortController().signal)).toBeNull()
    expect(databaseImport).not.toHaveBeenCalled()
  })

  it.each([
    [new TurnStoppedError(), 'stop'],
    [new TurnLeaseLostError(), 'lease_lost'],
    [new Error('ordinary cancellation'), 'abort'],
    [{ code: 'turn_stopped', reason: 'stopped_by_user' }, 'abort'],
    [{ code: 'turn_lease_lost', reason: 'ownership_lost' }, 'abort'],
    ['stop', 'abort'],
  ] as const)('classifies the original abort reason without structural impersonation (%s)', (reason, kind) => {
    expect(turnAbortKind(AbortSignal.abort(reason))).toBe(kind)
    expect(databaseImport).not.toHaveBeenCalled()
  })

  it('preserves the Stop and lease-loss diagnostic contracts', () => {
    expect(new TurnStoppedError()).toMatchObject({ name: 'TurnStoppedError', code: 'turn_stopped', reason: 'stopped_by_user' })
    expect(new TurnLeaseLostError()).toMatchObject({ name: 'TurnLeaseLostError', code: 'turn_lease_lost',
      reason: 'ownership_lost', retrySafe: false })
  })
})

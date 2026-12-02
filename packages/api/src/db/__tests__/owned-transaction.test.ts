import { expect, it, vi } from 'vitest'
import type { Pool, PoolClient } from 'pg'
import { runCrmWriteTransaction } from '../crm.js'
import { readCrmIntegrationCredential } from '../crm-integration-store.js'
import { getAppPool, applyRLSGucs } from '../client.js'

vi.mock('../client.js', async importOriginal => ({
  ...await importOriginal<typeof import('../client.js')>(), getAppPool: vi.fn(), applyRLSGucs: vi.fn(),
}))

// Characterization at the store boundary: these two stores historically give
// different errors precedence when ROLLBACK itself fails.
for (const store of ['app write', 'credential read'] as const) {
  it.each(['success', 'connect', 'BEGIN', 'body', 'COMMIT', 'ROLLBACK'])(`${store}: %s`, async failure => {
    const calls: string[] = []
    const original = new Error(failure), rollback = new Error('rollback failed')
    const step = (name: string) => {
      calls.push(name)
      if (failure === 'ROLLBACK' && name === 'ROLLBACK') throw rollback
      if (name === failure || (failure === 'ROLLBACK' && name === 'body')) throw original
    }
    const grants = [{ operation: 'crm.records.read', selectors: {} }]
    const client = {
      async query(sql: string) {
        step(sql.startsWith('SELECT id FROM workspaces') ? 'lock' : sql.startsWith('SELECT') ? 'body' : sql)
        return { rows: [{ grants }] }
      },
      release() { step('release') },
    }
    const pool = { async connect() { step('connect'); return client } } as unknown as Pool
    vi.mocked(getAppPool).mockReturnValue(pool)
    vi.mocked(applyRLSGucs).mockImplementation(async (actual, actor) => {
      expect(actual).toBe(client); expect(actor).toBe('actor'); step('RLS')
    })
    const write = store === 'app write'
    const operation = write ? runCrmWriteTransaction('actor', async tx => {
      expect(tx.client).toBe(client as unknown as PoolClient)
      tx.afterCommit(() => step('effect')); step('body'); return 'saved'
    }) : readCrmIntegrationCredential(pool, 'workspace', 'credential')
    if (failure === 'success') await expect(operation).resolves.toEqual(write ? 'saved' : { workspaceId: 'workspace', credentialId: 'credential', grants })
    else await expect(operation).rejects.toBe(failure === 'ROLLBACK' && !write ? rollback : original)
    const normal = ['connect', 'BEGIN', write ? 'RLS' : 'lock', 'body', 'COMMIT']
    const until = failure === 'ROLLBACK' ? 'body' : failure
    expect(calls).toEqual(failure === 'success' ? [...normal, 'release', ...(write ? ['effect'] : [])]
      : [...normal.slice(0, normal.indexOf(until) + 1), ...(failure === 'connect' ? [] : ['ROLLBACK', 'release'])])
  })
}

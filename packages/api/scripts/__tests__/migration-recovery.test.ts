import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({ connect: vi.fn(), query: vi.fn(), end: vi.fn() }))
vi.mock('pg', () => ({ default: { Client: class extends EventEmitter {
  connect = db.connect
  query = db.query
  end = db.end
} } }))
vi.mock('node:fs/promises', async (original) => ({
  ...await original<typeof import('node:fs/promises')>(),
  readdir: vi.fn().mockResolvedValue([]),
}))

import { nativePageCompletionRecoverySql } from '../migration-recovery.js'
import { runMigrations } from '../migrate.js'

function reply(sql: string) {
  if (sql.includes('pg_backend_pid()')) return { rows: [{ pid: 123 }] }
  if (sql.includes('pg_try_advisory_lock')) return { rows: [{ acquired: true }] }
  if (sql.includes("to_regclass('public._migrations') IS NOT NULL AS present")) return { rows: [{ present: true }] }
  return { rows: [] }
}

describe('[COMP:api/migration-recovery] serialized migration recovery', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    db.connect.mockResolvedValue(undefined)
    db.end.mockResolvedValue(undefined)
    db.query.mockImplementation(async (sql: string) => reply(sql))
  })

  it('waits for the migration lock before reading or recovering the ledger', async () => {
    let held = true
    db.query.mockImplementation(async (sql: string) => {
      if (held && sql.includes('pg_try_advisory_lock')) return { rows: [{ acquired: false }] }
      return reply(sql)
    })
    const running = runMigrations({ databaseUrl: 'postgresql://fixture@localhost/fixture' })
    await vi.waitFor(() => expect(db.query.mock.calls.filter(([sql]) => String(sql).includes('pg_try_advisory_lock')).length).toBeGreaterThanOrEqual(2))
    expect(db.query.mock.calls[1][0]).toContain("pg_try_advisory_lock(pg_catalog.hashtextextended('use-brian:migrations', 0))")
    expect(db.query.mock.calls.some(([sql]) => String(sql).includes('_migrations'))).toBe(false)
    held = false
    await running
    const calls = db.query.mock.calls.map(([sql]) => String(sql))
    const recovery = calls.findIndex(sql => sql.startsWith('DO $recover_page_completion$'))
    const ledger = calls.indexOf('SELECT name FROM public._migrations ORDER BY name')
    expect(recovery).toBeGreaterThan(0)
    expect(ledger).toBeGreaterThan(recovery)
    expect(db.end).toHaveBeenCalledOnce()
  })

  it('closes the lock-owning session and never continues after failed authentication', async () => {
    db.query.mockImplementation(async (sql: string) => {
      if (sql.startsWith('DO $recover_page_completion$')) throw new Error('canonical successor changed')
      return reply(sql)
    })
    await expect(runMigrations({ databaseUrl: 'postgresql://fixture@localhost/fixture' })).rejects.toThrow('canonical successor changed')
    expect(db.end).toHaveBeenCalledOnce()
    expect(db.query.mock.calls.some(([sql]) => sql === 'SELECT name FROM public._migrations ORDER BY name')).toBe(false)
  })

  it('preserves the original database error if connection cleanup also fails', async () => {
    const original = Object.assign(new Error('canonical successor changed'), { code: '55000' })
    db.query.mockImplementation(async (sql: string) => {
      if (sql.startsWith('DO $recover_page_completion$')) throw original
      return reply(sql)
    })
    db.end.mockRejectedValueOnce(new Error('connection cleanup failed'))
    await expect(runMigrations({ databaseUrl: 'postgresql://fixture@localhost/fixture' })).rejects.toBe(original)
  })

  it('uses all five immutable successor authentication blocks without successor installation', async () => {
    const sql = await nativePageCompletionRecoverySql()
    for (const block of ['canonical', 'publication_tables', 'reader_manifest', 'native_legacy_shape', 'bridge']) {
      expect(sql).toContain(`DO $${block}$`)
      expect(sql).toContain(`END $${block}$;`)
    }
    expect(sql).not.toContain('CREATE TEMP TABLE pg_temp.native_cohort_originals')
    expect(sql).not.toContain('CREATE FUNCTION public.native_turn_capture_publication_cohorts')
  })
})

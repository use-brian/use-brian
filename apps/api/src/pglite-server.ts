/**
 * Embedded brain DB server (OSS local boot, oss-local-brain-wedge.md §12.4/§12.7).
 *
 * PGLite is one in-process WASM instance, but the boot runs the api (4000) and
 * doc-sync (8080) as separate processes that must share one brain. This single
 * process owns the file-backed PGLite instance and serves it over the Postgres
 * wire protocol via PGLiteSocketServer, so every other process connects with a
 * plain `pg.Pool` against `DATABASE_URL` — `client.ts` is UNCHANGED (no fork).
 *
 * v0 storage lock: flat-scan, no HNSW (writes ~1ms/row; reads ~10ms at single-
 * user scale). The Postgres container is the code-identical escape hatch.
 */
import { PGlite } from '@electric-sql/pglite'
import { vector } from '@electric-sql/pglite-pgvector'
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { restoreLegacyMigrations } from '@use-brian/api/scripts/restore-legacy-migrations.mjs'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { migratePglite, preparePgliteRuntimeRole } from './migrate-pglite.js'

/**
 * Canonical dotdir is `~/.usebrian/`. A pre-rebrand install that still has a
 * populated `~/.sidanclaw/brain` keeps using it so its brain is never orphaned
 * (the launcher renames the whole dir on boot — see scripts/launch.mjs; this
 * covers a standalone api run against a not-yet-migrated install).
 */
function defaultDataDir(): string {
  const canonical = join(homedir(), '.usebrian', 'brain')
  if (existsSync(canonical)) return canonical
  const legacy = join(homedir(), '.sidanclaw', 'brain')
  return existsSync(legacy) ? legacy : canonical
}

const dataDir = process.env.PGLITE_DATA_DIR || defaultDataDir()
// Default to a distinctive high port so it never collides with a local Postgres
// on 5432; the launcher sets PGLITE_PORT explicitly.
const port = parseInt(process.env.PGLITE_PORT || '54329', 10)
// Open migrations dir, resolved relative to this file (src/ and dist/ are
// siblings under use-brian/apps/api, so the path is the same either way).
const here = dirname(fileURLToPath(import.meta.url))
const migrationsDir = resolve(here, '../../../packages/api/migrations')

restoreLegacyMigrations(migrationsDir)
const db = new PGlite(dataDir, { extensions: { vector, pg_trgm } })
await db.waitReady
await preparePgliteRuntimeRole(db)
// Embedded boot migrates as the PGlite bootstrap superuser. Migration 8274 admits
// only an ordinary owner and refuses this profile inside its own transaction, so
// earlier files stay applied and 8274 onward are not. Surface that as an explicit,
// actionable refusal instead of a bare catalog exception (behavior is unchanged).
const applied = await migratePglite(db, migrationsDir).catch((error: unknown) => {
  if (error instanceof Error && error.message.includes('installation_runtime_role_unsafe')) {
    throw new Error(
      `Embedded brain at ${dataDir} cannot apply migration 8274: it requires an ordinary (non-superuser, ` +
      'non-BYPASSRLS) migration owner, and embedded PGlite boot migrates as its superuser. ' +
      'No data was changed by 8274; earlier migrations remain applied. Preserve this data directory: ' +
      'retrying this embedded boot cannot upgrade it, and it needs an ordinary-owner migration path.',
      { cause: error },
    )
  }
  throw error
})
console.log(`[pglite] migrated ${applied} new migration(s); brain at ${dataDir}`)

const server = new PGLiteSocketServer({ db, port, host: '127.0.0.1', maxConnections: 20 })
await server.start()
console.log(`[pglite] embedded brain serving on 127.0.0.1:${port}`)

let shuttingDown = false
const shutdown = async () => {
  if (shuttingDown) return
  shuttingDown = true
  await server.stop().catch(() => {})
  await db.close().catch(() => {})
  process.exit(0)
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)

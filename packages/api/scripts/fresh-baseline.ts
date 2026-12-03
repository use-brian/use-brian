import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'
import type pg from 'pg'
import type { OrderedMigration } from './migration-order.js'

const decompress = promisify(gunzip)
const through = '8368_recent_native_dialogue.sql'
const artifact = new URL('./baselines/oss-through-8368.sql.gz', import.meta.url)
const manifest = new URL('./baselines/oss-through-8368.json', import.meta.url)

export const migrationLedgerSql = `
  CREATE TABLE IF NOT EXISTS public._migrations (
    name TEXT PRIMARY KEY,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`

// The dump was built with a specific installer's default privileges. A different
// profile must execute the original GRANTs and conditional migration bodies.
const eligibleDatabase = `
  WITH installer AS (
    SELECT oid FROM pg_catalog.pg_roles
    WHERE rolname = current_user AND NOT rolsuper AND NOT rolbypassrls
      AND oid = (SELECT datdba FROM pg_catalog.pg_database WHERE datname = current_database())
  ), runtime AS (
    SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'app_user'
      AND NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolinherit OR rolreplication)
  ), defaults AS (
    SELECT d.defaclobjtype, d.defaclnamespace, a.*
    FROM pg_catalog.pg_default_acl d, LATERAL pg_catalog.aclexplode(d.defaclacl) a
    WHERE d.defaclrole = (SELECT oid FROM installer)
  )
  SELECT current_setting('server_version_num')::int / 10000 = 18
    AND current_setting('server_encoding') = 'UTF8'
    AND pg_catalog.to_regclass('public._migrations') IS NULL
    AND current_schema() = 'public'
    AND EXISTS (SELECT FROM installer) AND EXISTS (SELECT FROM runtime)
    AND pg_catalog.has_schema_privilege((SELECT oid FROM runtime), 'public', 'USAGE')
    AND NOT pg_catalog.has_schema_privilege((SELECT oid FROM runtime), 'public', 'CREATE')
    AND NOT EXISTS (SELECT FROM pg_catalog.pg_class WHERE relowner = (SELECT oid FROM runtime))
    AND NOT EXISTS (SELECT FROM pg_catalog.pg_proc WHERE proowner = (SELECT oid FROM runtime))
    AND NOT EXISTS (SELECT FROM pg_catalog.pg_auth_members
      WHERE member = (SELECT oid FROM runtime) OR roleid = (SELECT oid FROM runtime))
    AND (SELECT count(*) = 2 FROM pg_catalog.pg_extension
      WHERE extname IN ('vector','pg_trgm') AND extnamespace = 'public'::regnamespace
        AND extowner = (SELECT oid FROM installer))
    AND NOT EXISTS (SELECT FROM pg_catalog.pg_extension WHERE extname NOT IN ('plpgsql','vector','pg_trgm'))
    AND NOT EXISTS (SELECT FROM pg_catalog.pg_namespace
      WHERE nspname NOT IN ('public','information_schema','pg_catalog','pg_toast')
        AND nspname !~ '^pg_(toast_)?temp_[0-9]+$')
    AND NOT EXISTS (
      SELECT FROM pg_catalog.pg_depend d WHERE d.refclassid = 'pg_namespace'::regclass
        AND d.refobjid = 'public'::regnamespace AND d.deptype = 'n'
        AND d.classid NOT IN ('pg_extension'::regclass,'pg_default_acl'::regclass)
        AND NOT EXISTS (SELECT FROM pg_catalog.pg_depend ext
          WHERE ext.classid = d.classid AND ext.objid = d.objid AND ext.deptype = 'e')
    )
    AND NOT EXISTS (SELECT FROM pg_catalog.pg_largeobject_metadata)
    AND NOT EXISTS (SELECT FROM pg_catalog.pg_event_trigger)
    AND NOT EXISTS (SELECT FROM pg_catalog.pg_publication)
    AND (SELECT count(*) = 2 FROM pg_catalog.pg_default_acl
      WHERE defaclrole = (SELECT oid FROM installer))
    AND (SELECT count(*) = 6 AND bool_and(defaclnamespace = 'public'::regnamespace
      AND grantor = (SELECT oid FROM installer) AND grantee = (SELECT oid FROM runtime)
      AND NOT is_grantable AND (
        defaclobjtype = 'r' AND privilege_type IN ('SELECT','INSERT','UPDATE','DELETE') OR
        defaclobjtype = 'S' AND privilege_type IN ('SELECT','USAGE')
      )) FROM defaults)
    AS eligible`

/** [COMP:api/migration-order] Called once under the ordinary session migration lock. */
export async function installFreshBaseline(client: pg.Client, ordered: OrderedMigration[]): Promise<number> {
  // Avoid a catalog scan on normal restarts or upgrades.
  if ((await client.query("SELECT to_regclass('public._migrations') IS NOT NULL AS present")).rows[0]?.present !== false) return 0
  if ((await client.query(eligibleDatabase)).rows[0]?.eligible !== true) return 0

  const prefix = ordered.filter(({ file }) => file <= through)
  const expected = JSON.parse(await readFile(manifest, 'utf8')) as {
    through: string; fileCount: number; prefixSha256: string; sqlSha256: string
  }
  if (expected.through !== through) throw new Error('Invalid fresh-install baseline boundary')
  if (prefix.length !== expected.fileCount) return 0
  const hash = createHash('sha256')
  // Hash in bounded batches and preserve the runner's bytewise filename order.
  for (let index = 0; index < prefix.length; index += 32) {
    const batch = prefix.slice(index, index + 32)
    const digests = await Promise.all(batch.map(async ({ dir, file }) =>
      createHash('sha256').update(await readFile(join(dir, file))).digest()))
    batch.forEach(({ file }, i) => hash.update(file).update('\0').update(digests[i]))
  }
  if (hash.digest('hex') !== expected.prefixSha256) return 0
  const sql = await decompress(await readFile(artifact))
  if (createHash('sha256').update(sql).digest('hex') !== expected.sqlSha256) {
    throw new Error('Fresh-install baseline checksum mismatch')
  }

  await client.query('BEGIN')
  try {
    await client.query(migrationLedgerSql)
    // The ordinary owner's default table grants otherwise expose the receipts
    // until the separate runtime-role activation step.
    await client.query('REVOKE ALL ON public._migrations FROM app_user')
    // The binder can read the same historical receipts as the original
    // migrations. Other sessions only see them after the schema commits.
    await client.query('INSERT INTO public._migrations (name) SELECT unnest($1::text[])', [prefix.map(({ file }) => file)])
    await client.query(sql.toString('utf8'))
    await client.query('COMMIT')
  } catch (error) {
    // A shared PostgreSQL server can exhaust its lock table when several
    // databases install at once. The original, shorter transactions can fit.
    // Fall back only after PostgreSQL confirms the entire baseline rolled back.
    try { await client.query('ROLLBACK') } catch { throw error }
    if (error instanceof Error && 'code' in error && error.code === '53200') {
      console.log('[migration] baseline rolled back after PostgreSQL ran out of memory. Replaying historical migrations.')
      return 0
    }
    throw error
  }
  return prefix.length
}

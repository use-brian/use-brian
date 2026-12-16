import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { tsImport } from 'tsx/esm/api'
import { assertLocalFixture, createLocalFixture } from '../crm/local-fixture.mjs'
import { authenticateConversationInstallation } from '../../packages/api/scripts/conversation-store/installation-release.mjs'
import { schemaFingerprint } from '../../packages/api/scripts/conversation-store/portable-restore.mjs'
import { restoreLegacyMigrations } from '../../packages/api/scripts/restore-legacy-migrations.mjs'

const { runMigrations } = await tsImport('../../packages/api/scripts/migrate.ts', import.meta.url)
const { installFreshBaseline } = await tsImport('../../packages/api/scripts/fresh-baseline.ts', import.meta.url)
const pgBin = process.env.BRIAN_TEST_PG_BIN
const baselineEnd = '8368_recent_native_dialogue.sql'
restoreLegacyMigrations()
const files = (await readdir(new URL('../../packages/api/migrations/', import.meta.url))).filter(file => file.endsWith('.sql')).sort()

test('[COMP:api/migration-order] historical fallback requires a confirmed rollback after resource exhaustion', async () => {
  const dir = fileURLToPath(new URL('../../packages/api/migrations/', import.meta.url))
  const ordered = files.map(file => ({ dir, file }))
  for (const [code, rollbackConfirmed] of [['53200', true], ['53200', false], ['55000', true]]) {
    const original = Object.assign(new Error('fixture database failure'), { code })
    let rolledBack = false
    const client = { async query(sql) {
      if (sql.startsWith('--\n-- PostgreSQL database dump')) throw original
      if (sql.includes('AS present')) return { rows: [{ present: false }] }
      if (sql.includes('AS eligible')) return { rows: [{ eligible: true }] }
      if (sql === 'ROLLBACK') {
        rolledBack = true
        if (!rollbackConfirmed) throw Error('fixture connection closed')
      }
      return { rows: [] }
    } }
    const result = installFreshBaseline(client, ordered)
    if (code === '53200' && rollbackConfirmed) assert.equal(await result, 0)
    else await assert.rejects(result, error => error === original)
    assert.equal(rolledBack, true)
  }
})

// [COMP:api/migration-execution-sql] Exercise both lock orders on the actual
// predecessor. Roll back the probe so the runner still installs the file once.
async function checkProjectLocks({ adminUrl, dir, file, env }) {
  const { toMigrationExecutionSql } = await tsImport('../../packages/api/src/migrations/execution-sql.ts', import.meta.url)
  const { atomicMigrationSql } = await tsImport('../../packages/api/src/migrations/transaction-sql.ts', import.meta.url)
  const body = atomicMigrationSql(toMigrationExecutionSql(await readFile(join(dir, file), 'utf8'), file), file)
  const observerUrl = new URL(adminUrl)
  observerUrl.username = (await assertLocalFixture(env)).bootstrapRole
  const owner = new pg.Client({ connectionString: adminUrl })
  const reader = new pg.Client({ connectionString: adminUrl })
  const observer = new pg.Client({ connectionString: observerUrl.href })
  try {
    await Promise.all([owner.connect(), reader.connect(), observer.connect()])
    const { rows: [{ pid }] } = await owner.query('SELECT pg_backend_pid() AS pid')
    for (const [first, second] of [['workspace_members', 'project_shared_scopes'], ['project_shared_scopes', 'workspace_members']]) {
      await reader.query(`BEGIN; SET LOCAL statement_timeout='4s'; SELECT 1 FROM public.${first} LIMIT 1`)
      await owner.query('BEGIN')
      const applying = owner.query(body).then(() => null, error => error)
      try {
        const deadline = Date.now() + 5000
        while (!(await observer.query(`SELECT 1 FROM pg_stat_activity WHERE pid=$1
          AND (wait_event='PgSleep' OR wait_event_type='Lock')`, [pid])).rowCount) {
          assert.ok(Date.now() < deadline, 'migration did not encounter the reader')
          await delay(10)
        }
        await reader.query(`SELECT 1 FROM public.${second} LIMIT 1`)
        await reader.query('COMMIT')
        assert.ifError(await applying)
        assert.equal((await owner.query(`SELECT 1 FROM pg_policy WHERE polrelid='public.workspace_members'::regclass
          AND polname='native_department_project_content_floor' AND NOT polpermissive`)).rowCount, 1)
      } finally {
        await reader.query('ROLLBACK')
        await applying
        await owner.query('ROLLBACK')
      }
    }
  } finally { await Promise.allSettled([owner.end(), reader.end(), observer.end()]) }
}

// Replays the released chain once as an oracle and once through the normal CLI.
// The fixture allocates a new PG18 cluster and an ordinary migration owner each time.
test('[COMP:api/migration-order] fresh OSS baseline and full replay converge at the shipped release', { skip: !pgBin }, async () => {
  const forwardDir = await mkdtemp(join(tmpdir(), 'brian-forward-migration-'))
  const file = '9999_test_baseline_successor.sql'
  await writeFile(join(forwardDir, file), 'BEGIN;\nCREATE TABLE public.baseline_test_successor (id integer PRIMARY KEY);\nCOMMIT;\n')
  let expected
  let replaySigner
  try {
    for (const replay of [true, false]) {
      const fixture = await createLocalFixture({ pgBin, ...(replay ? {
        beforeApplyFile: [files[1], '8397_native_department_projects.sql'],
        beforeApply: step => step.file === files[1] ? undefined : checkProjectLocks(step),
      } : {}) })
      const owner = new pg.Client({ connectionString: fixture.adminUrl })
      const app = new pg.Client({ connectionString: fixture.appUrl })
      try {
        await owner.connect()
        await app.connect()
        if (!replay) {
          const log = await readFile(join(fixture.directory, 'migrations.log'), 'utf8')
          assert.ok(log.includes('[migration] baseline through=' + baselineEnd))
          console.log(log.match(/\[migration\] complete elapsed_ms=\d+[^\n]*/)?.[0])
        }
        const ledger = await owner.query('SELECT name FROM public._migrations ORDER BY name COLLATE "C"')
        assert.deepEqual(ledger.rows.map(row => row.name), files)
        const auth = await authenticateConversationInstallation(owner)
        assert.equal(auth.witnessCurrent, true)
        const signer = await owner.query(`SELECT id, encode(sha256(pad_inner || pad_outer),'hex') AS digest
          FROM public.crm_summary_receipt_keys WHERE issue_enabled`)
        assert.equal(signer.rowCount, 1)
        if (replay) replaySigner = signer.rows[0]
        else assert.ok(replaySigner.id !== signer.rows[0].id && replaySigner.digest !== signer.rows[0].digest,
          'Each installation must generate its own signing key')
        const display = await owner.query(`SELECT d.signature,
          d.fingerprint = encode(sha256(convert_to(to_jsonb(p)::text,'UTF8')),'hex') AS current
          FROM public.private_session_display_contract d JOIN pg_proc p ON p.oid=to_regprocedure(d.signature)
          ORDER BY d.signature COLLATE "C"`)
        assert.equal(display.rowCount, 24)
        assert.deepEqual(display.rows.filter(row => !row.current).map(row => row.signature), [
          'public.private_session_display_parent(uuid,uuid,uuid,integer)',
          'public.read_admitted_native_scope_snapshot(uuid,text,uuid)',
          'public.read_private_session_display(uuid,uuid,uuid,integer,integer,integer)',
        ])
        const schema = await schemaFingerprint(owner)
        const acl = await owner.query(`
          SELECT key, grants FROM (
            SELECT c.relname AS key, c.relacl::text AS grants FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace
            UNION ALL SELECT p.oid::regprocedure::text, p.proacl::text FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
          ) objects ORDER BY key COLLATE "C", grants COLLATE "C"`)
        const seed = await owner.query(`SELECT row_to_json(e)::jsonb - 'created_at' AS item FROM public.entity_link_types e ORDER BY item`)
        const actual = { schema: schema.partDigests, columns: schema.tables, acl: acl.rows, seeds: seed.rows, source: auth.sourceDefinitionDigest }
        if (replay) expected = actual
        else for (const key of Object.keys(expected)) assert.deepEqual(actual[key], expected[key], key)
        await assert.rejects(app.query('SELECT * FROM public._migrations LIMIT 1'), { code: '42501' })
        const id = randomUUID()
        await app.query('BEGIN')
        await app.query("SELECT set_config('app.current_user_id',$1,true)", [id])
        await app.query('INSERT INTO public.users(id,auth_provider_id) VALUES($1::uuid,$1::text)', [id])
        assert.equal((await app.query('SELECT id FROM public.users WHERE id=$1',[id])).rows[0].id, id)
        await app.query('COMMIT')
        // pg_dump can create cascading foreign keys in a different order from replay.
        const workspaceId = randomUUID()
        await owner.query("INSERT INTO workspaces(id,name,owner_user_id) VALUES($1,'Cascade fixture',$2)", [workspaceId, id])
        await owner.query("INSERT INTO workspace_members(workspace_id,user_id,role) VALUES($1,$2,'owner')", [workspaceId, id])
        await owner.query(`INSERT INTO workspace_groups(id,workspace_id,name,created_by,kind,key,compartment_key)
          VALUES ($1,$2,'Research',$3,'team','research','team:' || $1::uuid::text)`, [randomUUID(), workspaceId, id])
        await assert.rejects(owner.query('DELETE FROM department_edges WHERE workspace_id=$1 AND user_id=$2', [workspaceId, id]),
          /department_owner_edge_required/)
        assert.equal((await owner.query('DELETE FROM workspaces WHERE id=$1', [workspaceId])).rowCount, 1)
        assert.equal((await owner.query('SELECT id FROM department_edges WHERE workspace_id=$1', [workspaceId])).rowCount, 0)
        assert.equal((await runMigrations({ databaseUrl: fixture.adminUrl })).appliedCount, 0)
        if (!replay) {
          // The release still rejects changes to its existing and new routines.
          for (const [signature, expected] of [
            ['public.crm_summary_provision_receipt_key()', /crm_installation_catalog_changed/],
            ['public.application_native_crm_query_kernel_current()', /native_crm_query_kernel_catalog_changed/],
            ['public.read_external_native_company_records(uuid,text,uuid[],text[])', /installation_additional_catalog_changed/],
          ]) {
            const { rows: [{ procost }] } = await owner.query('SELECT procost FROM pg_proc WHERE oid=$1::regprocedure', [signature])
            await owner.query(`ALTER FUNCTION ${signature} COST 12345`)
            try {
              await assert.rejects(authenticateConversationInstallation(owner), expected)
            } finally {
              await owner.query(`ALTER FUNCTION ${signature} COST ${Number(procost)}`)
            }
          }
        }
        assert.equal((await runMigrations({ databaseUrl: fixture.adminUrl, migrationDirs: [forwardDir] })).appliedCount, 1)
        assert.equal((await owner.query('SELECT id FROM public.users WHERE id=$1',[id])).rows[0].id, id)
      } finally {
        await Promise.allSettled([app.end(), owner.end()])
        await fixture.dispose()
      }
    }
  } finally { await rm(forwardDir, { recursive: true, force: true }) }
})

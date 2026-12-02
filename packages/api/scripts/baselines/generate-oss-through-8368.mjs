// Generate only from a newly replayed OSS database. Never accepts a database URL.
// Usage: node packages/api/scripts/baselines/generate-oss-through-8368.mjs <PG18-bin-dir> [--check]
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { gzipSync, gunzipSync } from 'node:zlib'
import pg from 'pg'
import { createLocalFixture, runCommand } from '../../../../scripts/crm/local-fixture.mjs'

const through = '8368_recent_native_dialogue.sql'
const directory = new URL('../../migrations/', import.meta.url)
const output = new URL('./', import.meta.url)
const sha = (bytes) => createHash('sha256').update(bytes).digest()
const quote = (value) => '"' + value.replaceAll('"', '""') + '"'

// pg_dump omits retired attribute slots. Later migrations and composite types
// can inspect attribute numbers. Recreate the holes with their physical layout.
const storageTypes = new Map([
  ['-1,i,false,x', 'text'], ['8,d,true,p', 'bigint'], ['4,i,true,p', 'integer'],
  ['1,c,true,p', 'boolean'], ['16,c,false,p', 'uuid'],
])
function restoreDroppedColumns(sql, rows) {
  for (const table of new Set(rows.filter(row => row.attisdropped).map(row => row.relname))) {
    const attributes = rows.filter(row => row.relname === table)
    const relation = '"public".' + quote(table)
    const start = sql.indexOf('CREATE TABLE ' + relation + ' (\n')
    const end = sql.indexOf('\n);', start)
    assert.ok(start >= 0 && end > start, 'Missing table ' + table)
    const lines = sql.slice(start, end).split('\n')
    const commands = []
    for (const attr of attributes.filter(row => row.attisdropped)) {
      const next = attributes.find(row => !row.attisdropped && row.attnum > attr.attnum)
      const type = storageTypes.get([attr.attlen, attr.attalign, attr.attbyval, attr.attstorage].join(','))
      assert.ok(type, 'Unsupported dropped column layout in ' + table)
      const name = quote('baseline_retired_slot_' + attr.attnum)
      let index = next ? lines.findIndex(line => line.startsWith('    ' + quote(next.attname) + ' ')) : lines.findIndex(line => line.startsWith('    CONSTRAINT '))
      if (!next && index < 0) {
        index = lines.length
        lines[index - 1] += ','
        lines.push('    ' + name + ' ' + type)
        commands.push('ALTER TABLE ' + relation + ' DROP COLUMN ' + name + ';')
        continue
      }
      assert.ok(index > 0, 'Unrecognized pg_dump column layout in ' + table)
      lines.splice(index, 0, '    ' + name + ' ' + type + ',')
      commands.push('ALTER TABLE ' + relation + ' DROP COLUMN ' + name + ';')
    }
    sql = sql.slice(0, start) + lines.join('\n') + '\n);\n' + commands.join('\n') + sql.slice(end + 3)
  }
  return sql
}

// PostgreSQL records the former value for columns originally added with a
// fast constant default. Recreate those ALTERs on the empty relation so both
// storage metadata and subsequent default changes match the released schema.
function preserveMissingDefaults(sql, attributes) {
  for (const table of new Set(attributes.filter(row => row.atthasmissing).map(row => row.relname))) {
    const relation = '"public".' + quote(table)
    const opening = 'CREATE TABLE ' + relation + ' (\n'
    const start = sql.indexOf(opening)
    const end = sql.indexOf('\n)', start)
    const statementEnd = sql.indexOf(';', end) + 1
    const options = sql.slice(end, statementEnd)
    assert.match(options, /^\n\)(?:\nWITH \([^;]+\))?;$/)
    assert.ok(start >= 0 && end > start, 'Missing table definition for ' + table)
    const entries = sql.slice(start + opening.length, end).split(/,\n(?=    (?:"|CONSTRAINT ))/)
    const tableAttrs = attributes.filter(a => a.relname === table)
    const before = [], after = [], constraints = []
    let incremental = false
    for (const entry of entries) {
      const definition = entry.trim()
      if (definition.startsWith('CONSTRAINT ')) {
        constraints.push('ALTER TABLE ' + relation + ' ADD ' + definition + ';')
        continue
      }
      const name = definition.match(/^"([a-z0-9_]+)" /)?.[1]
      const attr = tableAttrs.find(a => (a.attisdropped ? 'baseline_retired_slot_' + a.attnum : a.attname) === name)
      assert.ok(attr, 'Unexpected column in ' + table + ': ' + name)
      incremental ||= attr.atthasmissing
      if (!incremental) { before.push(entry); continue }
      const at = definition.indexOf(' DEFAULT ')
      const base = at < 0 ? definition.replace(/ (?:CONSTRAINT "[^"]+" )?NOT NULL$/, '') : definition.slice(0, at)
      const suffix = definition.match(/ (?:CONSTRAINT "[^"]+" )?NOT NULL$/)?.[0] ?? ''
      const original = at < 0 ? null : definition.slice(at + 9, definition.length - suffix.length)
      let missing = attr.missing
      if (table === 'workspace_groups' && name === 'updated_at') missing = 'CURRENT_TIMESTAMP'
      assert.ok(!attr.atthasmissing || missing !== null, 'Missing historical value for ' + name)
      after.push('ALTER TABLE ' + relation + ' ADD COLUMN ' + base + (attr.atthasmissing ? ' DEFAULT ' + missing : '') + suffix + ';')
      if (original !== null || attr.atthasmissing) {
        after.push('ALTER TABLE ' + relation + ' ALTER COLUMN ' + quote(name) + (original === null ? ' DROP DEFAULT;' : ' SET DEFAULT ' + original + ';'))
      }
    }
    assert.ok(before.length && after.length, 'Unexpected column layout in ' + table)
    sql = sql.slice(0, start) + opening + before.join(',\n') + options + '\n'
      + [...after, ...constraints].join('\n') + sql.slice(statementEnd)
  }
  return sql
}

// pg_dump expands BETWEEN to comparisons. Re-parsing its output in a larger
// AND expression flattens the parse tree and changes pg_get_constraintdef,
// which Brian authenticates. Use the original compound predicate for these
// constraints from migrations 553, 554 and 744.
function preserveConstraintTrees(sql) {
  for (const [constraint, fn, column, upper] of [
    ['workspace_link_alias_shape', 'length', 'alias', 32],
    ['page_link_alias_shape', 'length', 'alias', 64],
    ['campaign_sites_cookie_domain_check', 'length', 'cookie_domain', 253],
    ['campaign_links_destination_url_check', 'length', 'destination_url', 2048],
    ['campaign_events_page_path_check', 'length', 'page_path', 500],
    ['crm_reference_definitions_target_kinds_check', 'cardinality', 'target_kinds', 4],
    ['application_deployed_module_capabilities_commands_check', 'cardinality', 'commands', 128],
    ['application_native_configuration_opera_required_role_keys_check', 'cardinality', 'required_role_keys', 64],
    ['connector_actor_signing_keys_issuer_check', 'length', 'issuer', 2048],
  ]) {
    const start = sql.indexOf('CONSTRAINT ' + quote(constraint) + ' CHECK (')
    const end = sql.indexOf('\n', start)
    const expression = quote(fn) + '(' + quote(column) + ')'
    const expanded = '((' + expression + ' >= 1) AND (' + expression + ' <= ' + upper + '))'
    const definition = sql.slice(start, end)
    assert.ok(start >= 0 && definition.includes(expanded), 'Unexpected constraint ' + constraint)
    sql = sql.slice(0, start) + definition.replace(expanded, '(' + expression + ' BETWEEN 1 AND ' + upper + ')') + sql.slice(end)
  }
  return sql
}

// CREATE TABLE AS in the original chain recorded zero declared array dimensions.
// PostgreSQL's internal array type name recreates the same type and attndims.
function preserveShadowArrayTypes(sql) {
  const start = sql.indexOf('CREATE TABLE "public"."memories_shadow" (')
  const end = sql.indexOf('\n);', start)
  let definition = sql.slice(start, end)
  for (const [column, type] of [['tags','text'],['query_hashes','text'],['recall_days','text'],['compartments','text'],['project_ids','uuid']]) {
    const original = '    ' + quote(column) + ' ' + quote(type) + '[]'
    assert.ok(start >= 0 && definition.includes(original), 'Unexpected shadow array ' + column)
    definition = definition.replace(original, '    ' + quote(column) + ' "pg_catalog".' + quote('_' + type))
  }
  return sql.slice(0, start) + definition + sql.slice(end)
}

// Recovered executable contracts include installation-specific OIDs and hashes.
function replaceLocalRoutineBodies(sql, routines, baselineRoutineStub) {
  const counts = new Map()
  for (const { proname, prosrc } of routines) {
    const key = proname + '\0' + prosrc
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const definition = /^CREATE FUNCTION "public"\."(\w+)"[^\n]+\n(?:    [^\n]*\n)*?    AS (\$\w*\$)([\s\S]*?)\2;/gm
  let replaced = 0
  const result = sql.replace(definition, (match, name, tag, body) => {
    const key = name + '\0' + body
    if (!counts.has(key)) return match
    assert.ok(counts.get(key) > 0, 'Ambiguous function template for ' + name)
    counts.set(key, counts.get(key) - 1)
    replaced++
    return match.slice(0, -body.length - tag.length - 1) + baselineRoutineStub + tag + ';'
  })
  assert.equal(replaced, routines.length, 'Unrecognized pg_dump routine definition')
  return result
}

function normalizeSeedRows(sql) {
  const edges = new Set(['connected_to', 'contains', 'uses_skill', 'references_resource'])
  let epochCount = 0
  sql = sql.replace(/^INSERT INTO "public"\."entity_link_types" VALUES \('([a-z_]+)', .*\);$/gm, (line, edge) => {
    if (!edges.delete(edge)) return line
    const result = line.replace(/, '[0-9-]+ [0-9:.+-]+'\);$/, ', DEFAULT);')
    assert.notEqual(result, line, 'Missing installation time for ' + edge)
    return result
  }).replace(/^INSERT INTO "public"\."ledger_epoch" VALUES \(1, '[0-9-]+ [0-9:.+-]+'\);$/gm, () => {
    epochCount++
    return 'INSERT INTO "public"."ledger_epoch" VALUES (1, DEFAULT);'
  })
  assert.equal(edges.size, 0)
  assert.equal(epochCount, 1)
  // SQL table rows have no physical ordering contract.
  return sql.replace(/(?:^INSERT INTO "public"\."crm_erasure_journal_targets" VALUES [^\n]+;\n)+/gm,
    group => group.trimEnd().split('\n').sort().join('\n') + '\n')
}

async function generateFromBlankFixture({ env, adminUrl }, pgBin, check = false) {
  const files = (await readdir(directory)).filter(name => name.endsWith('.sql') && name <= through).sort()
  assert.equal(files.at(-1), through)
  const hash = createHash('sha256')
  for (const file of files) hash.update(file).update('\0').update(sha(await readFile(new URL(file, directory))))

  const client = new pg.Client({ connectionString: adminUrl })
  await client.connect()
  try {
    assert.deepEqual((await client.query('SELECT name FROM public._migrations ORDER BY name COLLATE "C"')).rows.map(row => row.name), files)
    const attributes = await client.query(`
      SELECT c.relname,a.attname,a.attnum,a.attisdropped,a.attlen,a.attalign,a.attbyval,a.attstorage,
        a.atthasmissing,quote_literal((a.attmissingval::text::text[])[1]) AS missing
      FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid
      WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('r','p') AND a.attnum>0
        AND EXISTS (SELECT FROM pg_attribute old WHERE old.attrelid=c.oid AND (old.attisdropped OR old.atthasmissing))
      ORDER BY c.relname COLLATE "C",a.attnum`)
    // Canonical deploy defaults grant app_user DML on new tables. pg_dump
    // emits grants relative to built-in defaults and omits historical revokes.
    const tableReductions = await client.query(`
      SELECT c.relname, array_agg(privilege ORDER BY privilege COLLATE "C") AS remove
      FROM pg_class c CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) privilege
      WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('r','p','v','m')
        AND c.relname<>'_migrations' AND NOT has_table_privilege('app_user',c.oid,privilege)
      GROUP BY c.relname ORDER BY c.relname COLLATE "C"`)
    const sequenceReductions = await client.query(`
      SELECT c.relname,array_agg(privilege ORDER BY privilege COLLATE "C") AS remove
      FROM pg_class c CROSS JOIN unnest(ARRAY['SELECT','USAGE']) privilege
      WHERE c.relnamespace='public'::regnamespace AND c.relkind='S'
        AND NOT has_sequence_privilege('app_user', c.oid, privilege)
      GROUP BY c.relname ORDER BY c.relname COLLATE "C"`)
    // A chunk boundary in streamed stdout can bisect a UTF-8 codepoint.
    // Read the completed file as bytes and decode exactly once.
    const scratch = await mkdtemp(join(tmpdir(), 'brian-baseline-dump-'))
    let dumped
    try {
      const file = join(scratch, 'schema.sql')
      await runCommand(join(pgBin, 'pg_dump'), [
        '--no-owner', '--inserts', '--quote-all-identifiers', '--exclude-table=public._migrations',
        '--exclude-table-data=public.native_turn_contract_helpers',
        '--exclude-table-data=public.native_turn_contract_witness',
        '--exclude-table-data=public.crm_summary_receipt_keys',
        '--exclude-table-data=public.native_retained_contract_helpers',
        '--exclude-table-data=public.private_session_display_contract',
        '--restrict-key=Brian', '--file=' + file,
      ], {env: {...env, PGUSER: 'assurance_bootstrap', PGTZ: 'UTC', PGOPTIONS: '-c timezone=UTC'}})
      dumped = new TextDecoder('utf-8', { fatal: true }).decode(await readFile(file))
    } finally { await rm(scratch, { recursive: true, force: true }) }
    assert.ok(dumped.startsWith('--\n-- PostgreSQL database dump\n'), 'Incomplete pg_dump output')
    assert.ok(dumped.endsWith('\\unrestrict Brian\n\n'), 'Incomplete pg_dump output')
    const defaults = dumped.match(/^ALTER DEFAULT PRIVILEGES [^\n]+;$/gm) ?? []
    const owner = (await client.query('SELECT current_user AS owner')).rows[0].owner
    const expectedDefaults = []
    for (const role of ['assurance_bootstrap', owner]) {
      for (const grant of ['SELECT,USAGE ON SEQUENCES', 'SELECT,INSERT,DELETE,UPDATE ON TABLES']) {
        expectedDefaults.push('ALTER DEFAULT PRIVILEGES FOR ROLE ' + quote(role) + ' IN SCHEMA "public" GRANT ' + grant + ' TO "app_user";')
      }
    }
    assert.deepEqual(defaults.sort(), expectedDefaults.sort())
    const allowedSeedTables = new Set(['application_policy_contract_epoch', 'conversation_envelope_backfill_checkpoint', 'crm_erasure_journal_targets', 'entity_link_types', 'ledger_epoch', 'users'])
    for (const match of dumped.matchAll(/^INSERT INTO "public"\."([^"]+)" VALUES /gm)) {
      assert.ok(allowedSeedTables.has(match[1]), 'Unexpected rows in OSS baseline: ' + match[1])
    }
    let sql = dumped
      .replace(/^\\(?:un)?restrict Brian\n/gm, '')
      .replace(/^-- Dumped (?:from database|by pg_dump) version [^\n]+\n/gm, '')
      .replace(/^ALTER DEFAULT PRIVILEGES [^\n]+;\n/gm, '')
      // The initial migrations do not own the pre-existing public schema.
      .replace(/^COMMENT ON SCHEMA "public" IS 'standard public schema';\n/gm, '')
      .replace(/^GRANT USAGE ON SCHEMA "public" TO "app_user";\n/gm, '')
      .replace("SELECT pg_catalog.set_config('search_path', '', false);", "SET LOCAL search_path = '';")
    // Six connector setup policies at the release cutoff belong to the local
    // installation owner. pg_dump prints its fixture-specific role name.
    const ownerPolicies = new Set(['connector_rotation_attempts_system', 'connector_setup_auth_material_system',
      'connector_setup_credentials_system', 'connector_setup_identity_system', 'connector_setup_rotation_system', 'connector_setup_system'])
    sql = sql.replace(/^CREATE POLICY "([^"]+)" ON "public"\."[^"]+" TO ([^ ]+) USING \(true\) WITH CHECK \(true\);$/gm, (line, policy, role) => {
      if (!ownerPolicies.delete(policy)) return line
      assert.equal(role, quote(owner))
      return line.replace(' TO ' + role + ' ', ' TO CURRENT_USER ')
    })
    assert.equal(ownerPolicies.size, 0, 'Missing historical installation-owner policy')
    sql = restoreDroppedColumns(sql, attributes.rows)
    sql = preserveMissingDefaults(sql, attributes.rows)
    sql = preserveConstraintTrees(sql)
    sql = preserveShadowArrayTypes(sql)
    sql = normalizeSeedRows(sql)
    const { buildOss8368Bindings, baselineRoutineStub } = await import('./bind-oss-through-8368.mjs')
    const { sql: bindings, signatures } = await buildOss8368Bindings()
    const functions = await client.query(`
      SELECT p.proname, p.prosrc FROM unnest($1::text[]) sig
      JOIN pg_proc p ON p.oid=to_regprocedure('public.' || sig)`, [signatures])
    assert.equal(functions.rowCount, signatures.length)
    sql = replaceLocalRoutineBodies(sql, functions.rows, baselineRoutineStub)
    assert.ok(!/^\\|assurance_bootstrap/m.test(sql) && !sql.includes(quote(owner)), 'Fixture-specific SQL remains in the generated baseline')
    // Revoking table privileges also drops column ACLs. pg_dump installs
    // explicit column grants later, so release installer defaults first.
    const acl = sql.search(/^-- Name: .*; Type: ACL; Schema: /m)
    assert.ok(acl > 0)
    const revokes = []
    for (const [kind, entries] of [['TABLE', tableReductions.rows], ['SEQUENCE', sequenceReductions.rows]]) {
      for (const row of entries) revokes.push('REVOKE ' + row.remove.join(',') + ' ON ' + kind + ' "public".' + quote(row.relname) + ' FROM "app_user";')
    }
    sql = sql.slice(0, acl) + revokes.join('\n') + '\n' + sql.slice(acl)
    // pg_dump omits privileges that equal PostgreSQL's built-in default.
    // The historical function has a materialized ACL which later catalog
    // authentication distinguishes from a NULL default. Regranting owner
    // EXECUTE preserves the exact entries and their historical order.
    assert.equal((await client.query(`
      SELECT p.proacl = acldefault('f', p.proowner) AS explicit
      FROM pg_proc p WHERE p.oid='public.validate_scope_resource_reference()'::regprocedure`)).rows[0]?.explicit, true)
    sql += 'GRANT EXECUTE ON FUNCTION public.validate_scope_resource_reference() TO CURRENT_USER;\n'
    // Migration 8322 creates one private signing key for each deployment.
    // Provision a fresh random key with the same owner-only routine it uses.
    const keyCount = await client.query('SELECT count(*)::int AS total, count(*) FILTER (WHERE issue_enabled)::int AS active FROM public.crm_summary_receipt_keys')
    assert.deepEqual(keyCount.rows, [{ total: 1, active: 1 }])
    sql += 'SELECT public.crm_summary_provision_receipt_key();\n'
    const bytes = Buffer.from(sql + '\n' + bindings + '\n')
    const manifest = { through, fileCount: files.length, prefixSha256: hash.digest('hex'), sqlSha256: sha(bytes).toString('hex') }
    const archive = new URL('oss-through-8368.sql.gz', output)
    const metadata = new URL('oss-through-8368.json', output)
    if (check) {
      assert.deepEqual(manifest, JSON.parse(await readFile(metadata, 'utf8')), 'Baseline changed during regeneration')
      assert.ok(gunzipSync(await readFile(archive)).equals(bytes), 'Checked-in baseline differs from its source')
    } else {
      await writeFile(archive, gzipSync(bytes, {level: 9}))
      await writeFile(metadata, JSON.stringify(manifest, null, 2) + '\n')
    }
  } finally { await client.end() }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  assert.ok(process.argv.length === 3 || (process.argv.length === 4 && process.argv[3] === '--check'), 'Pass the PostgreSQL 18 bin directory and optionally --check')
  const pgBin = resolve(process.argv[2])
  const files = (await readdir(directory)).filter(file => file.endsWith('.sql')).sort()
  const after = files.find(file => file > through)
  // beforeApply forces a historical replay even when this baseline is installed.
  // When later migrations exist, capture immediately before the first of them.
  const check = process.argv[3] === '--check'
  const fixture = await createLocalFixture({
    pgBin, beforeApplyFile: after ?? through,
    beforeApply: async fixture => {
      if (after) await generateFromBlankFixture(fixture, pgBin, check)
    },
  })
  try {
    if (!after) await generateFromBlankFixture(fixture, pgBin, check)
  } finally { await fixture.dispose() }
}

// [COMP:api/portable-restore] Authenticate the installed workspace-file Page guard.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { authenticateCrmSuccessor } from './crm-release-catalog.mjs'
import { assertAuthenticationReadOnly } from './installation-authentication-8315.mjs'
import { currentInstallationAuthenticationSource as predecessor, personalPageClassification } from './installation-authentication-8362.mjs'

export const migration = '8363_workspace_file_page_ancestry.sql'
const migrationSha = 'ed9ffef8abaea4b7054519450f501d8813b76d4e0ca0815649e1ab00c396d733'
const guardMigration = '729_page_derived_file_visibility.sql'
const guardMigrationSha = '96ae11e48653999aa59be87594a3a3cf2271b7213ae5829ee0a8967a5eb542ec'
const sha = source => createHash('sha256').update(source).digest('hex')
const literal = source => "'" + source.replaceAll("'", "''") + "'"
const catalogIds = "ARRAY['oid','pronamespace','proowner','prolang','proacl']"
export const guardMetadata = {
  probin: null, procost: 100, prokind: 'f', proname: 'derived_page_scope_visible', prorows: 0, pronargs: 4,
  proconfig: ['search_path=pg_catalog, public'], proretset: false, prosecdef: true, prorettype: '16',
  prosqlbody: null, prosupport: '-', proargmodes: null, proargnames: ['w', 'k', 'i', 'v'],
  proargtypes: ['2950', '25', '2950', '25'], proisstrict: false, proparallel: 'u', protrftypes: null,
  provariadic: '0', provolatile: 'v', proleakproof: false, proallargtypes: null, proargdefaults: null, pronargdefaults: 0,
}

export function workspaceFilePageAncestryClassification(classification) {
  const previous = personalPageClassification(classification)
  return { ...previous, ledgerCount: previous.ledgerCount + 1 }
}

export function ancestryVerifier(original, numbered) {
  const guard = /AS \$\$([\s\S]*?)\$\$;/.exec(original)?.[1]
  const shortcut = /\$shortcut\$([\s\S]*?)\$shortcut\$/.exec(numbered)?.[1]
  const anchor = /marker constant text:='([^']+)'/.exec(numbered)?.[1]
  const pageBodySha = /sha256\(convert_to\(page_walk\.prosrc,'UTF8'\)\),'hex'\) IS DISTINCT FROM '([a-f0-9]{64})'/.exec(numbered)?.[1]
  if (!guard || !shortcut || !anchor || !pageBodySha || guard.split(anchor).length !== 2 || shortcut.split('%L').length !== 3)
    throw Error('workspace_file_page_ancestry_renderer_changed')
  const expected = guard.replace(anchor, () => shortcut + anchor)
  // Only the two dependency fingerprints vary by installation. The preceding
  // verifier independently authenticates the lineage compiler and its pins.
  return `DO $workspace_file_page_ancestry$
DECLARE
  guard pg_catalog.pg_proc;
  page_walk pg_catalog.pg_proc;
  lineage pg_catalog.pg_proc;
  trusted_language oid:=(SELECT oid FROM pg_catalog.pg_language WHERE lanname='plpgsql');
BEGIN
  SELECT * INTO guard FROM pg_catalog.pg_proc WHERE oid=pg_catalog.to_regprocedure('public.derived_page_scope_visible(uuid,text,uuid,text)');
  SELECT * INTO page_walk FROM pg_catalog.pg_proc WHERE oid=pg_catalog.to_regprocedure('public.read_resource_page_dependencies(uuid,text,uuid,text)');
  SELECT * INTO lineage FROM pg_catalog.pg_proc WHERE oid=pg_catalog.to_regprocedure('public.application_scope_lineage(uuid,text[],uuid[],text[])');
  IF guard.proowner IS DISTINCT FROM current_user::regrole OR guard.prolang IS DISTINCT FROM trusted_language
    OR coalesce(guard.proacl,pg_catalog.acldefault('f',guard.proowner)) IS DISTINCT FROM pg_catalog.acldefault('f',guard.proowner)
    OR (pg_catalog.to_jsonb(guard)-(${catalogIds}||ARRAY['prosrc'])) IS DISTINCT FROM ${literal(JSON.stringify(guardMetadata))}::jsonb
    OR page_walk.proowner IS DISTINCT FROM guard.proowner OR page_walk.prolang IS DISTINCT FROM trusted_language
    OR page_walk.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, public, pg_temp'] OR page_walk.prosecdef IS NOT TRUE
    OR pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(page_walk.prosrc,'UTF8')),'hex') IS DISTINCT FROM ${literal(pageBodySha)}
    OR guard.prosrc IS DISTINCT FROM pg_catalog.format(${literal(expected)},
      pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to((pg_catalog.to_jsonb(page_walk)-${catalogIds})::text,'UTF8')),'hex'),
      pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to((pg_catalog.to_jsonb(lineage)-${catalogIds})::text,'UTF8')),'hex'))
  THEN RAISE EXCEPTION 'workspace_file_page_ancestry_guard_changed'; END IF;
END $workspace_file_page_ancestry$;
`
}

export async function currentInstallationAuthenticationSource({ sourceRoot = fileURLToPath(new URL('../../', import.meta.url)) } = {}) {
  const [previous, original, numbered] = await Promise.all([
    predecessor({ sourceRoot }),
    readFile(resolve(sourceRoot, 'migrations', guardMigration), 'utf8'),
    readFile(resolve(sourceRoot, 'migrations', migration), 'utf8'),
  ])
  if (sha(original) !== guardMigrationSha || sha(numbered) !== migrationSha)
    throw Error('workspace_file_page_ancestry_migration_changed')
  const proof = ancestryVerifier(original, numbered)
  assertAuthenticationReadOnly(proof)
  return {
    ...previous, sql: proof + previous.sql, migrationSha,
    portableSuccessor: { ...previous.portableSuccessor, migrations: [...previous.portableSuccessor.migrations, migration] },
    sourceDigest: sha(JSON.stringify({ predecessor: previous.sourceDigest, migrationSha, guardMigrationSha, verifier: sha(proof) })),
  }
}

export async function authenticateConversationInstallation(owner, options) {
  return authenticateCrmSuccessor(owner, await currentInstallationAuthenticationSource(options))
}

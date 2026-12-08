// [COMP:api/portable-restore] Verify the private scope-review inventory reader.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { authenticateCrmSuccessor } from './crm-release-catalog.mjs'
import { assertAuthenticationReadOnly } from './installation-authentication-8315.mjs'
import { currentInstallationAuthenticationSource as predecessor, sharedPageDependencyClassification } from './installation-authentication-8379.mjs'

export const migration = '8380_scope_review_inventory_observation.sql'
const migrationSha = '4f87f622df04a6c5abfad1b81463ca91bb6a90ad56faaae79375ab31f247467e'
const sha = value => createHash('sha256').update(value).digest('hex')
const literal = value => "'" + value.replaceAll("'", "''") + "'"
const readerMetadata = {
  probin: null, procost: 100, prokind: 'f', proname: 'read_scope_review_inventory_entry', prorows: 0, pronargs: 4,
  proconfig: ['search_path=pg_catalog, public, pg_temp'], proretset: false, prosecdef: true, prorettype: '3802',
  prosqlbody: null, prosupport: '-', proargmodes: null, proargnames: ['p_workspace', 'p_kind', 'p_id', 'p_include_content'],
  proargtypes: ['2950', '25', '2950', '16'], proisstrict: false, proparallel: 'u', protrftypes: null,
  provariadic: '0', provolatile: 's', proleakproof: false, proallargtypes: null, pronargdefaults: 1,
}

export function scopeReviewInventoryClassification(classification) {
  const previous = sharedPageDependencyClassification(classification)
  return { ...previous, ledgerCount: previous.ledgerCount + 1 }
}

function inventoryVerifier(numbered) {
  const body = /CREATE FUNCTION read_scope_review_inventory_entry\([^]*?AS \$\$([^]*?)\$\$;/.exec(numbered)?.[1]
  if (!body) throw Error('scope_review_inventory_renderer_changed')
  return `DO $scope_review_inventory_authentication$
DECLARE
  reader pg_catalog.pg_proc;
  trusted_language oid:=(SELECT oid FROM pg_catalog.pg_language WHERE lanname='plpgsql');
BEGIN
  SELECT * INTO reader FROM pg_catalog.pg_proc WHERE oid=pg_catalog.to_regprocedure('public.read_scope_review_inventory_entry(uuid,text,uuid,boolean)');
  IF reader.proowner IS DISTINCT FROM current_user::regrole OR reader.prolang IS DISTINCT FROM trusted_language
    OR reader.proacl IS DISTINCT FROM ARRAY[pg_catalog.makeaclitem(reader.proowner,reader.proowner,'EXECUTE',false)]
    OR (pg_catalog.to_jsonb(reader)-ARRAY['oid','pronamespace','proowner','prolang','proacl','prosrc','proargdefaults']) IS DISTINCT FROM ${literal(JSON.stringify(readerMetadata))}::jsonb
    OR pg_catalog.pg_get_function_arguments(reader.oid) IS DISTINCT FROM 'p_workspace uuid, p_kind text, p_id uuid, p_include_content boolean DEFAULT false'
    OR pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(reader.prosrc,'UTF8')),'hex') IS DISTINCT FROM ${literal(sha(body))}
  THEN RAISE EXCEPTION 'scope_review_inventory_reader_changed'; END IF;
END $scope_review_inventory_authentication$;
`
}

export async function currentInstallationAuthenticationSource({ sourceRoot = fileURLToPath(new URL('../../', import.meta.url)) } = {}) {
  const [previous, numbered] = await Promise.all([predecessor({ sourceRoot }), readFile(resolve(sourceRoot, 'migrations', migration), 'utf8')])
  if (sha(numbered) !== migrationSha) throw Error('scope_review_inventory_migration_changed')
  const proof = inventoryVerifier(numbered)
  assertAuthenticationReadOnly(proof)
  return {
    ...previous, sql: proof + previous.sql, migrationSha,
    portableSuccessor: { ...previous.portableSuccessor, migrations: [...previous.portableSuccessor.migrations, migration] },
    sourceDigest: sha(JSON.stringify({ predecessor: previous.sourceDigest, migrationSha, verifier: sha(proof) })),
  }
}

export async function authenticateConversationInstallation(owner, options) {
  return authenticateCrmSuccessor(owner, await currentInstallationAuthenticationSource(options))
}

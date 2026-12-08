// [COMP:api/portable-restore] Authenticate the shared Page dependency proof.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { authenticateCrmSuccessor } from './crm-release-catalog.mjs'
import { assertAuthenticationReadOnly } from './installation-authentication-8315.mjs'
import { ancestryVerifier, guardMetadata, migration as fileAncestry } from './installation-authentication-8363.mjs'
import { currentInstallationAuthenticationSource as predecessor, privateTranscriptFloorClassification } from './installation-authentication-8378.mjs'

export const migration = '8379_shared_page_dependency_leaf_proof.sql'
const migrationSha = '01fc137eb330bf42e41a58ce381d1fdde0c2352fb3c0becffc036e4bff799534'
const sha = value => createHash('sha256').update(value).digest('hex')
const literal = value => "'" + value.replaceAll("'", "''") + "'"
const dynamicMetadata = "ARRAY['oid','pronamespace','proowner','prolang','proacl','prosrc']"
const pageSignature = 'read_resource_page_dependencies(uuid,text,uuid,text)'
const lineageSignature = 'application_scope_lineage(uuid,text[],uuid[],text[])'
const edgeSignature = 'application_scope_source_edges(uuid,text,uuid,text)'
const priorRender = "  body:=pg_temp.a8314_conversion_predecessor_body(expected->>'signature',expected->'bodyParts');"
const currentRender = '  body:=pg_temp.a8314_conversion_source_body(routine.signature,routine.parts,true);'
const readerMetadata = {
  ...guardMetadata, proname: 'read_resource_page_dependencies', prorettype: '3802',
  proconfig: ['search_path=pg_catalog, public, pg_temp'],
}

export function sharedPageDependencyClassification(classification) {
  const previous = privateTranscriptFloorClassification(classification)
  return { ...previous, ledgerCount: previous.ledgerCount + 1 }
}

function pageReaderExpression(reader, numbered) {
  const shortcut = /\$shortcut\$([\s\S]*?)\$shortcut\$/.exec(numbered)?.[1]
  const anchor = /page_marker constant text:='([^']+)'/.exec(numbered)?.[1]
  const start = /relational_start constant text:='([^']+)'/.exec(numbered)?.[1]
  const end = /relational_end constant text:='([^']+)'/.exec(numbered)?.[1]
  if (!shortcut || !anchor || !start || !end || reader.split(anchor).length !== 2
    || shortcut.split('%s').length !== 4 || shortcut.split('%L').length !== 3)
    throw Error('shared_page_dependency_renderer_changed')
  const expected = reader.replace(anchor, () => shortcut + anchor)
  const gateStart = `pg_catalog.strpos(lineage.prosrc, ${literal(start)})`
  const gateEnd = `pg_catalog.strpos(lineage.prosrc, ${literal(end)})`
  return `(SELECT pg_catalog.format(${literal(expected)},
      lineage.oid, pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.to_jsonb(lineage)::text,'UTF8')),'hex'),
      edges.oid, pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.to_jsonb(edges)::text,'UTF8')),'hex'),
      pg_catalog.substr(lineage.prosrc, ${gateStart}, ${gateEnd}-${gateStart}))
    FROM pg_catalog.pg_proc lineage CROSS JOIN pg_catalog.pg_proc edges
    WHERE lineage.oid=pg_catalog.to_regprocedure('public.${lineageSignature}')
      AND edges.oid=pg_catalog.to_regprocedure('public.${edgeSignature}'))`
}

function sharedPageVerifier(pageReader, guard) {
  return `DO $shared_page_dependency_ancestry$
DECLARE
  guard pg_catalog.pg_proc;
  page_walk pg_catalog.pg_proc;
  trusted_language oid:=(SELECT oid FROM pg_catalog.pg_language WHERE lanname='plpgsql');
BEGIN
  SELECT * INTO guard FROM pg_catalog.pg_proc WHERE oid=pg_catalog.to_regprocedure('public.derived_page_scope_visible(uuid,text,uuid,text)');
  SELECT * INTO page_walk FROM pg_catalog.pg_proc WHERE oid=pg_catalog.to_regprocedure('public.${pageSignature}');
  IF guard.proowner IS DISTINCT FROM current_user::regrole OR guard.prolang IS DISTINCT FROM trusted_language
    OR coalesce(guard.proacl,pg_catalog.acldefault('f',guard.proowner)) IS DISTINCT FROM pg_catalog.acldefault('f',guard.proowner)
    OR (pg_catalog.to_jsonb(guard)-${dynamicMetadata}) IS DISTINCT FROM ${literal(JSON.stringify(guardMetadata))}::jsonb
    OR guard.prosrc IS DISTINCT FROM ${literal(guard)}
  THEN RAISE EXCEPTION 'shared_page_dependency_guard_changed'; END IF;
  IF page_walk.proowner IS DISTINCT FROM guard.proowner OR page_walk.prolang IS DISTINCT FROM trusted_language
    OR page_walk.proacl IS DISTINCT FROM ARRAY[pg_catalog.makeaclitem(page_walk.proowner,page_walk.proowner,'EXECUTE',false)]
    OR (pg_catalog.to_jsonb(page_walk)-${dynamicMetadata}) IS DISTINCT FROM ${literal(JSON.stringify(readerMetadata))}::jsonb
    OR page_walk.prosrc IS DISTINCT FROM ${pageReader}
  THEN RAISE EXCEPTION 'shared_page_dependency_reader_changed'; END IF;
  IF public.application_native_worklist_helpers_current() IS NOT TRUE
    OR public.application_native_file_capture_helpers_current() IS NOT TRUE
  THEN RAISE EXCEPTION 'shared_page_dependency_consumer_changed'; END IF;
END $shared_page_dependency_ancestry$;
`
}

export async function currentInstallationAuthenticationSource({ sourceRoot = fileURLToPath(new URL('../../', import.meta.url)) } = {}) {
  const read = file => readFile(resolve(sourceRoot, 'migrations', file), 'utf8')
  const [previous, numbered, oldGuard, oldNumbered, oldReader] = await Promise.all([
    predecessor({ sourceRoot }), read(migration), read('729_page_derived_file_visibility.sql'), read(fileAncestry),
    read('8011_application_derivation_and_fields.sql'),
  ])
  if (sha(numbered) !== migrationSha) throw Error('shared_page_dependency_migration_changed')
  const guard = /AS \$\$([\s\S]*?)\$\$;/.exec(oldGuard)?.[1]
  const reader = /CREATE OR REPLACE FUNCTION read_resource_page_dependencies\([^]*?AS \$\$([^]*?)\$\$;/.exec(oldReader)?.[1]
  if (!guard || !reader || sha(reader) !== 'd274ecd7383a04fce33a8b8a579f9db21e9538dd8e33fb455b010fce86b49646')
    throw Error('shared_page_dependency_predecessor_changed')
  const previousProof = ancestryVerifier(oldGuard, oldNumbered)
  if ([previousProof, priorRender, currentRender].some(marker => previous.sql.split(marker).length !== 2))
    throw Error('shared_page_dependency_predecessor_verifier_changed')
  const pageReader = pageReaderExpression(reader, numbered)
  const proof = sharedPageVerifier(pageReader, guard)
  // Both registry passes compare the new, independently reconstructed body.
  const renderCurrent = (marker, signature) => `${marker}
  IF ${signature}=${literal(pageSignature)} THEN body:=${pageReader}; END IF;`
  const sql = previous.sql.replace(previousProof, () => proof)
    .replace(priorRender, () => renderCurrent(priorRender, "expected->>'signature'"))
    .replace(currentRender, () => renderCurrent(currentRender, 'routine.signature'))
  assertAuthenticationReadOnly(sql)
  return {
    ...previous, sql, migrationSha,
    portableSuccessor: { ...previous.portableSuccessor, migrations: [...previous.portableSuccessor.migrations, migration] },
    sourceDigest: sha(JSON.stringify({ predecessor: previous.sourceDigest, migrationSha, verifier: sha(sql) })),
  }
}

export async function authenticateConversationInstallation(owner, options) {
  return authenticateCrmSuccessor(owner, await currentInstallationAuthenticationSource(options))
}

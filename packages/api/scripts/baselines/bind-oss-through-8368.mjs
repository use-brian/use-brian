// [COMP:api/migration-order] Compile the release's symbolic expectations into a
// constructor for the same catalog on an empty OSS PostgreSQL 18 database.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { tsImport } from 'tsx/esm/api'
import { currentReleaseSource } from '../conversation-store/installation-release.mjs'
import { executableProjection } from '../conversation-store/executable-record.mjs'
import { buildHeadDisplayRegistrySql } from './head-display-registry.mjs'

export const baselineRoutineStub = '/* fresh baseline routine */'
const literal = value => "'" + value.replaceAll("'", "''") + "'"
const array = values => 'ARRAY[' + values.map(literal).join(',') + ']::text[]'
const sha = value => createHash('sha256').update(value).digest('hex')

// All extracted boundaries are unique in the reviewed release. The full-source
// pin prevents a change inside a fragment from silently changing the installer.
function boundary(sql, marker) {
  const start = sql.indexOf(marker)
  assert(start >= 0 && sql.indexOf(marker, start + marker.length) === -1, 'Unexpected release boundary: ' + marker)
  return start
}

function section(sql, first, after) {
  const start = boundary(sql, first)
  const end = boundary(sql, after)
  assert(start < end)
  return sql.slice(start, end)
}

export async function buildOss8368Bindings() {
  const source = await currentReleaseSource('8368_recent_native_dialogue.sql')
  assert.equal(sha(source.sql), '7b53b3b081dc930e1e47ba1926d21364af2f08ce3bc6e92219e3f609b9ac67a4')
  const { publicationCatalogVerificationSql } = await tsImport('../../src/migrations/publication-catalog-ordering-execution.ts', import.meta.url)
  const { sql: reviewed } = publicationCatalogVerificationSql(source)
  const manifestStart = 'DO $conversion_authenticate_poststate$'
  const snapshotStart = 'CREATE TEMP TABLE pg_temp.a8314_conversion_verified_runtime_snapshot('
  const manifest = section(reviewed, manifestStart, snapshotStart)
  const declaration = manifest.match(/ FOR expected IN SELECT value FROM jsonb_array_elements\('((?:''|[^'])*)'::jsonb/)
  assert(declaration)
  const contracts = JSON.parse(declaration[1].replaceAll("''", "'"))
  assert.equal(contracts.length, 296)
  const templates = contracts.map(({ signature, bodyParts }) => ({ signature, bodyParts }))
  const symbolic = templates.filter(({ bodyParts }) => bodyParts.some(part => typeof part !== 'string'))
  assert.equal(symbolic.length, 26)

  // Four additional constructors are explicitly defined outside the 296-part
  // manifest. The evidence alias uses the original's template. The conversion
  // contract receives a reviewed schema snapshot. The other two are below.
  const evidence = 'capture_conversation_evidence_generic(uuid,jsonb,jsonb,jsonb)'
  const preparation = 'capture_conversation_preparation(uuid,jsonb,jsonb,jsonb)'
  const page = 'derived_page_scope_visible(uuid,text,uuid,text)'
  const signatures = [...symbolic.map(({ signature }) => signature), evidence,
    'native_conversation_conversion_contract()', preparation, page].sort()
  assert.equal(new Set(signatures).size, 30)
  const clone = "INSERT INTO pg_temp.a8314_publication_successor_templates SELECT '" + evidence + "'"
  const convert = " EXECUTE format('CREATE FUNCTION pg_temp.a8314_conversion_contract_reference"
  const insertConversion = " INSERT INTO pg_temp.a8314_publication_successor_templates VALUES('native_conversation_conversion_contract()'"
  const comparison = section(reviewed, 'OR guard.prosrc IS DISTINCT FROM ', "\n  THEN RAISE EXCEPTION 'workspace_file_page_ancestry_guard_changed'")
    .slice('OR guard.prosrc IS DISTINCT FROM '.length)
  assert(comparison.startsWith('pg_catalog.format('))
  // Reuse the independently shipped expected-body compiler and schema checks.
  // Existing-poststate comparisons in the authenticator require populated
  // registry tables and real bodies. Its constructors operate before that.
  const compiler = section(reviewed, 'DO $input_shape$', manifestStart)
    + 'INSERT INTO pg_temp.a8314_publication_successor_templates SELECT item->>\'signature\',item->\'bodyParts\' FROM jsonb_array_elements('
    + literal(JSON.stringify(templates)) + "::jsonb) item ON CONFLICT(signature) DO UPDATE SET parts=EXCLUDED.parts;\n"
    + section(reviewed, snapshotStart, convert)
    + section(reviewed, insertConversion, 'DO $conversion_enroll_functions$')
    + section(reviewed, clone, "INSERT INTO pg_temp.a8314_publication_expected_current SELECT '" + evidence + "'")
    + section(reviewed, 'CREATE FUNCTION pg_temp.a8314_r_preparation_reference(', 'DO $a8314_r_enrolled$')

  const helpers = [...new Set([...compiler.matchAll(/\bCREATE FUNCTION pg_temp\.([a-z_0-9]+)\(/g)].map(match => match[1]))]
  assert(helpers.includes('a8314_publication_ordered_catalog') && helpers.includes('a8314_r_preparation_reference'))
  const priorRoutines = `CREATE TEMP TABLE pg_temp.brian_baseline_existing_routines ON COMMIT DROP AS
 SELECT oid FROM pg_catalog.pg_proc WHERE pronamespace=pg_my_temp_schema();\n`
  const sql = priorRoutines + compiler + `
DO $bind_baseline_routines$
DECLARE signatures constant text[]:=${array(signatures)}; signature text;
 original pg_catalog.pg_proc; installed pg_catalog.pg_proc; reference pg_catalog.pg_proc;
 definition text; body text; pass integer; changed integer;
BEGIN
 FOREACH signature IN ARRAY signatures LOOP
  SELECT * INTO STRICT original FROM pg_catalog.pg_proc WHERE oid=to_regprocedure('public.'||signature);
  IF original.proowner<>current_user::regrole OR original.prosrc IS DISTINCT FROM ${literal(baselineRoutineStub)}
  THEN RAISE EXCEPTION 'baseline_routine_placeholder_changed: %',signature; END IF;
 END LOOP;
 -- Downstream fingerprints may refer to another constructed body. Re-evaluate
 -- source slots until all definitions agree in a single unchanged pass.
 FOR pass IN 1..cardinality(signatures)+1 LOOP
  changed:=0;
  FOREACH signature IN ARRAY signatures LOOP
   SELECT * INTO STRICT original FROM pg_catalog.pg_proc WHERE oid=to_regprocedure('public.'||signature);
   IF signature=${literal(preparation)} THEN
    SELECT * INTO STRICT reference FROM pg_catalog.pg_proc WHERE oid='pg_temp.a8314_r_preparation_reference(uuid,jsonb,jsonb,jsonb)'::regprocedure;
    body:=replace(reference.prosrc, repeat('0',64), encode(sha256(convert_to(
     jsonb_set(to_jsonb(original),'{prosrc}',to_jsonb(reference.prosrc))::text,'UTF8')),'hex'));
   ELSIF signature=${literal(page)} THEN
    SELECT ${comparison} INTO STRICT body FROM pg_catalog.pg_proc lineage, pg_catalog.pg_proc page_walk
    WHERE lineage.oid='public.application_scope_lineage(uuid,text[],uuid[],text[])'::regprocedure
     AND page_walk.oid='public.read_resource_page_dependencies(uuid,text,uuid,text)'::regprocedure;
   ELSE
    SELECT pg_temp.a8314_conversion_source_body(t.signature,t.parts,true) INTO STRICT body
    FROM pg_temp.a8314_publication_successor_templates t WHERE to_regprocedure('public.'||t.signature)=original.oid;
   END IF;
   IF body IS NULL OR body=${literal(baselineRoutineStub)} THEN RAISE EXCEPTION 'baseline_expected_body_missing: %',signature; END IF;
   IF body=original.prosrc THEN CONTINUE; END IF;
   definition:=pg_catalog.pg_get_functiondef(original.oid);
   IF original.prosrc='' OR cardinality(string_to_array(definition,original.prosrc))<>2
   THEN RAISE EXCEPTION 'baseline_definition_anchor_changed: %',signature; END IF;
   EXECUTE replace(definition,original.prosrc,body);
   SELECT * INTO STRICT installed FROM pg_catalog.pg_proc WHERE oid=original.oid;
   IF to_jsonb(installed) IS DISTINCT FROM jsonb_set(to_jsonb(original),'{prosrc}',to_jsonb(body))
   THEN RAISE EXCEPTION 'baseline_routine_metadata_changed: %',signature; END IF;
   changed:=changed+1;
  END LOOP;
  IF changed=0 THEN RETURN; END IF;
 END LOOP;
 RAISE EXCEPTION 'baseline_routine_dependencies_did_not_converge';
END $bind_baseline_routines$;

-- Extract the final declared registry list from the constructed guard. Pin
-- its content independently, including signatures with array arguments.
DO $fill_baseline_registry$
DECLARE guard text; roster_expression text; roster text[]; roster_hash text;
BEGIN
 SELECT prosrc INTO STRICT guard FROM pg_catalog.pg_proc WHERE oid='public.native_turn_helpers_current()'::regprocedure;
 roster_expression:=substring(guard FROM $pattern$array_agg\\(h\\.signature ORDER BY h\\.signature\\)=ARRAY\\[(.*?)\\]::text\\[\\] AND bool_and$pattern$);
 SELECT array_agg(matches[1] ORDER BY matches[1] COLLATE "C"),
  encode(sha256(convert_to(string_agg(matches[1],E'\\n' ORDER BY matches[1] COLLATE "C"),'UTF8')),'hex')
 INTO roster,roster_hash FROM regexp_matches(roster_expression,$signature$'([^']+)'$signature$,'g') AS found(matches);
 IF cardinality(roster) IS DISTINCT FROM 389 OR roster_hash IS DISTINCT FROM '1794b7f4f898106bfd0942bb5435581fff2a5d106b74212c913c9995cfbf02f6'
 THEN RAISE EXCEPTION 'baseline_registry_roster_changed'; END IF;
 INSERT INTO public.native_turn_contract_helpers(signature,contract)
 SELECT sig,${executableProjection('p')} FROM unnest(roster) sig JOIN pg_catalog.pg_proc p ON p.oid=to_regprocedure('public.'||sig);
 INSERT INTO public.native_retained_contract_helpers(signature,fingerprint)
 SELECT sig,encode(sha256(convert_to(to_jsonb(p)::text,'UTF8')),'hex')
 FROM unnest(ARRAY['native_retained_helpers_current()','native_turn_privacy_edges(uuid,jsonb)']) sig
 JOIN pg_catalog.pg_proc p ON p.oid=to_regprocedure('public.'||sig);
END $fill_baseline_registry$;
` + await buildHeadDisplayRegistrySql() + `
DO $verify_baseline_witness$
BEGIN
 IF (SELECT count(*) FROM public.native_turn_contract_helpers)<>389 OR (SELECT count(*) FROM public.native_retained_contract_helpers)<>2
 OR public.native_turn_helpers_current() IS NOT TRUE OR public.native_retained_helpers_current() IS NOT TRUE
 OR public.native_turn_contract_witness_refresh() IS NOT TRUE THEN RAISE EXCEPTION 'baseline_witness_incomplete'; END IF;
END $verify_baseline_witness$;
DO $cleanup_baseline_compiler$
DECLARE routine regprocedure;
BEGIN
 FOR routine IN SELECT oid::regprocedure FROM pg_catalog.pg_proc WHERE pronamespace=pg_my_temp_schema() AND proname=ANY(${array(helpers)})
  AND oid NOT IN (SELECT oid FROM pg_temp.brian_baseline_existing_routines)
 LOOP EXECUTE format('DROP FUNCTION %s',routine); END LOOP;
END $cleanup_baseline_compiler$;
`
  return { sql, signatures }
}

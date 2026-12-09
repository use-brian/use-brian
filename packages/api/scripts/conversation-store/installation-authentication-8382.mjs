// [COMP:api/portable-restore] Authenticate the native CRM cohort and external leaf readers.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { authenticateCrmSuccessor } from './crm-release-catalog.mjs'
import { assertAuthenticationReadOnly } from './installation-authentication-8315.mjs'
import { reviewedRoutineRelease } from './installation-authentication-8368.mjs'
import { channelDialogueClassification, channelDialogueRelease } from './installation-authentication-8381.mjs'

const migration = '8382_native_crm_query_cohort.sql'
const migrationSha = '45313ea2d3f3e88d12a08edd91f0b989958a178d9fab82ed835da363df537033'
const sha = value => createHash('sha256').update(value).digest('hex')
const literal = value => "'" + value.replaceAll("'", "''") + "'"
const priorFieldCatalog = '4304b8a2b31c7307f29c28d99ec288d590af8de2e1f51c712aa68f389cc798ae'
const cohortFieldCatalog = 'da7869deed891508b3d99693ffffb8531b7431a560df7226b7c2a6b84556755a'
const catalog = {
  scope: {
    functions: [
      'application_native_crm_query_basis', 'application_native_crm_query_field_snapshots',
      'application_native_crm_query_leaves', 'application_native_query_refs',
      'read_admitted_application_field_snapshots', 'read_native_application_query_candidates_before_selected_encodi',
      'read_native_application_query_records',
    ],
    tables: [], types: [], triggers: [],
  },
  sha256: '2f04e2a2e4aa7357b432fa4c1be313be678e605c6d66443ae5b05f9ca184803d',
}
const kernelMetadata = {
  probin: null, procost: 100, prokind: 'f', proname: 'application_native_crm_query_kernel_current',
  prorows: 0, pronargs: 0, proconfig: ['search_path=pg_catalog, public, pg_temp'],
  proretset: false, prosecdef: true, prorettype: '16', prosqlbody: null, prosupport: '-',
  proargmodes: null, proargnames: null, proargtypes: [], proisstrict: false, proparallel: 'u',
  protrftypes: null, provariadic: '0', provolatile: 's', proleakproof: false,
  proallargtypes: null, proargdefaults: null, pronargdefaults: 0,
}

function kernelProof(numbered) {
  const block = /DO \$crm_query_kernel\$\n([\s\S]+?)\nEND \$crm_query_kernel\$;/.exec(numbered)?.[1]
  const inputs = /FOR selected IN SELECT \* FROM \(VALUES\n([\s\S]+?)\n  \) kernel\(signature, body, secdef, volatility\) LOOP/.exec(block ?? '')?.[1]
  const body = /AS \$body\$([\s\S]+?)\$body\$/.exec(block ?? '')?.[1]
  const rows = inputs?.split('\n')
  if (rows?.length !== 70 || body?.split('%s').length !== 2
    || rows.some(row => !/^    \('[a-z_0-9]+\([a-z_0-9,\[\]]*\)','[a-f0-9]{64}',(?:true|false),'[ivs]'\),?$/.test(row))) {
    throw Error('native_crm_query_kernel_source_changed')
  }
  const ordered = rows.map((row, index) => row.trim().replace(/^\(/, `(${index},`)).join('\n')
  // Verify each reviewed routine before using its local catalog row to rebuild
  // the kernel. The expected body never comes from the installed kernel itself.
  return `
SET LOCAL search_path=pg_catalog,public,pg_temp;
DO $native_crm_query_kernel_authentication$
DECLARE
  selected record;
  installed pg_catalog.pg_proc;
  kernel pg_catalog.pg_proc;
  pins text := '';
  binding constant text := $pattern$[(][0-9]+::oid,'[0-9a-f]{64}'::text[)]$pattern$;
BEGIN
  FOR selected IN
    SELECT * FROM (VALUES
${ordered}
    ) reviewed(position,signature,body,secdef,volatility) ORDER BY position
  LOOP
    SELECT * INTO installed FROM pg_catalog.pg_proc
      WHERE oid=pg_catalog.to_regprocedure('public.'||selected.signature);
    IF installed.proowner IS DISTINCT FROM current_user::regrole::oid
      OR installed.prosecdef IS DISTINCT FROM selected.secdef
      OR installed.provolatile::text IS DISTINCT FROM selected.volatility
      OR encode(sha256(convert_to(regexp_replace(installed.prosrc,binding,
        format('(0::oid,%L::text)',repeat('0',64)),'g'),'UTF8')),'hex') IS DISTINCT FROM selected.body
    THEN RAISE EXCEPTION 'native_crm_query_kernel_dependency_changed: %', selected.signature; END IF;
    pins:=concat_ws(',',nullif(pins,''),format('(%s::oid,%L::text)',
      installed.oid,encode(sha256(convert_to(to_jsonb(installed)::text,'UTF8')),'hex')));
  END LOOP;

  SELECT * INTO kernel FROM pg_catalog.pg_proc
    WHERE oid=pg_catalog.to_regprocedure('public.application_native_crm_query_kernel_current()');
  IF kernel.proowner IS DISTINCT FROM current_user::regrole::oid
    OR kernel.prolang IS DISTINCT FROM (SELECT oid FROM pg_catalog.pg_language WHERE lanname='sql')
    OR kernel.proacl IS DISTINCT FROM ARRAY[pg_catalog.makeaclitem(kernel.proowner,kernel.proowner,'EXECUTE',false)]
    OR (to_jsonb(kernel)-ARRAY['oid','pronamespace','proowner','prolang','proacl','prosrc'])
       IS DISTINCT FROM ${literal(JSON.stringify(kernelMetadata))}::jsonb
    OR kernel.prosrc IS DISTINCT FROM format(${literal(body)},pins)
  THEN RAISE EXCEPTION 'native_crm_query_kernel_catalog_changed'; END IF;
END $native_crm_query_kernel_authentication$;
`
}

async function currentInstallationAuthenticationSource({ sourceRoot = fileURLToPath(new URL('../../', import.meta.url)) } = {}) {
  const [previous, numbered] = await Promise.all([
    channelDialogueRelease.currentInstallationAuthenticationSource({ sourceRoot }),
    readFile(resolve(sourceRoot, 'migrations', migration), 'utf8'),
  ])
  if (sha(numbered) !== migrationSha) throw Error('native_crm_query_cohort_migration_changed')
  if (previous.additionalCatalogs.filter(entry => entry.sha256 === priorFieldCatalog).length !== 1) {
    throw Error('native_crm_query_predecessor_catalog_changed')
  }
  const additionalCatalogs = previous.additionalCatalogs.map(entry => entry.sha256 === priorFieldCatalog
    ? { ...entry, sha256: cohortFieldCatalog }
    : entry)
  const proof = kernelProof(numbered)
  assertAuthenticationReadOnly(proof)
  return {
    ...previous, sql: proof + previous.sql, migrationSha,
    additionalCatalogs: [...additionalCatalogs, catalog],
    portableSuccessor: { ...previous.portableSuccessor, migrations: [...previous.portableSuccessor.migrations, migration] },
    sourceDigest: sha(JSON.stringify({ predecessor: previous.sourceDigest, migrationSha, cohortFieldCatalog, catalog, verifier: sha(proof) })),
  }
}

export const nativeCrmQueryCohortRelease = {
  migration, currentInstallationAuthenticationSource,
  async authenticateConversationInstallation(owner, options) {
    return authenticateCrmSuccessor(owner, await currentInstallationAuthenticationSource(options))
  },
}

export const externalFileMemberRelease = reviewedRoutineRelease(currentInstallationAuthenticationSource,
  '8383_external_native_file_member_leaf_reads.sql', '1bd229a7a312ff8dfad25a043423348363839dd947eb3ab2c3f07077a51ac1c4',
  ['external_native_leaf_contract_current', 'read_external_native_file_member_records'],
  '55182f435514d5553c206f47f9fb93b51bd981d36d7bb5a325586231578b6f53', 'external_native_leaf_migration_changed')

export const externalCompanyRelease = reviewedRoutineRelease(externalFileMemberRelease.currentInstallationAuthenticationSource,
  '8384_external_native_company_leaf_reads.sql', '627245708edbc69450a814c84faa26e287803c4c2982dbb1b28aa0c76bb32656',
  ['read_external_native_company_records'],
  '6955cb4b2c0dd0bbc1812876e1e6f506c1d0eb47a9acaefee46e343daad72162', 'external_native_leaf_migration_changed')

export const nativeQueryReleases = [nativeCrmQueryCohortRelease, externalFileMemberRelease, externalCompanyRelease]

export function nativeQueryClassification(classification) {
  const previous = channelDialogueClassification(classification)
  return { ...previous, ledgerCount: previous.ledgerCount + nativeQueryReleases.length }
}

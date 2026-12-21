// Generate only from a newly installed ordinary-owner fixture, never a supplied URL.
import {createLocalFixture,assertLocalFixture} from '../../../../scripts/crm/local-fixture.mjs'
import {currentInstallationAuthenticationSource as previous} from './installation-authentication-8385.mjs'
import {readReviewedCrmCatalog} from './crm-release-catalog.mjs'
import {scope,migrations,floorPoliciesSql} from './department-release-scope.mjs'
import {homeSeed,migration as homeMigration} from './installation-authentication-8402.mjs'
import {migration as projection} from './installation-authentication-8403.mjs'
import {recordedProposalRelease} from './installation-authentication-8404.mjs'
import {homeDepartmentPolicyRelease} from './installation-authentication-8405.mjs'
import {migration as privateMemoryRecordMigration} from './installation-authentication-8406.mjs'
import {quotaFallbackRelease} from './installation-authentication-8407.mjs'
import {migration as cutoverMigration} from './installation-authentication-8401.mjs'
import {readFile,writeFile} from 'node:fs/promises'
import {createHash} from 'node:crypto'
import pg from 'pg'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const pins = async () => Object.fromEntries(await Promise.all(migrations.map(async name=>[name,sha(await readFile(new URL('../../migrations/'+name,import.meta.url)))])))
const before = await pins(), prior = await previous()
// Capture the historical floor at 8406, before quota routing and the Pages trigger change.
let artifact
const fixture = await createLocalFixture({pgBin:process.env.BRIAN_TEST_PG_BIN,
 beforeApplyFile:quotaFallbackRelease.migration, beforeApply:async({env,adminUrl})=>{
 await assertLocalFixture(env)
 const client = new pg.Client({connectionString:adminUrl}); await client.connect()
 try {
  await client.query('SET search_path=pg_catalog,public')
  const tail=(await client.query(`SELECT name FROM public._migrations WHERE name>'8385_admitted_native_reply_retention.sql' ORDER BY name COLLATE "C"`)).rows.map(r=>r.name)
  // Home and cutover change data only. Do not silently accept unknown schema successors.
  if(JSON.stringify(tail)!==JSON.stringify([...migrations,homeSeed,cutoverMigration,homeMigration,projection,recordedProposalRelease.migration,homeDepartmentPolicyRelease.migration,privateMemoryRecordMigration]))throw Error('department_release_tail_changed')
  const catalog=s=>readReviewedCrmCatalog(client,s)
  const additional={}
  for(const entry of prior.additionalCatalogs){
   const actual=await catalog(entry.scope)
   if(actual.sha256!==entry.sha256)additional[entry.sha256]=actual.sha256
  }
  const policies=(await client.query(floorPoliciesSql)).rows[0].policies
  if(!policies.length)throw Error('department_floor_policies_missing')
  artifact={policies,pins:before,additional,crm:await catalog(prior.crmScope),portable:await catalog(prior.portableSuccessor.scope),department:await catalog(scope)}
 } finally {await client.end()}
}})
try {
 if(JSON.stringify(before)!==JSON.stringify(await pins()))throw Error('department_release_source_changed_during_replay')
 await writeFile(new URL('department-release-8400.json',import.meta.url),JSON.stringify(artifact,null,2)+'\n')
} finally {await fixture.dispose()}

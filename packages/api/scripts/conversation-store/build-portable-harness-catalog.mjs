#!/usr/bin/env node
// Expected catalog provenance: ONLY a newly created, owned disposable cluster,
// replaying the shipped chain with all three extension recipes source-pinned.
// No URL/connection/catalog argument and no ambient database enrollment path.
import {readFile,writeFile} from 'node:fs/promises'
import {createHash} from 'node:crypto'
import {createRequire} from 'node:module'
import {fileURLToPath} from 'node:url'
import {parseArgs} from 'node:util'
import {createLocalFixture,assertLocalFixture} from '../../../../scripts/crm/local-fixture.mjs'
import {harnessMigrationPins,readPinnedHarnessScope} from './installation-authentication-8337.mjs'
import {authenticateConversationInstallation} from './installation-release.mjs'
import {lineageDispatchSuccessors} from './installation-authentication-8359.mjs'
import {migration as connectorCredentialsMigration} from './installation-authentication-8360.mjs'
import {migration as recordingAuthorityMigration} from './installation-authentication-8361.mjs'
import {migration as personalPageMigration} from './installation-authentication-8362.mjs'
import {archiveChatsRelease,archiveSubscriptionsRelease} from './installation-authentication-8365.mjs'
import {migration as workflowScheduleReviewMigration} from './installation-authentication-8366.mjs'
import {privateTranscriptRecentWindowRelease,recentNativeDialogueRelease} from './installation-authentication-8368.mjs'
import {migration as departmentOwnerEdgeMigration} from './installation-authentication-8369.mjs'
import {migration as selectorEvidenceMigration} from './installation-authentication-8372.mjs'
import {migration as projectFloorMigration} from './installation-authentication-8377.mjs'
import {migration as privateTranscriptFloorMigration} from './installation-authentication-8378.mjs'
import {migration as sharedPageDependencyMigration} from './installation-authentication-8379.mjs'
import {migration as scopeReviewInventoryMigration} from './installation-authentication-8380.mjs'
import {channelDialogueRelease} from './installation-authentication-8381.mjs'
import {nativeQueryClassification,nativeQueryReleases} from './installation-authentication-8382.mjs'
import {migration as admittedReplyRetentionMigration,admittedReplyRetentionClassification} from './installation-authentication-8385.mjs'
import {publicationProjectionClassification,migration as publicationProjectionMigration} from './installation-authentication-8403.mjs'
import {recordedProposalRelease,recordedProposalClassification} from './installation-authentication-8404.mjs'
import {homeDepartmentPolicyRelease,homeDepartmentPolicyClassification} from './installation-authentication-8405.mjs'
import {migration as privateMemoryRecordMigration,privateMemoryRecordClassification} from './installation-authentication-8406.mjs'
import {quotaFallbackClassification,quotaFallbackRelease} from './installation-authentication-8407.mjs'
import {pageProjectClassification,pageProjectRelease} from './installation-authentication-8408.mjs'
import {personalPlanClassification,personalPlanRelease} from './installation-authentication-8409.mjs'
import {workspacePlanClassification,workspacePlanRelease} from './installation-authentication-8410.mjs'
import {externalDependencyClassification,externalDependencyRelease} from './installation-authentication-8411.mjs'
import {profileFallbackClassification,profileFallbackRelease} from './installation-authentication-8412.mjs'
import {serviceMembershipClassification,serviceMembershipRelease} from './installation-authentication-8413.mjs'
import {directoryEmailClassification,directoryEmailRelease} from './installation-authentication-8414.mjs'
import {migration as workerStatusMigration} from './installation-authentication-8376.mjs'
import {migration as assistantVisibilityMigration} from './installation-authentication-8375.mjs'
import {inputContinuityRelease,recorderIdentityRelease} from './installation-authentication-8374.mjs'
import {migration as mailboxMigration} from './installation-authentication-8371.mjs'
import {migration as projectMemberSignalMigration} from './installation-authentication-8370.mjs'
import {migration as workspaceFilePageAncestryMigration} from './installation-authentication-8363.mjs'
import {readReviewedCrmCatalog} from './crm-release-catalog.mjs'
import {currentInstallationAuthenticationSource as predecessor} from './installation-authentication-8334.mjs'
import {authenticateCrmSuccessor} from './crm-release-catalog.mjs'
import {buildRoster} from './build-portable-restore-roster.mjs'
import {harnessClassificationFrom8334} from './portable-harness-review.mjs'
import {migrations as departmentMigrations} from './department-release-scope.mjs'
import {homeSeed,homeClassification,migration as homeMigration} from './installation-authentication-8402.mjs'
import {migration as cutoverMigration} from './installation-authentication-8401.mjs'
const pg=createRequire(import.meta.url)('pg')
const sha=value=>createHash('sha256').update(value).digest('hex')
const here=new URL('./',import.meta.url)
const sourceRoot=fileURLToPath(new URL('../../',import.meta.url))
const {values}=parseArgs({options:{'pg-bin':{type:'string'},check:{type:'boolean'}}})
// Source verification precedes cluster creation. assertLocalFixture is also
// checked against the returned ownership marker, never caller connection data.
const scope=await readPinnedHarnessScope(sourceRoot)
if(scope.functions.length!==23||scope.tables.length!==8||scope.types.length!==0||scope.triggers.length!==1)
 throw Error('portable_harness_source_scope_changed')
const classification=JSON.parse(await readFile(new URL('portable-harness-classification-8337.json',here),'utf8'))
const reviewed=harnessClassificationFrom8334(await readFile(new URL('portable-restore-roster-8334.json',here),'utf8'))
if(JSON.stringify(classification)!==JSON.stringify(reviewed))throw Error('portable_harness_classification_changed')
// Record the harness artifact at its own release boundary; do not repin it to
// the later function-only successors that advance the current roster's ledger.
let artifact
const fixture=await createLocalFixture({pgBin:values['pg-bin'],ordinaryOwner:true,
 beforeApplyFile:'8338_native_workspace_skill_receipts.sql',beforeApply:async({adminUrl,env})=>{
 await assertLocalFixture(env)
 const owner=new pg.Client({connectionString:adminUrl});await owner.connect()
 try{
  const role=(await owner.query('SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user')).rows[0]
  if(!role||role.rolsuper||role.rolbypassrls)throw Error('portable_harness_fixture_owner_unsafe')
  const receipts=(await owner.query('SELECT name FROM public._migrations WHERE name=ANY($1::text[]) ORDER BY name COLLATE "C"',[Object.keys(harnessMigrationPins)])).rows.map(row=>row.name)
  if(JSON.stringify(receipts)!==JSON.stringify(Object.keys(harnessMigrationPins)))throw Error('portable_harness_fixture_receipts_missing')
  await authenticateCrmSuccessor(owner,await predecessor({sourceRoot}))
  await owner.query('BEGIN ISOLATION LEVEL REPEATABLE READ')
  let inventory
  try{await owner.query('SET LOCAL search_path=pg_catalog,public');inventory=await readReviewedCrmCatalog(owner,scope);await owner.query('COMMIT')}
  catch(error){await owner.query('ROLLBACK');throw error}
  if(inventory.routines!==23||inventory.relations!==8||inventory.types!==0||inventory.triggers!==11)throw Error('portable_harness_expected_field_counts_changed')
  artifact={format:1,migrations:harnessMigrationPins,scopeSha256:sha(JSON.stringify(scope)),inventory}
 }finally{await owner.end()}
}})
try{
 await assertLocalFixture(fixture.env)
 const owner=new pg.Client({connectionString:fixture.adminUrl});await owner.connect()
 try{
  const successors=(await owner.query('SELECT name FROM public._migrations WHERE name>$1 ORDER BY name COLLATE "C"',['8354_conversation_evidence_collect.sql'])).rows.map(row=>row.name)
  if(JSON.stringify(successors)!==JSON.stringify([...lineageDispatchSuccessors,connectorCredentialsMigration,recordingAuthorityMigration,personalPageMigration,workspaceFilePageAncestryMigration,archiveChatsRelease.migration,archiveSubscriptionsRelease.migration,workflowScheduleReviewMigration,privateTranscriptRecentWindowRelease.migration,recentNativeDialogueRelease.migration,departmentOwnerEdgeMigration,projectMemberSignalMigration,mailboxMigration,selectorEvidenceMigration,inputContinuityRelease.migration,recorderIdentityRelease.migration,assistantVisibilityMigration,workerStatusMigration,projectFloorMigration,privateTranscriptFloorMigration,sharedPageDependencyMigration,scopeReviewInventoryMigration,channelDialogueRelease.migration,...nativeQueryReleases.map(release=>release.migration),admittedReplyRetentionMigration,...departmentMigrations,homeSeed,cutoverMigration,homeMigration,publicationProjectionMigration,recordedProposalRelease.migration,homeDepartmentPolicyRelease.migration,privateMemoryRecordMigration,quotaFallbackRelease.migration,pageProjectRelease.migration,personalPlanRelease.migration,workspacePlanRelease.migration,externalDependencyRelease.migration,profileFallbackRelease.migration,serviceMembershipRelease.migration,directoryEmailRelease.migration]))throw Error('portable_recording_authority_successor_chain_changed')
  const predecessorClassification=recordedProposalClassification(publicationProjectionClassification(homeClassification(admittedReplyRetentionClassification(nativeQueryClassification(classification)))))
  const memory=privateMemoryRecordClassification(homeDepartmentPolicyClassification(predecessorClassification))
  const roster=await buildRoster(owner,directoryEmailClassification(serviceMembershipClassification(profileFallbackClassification(externalDependencyClassification(workspacePlanClassification(personalPlanClassification(pageProjectClassification(quotaFallbackClassification(memory)))))))))
  // Compute everything before changing either committed output.
  for(const [name,value] of [['portable-harness-catalog-8337.json',artifact],['portable-restore-roster.json',roster]]){
   const text=JSON.stringify(value,null,name.includes('catalog')?1:2)+'\n',path=new URL(name,here)
   if(values.check){if(await readFile(path,'utf8')!==text)throw Error('portable_harness_generated_artifact_stale: '+name)}
   else await writeFile(path,text)
   console.log(JSON.stringify({file:name,sha256:sha(text),counts:name.includes('catalog')?artifact.inventory:roster.counts}))
  }
  if(values.check)await authenticateConversationInstallation(owner,{sourceRoot})
 }finally{await owner.end()}
}finally{await fixture.dispose()}

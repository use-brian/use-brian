/** Reviewed portable-restore roster and pre-database archive refusals. [COMP:api/portable-restore] */
import {cp,mkdtemp,mkdir,readFile,rm,symlink,writeFile} from 'node:fs/promises'
import {execFileSync} from 'node:child_process'
import {randomBytes,createHash} from 'node:crypto'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterAll,describe,expect,it} from 'vitest'

const directory=new URL('../../../scripts/conversation-store/',import.meta.url)
const restore=await import(new URL('portable-restore.mjs',directory).href)
const builder=await import(new URL('build-portable-restore-roster.mjs',directory).href)
const {portableOwnerPolicies,portableLegacyConversionTables,restoreStrippedFields}=await import(new URL('portable-restore-seals.mjs',directory).href)
const {crmSummaryOriginStamps,crmSummaryStructuralValidators}=await import(new URL('crm-summary-portable.mjs',directory).href)
const record=await import(new URL('executable-record.mjs',directory).href)
const {sealJson}=await import(new URL('../../../../../scripts/operations/recovery-common.mjs',import.meta.url).href)
const sha=(value:string)=>createHash('sha256').update(value).digest('hex')
// Paired profiles each rebuild and validate the full verifier chain.
const pairedProfileTimeout=30_000
const scratch:string[]=[]
afterAll(async()=>{for(const path of scratch)await rm(path,{recursive:true,force:true})})

const crmSummaryProjections=[
 'crm_summary_attention_rollups','crm_summary_company_references','crm_summary_configuration_publications',
 'crm_summary_entity_publications','crm_summary_principal_revisions','crm_summary_release_revisions',
 'crm_summary_rollup_leaves','crm_summary_rollups','crm_summary_scope_policy_usage','crm_summary_selected_cells',
]
const crmSummaryDurableFacts=[
 'crm_summary_partition_leaves','crm_summary_policy_adapters','crm_summary_policy_inputs','crm_summary_policy_requirements',
 'crm_summary_record_policies','crm_summary_scope_classes','crm_summary_source_descriptors','crm_summary_source_groups',
]
const crmSummaryEpochs=['crm_summary_entity_domain_versions','crm_summary_scope_partition_versions']
const crmSummaryCredentials='crm_summary_receipt_keys'

/** An idle ordinary owner that refuses any query beyond the owner check. */
function ownerOnly(){
 const queries:string[]=[]
 return{queries,getTransactionStatus:()=>'I',async query(sql:string){
  queries.push(sql)
  if(queries.length===1&&sql.includes('FROM pg_roles r,pg_class c'))return{rows:[{rolsuper:false,rolbypassrls:false,owns:true}]}
  throw new Error('unexpected target query before archive authentication')
 }}
}

describe('[COMP:api/portable-restore] reviewed harness extension',()=>{
 it('extends only the pinned reviewed baseline with seven durable facts',async()=>{
  const review=await import(new URL('portable-harness-review.mjs',directory).href)
  const text=await readFile(new URL('portable-restore-roster-8334.json',directory),'utf8')
  const input=review.harnessClassificationFrom8334(text)
  expect(input.ledgerCount).toBe(813)
  expect(input.tables).toHaveLength(604)
  expect(input.tables.filter((entry:{table:string})=>review.harnessTables.includes(entry.table))).toEqual(
   [...review.harnessTables].sort().map(table=>({schema:'public',table,ownership:'durable',
    generatedColumns:table==='project_harness_revisions'?['scope_id']:[],identityColumns:[],forceRls:false,namedSlots:[]})))
  expect(()=>review.harnessClassificationFrom8334(text+' ')).toThrow('portable_harness_reviewed_baseline_changed')
  expect(review.harnessTriggerReview['project_harness_runs.harness_run_audit']).toBe('suspended:derived-effect')
 })
 it('refuses unknown harness catalog names before reading the expected digest',async()=>{
  const {readReviewedCrmCatalog}=await import(new URL('crm-release-catalog.mjs',directory).href)
  const owner={query:async()=>({rows:[{name:'project_harness_unreviewed'}]})}
  await expect(readReviewedCrmCatalog(owner,{closedPrefixes:{functions:['project_harness_'],tables:['project_harness_']},functions:[],tables:[]}))
   .rejects.toThrow('portable_successor_unknown_catalog_object')
 })
 it('checks every extension receipt inside the authentication snapshot and rolls back refusal', {timeout: 30_000}, async()=>{
  const {authenticateCrmSuccessor}=await import(new URL('crm-release-catalog.mjs',directory).href)
  const profile=await import(new URL('installation-authentication-8334.mjs',directory).href)
  const proof=await profile.currentInstallationAuthenticationSource()
  const catalog=JSON.stringify({routines:null,relations:null,types:null,triggers:null})
  const inventory={sha256:sha(catalog),routines:0,relations:0,types:0,triggers:0}
  const scope={functions:[],tables:[],types:[],triggers:[]}
  const migrations=['8335_project_harnesses.sql','8336_project_harness_verification.sql','8337_project_chat_creation_admission.sql']
  for(const missing of [undefined,...migrations]){
   const queries:string[]=[]
   const owner={getTransactionStatus:()=>'I',async query(sql:string,args?:string[][]){
    queries.push(sql)
    if(sql.startsWith('SELECT name FROM public._migrations'))return{rows:args![0].filter(name=>name!==missing).map(name=>({name}))}
    if(sql.includes('CREATE FUNCTION pg_temp.a8314_publication_ordered_catalog'))return{rows:[{witness_current:true,functions:1,local_digest:'a'.repeat(64)}]}
    if(sql.includes('WITH runtime AS'))return{rows:[{catalog}]}
    return{rows:[]}
   }}
   const attempt=authenticateCrmSuccessor(owner,{sql:proof.sql,cleanup:proof.cleanup,functions:1,sourceDigest:'proof',
    crmScope:scope,crmInventory:inventory,portableSuccessor:{scope,inventory,migrations}})
   if(missing){await expect(attempt).rejects.toThrow('portable_successor_migration_tail_missing');expect(queries.at(-1)).toBe('ROLLBACK')}
   else{await expect(attempt).resolves.toMatchObject({witnessCurrent:true});expect(queries.at(-1)).toBe('COMMIT')}
   expect(queries[0]).toBe('BEGIN ISOLATION LEVEL REPEATABLE READ')
  }
 })
 it('binds the 8337 source profile rather than aliasing 8334', { timeout: 15_000 }, async()=>{
  const profile=await import(new URL('installation-authentication-8337.mjs',directory).href)
  const source=await profile.currentInstallationAuthenticationSource()
  expect(source.portableSuccessor.inventory).toMatchObject({routines:23,relations:8,types:0,triggers:11})
  expect(source.portableSuccessor.migrations).toEqual(Object.keys(profile.harnessMigrationPins))
  const releases=await import(new URL('installation-release.mjs',directory).href)
  expect(releases.hasInstallationRelease('8337_project_chat_creation_admission.sql')).toBe(true)
 })
 it('binds the packed Memory release without replacing the preceding release profile', { timeout: pairedProfileTimeout }, async()=>{
  const {currentReleaseSource}=await import(new URL('installation-release.mjs',directory).href)
  const previous='8351_scope_derivation_parent_lookup.sql',head='8352_packed_memory_observation.sql'
  const [oldSource,newSource]=await Promise.all([currentReleaseSource(previous),currentReleaseSource(head)])
  expect(oldSource.portableSuccessor.migrations.at(-1)).toBe(previous)
  expect(newSource.portableSuccessor.migrations).toEqual([...oldSource.portableSuccessor.migrations,head])
  expect(newSource.sourceDigest).not.toBe(oldSource.sourceDigest)
  expect(newSource.additionalCatalogs.slice(0,-1)).toEqual(oldSource.additionalCatalogs)
  expect(newSource.additionalCatalogs.at(-1).scope.functions).toEqual([
   'capture_native_prompt_memory_sections_once','capture_native_prompt_memory_sections_v2',
   'observe_native_prompt_memory_field_once','read_native_memory_query_projection_once',
  ])
 })
 it('binds the recording lock migration and keeps the previous authentication profile', { timeout: pairedProfileTimeout }, async()=>{
  const {currentReleaseSource}=await import(new URL('installation-release.mjs',directory).href)
  const previous='8352_packed_memory_observation.sql',head='8353_recording_channel_lock_wait.sql'
  const [oldSource,newSource]=await Promise.all([currentReleaseSource(previous),currentReleaseSource(head)])
  expect(oldSource.portableSuccessor.migrations.at(-1)).toBe(previous)
  expect(newSource.portableSuccessor.migrations).toEqual([...oldSource.portableSuccessor.migrations,head])
  expect(newSource.sourceDigest).not.toBe(oldSource.sourceDigest)
  expect(newSource.additionalCatalogs).toEqual(oldSource.additionalCatalogs)
  const orderedLock = 'PERFORM id FROM workspaces WHERE id=w FOR SHARE;'
  expect(newSource.sql).toContain('lock_deadline:=clock_timestamp()+lock_wait_ms')
  expect(newSource.sql).toContain(orderedLock)
  expect(oldSource.sql).not.toContain('lock_deadline:=clock_timestamp()+lock_wait_ms')
 })
 it('authenticates the ordered generic collector under a separate release', { timeout: pairedProfileTimeout }, async()=>{
  const {currentReleaseSource}=await import(new URL('installation-release.mjs',directory).href)
  const previous='8353_recording_channel_lock_wait.sql',head='8354_conversation_evidence_collect.sql'
  const [oldSource,newSource]=await Promise.all([currentReleaseSource(previous),currentReleaseSource(head)])
  expect(newSource.portableSuccessor.migrations).toEqual([...oldSource.portableSuccessor.migrations,head])
  expect(newSource.sourceDigest).not.toBe(oldSource.sourceDigest)
  expect(newSource.additionalCatalogs).toEqual(oldSource.additionalCatalogs)
  expect(newSource.sql).toContain('immutable:=array_append(immutable,source)')
  expect(oldSource.sql).not.toContain('immutable:=array_append(immutable,source)')
 })
 it('authenticates the compiled lineage dispatch and preserves the preceding release', { timeout: pairedProfileTimeout }, async()=>{
  const {currentReleaseSource}=await import(new URL('installation-release.mjs',directory).href)
  const previous='8358_office_observation_content_identity.sql',head='8359_conversation_lineage_dispatch.sql'
  const [oldSource,newSource]=await Promise.all([currentReleaseSource(previous),currentReleaseSource(head)])
  expect(newSource.portableSuccessor.migrations).toEqual([...oldSource.portableSuccessor.migrations,head])
  expect(newSource.sourceDigest).not.toBe(oldSource.sourceDigest)
  expect(newSource.additionalCatalogs).toEqual(oldSource.additionalCatalogs)
  expect(newSource.sql).toContain('conversation_context_cost_display_pin_changed')
  expect(newSource.sql).toContain('conversation_fields AS NOT MATERIALIZED')
  expect(oldSource.sql).not.toContain('conversation_fields AS NOT MATERIALIZED')
 })
})

describe('[COMP:api/portable-restore] reviewed Office successors',()=>{
 it('authenticates exact Office routines without replacing the preceding release', {timeout:15_000}, async()=>{
  const releases=await import(new URL('installation-release.mjs',directory).href)
  const office=await import(new URL('installation-authentication-8358.mjs',directory).href)
  expect(releases.hasInstallationRelease('8354_conversation_evidence_collect.sql')).toBe(true)
  expect(releases.hasInstallationRelease(office.migration)).toBe(true)
  const source=await releases.currentReleaseSource(office.migration)
  expect(source.portableSuccessor.migrations.slice(-4)).toEqual(office.officeFunctionSuccessors)
  expect(source.sql).toContain('immutable:=array_append(immutable,source)')
  expect(source.additionalCatalogs.at(-1)).toEqual({scope:{
   functions:['pdf_intake_source_version','pdf_intake_sources_current','lift_pdf_session_scope','office_canonical_file_scope_allows','read_office_observation'],
   tables:[],types:[],triggers:[],
  },sha256:'6e0ef8d6126d228077852d8a8b1a03534ba762678ed3bedae838d9522f59589f'})
 })
 it('pins every successor migration and retains the reviewed finite classification',async()=>{
  const office=await import(new URL('installation-authentication-8358.mjs',directory).href)
  const prior=await import(new URL('installation-authentication-8354.mjs',directory).href)
  const review=await import(new URL('portable-harness-review.mjs',directory).href)
  const classification=review.harnessClassificationFrom8334(await readFile(new URL('portable-restore-roster-8334.json',directory),'utf8'))
  const previous=prior.conversationEvidenceCollectionClassification(classification),current=office.officeFunctionClassification(classification)
  expect(current.ledgerCount).toBe(834)
  expect({...current,ledgerCount:previous.ledgerCount}).toEqual(previous)
  const root=await mkdtemp(join(tmpdir(),'office-release-pins-'));scratch.push(root)
  await mkdir(join(root,'migrations'))
  for(const name of office.officeFunctionSuccessors)await writeFile(join(root,'migrations',name),await readFile(new URL('../../migrations/'+name,directory)))
  await expect(office.readPinnedOfficeMigrations(root)).resolves.toBeUndefined()
  await writeFile(join(root,'migrations',office.officeFunctionSuccessors[0]),'-- unreviewed source')
  await expect(office.readPinnedOfficeMigrations(root)).rejects.toThrow('office_function_migration_changed')
 })
})

describe('[COMP:api/portable-restore] constraint-only connector release',()=>{
 it('authenticates the constraint without changing the 8359 executable verifier', { timeout: pairedProfileTimeout }, async()=>{
  const releases=await import(new URL('installation-release.mjs',directory).href)
  const connector=await import(new URL('installation-authentication-8360.mjs',directory).href)
  const previous='8359_conversation_lineage_dispatch.sql'
  expect(releases.hasInstallationRelease(previous)).toBe(true)
  expect(releases.hasInstallationRelease(connector.migration)).toBe(true)
  const [oldSource,newSource]=await Promise.all([
   releases.currentReleaseSource(previous),releases.currentReleaseSource(connector.migration),
  ])
  expect(newSource.sql).toBe(oldSource.sql)
  expect(newSource.cleanup).toBe(oldSource.cleanup)
  expect(newSource.functions).toBe(oldSource.functions)
  expect(newSource.sourceDigest).not.toBe(oldSource.sourceDigest)
  expect(newSource.portableSuccessor).toEqual({...oldSource.portableSuccessor,migrations:[...oldSource.portableSuccessor.migrations,connector.migration]})
  expect(newSource.additionalCatalogs.slice(0,-1)).toEqual(oldSource.additionalCatalogs)
  expect(newSource.additionalCatalogs.at(-1)).toEqual({scope:{functions:[],tables:['connector_instance'],types:[],triggers:[]},sha256:'dd6b387c166605d72a4d8e4c9d7f3d4008ba078c39069d5c02de22081684bd96'})

 })
 it('refuses altered constraint migration bytes',async()=>{
  const connector=await import(new URL('installation-authentication-8360.mjs',directory).href)
  const root=await mkdtemp(join(tmpdir(),'connector-release-pins-'));scratch.push(root)
  await mkdir(join(root,'migrations'))
  const bytes=await readFile(new URL('../../migrations/'+connector.migration,directory))
  await writeFile(join(root,'migrations',connector.migration),bytes)
  await expect(connector.readPinnedConnectorCredentialsMigration(root)).resolves.toBeUndefined()
  await writeFile(join(root,'migrations',connector.migration),Buffer.concat([bytes,Buffer.from('\n-- changed')]))
  await expect(connector.readPinnedConnectorCredentialsMigration(root)).rejects.toThrow('connector_credentials_migration_changed')
 })
})

describe('[COMP:api/portable-restore] recording authority epochs',()=>{
 it('binds the revised proof and writer triggers to the release and preserves epoch revisions on transfer', { timeout: pairedProfileTimeout }, async()=>{
  const releases=await import(new URL('installation-release.mjs',directory).href)
  const {migration}=await import(new URL('installation-authentication-8361.mjs',directory).href)
  const previous='8360_connector_credentials_type_cloudflare_service_token.sql'
  const [oldSource,newSource,roster,classification]=await Promise.all([
   releases.currentReleaseSource(previous),releases.currentReleaseSource(migration),restore.loadPortableRoster(),builder.currentHeadClassification(),
  ])
  expect(newSource.portableSuccessor.migrations).toEqual([...oldSource.portableSuccessor.migrations,migration])
  expect(newSource.sql).not.toBe(oldSource.sql)
  expect(newSource.sourceDigest).not.toBe(oldSource.sourceDigest)
  expect(newSource.additionalCatalogs.slice(0,-1)).toEqual(oldSource.additionalCatalogs)
  expect(newSource.additionalCatalogs.at(-1).scope).toMatchObject({
   functions:['fence_telegram_recording_authority_change'],tables:['telegram_recording_authority_epochs'],triggers:['telegram_recording_authority_changed'],
  })
  expect(classification.tables.map((entry:{table:string})=>entry.table).sort()).toEqual(Object.keys(roster.tables).sort())
  expect(roster.tables.telegram_recording_authority_epochs).toMatchObject({class:'durable',rule:'F2-authority-epoch'})
  for(const table of ['channels','channel_assistants','channel_integrations'])
   expect(roster.triggers[table+'.telegram_recording_authority_changed']).toMatchObject({class:'suspended:derived-effect'})
 })
})

describe('[COMP:api/portable-restore] finite portable restore roster',()=>{
 // Both release profiles reconstruct and validate their full verifier SQL.
 it('authenticates the workspace-file Page guard and preserves the personal Page predecessor', { timeout: pairedProfileTimeout }, async()=>{
  const {migration}=await import(new URL('installation-authentication-8363.mjs',directory).href)
  const previous='8362_personal_page_publication.sql'
  const releases=await import(new URL('installation-release.mjs',directory).href)
  const [oldSource,newSource]=await Promise.all([
   releases.currentReleaseSource(previous),releases.currentReleaseSource(migration),
  ])
  expect(releases.hasInstallationRelease(previous)).toBe(true)
  expect(releases.hasInstallationRelease(migration)).toBe(true)
  expect(newSource.portableSuccessor.migrations).toEqual([...oldSource.portableSuccessor.migrations,migration])
  expect(newSource.sourceDigest).not.toBe(oldSource.sourceDigest)
  expect(newSource.sql).toContain('workspace_file_page_ancestry_guard_changed')
  expect(oldSource.sql).not.toContain('workspace_file_page_ancestry_guard_changed')
 })
 it('supersedes the file guard proof and authenticates the inventory and channel dialogue readers', { timeout: pairedProfileTimeout }, async()=>{
  const profiles=await import(new URL('installation-release.mjs',directory).href)
  const previous='8378_private_transcript_scope_floor.sql'
  const pageAncestry='8379_shared_page_dependency_leaf_proof.sql'
  const inventory='8380_scope_review_inventory_observation.sql'
  const dialogue='8381_conversation_dialogue_text.sql'
  const [oldSource,newSource]=await Promise.all([profiles.currentReleaseSource(previous),profiles.currentReleaseSource(dialogue)])
  expect(profiles.hasInstallationRelease(pageAncestry)).toBe(true)
  expect(newSource.portableSuccessor.migrations).toEqual([...oldSource.portableSuccessor.migrations,pageAncestry,inventory,dialogue])
  expect(newSource.additionalCatalogs.at(-1).scope.functions).toEqual(['read_conversation_dialogue_text'])
  expect(oldSource.sql).toContain('workspace_file_page_ancestry_guard_changed')
  expect(newSource.sql).not.toContain('workspace_file_page_ancestry_guard_changed')
  expect(newSource.sql).toContain('shared_page_dependency_reader_changed')
  expect(newSource.sql).toContain('shared_page_dependency_guard_changed')
  expect(newSource.sql).toContain('scope_review_inventory_reader_changed')
  expect(newSource.sourceDigest).not.toBe(oldSource.sourceDigest)
 })
 it('authenticates the two Teams archive releases and transfers only durable selection data', {timeout:30_000}, async()=>{
  const {archiveChatsRelease,archiveSubscriptionsRelease}=await import(new URL('installation-authentication-8365.mjs',directory).href)
  const releases=await import(new URL('installation-release.mjs',directory).href)
  const [oldSource,chatSource,subSource,roster]=await Promise.all([
   releases.currentReleaseSource('8363_workspace_file_page_ancestry.sql'), releases.currentReleaseSource(archiveChatsRelease.migration),
   releases.currentReleaseSource(archiveSubscriptionsRelease.migration), restore.loadPortableRoster(),
  ])
  expect(chatSource.portableSuccessor.migrations).toEqual([...oldSource.portableSuccessor.migrations,archiveChatsRelease.migration])
  expect(subSource.portableSuccessor.migrations).toEqual([...chatSource.portableSuccessor.migrations,archiveSubscriptionsRelease.migration])
  expect(subSource.additionalCatalogs.slice(0,-2)).toEqual(oldSource.additionalCatalogs)
  expect(subSource.additionalCatalogs.slice(-2).map((c:{scope:{tables:string[]}})=>c.scope.tables)).toEqual([
   ['ingest_outbox','msgraph_archive_accounts','msgraph_archive_chats','msgraph_archive_deletions'],['msgraph_archive_subscriptions'],
  ])
  expect(roster.tables.msgraph_archive_subscriptions).toEqual({class:'derived',rule:'D-teams-subscription'})
  expect(roster.tables.msgraph_archive_chats.stripOnTransfer).toEqual(['lease_id','lease_until','next_link','scan_started_at','last_sync_at','last_error'])
  for(const table of ['msgraph_archive_accounts','msgraph_archive_chats','msgraph_archive_deletions'])
   expect(roster.tables[table].class).toBe('durable')
 })
 it('authenticates the schedule handoff trigger after the Teams archive and suspends it during restore', { timeout: pairedProfileTimeout }, async()=>{
  const {migration}=await import(new URL('installation-authentication-8366.mjs',directory).href)
  const releases=await import(new URL('installation-release.mjs',directory).href)
  const [roster,oldSource,newSource]=await Promise.all([
   restore.loadPortableRoster(),
   releases.currentReleaseSource('8365_msgraph_archive_subscriptions.sql'),releases.currentReleaseSource(migration),
  ])
  expect(newSource.portableSuccessor.migrations).toEqual([...oldSource.portableSuccessor.migrations,migration])
  expect(newSource.sourceDigest).not.toBe(oldSource.sourceDigest)
  const name='retire_reviewed_workflow_firing_rows'
  expect(newSource.additionalCatalogs).toEqual([...oldSource.additionalCatalogs,expect.objectContaining({
   scope:{functions:[name],tables:[],types:[],triggers:[name]},sha256:expect.stringMatching(/^[0-9a-f]{64}$/),
  })])
  expect(roster.triggers[`workflows.${name}`]).toMatchObject({class:'suspended:derived-effect',events:['update']})
 })
 it('binds both recent dialogue releases and the department owner-edge successor', { timeout: pairedProfileTimeout }, async()=>{
  const {migration:predecessor}=await import(new URL('installation-authentication-8366.mjs',directory).href)
  const privateHead='8367_private_transcript_recent_window.sql',nativeHead='8368_recent_native_dialogue.sql'
  const releases=await import(new URL('installation-release.mjs',directory).href)
  const cascadeHead='8369_department_owner_edge_cascade.sql'
  const [privateSource,nativeSource,cascadeSource]=await Promise.all([
   releases.currentReleaseSource(privateHead),releases.currentReleaseSource(nativeHead), releases.currentReleaseSource(cascadeHead),
  ])
  expect(privateSource.portableSuccessor.migrations.slice(-2)).toEqual([predecessor,privateHead])
  expect(nativeSource.portableSuccessor.migrations).toEqual([...privateSource.portableSuccessor.migrations,nativeHead])
  expect(nativeSource.sourceDigest).not.toBe(privateSource.sourceDigest)
  expect(nativeSource.additionalCatalogs.slice(0,-1)).toEqual(privateSource.additionalCatalogs)
  expect(nativeSource.additionalCatalogs.slice(-2)).toEqual([
   ['capture_private_transcript','read_private_legacy_history','read_private_session_display'],
   ['capture_recent_native_dialogue','recent_native_dialogue_content'],
  ].map(functions=>({scope:{functions,tables:[],types:[],triggers:[]},sha256:expect.stringMatching(/^[0-9a-f]{64}$/)})))
  expect(cascadeSource.portableSuccessor.migrations).toEqual([...nativeSource.portableSuccessor.migrations,cascadeHead])
  expect(cascadeSource.additionalCatalogs).toEqual([...nativeSource.additionalCatalogs,expect.objectContaining({
   scope:{functions:['guard_department_owner_edge'],tables:[],types:[],triggers:['department_edges_owner_guard']},
  })])
 })
 it('binds the participant addition signal and classifies verified mailbox grants', { timeout: pairedProfileTimeout }, async()=>{
  const releases=await import(new URL('installation-release.mjs',directory).href)
  const head='8370_project_member_added_signal.sql'
  const [previous,current,roster,classification]=await Promise.all([
   releases.currentReleaseSource('8369_department_owner_edge_cascade.sql'),releases.currentReleaseSource(head),
   restore.loadPortableRoster(),builder.currentHeadClassification(),
  ])
  expect(current.portableSuccessor.migrations).toEqual([...previous.portableSuccessor.migrations,head])
  expect(current.additionalCatalogs).toEqual([...previous.additionalCatalogs,expect.objectContaining({
   scope:{functions:['advance_admission_authority_policy'],tables:[],types:[],triggers:['department_assistant_audience_changed','workspace_admission_authority']},
  })])
  expect(roster.tables.verified_email_oauth_grants.rule).toBe('D-mailbox-oauth')
  expect(roster.tables.auth_sessions.stripOnTransfer).toContain('verified_mailbox')
  expect(classification.ledgerCount).toBe(roster.inventory.ledgerCount)
 })
 it('authenticates the Telegram continuity and receipt index releases without transferring recovered input authority', { timeout: pairedProfileTimeout }, async () => {
  const releases=await import(new URL('installation-release.mjs',directory).href)
  const heads=['8372_conversation_selector_evidence.sql','8373_telegram_group_input_continuity.sql','8374_telegram_recording_receipt_identity.sql']
  const [previous,continuity,recorder]=await Promise.all(heads.map(head=>releases.currentReleaseSource(head)))
  expect(continuity.portableSuccessor.migrations).toEqual([...previous.portableSuccessor.migrations,heads[1]])
  expect(recorder.portableSuccessor.migrations).toEqual([...continuity.portableSuccessor.migrations,heads[2]])
  expect(continuity.additionalCatalogs).toEqual([...previous.additionalCatalogs,expect.objectContaining({
   scope:{functions:['telegram_group_input_approval_set'],tables:['telegram_group_input_continuity'],types:[],triggers:[]},
  })])
  expect(recorder.additionalCatalogs).toEqual([...continuity.additionalCatalogs,expect.objectContaining({
   scope:{functions:[],tables:['channel_recording_recovery_receipts'],types:[],triggers:[]},
  })])
  const roster=await restore.loadPortableRoster()
  expect(roster.tables.telegram_group_input_continuity).toEqual({class:'derived',rule:'D-telegram-input-continuity'})
  expect(roster.tables.channel_recording_recovery_receipts).toEqual({class:'durable',rule:'F1-durable-fact'})
 })
 it('binds the assistant and channel policies and shared Project guard to their own release', {timeout:pairedProfileTimeout}, async()=>{
  const releases=await import(new URL('installation-release.mjs',directory).href)
  const head='8375_assistant_member_visibility.sql'
  const [previous,current]=await Promise.all([releases.currentReleaseSource('8374_telegram_recording_receipt_identity.sql'),releases.currentReleaseSource(head)])
  expect(current.portableSuccessor.migrations).toEqual([...previous.portableSuccessor.migrations,head])
  expect(current.additionalCatalogs).toEqual([...previous.additionalCatalogs,{
   scope:{functions:['assistant_visible_to_member','project_shared_check_principal'],tables:['assistants','channel_assistants'],types:[],triggers:[]},sha256:expect.stringMatching(/^[0-9a-f]{64}$/),
  }])
 })
 it('binds the member-visible worker status reader to its own release', {timeout:pairedProfileTimeout}, async()=>{
  const releases=await import(new URL('installation-release.mjs',directory).href)
  const head='8376_member_worker_run_status.sql'
  const [previous,current]=await Promise.all([releases.currentReleaseSource('8375_assistant_member_visibility.sql'),releases.currentReleaseSource(head)])
  expect(current.portableSuccessor.migrations).toEqual([...previous.portableSuccessor.migrations,head])
  expect(current.additionalCatalogs).toEqual([...previous.additionalCatalogs,{
   scope:{functions:['read_member_worker_status'],tables:[],types:[],triggers:[]},sha256:expect.stringMatching(/^[0-9a-f]{64}$/),
  }])
 })
 it('authenticates the workspace Home department policy and writer at their release', {timeout:pairedProfileTimeout}, async()=>{
  const releases=await import(new URL('installation-release.mjs',directory).href)
  const head='8405_workspace_home_department_policy.sql'
  const [previous,current]=await Promise.all([releases.currentReleaseSource('8404_recorded_workflow_proposals.sql'),releases.currentReleaseSource(head)])
  expect(current.portableSuccessor.migrations).toEqual([...previous.portableSuccessor.migrations,head])
  expect(current.additionalCatalogs).toEqual([...previous.additionalCatalogs,{
   scope:{
    functions:['department_home_policy','department_set_home_policy','department_set_home','guard_department_home_command'],
    tables:['workspace_home_department_policies'],types:[],triggers:['workspace_member_home_command_guard'],
   },sha256:expect.stringMatching(/^[0-9a-f]{64}$/),
  }])
 })
 it('authenticates private Memory record lineage without changing historical verifiers', {timeout:pairedProfileTimeout}, async()=>{
  const releases=await import(new URL('installation-release.mjs',directory).href)
  const head='8406_private_memory_record_lineage.sql'
  const [previous,current]=await Promise.all([releases.currentReleaseSource('8405_workspace_home_department_policy.sql'),releases.currentReleaseSource(head)])
  expect(current.portableSuccessor.migrations).toEqual([...previous.portableSuccessor.migrations,head])
  expect(current.additionalCatalogs).toEqual(previous.additionalCatalogs)
  expect(current.sourceDigest).not.toBe(previous.sourceDigest)
  const check='snapshot:=public.read_admitted_application_field_snapshot(w,node.id,node.version);'
  expect(previous.sql.split(check)).toHaveLength(1)
  expect(current.sql.split(check)).toHaveLength(3)
 })
 it('retains the quota fallback and private Memory verifiers when installing the Page project floor', {timeout:pairedProfileTimeout}, async()=>{
  const releases=await import(new URL('installation-release.mjs',directory).href)
  const head='8408_page_project_placement.sql'
  const [previous,current]=await Promise.all([releases.currentReleaseSource('8407_custom_llm_quota_fallback.sql'),releases.currentReleaseSource(head)])
  expect(current.portableSuccessor.migrations.slice(-3)).toEqual(['8406_private_memory_record_lineage.sql','8407_custom_llm_quota_fallback.sql',head])
  expect(current.additionalCatalogs.at(-2)).toEqual(previous.additionalCatalogs.at(-1))
  expect(current.portableSuccessor.migrations).toEqual([...previous.portableSuccessor.migrations,head])
  expect(current.sql).toEqual(previous.sql)
  expect(current.additionalCatalogs.at(-1).scope.triggers).toEqual(['saved_views_shared_project_guard','page_collection_edges'])
 })
 it('authenticates the personal Coding Plan table after the Page floor without transferring credentials', {timeout:pairedProfileTimeout}, async()=>{
  const releases=await import(new URL('installation-release.mjs',directory).href)
  const head='8409_personal_qwen_coding_plan.sql'
  const [previous,current]=await Promise.all([releases.currentReleaseSource('8408_page_project_placement.sql'),releases.currentReleaseSource(head)])
  expect(current.portableSuccessor.migrations).toEqual([...previous.portableSuccessor.migrations,head])
  expect(current.additionalCatalogs).toEqual([...previous.additionalCatalogs,expect.objectContaining({
   scope:{tables:['personal_qwen_coding_plan'],functions:[],types:[],triggers:[]},
  })])
  expect((await restore.loadPortableRoster()).tables.personal_qwen_coding_plan).toEqual({class:'derived',rule:'D-personal-qwen-plan'})
 })
 it('appends workspace Token Plan storage without changing the previous release', {timeout:pairedProfileTimeout}, async()=>{
  const releases=await import(new URL('installation-release.mjs',directory).href)
  const head='8410_workspace_aliyun_token_plan.sql'
  const [previous,current]=await Promise.all([releases.currentReleaseSource('8409_personal_qwen_coding_plan.sql'),releases.currentReleaseSource(head)])
  expect(current.portableSuccessor.migrations).toEqual([...previous.portableSuccessor.migrations,head])
  expect(current.additionalCatalogs.at(-1).scope.tables).toEqual(['workspace_aliyun_token_plan'])
 })
 it('authenticates the batched external dependency reader after the workspace Token Plan', {timeout:pairedProfileTimeout}, async()=>{
  const releases=await import(new URL('installation-release.mjs',directory).href)
  const head='8411_batched_external_source_dependencies.sql'
  const [previous,current]=await Promise.all([releases.currentReleaseSource('8410_workspace_aliyun_token_plan.sql'),releases.currentReleaseSource(head)])
  expect(current.portableSuccessor.migrations).toEqual([...previous.portableSuccessor.migrations,head])
  expect(current.additionalCatalogs).toEqual([...previous.additionalCatalogs,expect.objectContaining({
   scope:{functions:['read_admitted_external_source_dependencies_before_fields'],tables:[],types:[],triggers:[]},
  })])
 })
 it('keeps model fallback consent installation-local after the external dependency release', {timeout:pairedProfileTimeout}, async()=>{
  const releases=await import(new URL('installation-release.mjs',directory).href)
  const head='8412_model_profile_fallback.sql'
  const [previous,current]=await Promise.all([releases.currentReleaseSource('8411_batched_external_source_dependencies.sql'),releases.currentReleaseSource(head)])
  expect(current.portableSuccessor.migrations).toEqual([...previous.portableSuccessor.migrations,head])
  const profileCatalog = (source: typeof current) => source.additionalCatalogs.find((entry: { scope: { tables: string[] } }) =>
    entry.scope.tables.includes('workspace_custom_llm_profiles'))
  expect(profileCatalog(previous).sha256).toBe('c6d8676500a927ae257c7e6afc7d529cbc15035484dec0cd96e95b8b6499f31f')
  expect(profileCatalog(current).sha256).toBe('ec35598d812cd8038dadff94283a840ce952ba83867b7559c39b2971d595ebf7')
  expect(current.additionalCatalogs.at(-1).scope.tables).toEqual(['model_profile_fallbacks','workspace_custom_llm_endpoints'])
  expect((await restore.loadPortableRoster()).tables.model_profile_fallbacks).toEqual({class:'derived',rule:'D-model-fallback'})
 })
 it('preserves service modes and their immutable update guard on restore', {timeout:pairedProfileTimeout}, async()=>{
  const releases=await import(new URL('installation-release.mjs',directory).href)
  const head='8413_external_service_membership.sql'
  const [previous,current]=await Promise.all([releases.currentReleaseSource('8412_model_profile_fallback.sql'),releases.currentReleaseSource(head)])
  expect(current.portableSuccessor.migrations).toEqual([...previous.portableSuccessor.migrations,head])
  expect(current.additionalCatalogs.at(-1).scope).toEqual({
   functions:['external_service_mode_guard'],tables:['external_services'],types:[],triggers:['external_service_mode_guard'],
  })
  const roster=await restore.loadPortableRoster()
  expect(roster.triggers['external_services.external_service_mode_guard']).toMatchObject({class:'fires',events:['update']})
 })
 it('authenticates the directory email consent guard and keeps it active during restore', {timeout:pairedProfileTimeout}, async()=>{
  const releases=await import(new URL('installation-release.mjs',directory).href)
  const head='8414_directory_email_consent.sql'
  const [previous,current]=await Promise.all([releases.currentReleaseSource('8413_external_service_membership.sql'),releases.currentReleaseSource(head)])
  expect(current.portableSuccessor.migrations).toEqual([...previous.portableSuccessor.migrations,head])
  expect(current.additionalCatalogs).toEqual([...previous.additionalCatalogs,expect.objectContaining({
   scope:{functions:['directory_email_consent_guard'],tables:['oauth_authorizations'],types:[],triggers:['directory_email_consent_guard']},
  })])
  const roster=await restore.loadPortableRoster()
  expect(roster.triggers['oauth_authorizations.directory_email_consent_guard']).toMatchObject({class:'fires',events:['update']})
 })
 it('classifies every inventoried table exactly once with a reviewed rule',async()=>{
  const roster=await restore.loadPortableRoster()
  const entries=Object.entries(roster.tables) as [string,{class:string;rule:string;slots?:string[];forceRls?:unknown;generated?:string[];identity?:string[]}][]
  expect(entries).toHaveLength(628)
  expect(roster.tables.workspace_aliyun_token_plan).toEqual({class:'derived',rule:'D-workspace-aliyun-plan'})
  expect(roster.tables.recorded_workflow_proposals).toEqual({class:'derived',rule:'D-recorded-workflow-proposal'})
  expect(roster.counts).toMatchObject({tables:628,derived:29,rederived:1,rebound:2,durable:596,regprocedureSlots:4,forceRls:11,generatedTables:5,identityTables:4,sequences:6})
  expect(roster.tables.workspace_home_department_policies).toEqual({class:'durable',rule:'F1-durable-fact'})
  expect(roster.triggers['workspace_members.workspace_member_home_command_guard']).toMatchObject({class:'suspended:origin-validator'})
  expect(roster.tables.workspace_mcp_dispatch).toEqual({class:'durable',rule:'F1-durable-fact'})
  expect(roster.triggers['workspace_mcp_runs.workspace_mcp_dispatch_sync']).toMatchObject({class:'suspended:derived-effect'})
  for(const [,entry] of entries)expect(Object.keys(roster.rules)).toContain(entry.rule)
  expect(entries.filter(([,entry])=>entry.class==='derived').map(([name])=>name).sort()).toEqual(
   ['_migrations','conversation_envelope_backfill_checkpoint','conversation_settings_transitions','crm_erasure_journal_targets',
    'crm_import_csv_index_chunks','crm_import_csv_indexes','native_memory_query_write_intents','native_retained_contract_helpers','native_turn_contract_helpers','native_turn_contract_witness','private_session_display_contract',
    'model_profile_fallbacks','personal_qwen_coding_plan','workspace_aliyun_token_plan','recorded_workflow_proposals','verified_email_oauth_grants','msgraph_archive_subscriptions','telegram_group_input_continuity',...crmSummaryProjections,crmSummaryCredentials].sort())
  for(const name of crmSummaryProjections)expect(roster.tables[name]).toEqual({class:'derived',rule:'D10-crm-summary-projection'})
  for(const name of crmSummaryDurableFacts)expect(roster.tables[name]).toEqual({class:'durable',rule:'F1-durable-fact'})
  expect(roster.tables[crmSummaryCredentials]).toEqual({class:'derived',rule:'D11-crm-summary-credential'})
  expect(roster.tables.native_memory_query_write_intents).toEqual({class:'derived',rule:'D8-transaction-scratch',transactionBound:['transaction_id']})
  // 8276 registry-guard witness: installation-derived, re-recorded after import.
  expect(roster.tables.native_turn_contract_witness).toEqual({class:'derived',rule:'D7-contract-witness'})
  expect(Object.fromEntries(entries.filter(([,entry])=>entry.slots).map(([name,entry])=>[name,entry.slots]))).toEqual({
   application_native_configuration_operations:['apply_handler'],
   application_native_field_contracts:['metadata_reader','catalog_reader','configuration_reader']})
  expect(entries.filter(([,entry])=>entry.rule==='F2-authority-epoch').map(([name])=>name).sort()).toEqual(
   ['application_native_crm_configuration_epochs','application_policy_contract_epoch','application_policy_workspace_epochs','ledger_epoch','telegram_recording_authority_epochs',...crmSummaryEpochs].sort())
  expect(roster.inventoryOverrides).toEqual({native_conversation_conversion_pending:'D6-enrollment-maintenance'})
 })
 it('pins the 8273 release-cohort roster used by the existing-brain transfer',async()=>{
  const embedded=await import(new URL('../../../scripts/conversation-store/pglite-portable-source.mjs',import.meta.url).href)
  const cohort=await embedded.loadCohortRoster(),head=await restore.loadPortableRoster()
  expect(cohort.digest).toBe(embedded.embeddedTransferCohort.rosterSha256)
  expect(cohort.counts).toMatchObject({tables:564,derived:5,rederived:1,rebound:2,durable:556})
  expect(Object.keys(head.tables).filter(name=>!cohort.tables[name]).sort()).toEqual([
   'department_project_browse_members','department_project_placements','department_project_roster_events','owned_workspace_department_project_cutovers','owned_workspace_project_focus_cleanup','owned_workspace_project_provision_receipts','owned_workspace_retired_project_audit_events','owned_workspace_retired_project_ids','owned_workspace_task_focus_moves','project_department_split_plans',
   'conversation_envelope_backfill_checkpoint','conversation_envelopes','conversation_legacy_history_enrollments',
   'conversation_message_quarantine','conversation_participants','conversation_settings_transitions',
   'conversation_visibility_audit','conversation_visibility_notices','native_memory_query_write_intents','native_turn_completions','native_turn_contract_witness','workspace_mcp_dispatch',
   'crm_import_csv_index_chunks','crm_import_csv_indexes',...crmSummaryProjections,...crmSummaryDurableFacts,...crmSummaryEpochs,crmSummaryCredentials,
   'project_harness_products','project_harness_components','project_harness_revisions','project_harness_approvals',
   'project_harness_runs','project_harness_evidence','project_harness_execution_audit','telegram_recording_authority_epochs','telegram_group_input_continuity','recorded_workflow_proposals',
   'msgraph_archive_accounts','msgraph_archive_chats','msgraph_archive_deletions','msgraph_archive_subscriptions','verified_email_oauth_grants','workspace_home_department_policies','personal_qwen_coding_plan','workspace_aliyun_token_plan','model_profile_fallbacks'].sort())
  const forcedAtCohortOnly=['page_link_aliases','realtime_thread_targets','task_candidates','task_rules','task_tombstones','workspace_brand_versions','workspace_brands','workspace_link_aliases']
  const changed=['auth_sessions',...forcedAtCohortOnly,...Object.keys(portableOwnerPolicies),'episode_extraction_items',...portableLegacyConversionTables].sort()
  expect(Object.keys(cohort.tables).filter(name=>JSON.stringify(cohort.tables[name])!==JSON.stringify(head.tables[name])).sort()).toEqual(changed)
  for(const name of forcedAtCohortOnly){
   expect(cohort.tables[name].forceRls).toMatchObject({access:'system'});expect(head.tables[name].forceRls).toBeUndefined()
   const {forceRls:_retired,...rest}=cohort.tables[name];expect(head.tables[name]).toEqual(rest)
  }
  for(const [table,policy] of Object.entries(portableOwnerPolicies)){
   expect(cohort.tables[table].forceRls).toMatchObject({access:'system'})
   expect(head.tables[table].forceRls).toMatchObject({access:'owner',policy})
  }
  for(const [table,fields] of Object.entries(restoreStrippedFields as Record<string,Record<string,string>>))expect(head.tables[table].stripOnTransfer).toEqual(Object.keys(fields))
  for(const table of portableLegacyConversionTables)expect(head.tables[table].excludeCompiledRecords).toBe(true)
  for(const [name,trigger] of Object.entries(cohort.triggers))expect(head.triggers[name]).toEqual(trigger)
  expect(head.triggers['sessions.zzzz_conversation_envelope']).toMatchObject({class:'suspended:derived-effect'})
 })
 it('binds the roster to the current shipped chain and still refuses unknown or missing tables',async()=>{
  const roster=await restore.loadPortableRoster()
  // The committed roster is bound to the current shipped chain: a new migration must regenerate it.
  const shipped=await restore.shippedMigrationSet()
  expect(roster.inventory).toMatchObject({ledgerCount:shipped.length,ledgerHead:shipped.at(-1)})
  const names=Object.keys(roster.tables)
  const catalog=(tables:string[])=>({getTransactionStatus:()=>'I',async query(){return{rows:tables.map(relname=>({relname,force_rls:Boolean(roster.tables[relname]?.forceRls)}))}}})
  await expect(restore.verifyCatalogRoster(catalog([...names,'unreviewed_fact']),roster)).rejects.toMatchObject({code:'portable_restore_unknown_table'})
  // A head roster never accepts a catalog without the 8276 witness (or any other reviewed table).
  await expect(restore.verifyCatalogRoster(catalog(names.filter(name=>name!=='native_turn_contract_witness')),roster)).rejects.toMatchObject({code:'portable_restore_roster_table_missing'})
  // The builder refuses an inventory reviewed against a different ledger length.
  const chain=(entries:number)=>({async query(sql:string){return{rows:sql.includes('_migrations')?Array.from({length:entries},(_,index)=>({name:String(index).padStart(4,'0')+'.sql'})):[]}}})
  await expect(builder.buildRoster(chain(758),{format:1,tables:[],ledgerCount:759})).rejects.toThrow('portable_roster_ledger_drift')
 })
 it('discovers archived migrations before transfer and preserves raw historical prefix snapshots',async()=>{
  const checkout=await mkdtemp(join(tmpdir(),'portable-archive-discovery-'));scratch.push(checkout)
  const sourceRoot=join(checkout,'packages/api')
  const migrations=join(sourceRoot,'migrations'),head='8372_fixture.sql'
  await mkdir(migrations,{recursive:true})
  await writeFile(join(migrations,head),'SELECT 1;')
  expect(await restore.shippedMigrationSet({sourceRoot})).toEqual([head])
  const archive=join(sourceRoot,'scripts/legacy-migrations')
  await cp(new URL('../legacy-migrations/',directory),archive,{recursive:true})
  const names=(await readFile(join(archive,'manifest.txt'),'utf8')).trimEnd().split('\n').map(row=>row.split(' ')[2])
  // Import in a cold process: the release compiler used to read archived SQL
  // during ESM initialization, before discovery could restore it.
  await cp(directory,join(sourceRoot,'scripts/conversation-store'),{recursive:true})
  await cp(new URL('../restore-legacy-migrations.mjs',directory),join(sourceRoot,'scripts/restore-legacy-migrations.mjs'))
  await symlink(new URL('../../../../scripts/',directory),join(checkout,'scripts'),'junction')
  const output=execFileSync(process.execPath,['--input-type=module','-e',
   "import {shippedMigrationSet} from './scripts/conversation-store/portable-restore.mjs'; console.log(JSON.stringify(await shippedMigrationSet()))"],
   {cwd:sourceRoot,encoding:'utf8',env:{PATH:''}})
  expect(JSON.parse(output)).toEqual([...names,head].sort())
  const embedded=await import(new URL('pglite-portable-source.mjs',directory).href)
  expect(await embedded.cohortMigrationSet({sourceRoot})).toEqual(names.filter(name=>name<=embedded.embeddedTransferCohort.through))
 })
 it('names every trigger class, keeps validators firing and leaves the reference graph acyclic',async()=>{
  const roster=await restore.loadPortableRoster()
  const classes=new Set(Object.values(roster.triggers as Record<string,{class:string}>).map(trigger=>trigger.class))
  for(const value of classes)expect(Object.keys(roster.triggerRules)).toContain(value)
  // Recovery capture always fires; it is inert because import never enables capture.
  for(const [key,trigger] of Object.entries(roster.triggers as Record<string,{class:string}>))if(key.endsWith('.crm_recovery_capture'))expect(trigger.class).toBe('fires:recovery-capture')
  expect(Object.values(roster.triggers as Record<string,{class:string}>).filter(trigger=>trigger.class==='fires').length).toBeGreaterThan(roster.counts.suspendedTriggers)
  for(const reference of roster.deferredReferences)expect(roster.tables[reference.table].class).not.toBe('derived')
 })
 it('suspends every reviewed origin stamp, including the 8063 lease stamp, in the head and the 8273 cohort roster',async()=>{
  const embedded=await import(new URL('../../../scripts/conversation-store/pglite-portable-source.mjs',import.meta.url).href)
  const head=await restore.loadPortableRoster(),cohort=await embedded.loadCohortRoster()
  for(const roster of [head,cohort]){
   const triggers=roster.triggers as Record<string,{class:string;events:string[]}>
   const expectedStamps=roster===head?[...builder.originStamps,...crmSummaryOriginStamps,'project_shared_members.aa_department_project_roster','project_shared_owners.aa_department_project_owner','workflows.capture_native_workflow_scope']:[...builder.originStamps]
   // A released lease leaves last_turn_lease_token behind; firing the INSERT branch would overwrite it with NULL.
   expect(triggers['sessions.remember_native_session_turn_lease']).toMatchObject({class:'suspended:origin-stamp',function:'remember_native_session_turn_lease()'})
   expect(roster.originStamps).toEqual(expectedStamps);expect(roster.fixpointStamps).toEqual([...builder.fixpointStamps])
   expect(Object.entries(triggers).filter(([,trigger])=>trigger.class==='suspended:origin-stamp').map(([key])=>key).sort()).toEqual(expectedStamps.sort())
   // A fixpoint stamp is not an origin stamp; its validation may still be origin-bound or read a placeholder.
   for(const key of builder.fixpointStamps)expect(triggers[key].class).not.toBe('suspended:origin-stamp')
   for(const key of expectedStamps)expect(triggers[key].events).toContain('insert')
  }
  expect(head.counts.suspendedTriggers).toBe(419);expect(cohort.counts.suspendedTriggers).toBe(344)
  expect(head.originStamps).toHaveLength(68);expect(builder.originStamps).toHaveLength(62);expect(builder.fixpointStamps).toHaveLength(17)
  expect(new Set([...builder.originStamps,...builder.fixpointStamps]).size).toBe(79)
  expect(cohort.inventory).toMatchObject({ledgerCount:756,ledgerHead:embedded.embeddedTransferCohort.through})
  expect(builder.cohortRosters[embedded.embeddedTransferCohort.through]).toBe(embedded.embeddedTransferCohort.rosterFile)
 })
 it('classifies every validator that fires during import and orders structural reads first',async()=>{
  const embedded=await import(new URL('../../../scripts/conversation-store/pglite-portable-source.mjs',import.meta.url).href)
  const head=await restore.loadPortableRoster(),cohort=await embedded.loadCohortRoster()
  for(const roster of [head,cohort]){
   const triggers=roster.triggers as Record<string,{class:string;function:string}>
   const afterCohortOrigin = 'require_conversation_record_retention_current'
   const afterCohortStructural = 'lock_conversation_anchor_policy_change'
   expect(roster.originValidators).toEqual(roster === head ? [...builder.originValidators,'guard_parked_department_project','guard_native_department_project_scope','require_department_project_after_cutover','require_native_department_project_capability','guard_department_home_command'] : (builder.originValidators as readonly string[]).filter(name => name !== afterCohortOrigin))
   expect(roster.structuralValidators).toEqual(roster === head
    ? [...builder.structuralValidators, 'protect_configured_task_receipt', ...crmSummaryStructuralValidators,'guard_native_department_project_floor']
    : (builder.structuralValidators as readonly string[]).filter(name => name !== afterCohortStructural))
   // The refused families: issuer checks under the nil import actor, linked rosters, goal scope, access migration.
   for(const key of ['application_clients.application_client_guard','application_access_grants.application_grant_guard','teamspace_members.teamspace_members_linked_roster_immutable',
    'workflow_runs.workflow_goal_scope_guard','workspace_access_migration_items.access_migration_guard','brain_row_versions.crm_privacy_write_admission'])
    expect(triggers[key].class).toBe('suspended:origin-validator')
   // A Team-bound session is inserted with its deferred context_group_id NULL.
   expect(triggers['sessions.sessions_context_binding_valid'].class).toBe('suspended:restoration-placeholder')
   // Structural checks keep firing, and pair invariants run once over the complete set.
   for(const key of ['tasks.tasks_responsibility_workspace_match_trg','native_turn_frames.native_turn_frame_pair','entities.crm_privacy_write_admission','memories.memories_context_scope_valid'])expect(triggers[key].class).toBe('fires')
   expect(triggers['scope_derivation_sources.scope_derivation_sources_retention'].class).toBe('suspended:contract-window')
   for(const {table,reads} of roster.validatorOrder as {table:string;reads:string[]}[])for(const read of reads)expect(roster.tables[read].class).not.toBe('derived')
  }
  expect(new Set([...builder.originValidators,...builder.structuralValidators]).size).toBe(builder.originValidators.length+builder.structuralValidators.length)
  expect(builder.readsRestorationPlaceholder('BEGIN IF NEW.context_group_id IS NOT NULL THEN RAISE EXCEPTION \'x\'; END IF; RETURN NEW; END',['context_group_id'])).toBe(true)
  expect(builder.readsRestorationPlaceholder("BEGIN IF to_jsonb(NEW)->>'a' IS NULL THEN RETURN NEW; END IF; RETURN NEW; END",['b'])).toBe(true)
  expect(builder.readsRestorationPlaceholder("BEGIN IF NEW.visibility='workspace' THEN RAISE EXCEPTION 'NEW row'; END IF; RETURN NEW; END",['context_group_id'])).toBe(false)
  expect(builder.tablesReadBy('BEGIN PERFORM 1 FROM public.workspaces w JOIN workspace_members m ON true, unnest(x) FROM jsonb_array_elements(y); END')).toEqual(['workspaces','workspace_members'])
 })
 it('detects every way a BEFORE INSERT body can change the inserted row',()=>{
  // The 8063 body, a validator that only compares, and the other reviewed shapes.
  expect(builder.assignsInsertedRow("BEGIN\n IF TG_OP='INSERT' THEN NEW.last_turn_lease_token:=NEW.turn_lease_token;\n END IF; RETURN NEW; END")).toBe(true)
  expect(builder.assignsInsertedRow("BEGIN IF NEW.status = 'revoked' AND NEW.id<>OLD.id THEN RAISE EXCEPTION 'x'; END IF; RETURN NEW; END")).toBe(false)
  expect(builder.assignsInsertedRow('BEGIN SELECT f.compartments, f.project_ids INTO NEW.compartments, NEW.project_ids FROM t f; RETURN NEW; END')).toBe(true)
  expect(builder.assignsInsertedRow('BEGIN SELECT x INTO y FROM t WHERE t.id=NEW.id; RETURN NEW; END')).toBe(false)
  expect(builder.assignsInsertedRow("BEGIN IF a THEN NEW.scope_held=true; END IF; RETURN NEW; END")).toBe(true)
  expect(builder.assignsInsertedRow('BEGIN NEW := jsonb_populate_record(NEW,x); RETURN NEW; END')).toBe(true)
  expect(builder.assignsInsertedRow('BEGIN RETURN COALESCE(NEW, OLD); END')).toBe(true)
  expect(builder.assignsInsertedRow('BEGIN -- NEW.x := 1;\n RETURN NEW; END')).toBe(false)
 })
 it('breaks reference cycles only at nullable references and refuses an unbreakable cycle',()=>{
  const edge=(child:string,parent:string,nullable:boolean,conname=child+'_'+parent)=>({child,parent,conname,columns:[parent+'_id'],nullable:[nullable]})
  const deferred=builder.chooseDeferredReferences([edge('users','workspaces',true),edge('workspaces','users',false),edge('sessions','workspaces',false)])
  expect(deferred).toEqual([{table:'users',constraint:'users_workspaces',parent:'workspaces',columns:['workspaces_id']}])
  expect(()=>builder.chooseDeferredReferences([edge('a','b',false),edge('b','a',false)])).toThrow('portable_roster_unbreakable_reference_cycle')
  expect(builder.stronglyConnected([edge('a','b',true),edge('b','c',true)])).toEqual([])
 })
 it('compares registry identity by signature roster only, never by installation-local records',()=>{
  const source=[{signature:'a()',record:'(1,a)'},{signature:'b()',record:'(2,b)'}]
  expect(record.compareExecutableRegistryRosters(source,[{signature:'a()',record:'(9,a)'},{signature:'b()',record:'(8,b)'}])).toBe(2)
  expect(()=>record.compareExecutableRegistryRosters(source,[{signature:'a()',record:'(9,a)'}])).toThrow('portable_restore_derived_roster_mismatch')
  expect(()=>record.compareExecutableRegistryRosters([{signature:'a()',record:'not a record'}],source)).toThrow('executable_registry_proof_malformed')
  expect(record.executableRegistryProofSql).toContain('native_turn_contract_helpers')
 })
})

describe('[COMP:api/portable-restore] archive authentication before any target query',()=>{
 async function archive(edit:(manifest:Record<string,any>)=>void=()=>{}){
  const root=await mkdtemp(join(tmpdir(),'portable-unit-'));scratch.push(root)
  const key=randomBytes(32),roster=await restore.loadPortableRoster()
  const durable=Object.entries(roster.tables as Record<string,{class:string}>).filter(([,entry])=>entry.class!=='derived').map(([name])=>name).sort()
  const manifest:Record<string,any>={format:restore.portableArchiveFormat,roster:{digest:roster.digest},
   tables:durable.map(name=>({name,file:null,rows:0,lineSha256:sha(''),recordSha256:sha('')}))}
  edit(manifest)
  await mkdir(join(root,'archive'));await sealJson(manifest,join(root,'archive','manifest.enc'),key)
  return{key,directory:join(root,'archive'),anchor:sha(JSON.stringify(manifest))}
 }
 const attempt=async(input:Awaited<ReturnType<typeof archive>>,overrides:Record<string,unknown>={})=>{
  const client=ownerOnly()
  const error=await restore.importPortableBrain({ownerClient:client,archiveDirectory:input.directory,key:input.key,expectedManifestSha256:input.anchor,...overrides}).catch((caught:unknown)=>caught)
  return{error:error as {code?:string},queries:client.queries}
 }
 it('refuses a missing anchor, a self-rehashed manifest and a wrong key',async()=>{
  const input=await archive()
  expect((await attempt(input,{expectedManifestSha256:undefined})).error.code).toBe('portable_restore_anchor_required')
  const rehashed=await attempt(input,{expectedManifestSha256:'0'.repeat(64)})
  expect(rehashed.error.code).toBe('portable_restore_archive_untrusted');expect(rehashed.queries).toHaveLength(1)
  expect((await attempt(input,{key:randomBytes(32)})).error.code).toBe('portable_restore_archive_untrusted')
 })
 it('refuses unknown, derived or missing archive tables and a different roster',async()=>{
  const unknown=await attempt(await archive(manifest=>{manifest.tables.push({name:'fictional_unreviewed_table',file:null,rows:0})}))
  expect(unknown.error.code).toBe('portable_restore_unknown_table');expect(unknown.queries).toHaveLength(1)
  expect((await attempt(await archive(manifest=>{manifest.tables.push({name:'native_turn_contract_helpers',file:null,rows:0})}))).error.code).toBe('portable_restore_unknown_table')
  expect((await attempt(await archive(manifest=>{manifest.tables.pop()}))).error.code).toBe('portable_restore_roster_mismatch')
  expect((await attempt(await archive(manifest=>{manifest.roster.digest='0'.repeat(64)}))).error.code).toBe('portable_restore_roster_mismatch')
 })
 it('refuses an elevated or busy owner before reading the archive',async()=>{
  const input=await archive()
  const busy={getTransactionStatus:()=>'T',query:async()=>{throw new Error('no query expected')}}
  expect((await restore.importPortableBrain({ownerClient:busy,archiveDirectory:input.directory,key:input.key,expectedManifestSha256:input.anchor}).catch((error:{code:string})=>error)).code)
   .toBe('portable_restore_requires_idle_owner')
  const elevated={getTransactionStatus:()=>'I',query:async()=>({rows:[{rolsuper:true,rolbypassrls:false,owns:true}]})}
  expect((await restore.importPortableBrain({ownerClient:elevated,archiveDirectory:input.directory,key:input.key,expectedManifestSha256:input.anchor}).catch((error:{code:string})=>error)).code)
   .toBe('portable_restore_requires_ordinary_owner')
 })
 it('withholds activation without a receipt-bound passing receiving proof',async()=>{
  const client=ownerOnly()
  const receipt={status:'imported',activation:'withheld',targetAuthentication:[]}
  const signed={...receipt,receiptSha256:sha(JSON.stringify(receipt))}
  for(const proof of [undefined,{status:'passed',checks:[],importReceiptSha256:signed.receiptSha256},
   {status:'passed',checks:[{name:'x',passed:false}],importReceiptSha256:signed.receiptSha256},{status:'passed',checks:[{name:'x',passed:true}],importReceiptSha256:'0'.repeat(64)}])
   await expect(restore.admitRestoredInstallation({ownerClient:client,importReceipt:signed,receivingProof:proof})).rejects.toThrow('portable_restore_activation_withheld')
  await expect(restore.admitRestoredInstallation({ownerClient:client,importReceipt:{...signed,receiptSha256:'0'.repeat(64)},receivingProof:{}})).rejects.toThrow('import receipt digest')
  expect(client.queries).toEqual([])
 })
 it('keeps the roster file the reviewed committed source',async()=>{
  const text=await readFile(new URL('portable-restore-roster.json',directory),'utf8')
  expect((await restore.loadPortableRoster()).digest).toBe(sha(text))
 })
})

import {createOfficeReleaseStore} from '../office-release.js'
import {createOfficeLiveStore} from '../office-live.js'
import {intakeTransaction,reservePdfIntake,capturePdfIntakeSource} from '../office-pdf-intake.js'
import {createDbFileStore,getFileCachePreviewProjection} from '../file-store.js'
import {createHash,randomUUID} from 'node:crypto'
import {Writable} from 'node:stream'
import request from 'supertest'
import {afterAll,describe,expect,it,vi} from 'vitest'
import {getPool,getAppPool,queryWithRLS} from '../client.js'
import {createDbWorkspaceGroupStore} from '../workspace-group-store.js'
import {createDbWorkspaceFilesStore} from '../workspace-files-store.js'
import {createWorkspaceFileUploadsStore} from '../workspace-file-uploads-store.js'
import {createOfficePdfSessionStore} from '../office-pdf-sessions.js'
import {createFilesApi} from '../../files/files-api.js'
import {createChunkedFileUploadService,chunkedUploadPartKey} from '../../files/chunked-upload.js'
import {createPdfSessionService} from '../../office/pdf-session-service.js'
import {officePdfSessionRoutes} from '../../routes/office-pdf-sessions.js'
import {createTestApp} from '../../routes/__tests__/helpers.js'
import {purgeExpiredPdfSessions,runPdfPurgeBlobWorker} from '../../office/lifecycle-worker.js'
import {createFlatPdfFixture,createFictionalSignaturePng} from '../../../../core/src/office/__tests__/fixtures/pdf/index.js'
import type {FilesContext} from '@use-brian/core/workspace-files/api.js'
const {assertLocalFixture}=await import(new URL('../../../../../scripts/crm/local-fixture.mjs',import.meta.url).href)
await assertLocalFixture()
const pool=getPool()
afterAll(async()=>{await getAppPool().end();await pool.end()})
async function fixture(sourceSensitivity:'internal'|'confidential'='confidential'){
 const workspaceId=randomUUID(),userId=randomUUID(),assistantId=randomUUID(),projectId=randomUUID()
 await pool.query('INSERT INTO users(id,auth_provider_id) VALUES($1::uuid,$1::text)',[userId])
 await pool.query("INSERT INTO workspaces(id,name,owner_user_id) VALUES($1,'PDF intake',$2)",[workspaceId,userId])
 await pool.query("INSERT INTO workspace_members(workspace_id,user_id,role,clearance) VALUES($1,$2,'owner','confidential')",[workspaceId,userId])
 await pool.query("INSERT INTO assistants(id,workspace_id,owner_user_id,name,kind,clearance) VALUES($1,$2,$3,'PDF uploader','primary','confidential')",[assistantId,workspaceId,userId])
 await pool.query("INSERT INTO workspace_projects(id,workspace_id,name,normalized_name,created_by) VALUES($1,$2,'PDF','pdf',$3)",[projectId,workspaceId,userId])
 const groups=createDbWorkspaceGroupStore(),team=await groups.createTeam(userId,workspaceId,{name:'Common',key:'common'}),sourceTeam=await groups.createTeam(userId,workspaceId,{name:'Source',key:'source'})
 await pool.query("UPDATE workspace_access_policies SET access_mode='departments',setup_state='ready',default_department_id=$2 WHERE workspace_id=$1",[workspaceId,team.id])
 const blobs=new Map<string,Buffer>(),store=createDbWorkspaceFilesStore(),uploads=createWorkspaceFileUploadsStore()
 let hook=async()=>{}
 const gcs={signedWriteUrl:async()=> 'https://fixture.invalid/staging',statBlob:async(k:string)=>blobs.has(k)?{sizeBytes:blobs.get(k)!.length}:null,
  readBlob:async(k:string)=>blobs.has(k)?{bytes:blobs.get(k)!,mime:'application/pdf',metadata:{}}:null,
  deleteBlob:async(k:string)=>{blobs.delete(k)},writeBlob:async(k:string,b:Buffer)=>{blobs.set(k,b);await hook()},
  writeStream(k:string){const parts:Buffer[]=[];return new Writable({write(c,_,cb){parts.push(Buffer.from(c));cb()},final(cb){blobs.set(k,Buffer.concat(parts));cb()}})}}
 const resolver={forWorkspace:async()=>({gcs:gcs as never,bucket:'fixture',byo:true}),forUri:async()=>gcs as never},audit={append:vi.fn()} as never
 const files=createFilesApi({resolver,store,auditStore:audit}),upload=createChunkedFileUploadService({resolver,filesStore:store,uploadsStore:uploads,auditStore:audit})
 const bytes=Buffer.from(await createFlatPdfFixture()),uploadCtx:FilesContext={workspaceId,userId,assistantId,assistantKind:'primary',clearance:'confidential',
  writeCompartments:[sourceTeam.compartmentKey!],writeProjectIds:[projectId],writeSensitivity:sourceSensitivity}
 const started=await upload.start(uploadCtx,{fileName:'intake.pdf',mime:'application/pdf',sizeBytes:bytes.length})
 blobs.set(chunkedUploadPartKey((await uploads.get(userId,started.uploadId))!,0),bytes)
 const source=await upload.complete(uploadCtx,started.uploadId)
 await pool.query("UPDATE workspace_access_policies SET access_mode='simple' WHERE workspace_id=$1",[workspaceId])
 const ctx:FilesContext={workspaceId,userId,assistantKind:'standard',clearance:'confidential'}
 const sessions=createOfficePdfSessionStore()
 const assets={
  async write(p:any){const r=await files.writeBytes({...ctx,userId:p.userId,workspaceId:p.workspaceId,writeSensitivity:p.sensitivity,writeCompartments:p.compartments,writeProjectIds:p.projectIds},
   {path:p.path,bytes:p.bytes,mime:p.mime,sensitivity:p.sensitivity,sessionOwned:true});if(!r.ok)throw new Error('asset write failed');return {...r.value,sha256:createHash('sha256').update(p.bytes).digest('hex')}},
  async read(p:any){const r=await files.readBytes({...ctx,userId:p.userId,workspaceId:p.workspaceId},p.fileId);return r.ok?{bytes:r.value.bytes,file:{...r.value.file,sha256:createHash('sha256').update(r.value.bytes).digest('hex')}}:null},
  async delete(p:any){await files.delete({...ctx,userId:p.userId,workspaceId:p.workspaceId},p.fileId)},
  async saveDurable(){throw new Error('not exercised')},
 }
 const service=createPdfSessionService({sessions,assets,assertWorkspaceMember:async({userId:actor,workspaceId:w})=>(await queryWithRLS(actor,'SELECT 1 FROM workspace_members WHERE workspace_id=$1 AND user_id=$2',[w,actor])).rows.length>0,
  async resolveSource(p){if(p.source.kind==='file_cache'){
   const projection=await getFileCachePreviewProjection({workspaceId:p.workspaceId,userId:p.userId,assistantId:'',assistantKind:'primary',visibilityAssistantIds:[],clearance:'confidential'},p.source.id)
   if(!projection)return null
   const encoded=projection.originalContent??projection.file.content,match=/^data:([^;]+);base64,(.+)$/.exec(encoded)
   return match?{bytes:Buffer.from(match[2],'base64'),mime:projection.file.mimeType,fileName:projection.file.fileName,sensitivity:projection.file.sensitivity,compartments:projection.file.compartments,projectIds:projection.file.projectIds}:null
  }const r=await files.readBytes({...ctx,userId:p.userId,workspaceId:p.workspaceId},p.source.id);return r.ok?{bytes:r.value.bytes,mime:r.value.file.mime,fileName:r.value.file.name,sensitivity:r.value.file.sensitivity,compartments:r.value.file.compartments??[],projectIds:r.value.file.projectIds??[]}:null}})
 const app=createTestApp('/api/office',officePdfSessionRoutes({service}),{userId})
 const body={workspaceId,source:{kind:'workspace_file',id:source.id},title:'Uploaded PDF',sensitivity:'internal',idempotencyKey:'pdf-intake-route-key'}
 return {workspaceId,userId,assistantId,bytes,projectId,sourceTeamId:sourceTeam.id,key:sourceTeam.compartmentKey!,source,ctx,files,store,sessions,service,app,body,blobs,hook(fn:()=>Promise<void>){hook=fn}}
}
describe('production PDF upload intake publication',()=>{
 it('allocates a hidden canonical parent before assets, then publishes a usable private session atomically',async()=>{
  const f=await fixture()
  let stages=0
  f.hook(async()=>{
   stages++
   expect((await pool.query("SELECT pdf_intake_state FROM office_artifacts WHERE workspace_id=$1",[f.workspaceId])).rows).toEqual([{pdf_intake_state:'pending'}])
   expect((await queryWithRLS(f.userId,'SELECT id FROM office_artifacts WHERE workspace_id=$1',[f.workspaceId])).rows).toEqual([])
   expect((await queryWithRLS(f.userId,"SELECT id FROM workspace_files WHERE workspace_id=$1 AND path LIKE '/office/sessions/%'",[f.workspaceId])).rows).toEqual([])
  })
  const result=await request(f.app).post('/api/office/pdf-sessions').send(f.body)
  expect(result.status,result.text).toBe(201);expect(stages).toBe(2)
  expect(await f.sessions.get(f.userId,result.body.artifactId)).toMatchObject({ownerUserId:f.userId,sensitivity:'confidential',compartments:[f.key],projectIds:[f.projectId]})
  expect((await request(f.app).get(`/api/office/artifacts/${result.body.artifactId}/pdf/source`)).status).toBe(200)
  const retry=await request(f.app).post('/api/office/pdf-sessions').send(f.body)
  expect(retry.status,retry.text).toBe(201);expect(retry.body.artifactId).toBe(result.body.artifactId);expect(stages).toBe(2)
  expect((await request(f.app).post('/api/office/pdf-sessions').send({...f.body,title:'Different request'})).status).toBe(400)
  expect((await queryWithRLS(f.userId,'SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user')).rows[0]).toEqual({rolsuper:false,rolbypassrls:false})
  await pool.query("UPDATE workspace_files SET scope_held=true WHERE id=$1",[f.source.id])
  expect((await request(f.app).get(`/api/office/artifacts/${result.body.artifactId}/pdf/source`)).status).toBe(404)
 })
 it('keeps every private asset readable when signature admission strengthens the session scope',async()=>{
  const f=await fixture('internal'),created=await request(f.app).post('/api/office/pdf-sessions').send(f.body)
  expect(created.status,created.text).toBe(201)
  const artifactId=created.body.artifactId,before=await f.sessions.get(f.userId,artifactId)
  expect(before?.sensitivity).toBe('internal')
  expect((await request(f.app).get(`/api/office/artifacts/${artifactId}/pdf/source`)).status).toBe(200)
  const sessionId=randomUUID()
  await pool.query(`INSERT INTO sessions(id,assistant_id,user_id,workspace_id,channel_type,channel_id,context_compartments,context_project_id,context_group_id)
   VALUES($1,$2,$3,$4,'web',$1::uuid::text,$5,$6,$7)`,[sessionId,f.assistantId,f.userId,f.workspaceId,[f.key],f.projectId,f.sourceTeamId])
  const png=await createFictionalSignaturePng(),cached=await createDbFileStore().cache({sessionId,fileName:'fictional-qa-mark.png',mimeType:'image/png',content:'data:image/png;base64,'+Buffer.from(png).toString('base64'),
   sizeBytes:png.length,workspaceId:f.workspaceId,userId:f.userId,assistantId:null,sensitivity:'internal',compartments:[f.key],projectIds:[f.projectId]})
  const live=await createOfficeLiveStore().get(f.userId,artifactId)
  const admitted=await f.service.attachSignature({userId:f.userId,artifactId,expectedSeq:live!.seq,source:{kind:'file_cache',id:cached.id}})
  expect(admitted.signatureResourceId).toBeTruthy()
  expect((await f.sessions.get(f.userId,artifactId))?.sensitivity).toBe('confidential')
  expect((await request(f.app).get(`/api/office/artifacts/${artifactId}/pdf/source`)).status).toBe(200)
  const assets=await f.sessions.listAssets(f.userId,artifactId)
  for(const asset of assets)expect(await f.files.stat(f.ctx,asset.fileId),asset.role).toMatchObject({ok:true})
 })
 it('permits only a monotonic owner scope lift and retains all binding/lifetime identities',async()=>{
  const f=await fixture('internal'),created=await request(f.app).post('/api/office/pdf-sessions').send(f.body),artifactId=created.body.artifactId
  expect(created.status,created.text).toBe(201)
  const lift=async(actor:string,sensitivity:string)=>(await queryWithRLS(actor,"SELECT lift_pdf_session_scope($1,$2,'{}'::text[],'{}'::uuid[]) AS lifted",[artifactId,sensitivity])).rows[0].lifted
  const other=randomUUID();await pool.query('INSERT INTO users(id,auth_provider_id) VALUES($1::uuid,$1::text)',[other])
  await pool.query("INSERT INTO workspace_members(workspace_id,user_id,role,clearance) VALUES($1,$2,'owner','confidential')",[f.workspaceId,other])
  expect(await lift(other,'confidential')).toBe(false)
  expect((await f.sessions.get(f.userId,artifactId))?.sensitivity).toBe('internal')
  expect(await lift(f.userId,'confidential')).toBe(true)
  const identity=async()=>(await pool.query("SELECT to_jsonb(a)-'updated_at' AS root,(SELECT jsonb_agg(to_jsonb(b) ORDER BY file_id) FROM workspace_file_session_bindings b WHERE artifact_id=a.id) AS bindings FROM office_artifacts a WHERE a.id=$1",[artifactId])).rows[0]
  const before=await identity()
  expect(await lift(f.userId,'public')).toBe(true)
  expect(await identity()).toEqual(before)
  expect((await f.sessions.get(f.userId,artifactId))?.sensitivity).toBe('confidential')
  expect((await queryWithRLS(f.userId,"UPDATE workspace_file_session_bindings SET bound_scope='{}'::jsonb WHERE artifact_id=$1 RETURNING file_id",[artifactId])).rowCount).toBe(0)
  await pool.query('UPDATE workspace_files SET scope_held=true WHERE id=$1',[f.source.id])
  const beforeDenied=await identity()
  expect(await lift(f.userId,'confidential')).toBe(false)
  expect(await identity()).toEqual(beforeDenied)
 })
 it.each(['current','held-restored'] as const)('repairs an old stronger-parent binding only when its source is still current (%s)',async state=>{
  const f=await fixture('internal'),created=await request(f.app).post('/api/office/pdf-sessions').send(f.body),artifactId=created.body.artifactId
  expect(created.status,created.text).toBe(201)
  await pool.query("UPDATE office_artifacts SET sensitivity='confidential' WHERE id=$1",[artifactId])
  expect((await request(f.app).get(`/api/office/artifacts/${artifactId}/pdf/source`)).status).toBe(404)
  if(state==='held-restored'){
   await pool.query('UPDATE workspace_files SET scope_held=true WHERE id=$1',[f.source.id])
   await pool.query('UPDATE workspace_files SET scope_held=false WHERE id=$1',[f.source.id])
  }
  const repaired=(await queryWithRLS(f.userId,"SELECT lift_pdf_session_scope($1,'confidential','{}'::text[],'{}'::uuid[]) AS lifted",[artifactId])).rows[0].lifted
  expect(repaired).toBe(state==='current')
  expect((await request(f.app).get(`/api/office/artifacts/${artifactId}/pdf/source`)).status).toBe(state==='current'?200:404)
  const labels=(await pool.query("SELECT bound_scope->>'sensitivity' AS sensitivity FROM workspace_file_session_bindings WHERE artifact_id=$1",[artifactId])).rows
  expect(labels.every(row=>row.sensitivity===(state==='current'?'confidential':'internal'))).toBe(true)
 })
 it('keeps linked PDF snapshots and recorded releases private but readable to the current owner',async()=>{
  const f=await fixture(),created=await request(f.app).post('/api/office/pdf-sessions').send(f.body),artifactId=created.body.artifactId
  expect(created.status,created.text).toBe(201)
  const session=(await f.sessions.get(f.userId,artifactId))!
  expect(await f.files.stat(f.ctx,session.snapshotFileId)).toMatchObject({ok:true})
  const saved=await f.files.writeBytes({...f.ctx,writeSensitivity:session.sensitivity,writeCompartments:session.compartments,writeProjectIds:session.projectIds},
   {path:`/office/sessions/${artifactId}/release/fictional-qa.pdf`,bytes:f.bytes,mime:'application/pdf',sensitivity:session.sensitivity,sessionOwned:true})
  if(!saved.ok)throw new Error('Release fixture write failed')
  const fileId=saved.value.id
  await createOfficeReleaseStore().createRelease({userId:f.userId,artifactId,versionId:session.headVersionId,workspaceId:f.workspaceId,action:'export',
   destination:{sensitivity:session.sensitivity,external:false},receipt:{status:'ready',version:session.headVersion,action:'export',blocks:[],warnings:[],acknowledgedCodes:[]},releasedFileId:fileId})
  expect(await f.files.stat(f.ctx,fileId)).toMatchObject({ok:true})
  const allows=async(actor:string,id:string)=>(await queryWithRLS(actor,'SELECT office_canonical_file_scope_allows($1) AS allowed',[id])).rows[0].allowed
  expect(await allows(f.userId,fileId)).toBe(true)
  const other=randomUUID();await pool.query('INSERT INTO users(id,auth_provider_id) VALUES($1::uuid,$1::text)',[other])
  await pool.query("INSERT INTO workspace_members(workspace_id,user_id,role,clearance) VALUES($1,$2,'owner','confidential')",[f.workspaceId,other])
  expect(await allows(other,fileId)).toBe(false)
  expect(await f.files.stat({...f.ctx,userId:other},fileId)).toMatchObject({ok:false})
  await pool.query('UPDATE workspace_files SET scope_held=true WHERE id=$1',[f.source.id])
  expect(await allows(f.userId,fileId)).toBe(false)
  await pool.query('UPDATE workspace_files SET scope_held=false WHERE id=$1',[f.source.id])
  expect(await allows(f.userId,fileId)).toBe(false)
  expect(await f.files.stat(f.ctx,fileId)).toMatchObject({ok:false})
 })
 it('versions source proofs without weakening content, policy or legacy bindings',async()=>{
  const row={id:randomUUID(),content:'PDF content',storage_uri:'gs://fictional/source.pdf',sensitivity:'internal',compartments:[],scope_version:1,updated_at:'before'}
  const version=async(value:unknown)=>(await pool.query('SELECT pdf_intake_source_version($1::jsonb) AS version',[JSON.stringify(value)])).rows[0].version
  const baseline=await version(row)
  expect(baseline).toMatch(/^pdf-source-v2:[a-f0-9]{64}$/)
  for(const key of ['embedding','embedding_model_id','embedding_updated_at','embedding_failed_at','embedding_failure_reason','content_hash','updated_at'])
   expect(await version({...row,[key]:'fictional maintenance'}),key).toBe(baseline)
  for(const [key,value] of Object.entries({content:'new PDF content',storage_uri:'gs://fictional/replacement.pdf',sensitivity:'confidential',compartments:['team'],scope_version:2,scope_held:true,retracted_at:'2026-01-01'}))
   expect(await version({...row,[key]:value}),key).not.toBe(baseline)
  const f=await fixture(),id=randomUUID(),source=await capturePdfIntakeSource(f.userId,f.workspaceId,f.body.source as {kind:'workspace_file';id:string})
  const legacy=(await pool.query("SELECT encode(sha256(convert_to(to_jsonb(f)::text,'UTF8')),'hex') AS version FROM workspace_files f WHERE id=$1",[f.source.id])).rows[0].version
  // A pre-upgrade admission keeps its original full-row proof; never silently
  // rebind an old, already-stale source to the new fingerprint.
  await pool.query(`INSERT INTO office_artifacts(id,workspace_id,family,mode,title,creator_user_id,owner_user_id,capability_version,sensitivity,compartments,project_ids,visibility_user_ids,default_workspace_role,expires_at,pdf_session_idempotency_key,pdf_intake_state,pdf_intake_sources,pdf_intake_request_hash)
   VALUES($1,$2,'pdf','session','Legacy PDF',$3,$3,1,'confidential',$4,$5,ARRAY[$3::uuid],'deny',now()+interval '24 hours','legacy-proof','pending',$6::jsonb,$7)`,
   [id,f.workspaceId,f.userId,[f.key],[f.projectId],JSON.stringify([{...source,version:legacy}]),'a'.repeat(64)])
  const current=async()=>(await pool.query('SELECT pdf_intake_sources_current($1) AS current',[id])).rows[0].current
  expect(await current()).toBe(true)
  await pool.query("UPDATE workspace_files SET embedding_failed_at=now(),embedding_failure_reason='Fictional legacy retry' WHERE id=$1",[f.source.id])
  expect(await current()).toBe(false)
 })
 it.each(['scope_held','sensitivity','title'] as const)('does not revive a PDF source after %s changes and is restored',async column=>{
  const f=await fixture(),result=await request(f.app).post('/api/office/pdf-sessions').send(f.body)
  expect(result.status,result.text).toBe(201)
  const original=(await pool.query(`SELECT ${column} AS value,scope_version FROM workspace_files WHERE id=$1`,[f.source.id])).rows[0]
  await pool.query(`UPDATE workspace_files SET ${column}=$2 WHERE id=$1`,[f.source.id,column==='scope_held'?true:column==='sensitivity'?'internal':'Fictional changed title'])
  expect(await createOfficeLiveStore().get(f.userId,result.body.artifactId)).toBeNull()
  await pool.query(`UPDATE workspace_files SET ${column}=$2 WHERE id=$1`,[f.source.id,original.value])
  expect(BigInt((await pool.query('SELECT scope_version FROM workspace_files WHERE id=$1',[f.source.id])).rows[0].scope_version)).toBeGreaterThan(BigInt(original.scope_version))
  expect(await createOfficeLiveStore().get(f.userId,result.body.artifactId)).toBeNull()
 })
 it('keeps a published PDF session readable across embedding retries and completions',async()=>{
  const f=await fixture(),before=await capturePdfIntakeSource(f.userId,f.workspaceId,f.body.source as {kind:'workspace_file';id:string})
  const result=await request(f.app).post('/api/office/pdf-sessions').send(f.body)
  expect(result.status,result.text).toBe(201)
  await pool.query("UPDATE workspace_files SET embedding_failed_at=now(),embedding_failure_reason='Fictional QA retry' WHERE id=$1",[f.source.id])
  const afterRetry=await capturePdfIntakeSource(f.userId,f.workspaceId,f.body.source as {kind:'workspace_file';id:string})
  expect(afterRetry.version).toBe(before.version)
  expect((await request(f.app).get(`/api/office/artifacts/${result.body.artifactId}/pdf/source`)).status).toBe(200)
  await pool.query("UPDATE workspace_files SET embedding_updated_at=now(),embedding_failed_at=NULL,embedding_failure_reason=NULL,content_hash=$2 WHERE id=$1",[f.source.id,'f'.repeat(64)])
  expect((await capturePdfIntakeSource(f.userId,f.workspaceId,f.body.source as {kind:'workspace_file';id:string})).version).toBe(before.version)
  expect(await createOfficeLiveStore().get(f.userId,result.body.artifactId)).not.toBeNull()
  await pool.query("UPDATE workspace_files SET title='User changed the source' WHERE id=$1",[f.source.id])
  expect((await request(f.app).get(`/api/office/artifacts/${result.body.artifactId}/pdf/source`)).status).toBe(404)
 })
 it('does not mistake an embedding retry during intake for source drift',async()=>{
  const f=await fixture();let changed=false
  f.hook(async()=>{if(!changed){changed=true;await pool.query("UPDATE workspace_files SET embedding_failed_at=now(),embedding_failure_reason='Fictional QA retry' WHERE id=$1",[f.source.id])}})
  const result=await request(f.app).post('/api/office/pdf-sessions').send(f.body)
  expect(result.status,result.text).toBe(201)
  expect((await request(f.app).get(`/api/office/artifacts/${result.body.artifactId}/pdf/source`)).status).toBe(200)
 })
 it('keeps partial failure hidden, permits a fresh retry and queues only abandoned assets for cleanup',async()=>{
  const f=await fixture();let count=0
  f.hook(async()=>{if(++count===2)throw Object.assign(new Error('storage interruption'),{code:'fixture_storage_failure'})})
  expect((await request(f.app).post('/api/office/pdf-sessions').send(f.body)).status).toBe(400)
  expect((await queryWithRLS(f.userId,'SELECT id FROM office_artifacts WHERE workspace_id=$1',[f.workspaceId])).rows).toEqual([])
  const abandoned=(await pool.query("SELECT id FROM office_artifacts WHERE workspace_id=$1 AND pdf_intake_state='abandoned'",[f.workspaceId])).rows[0]
  expect(abandoned).toBeTruthy()
  f.hook(async()=>{})
  const retry=await request(f.app).post('/api/office/pdf-sessions').send(f.body)
  expect(retry.status,retry.text).toBe(201);expect(retry.body.artifactId).not.toBe(abandoned.id)
  const client=await pool.connect()
  try{expect(await purgeExpiredPdfSessions(client,1)).toBe(1);await runPdfPurgeBlobWorker({client,deleteObject:async(_uri,key)=>{f.blobs.delete(key)}})}finally{client.release()}
  expect(await f.sessions.get(f.userId,retry.body.artifactId)).not.toBeNull()
  expect((await f.files.stat(f.ctx,f.source.id)).ok).toBe(true)
  expect(f.blobs.size).toBe(3)
 })
 it('rejects source changes during parsing/storage and never publishes an unverified session',async()=>{
  const f=await fixture();let changed=false
  f.hook(async()=>{if(!changed){changed=true;await pool.query("UPDATE workspace_files SET title='Changed during intake' WHERE id=$1",[f.source.id])}})
  expect((await request(f.app).post('/api/office/pdf-sessions').send(f.body)).status).toBe(400)
  expect((await queryWithRLS(f.userId,'SELECT id FROM office_artifacts WHERE workspace_id=$1',[f.workspaceId])).rows).toEqual([])
  expect((await queryWithRLS(f.userId,"SELECT id FROM workspace_files WHERE workspace_id=$1 AND path LIKE '/office/sessions/%'",[f.workspaceId])).rows).toEqual([])
 })
 it('accepts the real cached-upload request shape from an owned, canonically bound private session',async()=>{
  const f=await fixture(),sessionId=randomUUID()
  await pool.query(`INSERT INTO sessions(id,assistant_id,user_id,workspace_id,channel_type,channel_id,context_compartments,context_project_id,context_group_id)
    VALUES($1,$2,$3,$4,'web',$1::uuid::text,$5,$6,$7)`,[sessionId,f.assistantId,f.userId,f.workspaceId,[f.key],f.projectId,f.sourceTeamId])
  const cached=await createDbFileStore().cache({sessionId,fileName:'owned.pdf',mimeType:'application/pdf',content:'data:application/pdf;base64,'+f.bytes.toString('base64'),
    sizeBytes:f.bytes.length,workspaceId:f.workspaceId,userId:f.userId,assistantId:null,sensitivity:'confidential',compartments:[f.key],projectIds:[f.projectId]})
  const result=await request(f.app).post('/api/office/pdf-sessions').send({...f.body,source:{kind:'file_cache',id:cached.id}})
  expect(result.status,result.text).toBe(201)
  expect(await f.sessions.get(f.userId,result.body.artifactId)).toMatchObject({ownerUserId:f.userId,sensitivity:'confidential',compartments:[f.key],projectIds:[f.projectId]})
  expect(await createOfficeLiveStore().get(f.userId,result.body.artifactId)).not.toBeNull()
  await pool.query('UPDATE file_cache SET scope_held=true WHERE id=$1',[cached.id])
  expect(await createOfficeLiveStore().get(f.userId,result.body.artifactId)).toBeNull()
  expect((await queryWithRLS(f.userId,'UPDATE office_collab_documents SET seq=seq+1 WHERE artifact_id=$1',[result.body.artifactId])).rowCount).toBe(0)
  expect((await request(f.app).get(`/api/office/artifacts/${result.body.artifactId}/pdf/source`)).status).toBe(404)
 })
 it('denies foreign workspace/actor source substitution before allocating a pending root',async()=>{
  const f=await fixture(),foreign=await fixture()
  const result=await request(f.app).post('/api/office/pdf-sessions').send({...f.body,source:{kind:'workspace_file',id:foreign.source.id}})
  expect(result.status).toBe(400)
  expect((await pool.query('SELECT id FROM office_artifacts WHERE workspace_id=$1',[f.workspaceId])).rows).toEqual([])
 })
 it('a lost final commit acknowledgement does not abandon or delete the published session',async()=>{
  const f=await fixture(),create=f.sessions.create
  f.sessions.create=async p=>{await create(p);throw Object.assign(new Error('lost ack'),{code:'fixture_lost_ack'})}
  expect((await request(f.app).post('/api/office/pdf-sessions').send(f.body)).status).toBe(400)
  const root=(await pool.query('SELECT id,pdf_intake_state FROM office_artifacts WHERE workspace_id=$1',[f.workspaceId])).rows[0]
  expect(root.pdf_intake_state).toBe('ready')
  expect((await request(f.app).post('/api/office/pdf-sessions').send(f.body)).body.artifactId).toBe(root.id)
  expect((await request(f.app).get(`/api/office/artifacts/${root.id}/pdf/source`)).status).toBe(200)
 })

 it.each(['hold','change','retract','delete','root_hold'] as const)('denies direct child reads and writes after %s',async drift=>{
  const f=await fixture()
  const result=await request(f.app).post('/api/office/pdf-sessions').send(f.body)
  expect(result.status,result.text).toBe(201)
  const id=result.body.artifactId,job=randomUUID(),thread=randomUUID()
  const version=(await pool.query('SELECT head_version_id FROM office_artifacts WHERE id=$1',[id])).rows[0].head_version_id
  // Cover direct, audit, nested-thread and nested-job policy dispatch, not
  // merely a route that happens to load the root first.
  await queryWithRLS(f.userId,`INSERT INTO office_comment_threads(id,artifact_id,workspace_id,artifact_version_id,anchor_kind,anchor,created_by)
    VALUES($1,$2,$3,$4,'point','{}',$5)`,[thread,id,f.workspaceId,version,f.userId])
  await queryWithRLS(f.userId,`INSERT INTO office_comment_messages(thread_id,workspace_id,author_type,author_user_id,body)
    VALUES($1,$2,'user',$3,'private comment')`,[thread,f.workspaceId,f.userId])
  await queryWithRLS(f.userId,`INSERT INTO office_generation_jobs(id,artifact_id,workspace_id,initiated_by_user_id,brief,authority_projection,idempotency_key)
    VALUES($1,$2,$3,$4,'{}','{}',$1::uuid::text)`,[job,id,f.workspaceId,f.userId])
  const insertEvent=()=>queryWithRLS(f.userId,`INSERT INTO office_generation_events(job_id,workspace_id,seq,code,actor_type)
    VALUES($1,$2,2,'private-event','user')`,[job,f.workspaceId])
  await queryWithRLS(f.userId,`INSERT INTO office_generation_events(job_id,workspace_id,seq,code,actor_type)
    VALUES($1,$2,1,'private-event','user')`,[job,f.workspaceId])
  await queryWithRLS(f.userId,`INSERT INTO office_generation_steering(job_id,workspace_id,sender_user_id,instruction)
    VALUES($1,$2,$3,'private instruction')`,[job,f.workspaceId,f.userId])
  const tables=['office_collab_documents','office_artifact_versions','office_pdf_session_assets','office_audit_events',
    'office_comment_threads','office_comment_messages','office_generation_jobs','office_generation_events','office_generation_steering']
  for(const table of tables)expect((await queryWithRLS(f.userId,`SELECT * FROM ${table} WHERE workspace_id=$1`,[f.workspaceId])).rows.length,table).toBeGreaterThan(0)
  const live=createOfficeLiveStore()
  expect(await live.get(f.userId,id)).not.toBeNull()
  expect(await live.getOfflineSource(f.userId,id)).not.toBeNull()
  expect((await queryWithRLS(f.userId,'UPDATE office_collab_documents SET seq=seq+1 WHERE artifact_id=$1 RETURNING seq',[id])).rowCount).toBe(1)
  if(drift==='root_hold')await pool.query(`INSERT INTO scope_resource_states(workspace_id,resource_kind,resource_id,resource_version,review_state,classification_revision)
    VALUES($1,'office_artifact',$2,read_scope_review_source($1,'office_artifact',$2)->>'version','held',1)`,[f.workspaceId,id])
  else if(drift==='delete')await pool.query('DELETE FROM workspace_files WHERE id=$1',[f.source.id])
  else await pool.query(`UPDATE workspace_files SET ${drift==='hold'?'scope_held=true':drift==='change'?"title='changed source'":'retracted_at=now()'} WHERE id=$1`,[f.source.id])
  expect(await live.get(f.userId,id)).toBeNull()
  expect(await live.getOfflineSource(f.userId,id)).toBeNull()
  for(const table of tables){
   expect((await queryWithRLS(f.userId,`SELECT * FROM ${table} WHERE workspace_id=$1`,[f.workspaceId])).rows,table).toEqual([])
   expect((await queryWithRLS(f.userId,`UPDATE ${table} SET workspace_id=workspace_id WHERE workspace_id=$1 RETURNING workspace_id`,[f.workspaceId])).rowCount,table).toBe(0)
   expect((await queryWithRLS(f.userId,`DELETE FROM ${table} WHERE workspace_id=$1 RETURNING workspace_id`,[f.workspaceId])).rowCount,table).toBe(0)
  }
  await expect(queryWithRLS(f.userId,`INSERT INTO office_collab_documents(artifact_id,workspace_id,ydoc,state_vector,canonical_hash,base_version,seq)
    VALUES($1,$2,$3,$3,$4,0,1)`,[id,f.workspaceId,Buffer.from('blocked'),'a'.repeat(64)])).rejects.toMatchObject({code:'42501'})
  await expect(insertEvent()).rejects.toMatchObject({code:'42501'})
  await expect(queryWithRLS(f.userId,`INSERT INTO office_audit_events(artifact_id,workspace_id,event_type) VALUES($1,$2,'must-deny')`,[id,f.workspaceId])).rejects.toMatchObject({code:'42501'})
  // Even the internal GUC is not an escape for stale *published* proof.
  await intakeTransaction(f.userId,async client=>{
   await client.query("SELECT set_config('app.pdf_intake_artifact',$1,true)",[id])
   expect((await client.query('SELECT ydoc FROM office_collab_documents WHERE artifact_id=$1',[id])).rows).toEqual([])
   expect((await client.query('SELECT office_artifact_scope_allows($1,$2,true) AS allowed',[id,f.workspaceId])).rows[0].allowed).toBe(false)
  })
 })
 it('keeps pending children hidden except to the exact owner writer with current source proof',async()=>{
  const f=await fixture(),id=randomUUID(),other=randomUUID()
  const source=await capturePdfIntakeSource(f.userId,f.workspaceId,f.body.source as {kind:'workspace_file';id:string})
  await reservePdfIntake({userId:f.userId,workspaceId:f.workspaceId,artifactId:id,title:'Pending',idempotencyKey:'pending-child-gate',
    requestHash:'a'.repeat(64),sensitivity:'confidential',sources:[source]})
  await intakeTransaction(f.userId,async client=>{
   await client.query("SELECT set_config('app.pdf_intake_artifact',$1,true)",[id])
   await client.query(`INSERT INTO office_collab_documents(artifact_id,workspace_id,ydoc,state_vector,canonical_hash,base_version,seq)
     VALUES($1,$2,$3,$3,$4,0,1)`,[id,f.workspaceId,Buffer.from('pending bytes'),'a'.repeat(64)])
   expect((await client.query('SELECT ydoc FROM office_collab_documents WHERE artifact_id=$1',[id])).rows).toHaveLength(1)
   expect((await client.query('UPDATE office_collab_documents SET seq=2 WHERE artifact_id=$1 RETURNING seq',[id])).rowCount).toBe(1)
  })
  expect((await queryWithRLS(f.userId,'SELECT ydoc FROM office_collab_documents WHERE artifact_id=$1',[id])).rows).toEqual([])
  expect((await queryWithRLS(f.userId,'UPDATE office_collab_documents SET seq=3 WHERE artifact_id=$1',[id])).rowCount).toBe(0)
  await expect(queryWithRLS(f.userId,`INSERT INTO office_audit_events(artifact_id,workspace_id,event_type) VALUES($1,$2,'must-deny')`,[id,f.workspaceId])).rejects.toMatchObject({code:'42501'})
  await pool.query('INSERT INTO users(id,auth_provider_id) VALUES($1::uuid,$1::text)',[other])
  await pool.query("INSERT INTO workspace_members(workspace_id,user_id,role,clearance) VALUES($1,$2,'owner','confidential')",[f.workspaceId,other])
  for(const [actor,binding] of [[f.userId,randomUUID()],[other,id]])await intakeTransaction(actor,async client=>{
   await client.query("SELECT set_config('app.pdf_intake_artifact',$1,true)",[binding])
   expect((await client.query('SELECT ydoc FROM office_collab_documents WHERE artifact_id=$1',[id])).rows).toEqual([])
  })
  await pool.query('UPDATE workspace_files SET scope_held=true WHERE id=$1',[f.source.id])
  await intakeTransaction(f.userId,async client=>{
   await client.query("SELECT set_config('app.pdf_intake_artifact',$1,true)",[id])
   expect((await client.query('SELECT ydoc FROM office_collab_documents WHERE artifact_id=$1',[id])).rows).toEqual([])
   expect((await client.query('UPDATE office_collab_documents SET seq=3 WHERE artifact_id=$1',[id])).rowCount).toBe(0)
  })
 })
 it('covers every canonical child policy operation through the shared predicate',async()=>{
  const direct=['office_artifact_versions','office_artifact_sources','office_artifact_grants','office_collab_documents',
    'office_comment_threads','office_suggestions','office_generation_jobs','office_claims','office_media_uses','office_release_records','office_offline_packages']
  for(const [table,predicate] of [...direct.map(t=>[t,'office_artifact_scope_allows']),['office_audit_events','office_audit_scope_allows'],
    ['office_comment_messages','office_child_scope_allows'],['office_generation_events','office_child_scope_allows'],['office_generation_steering','office_child_scope_allows']]){
   const policies=(await pool.query(`SELECT cmd,qual,with_check FROM pg_policies WHERE schemaname='public' AND tablename=$1 AND policyname LIKE 'office_scope_%' AND permissive='RESTRICTIVE'`,[table])).rows
   expect(policies.map(p=>p.cmd).sort(),table).toEqual(['DELETE','INSERT','SELECT','UPDATE'])
   for(const p of policies)expect((p.qual??'')+(p.with_check??''),table+':'+p.cmd).toContain(predicate)
  }
 })

})

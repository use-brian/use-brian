/** Real shared OAuth and permission boundaries. [COMP:api/external-services] */
import {randomBytes,randomUUID,createHash} from 'node:crypto'
import {afterAll,beforeAll,describe,expect,it} from 'vitest'
import express from 'express'
import request from 'supertest'
import {getAppPool,getPool} from '../../db/client.js'
import {createDbOAuthClientStore} from '../../db/oauth-client-store.js'
import {createDbOAuthAuthorizationStore} from '../../db/oauth-authorization-store.js'
import {createWorkspaceStore} from '../../db/workspace-store.js'
import {authSessionStore} from '../../db/auth-session-store.js'
import {createTokens} from '../../auth/jwt.js'
import {requireAuth} from '../../auth/middleware.js'
import {externalServicesRoutes} from '../../routes/external-services.js'
import {createWorkspaceFile,deleteWorkspaceFile} from '../../db/workspace-files.js'
import {loadExternalServiceAccessSystem} from '../context.js'
import {externalServiceCanonicalRoutes} from '../canonical.js'
import {applicationOnboardingFromNextPath} from '../../application-platform/onboarding.js'
import {createExternalServiceNativeApplicationModule,externalCandidateRecordsQuery} from '../../application-platform/native-adapters.js'
import {ApplicationPlatformService} from '../../application-platform/service.js'
import {boundScopeSources} from '@use-brian/agent-runtime/security/source-evidence.js'
const {assertLocalFixture}=await import(new URL('../../../../../scripts/crm/local-fixture.mjs',import.meta.url).href)
await assertLocalFixture()
describe('[COMP:api/external-services] native registered service OAuth and current authority',()=>{
 const pool=getPool(),workspaceId=randomUUID(),owner=randomUUID(),member=randomUUID(),outsider=randomUUID(),department=randomUUID(),otherDepartment=randomUUID(),project=randomUUID(),assistant=randomUUID()
 const secret='fictional-external-service-native-secret',redirectUri='https://erp.example/callback',clients:string[]=[]
 const app=express();app.use(express.json());app.use('/api/external-services',externalServicesRoutes({clientStore:createDbOAuthClientStore(),workspaceStore:createWorkspaceStore(),requireAuth:requireAuth(secret),signingSecret:secret,webAppUrl:'https://host.example',origins:['https://host.example']}))
 let ownerToken:string,memberToken:string,outsiderToken:string
 async function native(user:string){const session=await authSessionStore.create(user,{deviceLabel:'Fictional test browser',userAgent:null,ipAddress:null});if(!session)throw Error('session');return createTokens(user,secret,session).accessToken}
 beforeAll(async()=>{
  for(const user of [owner,member,outsider])await pool.query("INSERT INTO users(id,auth_provider,auth_provider_id) VALUES($1::uuid,'email',$1::text)",[user])
  await pool.query("UPDATE users SET name='Example Owner', email=$2, avatar_url=$3 WHERE id=$1",
    [owner, `owner-${owner}@example.com`, 'https://profile.example/owner.png'])
  await pool.query("INSERT INTO workspaces(id,name,owner_user_id,icon_url,icon_seed) VALUES($1,'Fictional service workspace',$2,$3,43)",
    [workspaceId, owner, `https://host.example/api/workspace-icons/${workspaceId}`])
  for(const [user,role] of [[owner,'owner'],[member,'member']])await pool.query("INSERT INTO workspace_members(workspace_id,user_id,role,clearance) VALUES($1,$2,$3,'internal')",[workspaceId,user,role])
  for(const d of [department,otherDepartment])await pool.query("INSERT INTO workspace_groups(id,workspace_id,name,created_by,kind,key,compartment_key) VALUES($1::uuid,$2,'Fictional department',$3,'team',$1::text,$4)",[d,workspaceId,owner,`team:${d}`])
  await pool.query("INSERT INTO department_edges(workspace_id,department_id,principal_kind,user_id,clearance,origin) VALUES($1,$2,'user',$3,'confidential','store')",[workspaceId,department,member])
  await pool.query("UPDATE workspaces SET department_read_v2=true,project_shared_spaces=true WHERE id=$1",[workspaceId])
  await pool.query("INSERT INTO workspace_projects(id,workspace_id,name,normalized_name,created_by) VALUES($1,$2,'Fictional project','fictional project',$3)",[project,workspaceId,owner])
  await pool.query("INSERT INTO project_shared_scopes(project_id,workspace_id,origin,status) VALUES($1,$2,'created','active')",[project,workspaceId])
  await pool.query("INSERT INTO project_shared_members(workspace_id,project_id,principal_kind,user_id,origin) VALUES($1,$2,'user',$3,'invited')",[workspaceId,project,member])
  await pool.query("INSERT INTO assistants(id,name,owner_user_id,workspace_id,kind,clearance) VALUES($1,'Fictional canonical assistant',$2,$3,'primary','internal')",[assistant,owner,workspaceId])
  ownerToken=await native(owner);memberToken=await native(member);outsiderToken=await native(outsider)
 })
 afterAll(async()=>{await pool.query('DELETE FROM workspaces WHERE id=$1',[workspaceId]);if(clients.length)await pool.query('DELETE FROM oauth_clients WHERE client_id=ANY($1::text[])',[clients]);await pool.query('DELETE FROM users WHERE id=ANY($1::uuid[])',[[owner,member,outsider]]);await getAppPool().end();await pool.end()})
 async function register(){const r=await request(app).post(`/api/external-services/workspaces/${workspaceId}`).set('Authorization',`Bearer ${ownerToken}`).send({name:'Fictional ERP',redirectUris:[redirectUri]});expect(r.status,JSON.stringify(r.body)).toBe(201);clients.push(r.body.clientId);return r.body as {id:string;clientId:string}}
 async function consent(service:{id:string;clientId:string},userToken=memberToken,scope:'read'|'read_write'='read_write'){const verifier=randomBytes(32).toString('base64url'),base=`/api/external-services/${service.id}/oauth`
  const r=await request(app).get(`${base}/authorize`).query({client_id:service.clientId,redirect_uri:redirectUri,response_type:'code',code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256',scope,state:'fictional-state'})
  expect(r.status).toBe(302);const url=new URL(r.headers.location),signed=url.searchParams.get('req')!;expect(url.searchParams.get('service')).toBe('1')
  const review=await request(app).get(`${base}/consent`).set('Authorization',`Bearer ${userToken}`).query({req:signed})
  return {base,verifier,signed,review}
 }
 async function connect(service:{id:string;clientId:string},scope:'read'|'read_write'='read_write',nativeToken=memberToken){const c=await consent(service,nativeToken,scope);expect(c.review.status,JSON.stringify(c.review.body)).toBe(200)
  const allowed=await request(app).post(`${c.base}/consent`).set('Authorization',`Bearer ${nativeToken}`).send({req:c.signed,decision:'allow',workspaceId,review:c.review.body.application.review})
  expect(allowed.status,JSON.stringify(allowed.body)).toBe(200);const code=new URL(allowed.body.redirectUrl).searchParams.get('code')!
  const tokenBody={grant_type:'authorization_code',client_id:service.clientId,redirect_uri:redirectUri,code,code_verifier:c.verifier}
  expect((await request(app).post(`${c.base}/token`).type('form').send({...tokenBody,code_verifier:'x'.repeat(43)})).status).toBe(400)
  const token=await request(app).post(`${c.base}/token`).type('form').send(tokenBody);expect(token.status,JSON.stringify(token.body)).toBe(200)
  return {base:c.base,token:token.body.access_token as string,refresh:token.body.refresh_token as string,tokenBody}
 }
 it('requires a native owner/admin for registration and safe redirect metadata',async()=>{
  for(const token of [memberToken,outsiderToken])expect((await request(app).post(`/api/external-services/workspaces/${workspaceId}`).set('Authorization',`Bearer ${token}`).send({name:'Fictional ERP',redirectUris:[redirectUri]})).status).toBe(403)
  expect((await request(app).post(`/api/external-services/workspaces/${workspaceId}`).set('Authorization',`Bearer ${ownerToken}`).send({name:'Fictional ERP',redirectUris:['http://unsafe.example/callback']})).status).toBe(400)
 })
 it('identifies the reviewing native member and the workspace alongside the requesting service',async()=>{
  const service=await register()
  const {review}=await consent(service)
  expect(review.status).toBe(200)
  expect(review.body.account).toEqual({id:member,name:null,email:null,avatarUrl:null})
  expect(review.body.workspaces).toEqual([{id:workspaceId,name:'Fictional service workspace',iconUrl:`https://host.example/api/workspace-icons/${workspaceId}`,iconSeed:43}])
  expect(review.body.clientName).toBe('Fictional ERP')
  const ownerReview=await consent(service,ownerToken)
  expect(ownerReview.review.body.account).toEqual({id:owner,name:'Example Owner',email:`owner-${owner}@example.com`,avatarUrl:'https://profile.example/owner.png'})
 })
 it('separates membership-only sign-in and roster from all canonical service operations',async()=>{
  const registration=await request(app).post(`/api/external-services/workspaces/${workspaceId}`)
   .set('Authorization',`Bearer ${ownerToken}`).send({name:'Example member directory',redirectUris:[redirectUri],accessMode:'membership'})
  expect(registration.status).toBe(201)
  const service=registration.body, base=`/api/external-services/${service.id}`
  clients.push(service.clientId)
  await expect(pool.query("UPDATE external_services SET access_mode='canonical' WHERE id=$1",[service.id]))
   .rejects.toThrow('external_service_mode_immutable')
  const write=await request(app).get(base+'/oauth/authorize').query({client_id:service.clientId,redirect_uri:redirectUri,
   response_type:'code',code_challenge:randomBytes(32).toString('base64url'),code_challenge_method:'S256',scope:'read_write',state:'test'})
  expect(write.status).toBe(400)
  expect((await consent(service,outsiderToken,'read')).review.status).toBe(403)
  expect((await consent(service,memberToken,'read')).review.body.serviceAccess).toEqual({accessMode:'membership'})
  const first=await connect(service,'read')
  await request(app).post(base+'/oauth/revoke').type('form').send({token:first.refresh}).expect(200)
  await request(app).get(base+'/membership').set('Authorization','Bearer '+first.token).expect(401)
  const {token}=await connect(service,'read')
  const read=(path:string)=>request(app).get(base+path).set('Authorization',`Bearer ${token}`)
  const post=(path:string,body:object)=>request(app).post(base+path).set('Authorization',`Bearer ${token}`).send(body)
  const membership=await read('/membership')
  expect(membership.status).toBe(200)
  expect(membership.body).toEqual({version:1,workspaceId,serviceId:service.id,userId:member,authorizationId:expect.any(String),revision:expect.any(String)})
  expect((await read('/context')).status).toBe(401)
  for(const path of ['query','command','reconcile','mcp']) expect((await post('/canonical/'+path,{})).status).toBe(401)
  const page=await post('/members',{query:'owner',limit:10})
  expect(page.status).toBe(200)
  expect(page.body).toEqual({members:[{id:owner,displayName:'Example Owner',version:expect.any(String)}]})
  expect((await post('/members',{id:owner})).body).toEqual(page.body)
  expect((await post('/members',{id:outsider})).body).toEqual({members:[]})
  expect((await post('/members',{id:owner,fields:['email']})).status).toBe(400)
  const prior=process.env.BRIAN_DIRECTORY_EMAIL_SERVICES
  try {
   process.env.BRIAN_DIRECTORY_EMAIL_SERVICES=workspaceId+':'+randomUUID()
   const oldReview=await consent(service,ownerToken,'read')
   expect(oldReview.review.body.serviceAccess).toEqual({accessMode:'membership'})
   const approve=(review:typeof oldReview)=>request(app).post(review.base+'/consent').set('Authorization','Bearer '+ownerToken)
    .send({req:review.signed,decision:'allow',workspaceId,review:review.review.body.application.review})
   const oldGrant=await connect(service,'read',ownerToken)
   const adminRead=(bearer:string,body:object,path='/members?include=email') =>
    request(app).post(base+path).set('Authorization','Bearer '+bearer).send(body)
   const search={query:'owner',limit:10}
   const email=`owner-${owner}@example.com`, addressSearch={query:email.toUpperCase(),limit:10}
   process.env.BRIAN_DIRECTORY_EMAIL_SERVICES=workspaceId+':'+service.id
   expect((await approve(oldReview)).status).toBe(409)
   expect((await adminRead(oldGrant.token,search)).body).toEqual(page.body)
   expect((await adminRead(oldGrant.token,addressSearch)).body).toEqual({members:[]})
   const rotated=await request(app).post(oldGrant.base+'/token').type('form')
    .send({grant_type:'refresh_token',client_id:service.clientId,refresh_token:oldGrant.refresh}).expect(200)
   expect((await adminRead(rotated.body.access_token,search)).body).toEqual(page.body)
   expect((await adminRead(rotated.body.access_token,addressSearch)).body).toEqual({members:[]})
   expect((await post('/members?include=email',search)).body).toEqual(page.body)
   expect((await consent(service,memberToken,'read')).review.body.serviceAccess).toEqual({accessMode:'membership'})
   expect((await consent(service,ownerToken,'read')).review.body.serviceAccess).toEqual({accessMode:'membership-email'})
   const admin=await connect(service,'read',ownerToken)
   expect((await adminRead(admin.token,search,'/members')).body).toEqual(page.body)
   expect((await adminRead(admin.token,{id:owner})).body).toEqual(page.body)
   expect((await adminRead(admin.token,addressSearch)).body).toEqual({members:[{...page.body.members[0],email}]})
   expect((await adminRead(admin.token,{query:outsider,limit:10})).body).toEqual({members:[]})
   const pending=await consent(service,ownerToken,'read')
   delete process.env.BRIAN_DIRECTORY_EMAIL_SERVICES
   expect((await approve(pending)).status).toBe(409)
   expect((await consent(service,ownerToken,'read')).review.body.serviceAccess).toEqual({accessMode:'membership'})
   expect((await adminRead(admin.token,search)).body).toEqual(page.body)
   process.env.BRIAN_DIRECTORY_EMAIL_SERVICES=workspaceId+':'+service.id
   await pool.query("UPDATE workspace_members SET role='member' WHERE workspace_id=$1 AND user_id=$2",[workspaceId,owner])
   expect((await adminRead(admin.token,addressSearch)).body).toEqual({members:[]})
   await expect(pool.query("UPDATE oauth_authorizations SET directory_email_membership_id=NULL WHERE external_service_id=$1 AND directory_email_membership_id IS NOT NULL",[service.id]))
    .rejects.toThrow('directory_email_consent_immutable')
   await pool.query("UPDATE workspace_members SET role='owner' WHERE workspace_id=$1 AND user_id=$2",[workspaceId,owner])
   await request(app).post(base+'/oauth/revoke').type('form').send({token:admin.token}).expect(200)
   expect((await adminRead(admin.token,addressSearch)).status).toBe(401)
  } finally {
   await pool.query("UPDATE workspace_members SET role='owner' WHERE workspace_id=$1 AND user_id=$2",[workspaceId,owner])
   if(prior===undefined)delete process.env.BRIAN_DIRECTORY_EMAIL_SERVICES
   else process.env.BRIAN_DIRECTORY_EMAIL_SERVICES=prior
  }
  const other=await register(), canonical=await connect(other,'read')
  expect((await request(app).get(`/api/external-services/${other.id}/membership`).set('Authorization',`Bearer ${canonical.token}`)).status).toBe(401)
  await request(app).delete(`/api/external-services/workspaces/${workspaceId}/${service.id}`).set('Authorization',`Bearer ${ownerToken}`).expect(204)
  expect((await read('/membership')).status).toBe(401)
  expect((await post('/members',{id:owner})).status).toBe(401)
 })
 it('requires a fresh consent review after switching accounts for the same request',async()=>{
  const service=await register()
  const {base,verifier,signed,review}=await consent(service)
  expect(review.status).toBe(200)
  expect(review.body.account.id).toBe(member)
  const decision={req:signed,decision:'allow',workspaceId,review:review.body.application.review}
  const stale=await request(app).post(`${base}/consent`).set('Authorization',`Bearer ${ownerToken}`).send(decision)
  expect(stale.status).toBe(409)
  expect(stale.body).toEqual({error:'application_review_changed'})

  const fresh=await request(app).get(`${base}/consent`).set('Authorization',`Bearer ${ownerToken}`).query({req:signed})
  expect(fresh.status).toBe(200)
  expect(fresh.body.account.id).toBe(owner)
  const allowed=await request(app).post(`${base}/consent`).set('Authorization',`Bearer ${ownerToken}`)
   .send({...decision,review:fresh.body.application.review})
  expect(allowed.status).toBe(200)
  const callback=new URL(allowed.body.redirectUrl)
  expect(callback.searchParams.get('state')).toBe('fictional-state')
  const token=await request(app).post(`${base}/token`).type('form').send({grant_type:'authorization_code',
   client_id:service.clientId,redirect_uri:redirectUri,code:callback.searchParams.get('code'),code_verifier:verifier})
  expect(token.status).toBe(200)
  const context=await request(app).get(`/api/external-services/${service.id}/context`)
   .set('Authorization',`Bearer ${token.body.access_token}`)
  expect(context.status).toBe(200)
  expect(context.body.userId).toBe(owner)
 })
 it('verifies a nonmember mailbox through explicit consent and single-use PKCE without a workspace selector',async()=>{
  const base='/api/external-services/verified-email/oauth',client='https://flow.example',uri=client+'/auth/callback'
  const email=`external-${outsider}@example.com`, verifier=randomBytes(32).toString('base64url')
  const params={client_id:client,redirect_uri:uri,response_type:'code',scope:'email',state:'fixture',
    code_challenge_method:'S256',code_challenge:createHash('sha256').update(verifier).digest('base64url')}
  const previous=process.env.BRIAN_VERIFIED_EMAIL_REDIRECT_URIS
  try {
   expect((await request(app).get(base+'/authorize').query(params)).status).toBe(400)
   process.env.BRIAN_VERIFIED_EMAIL_REDIRECT_URIS=uri
   await pool.query('UPDATE users SET email=$2 WHERE id=$1',[outsider,email])
   const login=await request(app).get(base+'/authorize').query(params)
   expect(login.status).toBe(302)
   const req=new URL(login.headers.location).searchParams.get('req')!
   expect((await request(app).get(base+'/consent').query({req}).set('Authorization','Bearer '+outsiderToken)).status).toBe(403)
   const session=await authSessionStore.create(outsider,{deviceLabel:'Fixture',userAgent:null,ipAddress:null,verifiedMailbox:email.toUpperCase()})
   const token=createTokens(outsider,secret,session!).accessToken
   const consent=await request(app).get(base+'/consent').query({req}).set('Authorization','Bearer '+token)
   expect(consent.body).toEqual({client,email})
   const allow=await request(app).post(base+'/consent').set('Authorization','Bearer '+token).send({req,decision:'allow',email})
   expect(allow.status,JSON.stringify(allow.body)).toBe(200)
   const code=new URL(allow.body.redirectUrl).searchParams.get('code')
   const form={client_id:client,redirect_uri:uri,grant_type:'authorization_code',code,code_verifier:verifier}
   const exchange=(body:object)=>request(app).post(base+'/token').type('form').send(body)
   expect((await exchange({...form,code_verifier:'x'.repeat(43)})).status).toBe(400)
   const granted=await exchange(form)
   expect(granted.status).toBe(200)
   expect((await exchange(form)).status).toBe(400)
   const identity=()=>request(app).get(base+'/verified-email').set('Authorization','Bearer '+granted.body.access_token)
   expect((await identity()).body).toEqual({sub:outsider,email,email_verified:true})
   expect((await identity()).status).toBe(401)
  } finally {
   if(previous===undefined)delete process.env.BRIAN_VERIFIED_EMAIL_REDIRECT_URIS
   else process.env.BRIAN_VERIFIED_EMAIL_REDIRECT_URIS=previous
  }
 })
 it('only includes the authenticated human profile on opt-in without changing the access revision', async () => {
  const service = await register()
  const ownerGrant = await connect(service, 'read_write', ownerToken)
  const memberGrant = await connect(service)
  const path = `/api/external-services/${service.id}/context`
  async function read(token: string, includeIdentity = false) {
    const response = await request(app).get(path).query(includeIdentity ? {include: 'identity'} : {}).set('Authorization', `Bearer ${token}`)
    expect(response.status).toBe(200)
    return response.body
  }
  const initialOwner = await read(ownerGrant.token)
  const ownerIdentity = {displayName: 'Example Owner', avatarUrl: 'https://profile.example/owner.png'}
  expect(initialOwner.identity).toBeUndefined()
  expect(await read(ownerGrant.token, true)).toEqual({...initialOwner, identity: ownerIdentity})
  const initialMember = await read(memberGrant.token, true)
  expect(initialMember.userId).toBe(member)
  expect(initialMember.identity).toBeUndefined()

  const avatarUrl = `http://localhost:8070/api/account/avatar/${member}?v=example`
  try {
    await pool.query('UPDATE users SET avatar_url=$2 WHERE id=$1', [member, avatarUrl])
    expect(await read(memberGrant.token, true)).toEqual({...initialMember, identity: {avatarUrl}})
    await pool.query('UPDATE users SET name=$2 WHERE id=$1', [member, '  Example Member  '])
    expect(await read(memberGrant.token, true)).toEqual({...initialMember, identity: {displayName: 'Example Member', avatarUrl}})
    expect(await read(memberGrant.token)).toEqual(initialMember)
    expect((await read(ownerGrant.token, true)).identity).toEqual(ownerIdentity)

    for (const invalid of ['data:image/png;base64,abc', '/local.png', 'https:invalid.example/image.png',
      'https://user:password@profile.example/image.png', 'https://@profile.example/image.png',
      `https://profile.example/${'a'.repeat(2048)}`]) {
      await pool.query('UPDATE users SET avatar_url=$2 WHERE id=$1', [member, invalid])
      expect(await read(memberGrant.token, true)).toEqual({...initialMember, identity: {displayName: 'Example Member'}})
    }
    await pool.query('UPDATE users SET avatar_url=NULL WHERE id=$1', [member])
    expect(await read(memberGrant.token, true)).toEqual({...initialMember, identity: {displayName: 'Example Member'}})
  } finally {
    await pool.query('UPDATE users SET name=NULL, avatar_url=NULL WHERE id=$1', [member])
  }
 })
 it('uses real PKCE consent, single-use codes, current department tiers and shared Project modes without module admission',async()=>{
  const service=await register(),c=await connect(service)
  const context=await request(app).get(`/api/external-services/${service.id}/context`).set('Authorization',`Bearer ${c.token}`)
  expect(context.status,JSON.stringify(context.body)).toBe(200);expect(context.body).toMatchObject({version:1,workspaceId,userId:member,scope:'read_write',clearance:'internal',projectMode:'shared',departmentRead:{base:'internal',departments:{[department]:'confidential'},projects:{[project]:'member'}},departmentCompartments:{[department]:`team:${department}`},departmentNames:{[department]:'Fictional department'},projectNames:{[project]:'Fictional project'}})
  expect(context.body.departmentRead.departments[otherDepartment]).toBeUndefined();expect(context.body.departmentNames[otherDepartment]).toBeUndefined()
  expect((await request(app).post(`${c.base}/token`).type('form').send(c.tokenBody)).status).toBe(400)
  expect(await createDbOAuthAuthorizationStore().getByIdSystem(context.body.authorizationId)).toBeNull()
  const other=await register();expect((await request(app).get(`/api/external-services/${other.id}/context`).set('Authorization',`Bearer ${c.token}`)).status).toBe(401)
  expect((await request(app).get(`/api/external-services/${service.id}/context`).set('Authorization',`Bearer ${memberToken}`)).status).toBe(401)
  const before=context.body.revision
  await pool.query("UPDATE department_edges SET clearance='public' WHERE department_id=$1 AND user_id=$2",[department,member])
  const reduced=await request(app).get(`/api/external-services/${service.id}/context`).set('Authorization',`Bearer ${c.token}`)
  expect(reduced.body.revision).not.toBe(before);expect(reduced.body.departmentRead.departments[department]).toBe('public')
  await pool.query("UPDATE department_edges SET clearance='confidential' WHERE department_id=$1 AND user_id=$2",[department,member])
 })
 it('exports shared Project labels for live timed members and owner oversight',async()=>{
  const service=await register(),memberGrant=await connect(service,'read'),ownerGrant=await connect(service,'read',ownerToken)
  const read=async(token:string)=>{
   const response=await request(app).get(`/api/external-services/${service.id}/context`).set('Authorization',`Bearer ${token}`)
   expect(response.status,JSON.stringify(response.body)).toBe(200)
   return response.body
  }
  await pool.query("UPDATE project_shared_members SET expires_at=now()+interval '10 minutes' WHERE project_id=$1 AND user_id=$2",[project,member])
  try {
   const active=await read(memberGrant.token), oversight=await read(ownerGrant.token)
   expect(active.departmentRead.projects[project]).toBe('member')
   expect(oversight.departmentRead.projects[project]).toBe('oversight')
   for(const context of [active,oversight]){
    expect(context.projectIds).toContain(project)
    expect(context.projectNames[project]).toBe('Fictional project')
   }
   await pool.query("UPDATE project_shared_members SET expires_at=now()-interval '1 minute' WHERE project_id=$1 AND user_id=$2",[project,member])
   const expired=await read(memberGrant.token)
   expect(expired.departmentRead.projects?.[project]).toBeUndefined()
   expect(expired.projectIds).not.toContain(project)
   expect(expired.projectNames[project]).toBeUndefined()
   expect(expired.revision).not.toBe(active.revision)
   expect(await read(ownerGrant.token)).toEqual(oversight)
  } finally {
   await pool.query('UPDATE project_shared_members SET expires_at=NULL WHERE project_id=$1 AND user_id=$2',[project,member])
  }
 })
 it('rejects outsiders and reviewed access changes; recognizes service sign-in continuation',async()=>{
  const service=await register(),c=await consent(service)
  expect(await applicationOnboardingFromNextPath(`/oauth/authorize?application=${service.id}&service=1&req=${encodeURIComponent(c.signed)}`,secret)).toBe('application')
  expect((await consent(service,outsiderToken)).review.status).toBe(403)
  await pool.query("UPDATE department_edges SET expires_at=now()-interval '1 minute' WHERE department_id=$1 AND user_id=$2",[department,member])
  const stale=await request(app).post(`${c.base}/consent`).set('Authorization',`Bearer ${memberToken}`).send({req:c.signed,decision:'allow',workspaceId,review:c.review.body.application.review})
  expect(stale.status).toBe(409)
  await pool.query('UPDATE department_edges SET expires_at=NULL WHERE department_id=$1 AND user_id=$2',[department,member])
 })
 it('recovers a lost service rotation only for the same live attempt and remaining lifetime',async()=>{
  const service=await register(),c=await connect(service)
  const body={grant_type:'refresh_token',client_id:service.clientId,refresh_token:c.refresh,refresh_attempt:randomBytes(32).toString('base64url')}
  const send=(overrides={})=>request(app).post(c.base+'/token').type('form').send({...body,...overrides})
  expect((await send({refresh_attempt:'bad'})).status).toBe(400)
  const [first,second]=await Promise.all([send(),send()])
  expect([first.status,second.status]).toEqual([200,200])
  expect(second.body.access_token).toBe(first.body.access_token)
  expect(second.body.refresh_token).toBe(first.body.refresh_token)
  expect((await send({refresh_attempt:undefined})).status).toBe(400)
  expect((await send({refresh_attempt:randomBytes(32).toString('base64url')})).status).toBe(400)
  expect((await send({refresh_token:c.refresh+'x'})).status).toBe(400)
  await pool.query("UPDATE oauth_authorizations SET access_token_expires_at=now()+interval '9 minutes' WHERE client_id=$1",[service.clientId])
  const retry=await send()
  expect(retry.status).toBe(200)
  expect(retry.body.expires_in).toBeLessThanOrEqual(540)
  expect(retry.body.refresh_token).toBe(first.body.refresh_token)
  const next={refresh_token:first.body.refresh_token,refresh_attempt:randomBytes(32).toString('base64url')}
  const rotated=await send(next)
  expect(rotated.status).toBe(200)
  expect((await send()).status).toBe(400)
  await request(app).post(c.base+'/revoke').type('form').send({token:rotated.body.refresh_token}).expect(200)
  expect((await send(next)).status).toBe(400)
 })
 it('does not extend the service recovery window on use',async()=>{
  const service=await register(),c=await connect(service)
  const send=()=>request(app).post(c.base+'/token').type('form').send({grant_type:'refresh_token',client_id:service.clientId,refresh_token:c.refresh,refresh_attempt:'a'.repeat(43)})
  expect((await send()).status).toBe(200)
  await pool.query("UPDATE oauth_authorizations SET access_token_expires_at=now()+interval '7 minutes',last_used_at=now() WHERE client_id=$1",[service.clientId])
  expect((await send()).status).toBe(400)
 })
 it('rotates refresh tokens and rejects old access, replay and revoked authorization',async()=>{
  const service=await register(),c=await connect(service),refresh={grant_type:'refresh_token',client_id:service.clientId,refresh_token:c.refresh}
  const rotated=await request(app).post(`${c.base}/token`).type('form').send(refresh);expect(rotated.status).toBe(200)
  expect((await request(app).post(`${c.base}/token`).type('form').send(refresh)).status).toBe(400)
  expect((await request(app).get(`/api/external-services/${service.id}/context`).set('Authorization',`Bearer ${c.token}`)).status).toBe(401)
  expect((await request(app).post(`${c.base}/revoke`).type('form').send({token:rotated.body.refresh_token})).status).toBe(200)
  expect((await request(app).get(`/api/external-services/${service.id}/context`).set('Authorization',`Bearer ${rotated.body.access_token}`)).status).toBe(401)
  expect((await request(app).post(`${c.base}/token`).type('form').send({...refresh,refresh_token:rotated.body.refresh_token})).status).toBe(400)
 })
 it('reconciles the same service/user canonical receipt after renewed consent without sharing receipt ownership',async()=>{
  const service=await register(),first=await connect(service)
  const original={key:'create_company',command:{idempotencyKey:randomUUID(),input:{name:'Fictional renewed-consent client',domain:'recovery.example'}}}
  const post=(target:typeof service,token:string,kind:string,body=original)=>request(app).post(`/api/external-services/${target.id}/canonical/${kind}`).set('Authorization',`Bearer ${token}`).send(body)
  const created=await post(service,first.token,'command');expect(created.status,JSON.stringify(created.body)).toBe(200)
  const renewed=await connect(service)
  expect((await post(service,first.token,'reconcile')).status).toBe(401)
  const reconciled=await post(service,renewed.token,'reconcile');expect(reconciled.status,JSON.stringify(reconciled.body)).toBe(200)
  expect(reconciled.body).toEqual({state:'applied',receipt:created.body})
  expect((await post(service,renewed.token,'command')).body).toEqual(created.body)
  expect((await post(service,renewed.token,'reconcile',{...original,command:{...original.command,input:{...original.command.input,name:'Changed original input'}}})).status).toBe(409)
  const other=await register(),otherGrant=await connect(other)
  const isolated=await post(other,otherGrant.token,'reconcile');expect(isolated.status).toBe(200);expect(isolated.body).toEqual({state:'uncertain'})
 })
 it('creates, replays, reads and patches canonical CRM through OAuth without an ERP module',async()=>{
  const service=await register(),c=await connect(service),base=`/api/external-services/${service.id}/canonical`
  const post=(kind:string,body:object)=>request(app).post(`${base}/${kind}`).set('Authorization',`Bearer ${c.token}`).send(body)
  const command={key:'create_company',command:{idempotencyKey:randomUUID(),input:{name:'Fictional external client',domain:'client.example'}}}
  const created=await post('command',command);expect(created.status,JSON.stringify(created.body)).toBe(200)
  expect(created.body.effect).toBe('committed');expect(created.body.resources).toHaveLength(1)
  const ref=created.body.resources[0];expect(ref.workspaceId).toBe(workspaceId);expect(ref.typeKey).toBe('company')
  const replay=await post('command',command);expect(replay.status,JSON.stringify(replay.body)).toBe(200);expect(replay.body).toEqual(created.body)
  const read=await post('query',{key:'get',input:{type:'company',id:ref.id,fields:['name','domain']}})
  expect(read.status,JSON.stringify(read.body)).toBe(200);expect(read.body.values.name).toBe('Fictional external client')
  const batch=await post('query',{key:'get_companies',input:{ids:[ref.id]}})
  expect(batch.status).toBe(200);expect(batch.body).toEqual({records:[read.body]})
  const undeclared=await post('query',{key:'get',input:{type:'company',id:ref.id,fields:['undeclared']}})
  expect(undeclared.status).toBe(403);expect(undeclared.body).toMatchObject({error:'access_unavailable',effect:'none'})
  const reconciled=await post('reconcile',command);expect(reconciled.status,JSON.stringify(reconciled.body)).toBe(200)
  expect(reconciled.body.state).toBe('applied')
  const update=await post('command',{key:'patch_company',command:{idempotencyKey:randomUUID(),expectedVersion:read.body.ref.version,input:{id:ref.id,patch:{name:'Fictional updated client'}}}})
  expect(update.status,JSON.stringify(update.body)).toBe(200)
  const scope=await loadExternalServiceAccessSystem(workspaceId,member);expect(scope).not.toBeNull()
  const memberRead=await post('query',{key:'get',input:{type:'workspace_member',id:member,fields:['id']}})
  expect(memberRead.status,JSON.stringify(memberRead.body)).toBe(200);expect(memberRead.body.values.id).toBe(member);expect(memberRead.body.ref.id).toBe(member)
  const roster=await post('query',{key:'member_candidates',input:{query:member,limit:5}})
  expect(roster.status,JSON.stringify(roster.body)).toBe(200);expect(roster.body.members).toHaveLength(1);expect(roster.body.members[0]).toMatchObject({displayName:member,record:{ref:{id:member},values:{id:member}}})
  const absentMember=await post('query',{key:'get',input:{type:'workspace_member',id:outsider,fields:['id']}});expect(absentMember.status).toBe(403)
  const fabricated=await post('query',{key:'get',input:{type:'company',id:randomUUID(),fields:['name']}});expect(fabricated.status).toBe(403)
  expect((await pool.query("SELECT count(*)::int AS n FROM application_clients WHERE workspace_id=$1 AND module_key='erp'",[workspaceId])).rows[0].n).toBe(0)
 })
 it('preserves exact company query evidence for excluded rows and rejects drift before disclosure',async()=>{
  const service=await register(),grant=await connect(service),route=`/api/external-services/${service.id}/canonical`
  const post=(target:express.Express,kind:string,body:object)=>request(target).post(`${route}/${kind}`)
   .set('Authorization',`Bearer ${grant.token}`).send(body)
  async function company(name:string,domain?:string) {
   const created=await post(app,'command',{key:'create_company',command:{idempotencyKey:randomUUID(),input:{name,...(domain?{domain}:{})}}})
   expect(created.status,JSON.stringify(created.body)).toBe(200)
   return created.body.resources[0] as {id:string;version:string}
  }
  const first=await company('Fictional %_ catalog A'),second=await company('Fictional %_ catalog B','directory.example')
  const excluded=await company('Fictional ZZ catalog')
  const query={fields:['name','domain'],filters:[{field:'name',op:'contains',value:'fICTIONAL %_ CATALOG'}],
   sort:[{field:'name',direction:'asc'}],aggregate:[],limit:1}
  const search=(target=app,selection:typeof query & {cursor?:string}=query)=>post(target,'query',{key:'query',input:{type:'company',query:selection}})
  const page=await search()
  expect(page.status,JSON.stringify(page.body)).toBe(200)
  expect(page.body.records).toHaveLength(1)
  const point=await post(app,'query',{key:'get',input:{type:'company',id:first.id,fields:['name','domain']}})
  expect(point.status).toBe(200)
  expect(page.body.records[0]).toEqual(point.body)
  expect(page.body.records[0].values).toEqual({name:'Fictional %_ catalog A',domain:null})
  expect(page.body.nextCursor).toEqual(expect.any(String))

  const all=[first,second,excluded].map(({id,version})=>({id,version})),ids=all.map(record=>record.id)
  const {rows:observed}=await pool.query(`SELECT o.source_id AS id,o.source_version AS version FROM application_field_resources r
   JOIN application_field_observations o ON o.workspace_id=r.workspace_id AND o.resource_id=r.id
   WHERE r.workspace_id=$1 AND r.type_key='company' AND r.selection='query' AND r.fields=ARRAY['name'] AND o.source_id=ANY($2::uuid[])`,[workspaceId,ids])
  expect(observed).toHaveLength(3)
  expect(observed).toEqual(expect.arrayContaining(all))
  expect((await pool.query(`SELECT 1 FROM application_query_domains WHERE workspace_id=$1 AND type_key='company'
   AND domain->'requiredFields'='["name"]'::jsonb AND domain->'candidates' @> $2::jsonb`,[workspaceId,JSON.stringify(all)])).rowCount).toBeGreaterThan(0)
  const next=await search(app,{...query,cursor:page.body.nextCursor})
  expect(next.status).toBe(200)
  expect(next.body.records).toHaveLength(1)
  expect(next.body.records[0]).toMatchObject({ref:{id:second.id,version:second.version},values:{domain:'directory.example'}})
  expect(next.body.nextCursor).toBeUndefined()
  const empty=await search(app,{...query,filters:[{field:'name',op:'contains',value:'Fictional unmatched catalog'}]})
  expect(empty.status).toBe(200)
  expect(empty.body).toEqual({records:[]})

  const native=createExternalServiceNativeApplicationModule(),ownerQuery=native.queries.query
  let changed=false
  const dispatcher=new ApplicationPlatformService([{...native,queries:{...native.queries,query:{...ownerQuery,
   async execute(context,raw) {
    const result=await ownerQuery.execute(context,raw)
    const update=await context.transaction.query("UPDATE entities SET display_name='Fictional still excluded' WHERE workspace_id=$1 AND id=$2",[workspaceId,excluded.id])
    changed=update.rowCount===1
    return result
   },
  }}}])
  const racing=express()
  racing.use('/api/external-services/:serviceId',externalServiceCanonicalRoutes({service:dispatcher}))
  const refused=await search(racing)
  expect(changed,JSON.stringify(refused.body)).toBe(true)
  expect(refused.status,JSON.stringify(refused.body)).toBe(403)
  expect(refused.body).toMatchObject({error:'access_unavailable',effect:'none'})
  expect(refused.body.records).toBeUndefined()
  expect((await pool.query('SELECT display_name FROM entities WHERE id=$1',[excluded.id])).rows[0].display_name).toBe('Fictional ZZ catalog')

  const hidden=randomUUID()
  await pool.query(`INSERT INTO entities(id,workspace_id,kind,display_name,source,user_id,created_by_user_id)
   VALUES($1,$2,'company','Fictional %_ catalog 0','user',$3,$3)`,[hidden,workspaceId,owner])
  const fallback=await search()
  expect(fallback.status,JSON.stringify(fallback.body)).toBe(200)
  expect(fallback.body).toEqual(page.body)
  expect((await pool.query(`SELECT 1 FROM application_field_resources WHERE workspace_id=$1 AND resource_id=$2 AND selection='query'`,[workspaceId,hidden])).rowCount).toBe(0)
 })
 it('preserves related company evidence for the complete contact query cohort',async()=>{
  const service=await register(),grant=await connect(service),route=`/api/external-services/${service.id}/canonical`
  const post=(target:express.Express,kind:string,body:object)=>request(target).post(`${route}/${kind}`)
   .set('Authorization',`Bearer ${grant.token}`).send(body)
  async function create(key:'create_company'|'create_contact',input:object) {
   const response=await post(app,'command',{key,command:{idempotencyKey:randomUUID(),input}})
   expect(response.status,JSON.stringify(response.body)).toBe(200)
   return response.body.resources[0] as {id:string;version:string}
  }
  const company=await create('create_company',{name:'Fictional linked company'})
  const otherCompany=await create('create_company',{name:'Fictional excluded parent'})
  const selected=await create('create_contact',{name:'Fictional linked contact',companyId:company.id})
  const excluded=await create('create_contact',{name:'Fictional linked second contact',companyId:otherCompany.id})
  const unlinked=await create('create_contact',{name:'Fictional unlinked contact'})
  const body={key:'query',input:{type:'person',query:{fields:['name','email','phone','companyId'],filters:[
   {field:'companyId',op:'eq',value:company.id},{field:'name',op:'contains',value:'Fictional linked'},
  ],sort:[{field:'name',direction:'asc'}],limit:10}}}
  const result=await post(app,'query',body)
  expect(result.status,JSON.stringify(result.body)).toBe(200)
  expect(result.body.records).toHaveLength(1)
  expect(result.body.records[0]).toMatchObject({ref:{id:selected.id,version:selected.version},values:{companyId:company.id,email:null,phone:null}})
  const {rows:observed}=await pool.query(`SELECT r.resource_id AS contact,o.source_version AS version,child.resource_id AS parent
   FROM application_field_resources r
   JOIN application_field_observations o ON o.workspace_id=r.workspace_id AND o.resource_id=r.id
   LEFT JOIN application_field_observation_sources s ON s.workspace_id=o.workspace_id AND s.resource_id=o.resource_id AND s.version=o.version
   LEFT JOIN application_field_resources child ON child.workspace_id=s.workspace_id AND child.id=s.source_id
    AND child.type_key='company' AND child.selection='identity' AND child.fields='{}'::text[]
   WHERE r.workspace_id=$1 AND r.type_key='person' AND r.selection='query'
    AND r.fields=ARRAY['companyId','name'] AND r.resource_id=ANY($2::uuid[])`,[workspaceId,[selected.id,excluded.id,unlinked.id]])
  expect(observed).toHaveLength(3)
  expect(observed).toEqual(expect.arrayContaining([
   {contact:selected.id,version:selected.version,parent:company.id},
   {contact:excluded.id,version:excluded.version,parent:otherCompany.id},
   {contact:unlinked.id,version:unlinked.version,parent:null},
  ]))

  const native=createExternalServiceNativeApplicationModule(),ownerQuery=native.queries.query
  let changed=false
  const dispatcher=new ApplicationPlatformService([{...native,queries:{...native.queries,query:{...ownerQuery,
   async execute(context,raw) {
    const records=await ownerQuery.execute(context,raw)
    const update=await context.transaction.query("UPDATE entities SET display_name='Fictional changed excluded parent' WHERE workspace_id=$1 AND id=$2",[workspaceId,otherCompany.id])
    changed=update.rowCount===1
    return records
   },
  }}}])
  const racing=express()
  racing.use('/api/external-services/:serviceId',externalServiceCanonicalRoutes({service:dispatcher}))
  const refused=await post(racing,'query',body)
  expect(changed,JSON.stringify(refused.body)).toBe(true)
  expect(refused.status,JSON.stringify(refused.body)).toBe(403)
  expect(refused.body.records).toBeUndefined()
  await pool.query('UPDATE entities SET user_id=$2 WHERE id=$1',[otherCompany.id,owner])
  const withheld=await post(app,'query',body)
  expect(withheld.status,JSON.stringify(withheld.body)).toBe(403)
  expect(withheld.body).toMatchObject({error:'access_unavailable',effect:'none'})
  expect(withheld.body.records).toBeUndefined()
 })
 it('discovers only currently authorized file projections through the canonical owner',async()=>{
  const file=await createWorkspaceFile(owner,{workspaceId,path:`/${randomUUID()}.pdf`,parentPath:'/',name:'Fictional visible agreement.pdf',title:'Fictional visible agreement',mime:'application/pdf',sizeBytes:23,storageUri:'fixture://visible-agreement',createdByUserId:owner,compartments:[],projectIds:[],sensitivity:'internal'})
  const appendix=await createWorkspaceFile(owner,{workspaceId,path:`/${randomUUID()}.pdf`,parentPath:'/',name:'Fictional agreement appendix.pdf',title:'Fictional agreement appendix',mime:'application/pdf',sizeBytes:29,storageUri:'fixture://visible-appendix',createdByUserId:owner,compartments:[],projectIds:[],sensitivity:'internal'})
  const privateFile=await createWorkspaceFile(owner,{workspaceId,path:`/${randomUUID()}.pdf`,parentPath:'/',name:'Fictional private agreement.pdf',title:'Fictional private agreement',mime:'application/pdf',sizeBytes:44,storageUri:'fixture://private-agreement',createdByUserId:owner,userId:owner,compartments:[],projectIds:[],sensitivity:'internal'})
  const service=await register(),c=await connect(service)
  const result=await request(app).post(`/api/external-services/${service.id}/canonical/query`).set('Authorization',`Bearer ${c.token}`).send({key:'file_candidates',input:{query:'agreement',limit:25}})
  expect(result.status,JSON.stringify(result.body)).toBe(200)
  expect(result.body.records.map((record:{ref:{id:string}})=>record.ref.id)).toContain(file.id)
  expect(result.body.records.map((record:{ref:{id:string}})=>record.ref.id)).toContain(appendix.id)
  expect(result.body.records.map((record:{ref:{id:string}})=>record.ref.id)).not.toContain(privateFile.id)
  const projection=result.body.records.find((record:{ref:{id:string}})=>record.ref.id===file.id)
  expect(projection.values).toMatchObject({name:'Fictional visible agreement.pdf',mimeType:'application/pdf',sizeBytes:23})
  expect(JSON.stringify(result.body)).not.toContain('fixture://')
  const point=await request(app).post(`/api/external-services/${service.id}/canonical/query`).set('Authorization',`Bearer ${c.token}`)
   .send({key:'get',input:{type:'file',id:file.id,fields:['name','mimeType','sizeBytes']}})
  expect(point.status).toBe(200)
  expect(projection).toEqual(point.body)
  const mcp=await request(app).post(`/api/external-services/${service.id}/canonical/mcp`).set('Authorization',`Bearer ${c.token}`)
   .set('Accept','application/json, text/event-stream').send({jsonrpc:'2.0',id:1,method:'tools/call',
    params:{name:'canonicalQuery',arguments:{key:'file_candidates',input:{query:'agreement',limit:25}}}})
  expect(mcp.status).toBe(200)
  const data=mcp.text.split('\n').find(line=>line.startsWith('data: '))
  const response=data?JSON.parse(data.slice(6)):mcp.body
  expect(JSON.parse(response.result.content[0].text)).toEqual(result.body)
 })
 it('withholds the entire candidate cohort if a selected file is withdrawn between owner reads',async()=>{
  const name='Fictional batch-withdrawal evidence'
  const file=(index:number)=>createWorkspaceFile(member,{workspaceId,path:`/${randomUUID()}.pdf`,parentPath:'/',
   name:`${name} ${index}.pdf`,title:name,mime:'application/pdf',sizeBytes:index,storageUri:`fixture://batch-${index}`,
   createdByUserId:member,compartments:[],projectIds:[],sensitivity:'internal'})
  const withdrawn=await file(1),remaining=await file(2)
  const service=await register(),c=await connect(service,'read')
  const native=createExternalServiceNativeApplicationModule(),batch=native.queries[externalCandidateRecordsQuery]
  let removed=false
  const dispatcher=new ApplicationPlatformService([{...native,queries:{...native.queries,
   [externalCandidateRecordsQuery]:{...batch,async execute(context,raw) {
    const value=await batch.execute(context,raw)
    const update=await context.transaction.query('UPDATE workspace_files SET valid_to=now() WHERE workspace_id=$1 AND id=$2',[workspaceId,withdrawn.id])
    removed=update.rowCount===1
    return value
   }},
  }}])
  const racing=express()
  racing.use('/api/external-services/:serviceId',externalServiceCanonicalRoutes({service:dispatcher}))
  const query={key:'file_candidates',input:{query:name,limit:25}}
  const call=(target:express.Express)=>request(target).post(`/api/external-services/${service.id}/canonical/query`)
   .set('Authorization',`Bearer ${c.token}`).send(query)
  const denied=await call(racing)
  expect(removed,JSON.stringify(denied.body)).toBe(true)
  expect(denied.status,JSON.stringify(denied.body)).toBe(403)
  expect(denied.body.records).toBeUndefined()
  const current=await call(app)
  expect(current.status).toBe(200)
  expect(current.body.records.map((record:{ref:{id:string}})=>record.ref.id).sort()).toEqual([withdrawn.id,remaining.id].sort())
 })
 it('rechecks the roster fallback label before disclosing an unchanged canonical member',async()=>{
  const email=`fictional-candidate-${owner}@example.test`
  const [prior]= (await pool.query<{name:string|null;email:string|null}>('SELECT name,email FROM users WHERE id=$1',[owner])).rows
  await pool.query("UPDATE users SET name=' ',email=$2 WHERE id=$1",[owner,email])
  try {
   const service=await register(),c=await connect(service,'read'),url=`/api/external-services/${service.id}/canonical/query`
   const post=(target:express.Express,key:string,input:object)=>request(target).post(url).set('Authorization',`Bearer ${c.token}`).send({key,input})
   const point=await post(app,'get',{type:'workspace_member',id:owner,fields:['id']})
   expect(point.status).toBe(200)
   const input={limit:2}
   const original=await post(app,'member_candidates',input)
   expect(original.status).toBe(200)
   const selectOwner=(result:typeof original)=>result.body.members.find((item:{record:{ref:{id:string}}})=>item.record.ref.id===owner)
   expect(original.body.members).toHaveLength(2)
   expect(selectOwner(original)).toEqual({record:point.body,displayName:email})
   const native=new ApplicationPlatformService([createExternalServiceNativeApplicationModule()])
   let reads=0
   const dispatcher={command:native.command.bind(native),reconcile:native.reconcile.bind(native),
    async query(...args:Parameters<typeof native.query>){
     const value=await native.query(...args)
     if(++reads===1)await pool.query("UPDATE users SET email=NULL WHERE id=$1",[owner])
     return value
    }}
   const racing=express()
   racing.use('/api/external-services/:serviceId',externalServiceCanonicalRoutes({service:dispatcher}))
   const denied=await post(racing,'member_candidates',input)
   expect(denied.status,JSON.stringify(denied.body)).toBe(403)
   expect(reads).toBe(2)
   expect(denied.body.members).toBeUndefined()
   const current=await post(app,'member_candidates',input)
   expect(current.status).toBe(200)
   expect(current.body.members).toHaveLength(2)
   expect(selectOwner(current)).toEqual({record:point.body,displayName:owner})
  } finally {
   await pool.query('UPDATE users SET name=$2,email=$3 WHERE id=$1',[owner,prior.name,prior.email])
  }
 })
 it('advertises exact file batches only to authenticated callers and enforces point-read parity',async()=>{
  const file=(name:string,userId?:string)=>createWorkspaceFile(owner,{workspaceId,path:`/${randomUUID()}.pdf`,parentPath:'/',
   name,mime:'application/pdf',sizeBytes:23,storageUri:`fixture://${randomUUID()}`,createdByUserId:owner,userId,
   compartments:[],projectIds:[],sensitivity:'internal'})
  const first=await file('Fictional contract.pdf'),second=await file('Fictional appendix.pdf'),privateFile=await file('Fictional private.pdf',owner)
  const service=await register(),c=await connect(service,'read'),base=`/api/external-services/${service.id}`
  const post=(key:string,input:object)=>request(app).post(`${base}/canonical/query`).set('Authorization',`Bearer ${c.token}`).send({key,input})
  const context=await request(app).get(`${base}/context`).set('Authorization',`Bearer ${c.token}`)
  expect(context.status).toBe(200)
  expect(context.headers['x-brian-canonical-capabilities']).toBe('get_files')
  expect(context.body).not.toHaveProperty('capabilities')
  const anonymous=await request(app).get(`${base}/context`)
  expect(anonymous.status).toBe(401)
  expect(anonymous.headers['x-brian-canonical-capabilities']).toBeUndefined()

  const ids=[second.id,first.id,second.id]
  const exact=[]
  for(const id of ids.slice(0,2)) {
   const point=await post('get',{type:'file',id})
   expect(point.status,JSON.stringify(point.body)).toBe(200)
   exact.push(point.body)
  }
  const batch=await post('get_files',{ids})
  expect(batch.status,JSON.stringify(batch.body)).toBe(200)
  expect(batch.body).toEqual({records:[...exact,exact[0]]})
  for(const deniedId of [privateFile.id,randomUUID()]) {
   const point=await post('get',{type:'file',id:deniedId})
   expect(point.status).toBe(403)
   expect(point.body).toMatchObject({error:'access_unavailable',effect:'none'})
   expect(point.body.values).toBeUndefined()
   const denied=await post('get_files',{ids:[first.id,deniedId]})
   expect(denied.status).toBe(403)
   expect(denied.body).toMatchObject({error:'access_unavailable',effect:'none'})
   expect(denied.body.records).toBeUndefined()
  }
  expect((await post('get_files',{ids:Array(101).fill(first.id)})).status).toBe(400)
  expect(await deleteWorkspaceFile(owner,workspaceId,first.id)).toBe(true)
  expect((await post('get_files',{ids})).status).toBe(403)
  expect((await post('get_files',{ids:[second.id]})).body).toEqual({records:[exact[0]]})
 })
 it('keeps canonical file evidence for shared leaves and files with source ancestry',async()=>{
  const file=(name:string)=>createWorkspaceFile(member,{workspaceId,path:`/${randomUUID()}.pdf`,parentPath:'/',
   name:`${name}.pdf`,mime:'application/pdf',sizeBytes:23,storageUri:`fixture://candidate-proof-${name}`,
   createdByUserId:member,compartments:[],projectIds:[],sensitivity:'internal'})
  const shared=await file('shared'),another=await file('another'),prior=await file('prior'),successor=await file('successor')
  await pool.query('UPDATE workspace_files SET valid_to=now(),superseded_by=$2 WHERE workspace_id=$3 AND id=$1',[prior.id,successor.id,workspaceId])
  const native=createExternalServiceNativeApplicationModule(),batch=native.queries.get_files
  const compare=new ApplicationPlatformService([{...native,queries:{...native.queries,get_files:{...batch,
   async execute(context,raw) {
    const result=await batch.execute(context,raw) as {records:Array<{ref:{id:string}}>}
    const ids=result.records.map(record=>record.ref.id)
    const point=await context.transaction.query<{value:{sources:unknown[]}}>(
     `SELECT read_native_application_record($1,'file',point.id,NULL) AS value
      FROM unnest($2::uuid[]) WITH ORDINALITY point(id,ord) ORDER BY point.ord`,[workspaceId,ids])
    expect(result.records.map(record=>boundScopeSources(record))).toEqual(point.rows.map(row=>row.value.sources))
    return result
   },
  }}}])
  const appWithProof=express()
  appWithProof.use('/api/external-services/:serviceId',externalServiceCanonicalRoutes({service:compare}))
  const service=await register(),grant=await connect(service,'read'),url=`/api/external-services/${service.id}/canonical/query`
  for(const ids of [[shared.id,another.id,shared.id],[successor.id,shared.id,successor.id]]) {
   const exact=await request(appWithProof).post(url).set('Authorization',`Bearer ${grant.token}`).send({key:'get_files',input:{ids}})
   expect(exact.status,JSON.stringify(exact.body)).toBe(200)
   expect(exact.body.records.map((record:{ref:{id:string}})=>record.ref.id)).toEqual(ids)
  }
 })
 it.each(['get','get_files'])('withholds an authorized file projection from %s when the credential is revoked before disclosure',async key=>{
  const file=await createWorkspaceFile(owner,{workspaceId,path:`/${randomUUID()}.pdf`,parentPath:'/',name:'Fictional scope change.pdf',
   mime:'application/pdf',sizeBytes:23,storageUri:'fixture://scope-change',createdByUserId:owner,compartments:[],projectIds:[],sensitivity:'internal'})
  const service=await register(),c=await connect(service,'read')
  const native=new ApplicationPlatformService([createExternalServiceNativeApplicationModule()])
  let revoked=false
  const dispatcher={
   command:native.command.bind(native),reconcile:native.reconcile.bind(native),
   async query(...args:Parameters<typeof native.query>){
    const result=await native.query(...args)
    const response=await request(app).post(`${c.base}/revoke`).type('form').send({token:c.token})
    revoked=response.status===200
    return result
   },
  }
  const racing=express()
  racing.use('/api/external-services/:serviceId',externalServiceCanonicalRoutes({service:dispatcher}))
  const response=await request(racing).post(`/api/external-services/${service.id}/canonical/query`)
   .set('Authorization',`Bearer ${c.token}`).send({key,input:key==='get'?{type:'file',id:file.id}:{ids:[file.id]}})
  expect(revoked,JSON.stringify(response.body)).toBe(true)
  expect(response.status,JSON.stringify(response.body)).toBe(403)
  expect(response.body).toMatchObject({error:'grant_revoked',effect:'none'})
  expect(response.body.records).toBeUndefined()
  expect(response.body.values).toBeUndefined()
 })
 it('withholds a point projection when its source is withdrawn after capture',async()=>{
  const file=await createWorkspaceFile(member,{workspaceId,path:`/${randomUUID()}.pdf`,parentPath:'/',name:'Fictional withdrawn agreement.pdf',
   mime:'application/pdf',sizeBytes:23,storageUri:'fixture://withdrawn-agreement',createdByUserId:member,compartments:[],projectIds:[],sensitivity:'internal'})
  const service=await register(),c=await connect(service,'read')
  const native=createExternalServiceNativeApplicationModule(),get=native.queries.get
  let withdrawn=false
  const dispatcher=new ApplicationPlatformService([{...native,queries:{...native.queries,get:{...get,
   async execute(context, raw) {
    const projection=await get.execute(context,raw)
    const update=await context.transaction.query('UPDATE workspace_files SET valid_to=now() WHERE workspace_id=$1 AND id=$2',[workspaceId,file.id])
    withdrawn=update.rowCount===1
    return projection
   },
  }}}])
  const racing=express()
  racing.use('/api/external-services/:serviceId',externalServiceCanonicalRoutes({service:dispatcher}))
  const response=await request(racing).post(`/api/external-services/${service.id}/canonical/query`)
   .set('Authorization',`Bearer ${c.token}`).send({key:'get',input:{type:'file',id:file.id}})
  expect(withdrawn).toBe(true)
  expect(response.status,JSON.stringify(response.body)).toBe(403)
  expect(response.body).toMatchObject({error:'access_unavailable',effect:'none'})
  expect(response.body.values).toBeUndefined()
 })
 it('preserves exact company batch order, omissions and authority through disclosure',async()=>{
  const service=await register(),grant=await connect(service),route=`/api/external-services/${service.id}/canonical`
  const post=(target:express.Express,kind:string,body:object)=>request(target).post(`${route}/${kind}`)
   .set('Authorization',`Bearer ${grant.token}`).send(body)
  async function company(name:string,domain?:string) {
   const response=await post(app,'command',{key:'create_company',command:{idempotencyKey:randomUUID(),input:{name,...(domain?{domain}:{})}}})
   expect(response.status,JSON.stringify(response.body)).toBe(200)
   return response.body.resources[0].id as string
  }
  const first=await company('Fictional explicit company','exact.example'),second=await company('Fictional company without domain')
  const ids=[second,first,second],batch=(target=app,requested=ids)=>post(target,'query',{key:'get_companies',input:{ids:requested}})
  const result=await batch()
  expect(result.status,JSON.stringify(result.body)).toBe(200)
  const point=async(id:string)=>{
   const response=await post(app,'query',{key:'get',input:{type:'company',id,fields:['name','domain']}})
   expect(response.status).toBe(200)
   return response.body
  }
  const firstPoint=await point(first),secondPoint=await point(second)
  expect(result.body).toEqual({records:[secondPoint,firstPoint,secondPoint]})
  expect(secondPoint.values.domain).toBeNull()
  const unavailable=await batch(app,[first,randomUUID()])
  expect(unavailable.status).toBe(403)
  expect(unavailable.body.records).toBeUndefined()

  const native=createExternalServiceNativeApplicationModule(),reader=native.queries.get_companies
  let changed=false
  const dispatcher=new ApplicationPlatformService([{...native,queries:{...native.queries,get_companies:{...reader,
   async execute(context,raw) {
    const records=await reader.execute(context,raw)
    const update=await context.transaction.query("UPDATE entities SET display_name='Fictional renamed exact company' WHERE workspace_id=$1 AND id=$2",[workspaceId,first])
    changed=update.rowCount===1
    return records
   },
  }}}])
  const racing=express()
  racing.use('/api/external-services/:serviceId',externalServiceCanonicalRoutes({service:dispatcher}))
  const refused=await batch(racing,[first,second])
  expect(changed,JSON.stringify(refused.body)).toBe(true)
  expect(refused.status,JSON.stringify(refused.body)).toBe(403)
  expect(refused.body.records).toBeUndefined()
  expect(await point(first)).toEqual(firstPoint)
 })
 it.each(['workspace','actor','membership'])('requires the exact Company batch SQL caller to have a current %s binding',async mismatch=>{
  const client=await getAppPool().connect()
  const actor=mismatch==='membership'?outsider:member
  try {
   await client.query('BEGIN')
   await client.query(`SELECT set_config('app.current_user_id',$1,true),
    set_config('app.agent_actor_id',$2,true),set_config('app.agent_workspace_id',$3,true)`,
   [actor,mismatch==='actor'?outsider:actor,mismatch==='workspace'?randomUUID():workspaceId])
   await expect(client.query(`SELECT * FROM read_external_native_company_records($1,'company',$2,ARRAY['domain','name'])`,
    [workspaceId,[randomUUID()]])).rejects.toMatchObject({code:'42501',message:'access_unavailable'})
  } finally {
   await client.query('ROLLBACK')
   client.release()
  }
 })
 it('applies the current assistant default Project admission to canonical company reads',async()=>{
  const service=await register(),c=await connect(service),base=`/api/external-services/${service.id}/canonical`
  const post=(kind:string,body:object)=>request(app).post(`${base}/${kind}`).set('Authorization',`Bearer ${c.token}`).send(body)
  const created=await post('command',{key:'create_company',command:{idempotencyKey:randomUUID(),input:{name:'Fictional project binding check'}}})
  expect(created.status,JSON.stringify(created.body)).toBe(200)
  const query={key:'get_companies',input:{ids:[created.body.resources[0].id]}}
  expect((await post('query',query)).status).toBe(200)
  await pool.query('UPDATE assistants SET default_project_id=$2 WHERE id=$1',[assistant,project])
  try {
   const denied=await post('query',query)
   expect(denied.status).toBe(403)
   expect(denied.body).toMatchObject({effect:'none'})
  }finally{
   await pool.query('UPDATE assistants SET default_project_id=NULL WHERE id=$1',[assistant])
  }
  expect((await post('query',query)).status).toBe(200)
 })
 it('retains read-only consent at canonical writes and enforces access-token expiry',async()=>{
  const service=await register(),c=await connect(service,'read')
  const denied=await request(app).post(`/api/external-services/${service.id}/canonical/command`).set('Authorization',`Bearer ${c.token}`)
   .send({key:'create_company',command:{idempotencyKey:randomUUID(),input:{name:'Fictional denied client'}}})
  expect(denied.status).toBe(403)
  const context=await request(app).get(`/api/external-services/${service.id}/context`).set('Authorization',`Bearer ${c.token}`)
  expect(context.body.scope).toBe('read')
  await pool.query("UPDATE oauth_authorizations SET access_token_expires_at=now()-interval '1 minute' WHERE id=$1",[context.body.authorizationId])
  expect((await request(app).get(`/api/external-services/${service.id}/context`).set('Authorization',`Bearer ${c.token}`)).status).toBe(401)
 })
 it('shares native service management between HTTP and real MCP calls',async()=>{
  async function rpc(args:object,token=ownerToken){const r=await request(app).post(`/api/external-services/workspaces/${workspaceId}/mcp`).set('Authorization',`Bearer ${token}`).set('Accept','application/json, text/event-stream')
   .send({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'externalServiceManagement',arguments:args}})
   expect(r.status,r.text).toBe(200);const raw=r.text.split('\n').find(line=>line.startsWith('data: '));return raw?JSON.parse(raw.slice(6)):r.body
  }
  const registered=await rpc({kind:'register',input:{name:'Fictional MCP service',redirectUris:[redirectUri]}})
  expect(registered.result.isError).not.toBe(true);const value=JSON.parse(registered.result.content[0].text);clients.push(value.clientId)
  const listed=await request(app).get(`/api/external-services/workspaces/${workspaceId}`).set('Authorization',`Bearer ${ownerToken}`)
  expect(listed.body.services.some((s:{id:string})=>s.id===value.id)).toBe(true)
  expect((await rpc({kind:'revoke',serviceId:value.id},memberToken)).result.isError).toBe(true)
  expect((await rpc({kind:'revoke',serviceId:value.id})).result.isError).not.toBe(true)
  const after=await request(app).get(`/api/external-services/workspaces/${workspaceId}`).set('Authorization',`Bearer ${ownerToken}`)
  expect(after.body.services.find((s:{id:string})=>s.id===value.id).status).toBe('revoked')
 })
 it('ends current context and refresh on service revocation, and membership removal',async()=>{
  const service=await register(),c=await connect(service)
  expect((await request(app).delete(`/api/external-services/workspaces/${workspaceId}/${service.id}`).set('Authorization',`Bearer ${ownerToken}`)).status).toBe(204)
  expect((await request(app).get(`/api/external-services/${service.id}/context`).set('Authorization',`Bearer ${c.token}`)).status).toBe(401)
  expect((await request(app).post(`${c.base}/token`).type('form').send({grant_type:'refresh_token',client_id:service.clientId,refresh_token:c.refresh})).status).toBe(400)
  const another=await register(),active=await connect(another)
  await pool.query('DELETE FROM workspace_members WHERE workspace_id=$1 AND user_id=$2',[workspaceId,member])
  expect(await loadExternalServiceAccessSystem(workspaceId,member)).toBeNull()
  expect((await request(app).get(`/api/external-services/${another.id}/context`).set('Authorization',`Bearer ${active.token}`)).status).toBe(401)
  expect((await request(app).post(`${active.base}/token`).type('form').send({grant_type:'refresh_token',client_id:another.clientId,refresh_token:active.refresh})).status).toBe(400)
 })
})

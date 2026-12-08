/** Production HTTP + real scope/admission/SQL, only in the parent's owned
 * migration-replayed fixture. No helper/proof/authority mocks. HTTP uses the
 * existing canonical shared-session metadata writer; direct app_user INSERTs
 * must remain RLS-denied even with an otherwise valid creation receipt.
 */
import { randomUUID } from 'node:crypto'
import express from 'express'
import request from 'supertest'
import { afterAll, describe, expect, it } from 'vitest'
import { initializeConversationVisibility } from '../../db/conversation-visibility.js'
import { requireAuth } from '../../auth/middleware.js'
import { createTokens } from '../../auth/jwt.js'
import { authSessionStore } from '../../db/auth-session-store.js'
import { getPool, getAppPool, applyRLSGucs, queryWithRLS, runWithAgentAccess } from '../../db/client.js'
import { rebindSessionAssistant } from '../../db/sessions.js'
import { findAssistantById } from '../../db/users.js'
import { resolveTurnScopeSystem } from '../../context-scope/resolve-turn-scope.js'
import { createDeliveryAudienceAuthorizer } from '../../context-scope/delivery-authority.js'
import { createAttendedDeliveryAudienceAuthorizer } from '../../context-scope/attended-audience.js'
import { resolveExecutionContextSystem } from '../../context-scope/execution-context.js'
import { readAdmittedSessionQuery } from '../../db/conversation-store.js'
import { ContextScopeAccumulator } from '@use-brian/agent-runtime/security/context-scope.js'
import { boundScopeSources } from '@use-brian/agent-runtime/security/source-evidence.js'
import { createConnectorRuntimeAuthority } from '../../application-platform/connector-runtime-authority.js'
import { admitSessionCreate } from '../../workspace-access/session-create-admission.js'
import { sessionRoutes } from '../sessions.js'
import { listAssistants } from '../list-assistants.js'
const { assertLocalFixture } = await import(new URL('../../../../../scripts/crm/local-fixture.mjs', import.meta.url).href)
await assertLocalFixture()
const pool = getPool(), secret = 'project-room-admission-test-secret'
const app = express(); app.use(express.json()); app.use('/api/sessions', requireAuth(secret), sessionRoutes())
app.get('/api/assistants', requireAuth(secret), listAssistants)
afterAll(async () => { await getAppPool().end(); await pool.end() })
async function fixture(mode = 'departments') {
  const workspaceId = randomUUID(), owner = randomUUID(), userId = randomUUID(), outsider = randomUUID(), assistantId = randomUUID(), projectId = randomUUID()
  for (const id of [owner, userId, outsider]) await pool.query('INSERT INTO users(id,auth_provider_id) VALUES($1::uuid,$1::text)', [id])
  await pool.query("INSERT INTO workspaces(id,name,owner_user_id,department_read_v2,project_shared_spaces) VALUES($1,'Project room admission',$2,true,true)", [workspaceId, owner])
  await pool.query("INSERT INTO workspace_members(workspace_id,user_id,role,clearance) VALUES($1,$2,'owner','internal'),($1,$3,'member','internal'),($1,$4,'member','internal')", [workspaceId, owner, userId, outsider])
  await pool.query("INSERT INTO assistants(id,name,owner_user_id,workspace_id,kind,clearance,team_scope_mode,project_scope_mode) VALUES($1,'Project Brian',$2,$3,'primary','internal','all','all')", [assistantId, owner, workspaceId])
  await pool.query("INSERT INTO workspace_projects(id,workspace_id,name,normalized_name,created_by) VALUES($1,$2,'Project','project',$3)", [projectId, workspaceId, owner])
  await pool.query("INSERT INTO project_shared_scopes(project_id,workspace_id,origin,created_by) VALUES($1,$2,'created',$3)", [projectId, workspaceId, owner])
  await pool.query('INSERT INTO project_shared_owners(workspace_id,project_id,user_id) VALUES($1,$2,$3)', [workspaceId, projectId, owner])
  await pool.query("INSERT INTO project_shared_members(workspace_id,project_id,principal_kind,user_id,origin) VALUES($1,$2,'user',$3,'invited')", [workspaceId, projectId, userId])
  await pool.query("INSERT INTO project_shared_members(workspace_id,project_id,principal_kind,assistant_id,origin) VALUES($1,$2,'assistant',$3,'invited')", [workspaceId, projectId, assistantId])
  const defaultDepartment = mode === 'simple' ? randomUUID() : null
  if (defaultDepartment) await pool.query("INSERT INTO workspace_groups(id,workspace_id,name,created_by,kind,key,compartment_key) VALUES($1,$2,'Default department',$3,'team',$1::uuid::text,'team:'||$1::uuid::text)", [defaultDepartment,workspaceId,owner])
  await pool.query("UPDATE workspace_access_policies SET setup_state='ready',access_mode=$2,default_department_id=$3 WHERE workspace_id=$1", [workspaceId, mode, defaultDepartment])
  const auth = (await authSessionStore.create(userId, { deviceLabel: 'test', userAgent: null, ipAddress: null }))!
  const token = createTokens(userId, secret, auth).accessToken
  const body = { workspaceId, assistantId, contextGroupId: null, contextProjectId: projectId }
  const post = (patch = {}) => request(app).post('/api/sessions/workspace').set('Authorization', `Bearer ${token}`).send({ ...body, ...patch })
  const roster = () => request(app).get('/api/assistants').query({ workspaceId, purpose: 'chat', audience: 'workspace', contextProjectId: projectId }).set('Authorization', `Bearer ${token}`)
  return { workspaceId, owner, userId, outsider, assistantId, projectId, post, roster, auth, token }
}
type Fixture = Awaited<ReturnType<typeof fixture>>
async function appInsert(f: Fixture, mutateReceipt: Record<string, unknown> = {}, pairedRow: { group?: string; sensitivity?: string; actor?: string } = {}, afterAdmission?: () => Promise<unknown>) {
  const client = await getAppPool().connect(), channelId = randomUUID()
  const actor = pairedRow.actor ?? f.userId
  try {
    await client.query('BEGIN'); await applyRLSGucs(client, actor)
    const role = (await client.query(`SELECT r.rolsuper,r.rolbypassrls,pg_has_role(r.oid,c.relowner,'USAGE') AS owner FROM pg_roles r CROSS JOIN pg_class c WHERE r.rolname=current_user AND c.oid='sessions'::regclass`)).rows[0]
    expect(role).toEqual({ rolsuper: false, rolbypassrls: false, owner: false })
    const input: Parameters<typeof admitSessionCreate>[1] = { workspaceId: f.workspaceId, assistantId: f.assistantId, userId: actor, channelType: 'web', channelId, appOrigin: 'chat', contextGroupId: null, contextProjectId: f.projectId }
    const admitted = await admitSessionCreate(client, input, true)
    const receipt = JSON.parse((await client.query("SELECT current_setting('app.session_creation_admission',true) AS receipt")).rows[0].receipt)
    expect(receipt).toMatchObject({ provenance: 'authenticated_chat_root', projectId: f.projectId, compartments: [`project:${f.projectId}`] })
    await client.query("SELECT set_config('app.session_creation_admission',$1,true)", [JSON.stringify({ ...receipt, ...mutateReceipt, ...(pairedRow.group ? { groupId: pairedRow.group } : {}), ...(pairedRow.sensitivity ? { sensitivity: pairedRow.sensitivity } : {}) })])
    await afterAdmission?.()
    const row = (await client.query(`INSERT INTO sessions(assistant_id,user_id,workspace_id,channel_type,channel_id,app_id,app_origin,visibility,effective_clearance,context_group_id,context_project_id,context_compartments)
      VALUES($1,$2,$3,'web',$4,'Use Brian','chat','workspace',$5,$6,$7,$8) RETURNING id,visibility,context_group_id,context_project_id,context_compartments,effective_clearance`, [f.assistantId, actor, f.workspaceId, channelId, pairedRow.sensitivity ?? admitted.effectiveClearance, pairedRow.group ?? admitted.contextGroupId, admitted.contextProjectId, admitted.contextCompartments])).rows[0]
    await client.query('COMMIT'); return row
  } finally { await client.query('ROLLBACK'); client.release() }
}
describe('shared Project room native HTTP creation admission', () => {
  it.each(['departments', 'simple'])('creates the exact Project audience with both roster edges, including %s mode', async mode => {
    const f = await fixture(mode), response = await f.post()
    expect(response.status, JSON.stringify(response.body)).toBe(201)
    const roster = await f.roster()
    expect(roster.status).toBe(200)
    expect(roster.body).toMatchObject({ purpose: 'chat', audience: 'workspace', assistants: [{ id: f.assistantId }] })
    expect(response.body).toMatchObject({ assistantId: f.assistantId, contextGroupId: null, contextProjectId: f.projectId })
    const expected = { visibility: 'workspace', context_group_id: null, context_project_id: f.projectId, context_compartments: [`project:${f.projectId}`], effective_clearance: 'internal' }
    const row = (await pool.query('SELECT visibility,context_group_id,context_project_id,context_compartments,effective_clearance FROM sessions WHERE id=$1', [response.body.id])).rows[0]
    expect(row).toEqual(expected)
    await expect(appInsert(f)).rejects.toMatchObject({ code: '42501', message: 'new row violates row-level security policy for table "sessions"' })
    expect((await queryWithRLS(f.userId, 'SELECT id FROM sessions WHERE id=$1', [response.body.id])).rows).toHaveLength(1)
    expect((await queryWithRLS(f.outsider, 'SELECT id FROM sessions WHERE id=$1', [response.body.id])).rows).toEqual([])
  })
  it('offers exactly the routable voices after creating a shared Project room and rechecks a changed roster', async () => {
    const f = await fixture(), peer = randomUUID(), lower = randomUUID(), unassigned = randomUUID()
    for (const [id, clearance] of [[peer,'internal'],[lower,'public'],[unassigned,'internal']]) {
      await pool.query("INSERT INTO assistants(id,name,workspace_id,kind,clearance) VALUES($1,'Project helper',$2,'standard',$3)", [id,f.workspaceId,clearance])
    }
    for (const id of [peer,lower]) await pool.query("INSERT INTO project_shared_members(workspace_id,project_id,principal_kind,assistant_id,origin) VALUES($1,$2,'assistant',$3,'invited')",[f.workspaceId,f.projectId,id])
    const fresh = await f.roster()
    expect(fresh.body).toMatchObject({eligibility:'creation',workspaceId:f.workspaceId,contextProjectId:f.projectId})
    expect(fresh.body.assistants.map((a:{id:string})=>a.id)).toContain(lower)
    await f.post({assistantId:lower}).expect(201)
    const created = await f.post().expect(201), id = created.body.id
    const list = () => request(app).get(`/api/sessions/${id}/mentionable`).set('Authorization', `Bearer ${f.token}`)
    const rebind = (assistantId:string) => request(app).patch(`/api/sessions/${id}/assistant`).set('Authorization', `Bearer ${f.token}`).send({assistantId})
    const eligible = await list().expect(200)
    expect(eligible.body).toMatchObject({eligibility:'session',workspaceId:f.workspaceId,sessionId:id,assistantId:f.assistantId})
    expect(eligible.body.assistants.map((a:{id:string})=>a.id).sort()).toEqual([peer,f.assistantId].sort())
    expect(eligible.body.assistants.find((a:{id:string})=>a.id===peer)).toMatchObject({kind:'standard',appType:null,iconSeed:expect.any(Number)})
    // Ordinary room readers can select a voice through the admitted metadata
    // writer, while raw app-role updates remain unavailable for workspace rooms.
    expect((await queryWithRLS(f.userId, 'UPDATE sessions SET assistant_id=$1 WHERE id=$2 RETURNING id', [peer,id])).rows).toEqual([])
    await pool.query("INSERT INTO project_shared_members(workspace_id,project_id,principal_kind,user_id,origin) VALUES($1,$2,'user',$3,'invited')", [f.workspaceId,f.projectId,f.outsider])
    const reader = (await authSessionStore.create(f.outsider, {deviceLabel:'test',userAgent:null,ipAddress:null}))!
    await request(app).patch(`/api/sessions/${id}/assistant`).set('Authorization', `Bearer ${createTokens(f.outsider, secret, reader).accessToken}`).send({assistantId:peer}).expect(200)
    await rebind(f.assistantId).expect(200)
    // Transfer Project ownership, then remove the original Project membership.
    // Workspace ownership alone grants read oversight after this transition.
    await pool.query('INSERT INTO project_shared_owners(workspace_id,project_id,user_id) VALUES($1,$2,$3)', [f.workspaceId,f.projectId,f.userId])
    await pool.query('DELETE FROM project_shared_owners WHERE project_id=$1 AND user_id=$2',[f.projectId,f.owner])
    await pool.query('DELETE FROM project_shared_members WHERE project_id=$1 AND user_id=$2',[f.projectId,f.owner])
    const ownerSession = (await authSessionStore.create(f.owner, {deviceLabel:'test',userAgent:null,ipAddress:null}))!
    const oversight = createTokens(f.owner, secret, ownerSession).accessToken
    const ownerRoster = await request(app).get(`/api/sessions/${id}/mentionable`).set('Authorization', `Bearer ${oversight}`)
    expect(ownerRoster.status).toBe(200)
    expect(ownerRoster.body.assistants).toEqual([])
    await request(app).patch(`/api/sessions/${id}/assistant`).set('Authorization', `Bearer ${oversight}`).send({assistantId:peer}).expect(403)
    await rebind(lower).expect(403)
    await rebind(unassigned).expect(403)
    await rebind(peer).expect(200)
    await pool.query("DELETE FROM project_shared_members WHERE project_id=$1 AND assistant_id=$2",[f.projectId,peer])
    expect((await list().expect(200)).body.assistants.map((a:{id:string})=>a.id)).toEqual([f.assistantId])
    await rebind(peer).expect(403)
    await rebind(f.assistantId).expect(200)
  })

  it('uses the bound assistant workspace for a legacy room with no stored workspace ID', async () => {
    const f = await fixture(), peer = randomUUID(), id = randomUUID()
    await pool.query("UPDATE workspace_access_policies SET setup_state='legacy' WHERE workspace_id=$1",[f.workspaceId])
    await pool.query("INSERT INTO assistants(id,name,workspace_id,kind,clearance) VALUES($1,'Legacy helper',$2,'standard','internal')",[peer,f.workspaceId])
    await pool.query("INSERT INTO sessions(id,assistant_id,user_id,channel_type,channel_id,visibility,app_origin) VALUES($1,$2,$3,'web',$1::uuid::text,'workspace','chat')",[id,f.assistantId,f.userId])
    expect((await pool.query('SELECT workspace_id FROM sessions WHERE id=$1',[id])).rows[0]).toEqual({workspace_id:null})
    const roster = await request(app).get(`/api/sessions/${id}/mentionable`).set('Authorization', `Bearer ${f.token}`).expect(200)
    expect(roster.body.workspaceId).toBe(f.workspaceId)
    expect(roster.body.assistants).toContainEqual(expect.objectContaining({id:peer}))
    await request(app).patch(`/api/sessions/${id}/assistant`).set('Authorization', `Bearer ${f.token}`).send({assistantId:peer}).expect(200)
    expect((await pool.query('SELECT assistant_id FROM sessions WHERE id=$1',[id])).rows[0]).toEqual({assistant_id:peer})
  })

  it('rechecks access to the original room inside the binding writer when a placement grant changes', async () => {
    const f = await fixture(), team = randomUUID(), placed = randomUUID(), id = randomUUID()
    await pool.query("UPDATE workspace_access_policies SET setup_state='legacy' WHERE workspace_id=$1",[f.workspaceId])
    await pool.query("INSERT INTO workspace_groups(id,workspace_id,name,created_by,kind,key,compartment_key) VALUES($1,$2,'Review team',$3,'team',$1::uuid::text,'team:'||$1::uuid::text)",[team,f.workspaceId,f.owner])
    await pool.query("INSERT INTO department_edges(workspace_id,department_id,principal_kind,user_id,clearance,origin) VALUES($1,$2,'user',$3,'internal','store')",[f.workspaceId,team,f.userId])
    await pool.query("INSERT INTO assistants(id,name,workspace_id,kind,clearance,placement_department_id) VALUES($1,'Review helper',$2,'standard','internal',$3)",[placed,f.workspaceId,team])
    await pool.query("INSERT INTO sessions(id,assistant_id,user_id,channel_type,channel_id,workspace_id,visibility,app_origin,context_group_id,context_compartments) VALUES($1,$2,$3,'web',$1::uuid::text,$4,'workspace','chat',$5,ARRAY['team:'||$5::uuid::text])",[id,placed,f.userId,f.workspaceId,team])
    const roster = await request(app).get(`/api/sessions/${id}/mentionable`).set('Authorization', `Bearer ${f.token}`).expect(200)
    expect(roster.body.assistants).toContainEqual(expect.objectContaining({id:f.assistantId}))
    await pool.query('DELETE FROM department_edges WHERE department_id=$1 AND user_id=$2',[team,f.userId])
    // A caller who already passed the route gate cannot write after the
    // original audience grant disappears, even though the new voice is eligible.
    expect(await rebindSessionAssistant(id, f.assistantId, f.userId)).toBe(false)
    expect((await pool.query('SELECT assistant_id FROM sessions WHERE id=$1',[id])).rows[0]).toEqual({assistant_id:placed})
  })

  it.each(['user', 'assistant'] as const)('denies workspace membership alone without the Project %s participant', async kind => {
    const f = await fixture()
    await pool.query('DELETE FROM project_shared_members WHERE project_id=$1 AND principal_kind=$2 AND (user_id=$3 OR assistant_id=$4)', [f.projectId, kind, f.userId, f.assistantId])
    const response = await f.post()
    const roster = await f.roster()
    expect(roster.status).toBe(200)
    expect(roster.body.assistants).toEqual([])
    expect(response.status, JSON.stringify(response.body)).toBe(404)
    expect((await pool.query('SELECT id FROM sessions WHERE workspace_id=$1', [f.workspaceId])).rows).toEqual([])
  })
  it('retains stale revision, exact receipt mismatch and paired sensitivity denials', async () => {
    const f = await fixture(), response = await f.post({ expectedPolicyRevision: '0' })
    expect(response.status, JSON.stringify(response.body)).toBe(409)
    expect(response.body).toEqual({ error: 'access_policy_conflict' })
    for (const patch of [{ channelId: randomUUID() }, { policyRevision: '0' }, { compartments: [] }, { actor: f.owner }, { appOrigin: 'studio' }]) {
      await expect(appInsert(f, patch)).rejects.toMatchObject({ code: '42501', message: 'workspace_creation_admission_required' })
    }
    await expect(appInsert(f, {}, { sensitivity: 'public' })).rejects.toMatchObject({ code: '42501', message: 'workspace_creation_scope_unavailable' })
    expect((await pool.query('SELECT id FROM sessions WHERE workspace_id=$1', [f.workspaceId])).rows).toEqual([])
  })
  it('admits only the exact shared Project delivery audience and rechecks both live roster edges', async () => {
    const f = await fixture(), response = await f.post()
    expect(response.status, JSON.stringify(response.body)).toBe(201)
    const assistant = (await findAssistantById(f.assistantId))!
    const scope = await resolveTurnScopeSystem({ workspaceId: f.workspaceId, userId: f.userId, assistant,
      memberMode: 'member', session: { contextGroupId: null, contextProjectId: f.projectId } })
    const input = { workspaceId: f.workspaceId, assistantId: f.assistantId, userId: f.userId, channelType: 'web',
      channelId: response.body.channelId, sessionId: response.body.id,
      scopeEvidence: { sensitivity: 'internal' as const, compartments: [`project:${f.projectId}`], projectIds: [f.projectId] } }
    const authorize = () => runWithAgentAccess({ ...scope.access, clearance: scope.access.clearance, compartments: scope.access.compartments }, () => createDeliveryAudienceAuthorizer()(input))
    expect(await authorize()).toMatchObject({ allowed: true })
    const { executionContext: execution } = await resolveExecutionContextSystem({
      workspaceId: f.workspaceId, userId: f.userId, assistant, memberMode: 'member', sharedAudience: true,
      session: { contextGroupId: null, contextProjectId: f.projectId, contextCompartments: [`project:${f.projectId}`], effectiveClearance: 'internal' },
      identity: { kind: 'attended', principal: { kind: 'workspace_member', userId: f.userId, authenticationKind: 'native_session' } },
      nativeSessionCredential: { userId: f.userId, sessionId: f.auth.id, authVersion: f.auth.authVersion },
      ownership: { kind: 'workspace', workspaceId: f.workspaceId },
      lifecycle: { sessionId: response.body.id, sessionPersisted: true, channelType: 'web', channelId: response.body.channelId, abortSignal: new AbortController().signal },
    })
    const accumulator = new ContextScopeAccumulator(execution.security.provenance)
    const captured = await readAdmittedSessionQuery({ authority: { execution, accumulator }, sessionId: response.body.id, throughSequence: 0, topicThroughSequence: 0 })
    accumulator.note({ sources: boundScopeSources(captured) })
    expect(boundScopeSources(captured).length).toBeGreaterThan(0)
    expect(accumulator.evidence.sources?.some(source => source.resourceKind === 'conversation_record' || source.resourceKind === 'application_field')).toBe(true)
    const before = JSON.stringify(execution.security.ceiling)
    expect(await createAttendedDeliveryAudienceAuthorizer(execution)({ ...input, scopeEvidence: accumulator.evidence })).toMatchObject({ allowed: true })
    expect(JSON.stringify(execution.security.ceiling)).toBe(before)
    const facts = { workspaceId: f.workspaceId, assistantId: f.assistantId, initiatingUserId: f.userId, identityUserId: f.userId }
    const connector = await createConnectorRuntimeAuthority(facts)
    await connector.assertCurrent()
    await runWithAgentAccess({ ...execution.security.access, clearance: execution.security.access.clearance,
      compartments: execution.security.access.compartments }, async () => {
      await connector.assertCurrent()
      expect(connector.allows({ compartments: [], projectIds: [] })).toBe(true)
      expect(connector.allows({ compartments: [], projectIds: [f.outsider] })).toBe(false)
      expect(connector.allows({ compartments: ['team:unadmitted'], projectIds: [] })).toBe(false)
    })
    await connector.assertCurrent()
    for (const kind of ['assistant', 'user']) {
      const liveConnector = await createConnectorRuntimeAuthority(facts)
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        await client.query('DELETE FROM project_shared_members WHERE project_id=$1 AND principal_kind=$2 AND (user_id=$3 OR assistant_id=$4)', [f.projectId, kind, f.userId, f.assistantId])
        await client.query('COMMIT')
        expect(await authorize()).toMatchObject({ allowed: false })
        await expect(liveConnector.assertCurrent()).rejects.toMatchObject({ reason: 'authority_changed' })
        await client.query(`INSERT INTO project_shared_members(workspace_id,project_id,principal_kind,user_id,assistant_id,origin)
          VALUES($1,$2,$3,$4,$5,'invited')`, [f.workspaceId, f.projectId, kind, kind === 'user' ? f.userId : null, kind === 'assistant' ? f.assistantId : null])
      } finally { await client.query('ROLLBACK'); client.release() }
      expect(await authorize()).toMatchObject({ allowed: true })
      await expect(liveConnector.assertCurrent()).rejects.toMatchObject({ reason: 'authority_changed' })
      await expect((await createConnectorRuntimeAuthority(facts)).assertCurrent()).resolves.toBeUndefined()
    }
  })
  it('retains develop portable executable contracts without a historical attestation compiler', async () => {
    expect((await pool.query("SELECT to_regclass('public.native_turn_helper_attestations') absent")).rows[0].absent).toBeNull()
    const baseline = `SELECT count(*)::int members,bool_and(p.oid IS NOT NULL AND to_jsonb(p) IS NOT DISTINCT FROM to_jsonb(h.contract)) valid
      FROM native_turn_contract_helpers h LEFT JOIN pg_proc p ON p.oid=(h.contract).oid`
    const result = (await pool.query(baseline)).rows[0]
    expect(result.members).toBeGreaterThan(100)
    expect(result.valid).toBe(true)
    await expect(getAppPool().query('SELECT contract FROM native_turn_contract_helpers')).rejects.toMatchObject({code:'42501'})
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query('ALTER FUNCTION public.agent_read_scope_allows(text,text[],uuid[]) COST 101')
      expect((await client.query(baseline)).rows[0].valid).toBe(false)
      expect((await client.query('SELECT native_turn_helpers_current() valid')).rows[0].valid).toBe(false)
    } finally { await client.query('ROLLBACK'); client.release() }
    expect((await pool.query('SELECT native_turn_helpers_current() valid')).rows[0].valid).toBe(true)
  })
  it('retains all canonical executable contract proofs after the forward migration', async () => {
    for (const helper of ['native_turn_helpers_current', 'native_turn_publication_contract', 'native_retained_helpers_current']) {
      expect((await pool.query(`SELECT public.${helper}() AS current`)).rows[0].current, helper).toBe(true)
    }
  })
})

describe('shared Project room native record cap', () => {
  it('requires a responder to read a newly raised native record cap without changing the fixed room tier', async () => {
    const f = await fixture()
    await pool.query("UPDATE workspace_members SET clearance='confidential' WHERE workspace_id=$1 AND user_id=$2", [f.workspaceId,f.userId])
    const created = await f.post().expect(201), id = created.body.id
    await initializeConversationVisibility()
    await pool.query("UPDATE conversation_envelopes SET visibility='workspace',cap='internal' WHERE session_id=$1", [id])
    const roster = () => request(app).get(`/api/sessions/${id}/mentionable`).set('Authorization', `Bearer ${f.token}`)
    expect((await roster().expect(200)).body.assistants).toEqual([expect.objectContaining({id:f.assistantId})])
    await pool.query("UPDATE conversation_envelopes SET cap='confidential',version=version+1 WHERE session_id=$1", [id])
    expect((await roster().expect(200)).body.assistants).toEqual([])
    await request(app).patch(`/api/sessions/${id}/assistant`).set('Authorization', `Bearer ${f.token}`).send({assistantId:f.assistantId}).expect(403)
  })
})

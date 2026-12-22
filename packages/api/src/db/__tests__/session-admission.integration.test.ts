import { randomUUID } from 'node:crypto'
import express from 'express'
import request from 'supertest'
import { sessionRoutes } from '../../routes/sessions.js'
import { findOrCreateChannelRoom } from '../../channel-room/room.js'
import { afterAll, describe, expect, it } from 'vitest'
import { getPool, getAppPool, applyRLSGucs } from '../client.js'
import { createWorkspaceChatSession, findOrCreateSession } from '../sessions.js'
import { runWithAgentAccess } from '../agent-access-context.js'
import { admitSessionCreate } from '../../workspace-access/session-create-admission.js'
import { resolveExecutionContextSystem } from '../../context-scope/execution-context.js'
import { roomAudienceCeiling } from '../../routes/_room-binding.js'
import { buildAccessPredicate } from '../access-predicate.js'
import { findAssistantById } from '../users.js'

const { assertLocalFixture } = await import(new URL('../../../../../scripts/crm/local-fixture.mjs', import.meta.url).href)
// Classic cases pin the rollback model (migration 650, D22); explicit v2
// receiving controls below exercise the current ready-workspace admission.
await assertLocalFixture()
const pool = getPool()
afterAll(async () => { await getAppPool().end(); await pool.end() })
async function fixture(mode: 'simple' | 'departments' = 'simple') {
  const w = randomUUID(), owner = randomUUID(), member = randomUUID(), assistant = randomUUID()
  for (const id of [owner, member]) await pool.query('INSERT INTO users(id,auth_provider_id) VALUES($1::uuid,$1::text)', [id])
  await pool.query("INSERT INTO workspaces(id,name,owner_user_id,department_read_v2) VALUES($1,'Session admission',$2,false)", [w, owner])
  await pool.query("INSERT INTO workspace_members(workspace_id,user_id,role) VALUES($1,$2,'owner')", [w, owner])
  async function team() {
    const id = randomUUID(), key = `team:${id}`
    await pool.query("INSERT INTO workspace_groups(id,workspace_id,name,created_by,kind,key,compartment_key) VALUES($1,$2,'Department',$3,'team',$1::uuid::text,$4)", [id, w, owner, key])
    await pool.query("INSERT INTO workspace_compartments(workspace_id,key,label,created_by,managed_by,managed_ref_id) VALUES($1,$2,'Department',$3,'team',$4)", [w, key, owner, id])
    await pool.query('INSERT INTO workspace_group_compartment_grants(group_id,compartment_key,granted_by_user_id) VALUES($1,$2,$3)', [id, key, owner])
    return { id, key }
  }
  const common = await team(), other = await team()
  await pool.query("INSERT INTO assistants(id,name,owner_user_id,workspace_id,kind,clearance,team_scope_mode) VALUES($1,'Session assistant',$2,$3,'standard','internal','all')", [assistant, owner, w])
  await pool.query("UPDATE workspace_access_policies SET access_mode=$2,setup_state='ready',default_department_id=$3 WHERE workspace_id=$1", [w, mode, common.id])
  await pool.query("INSERT INTO workspace_members(workspace_id,user_id,role,team_scope_mode) VALUES($1,$2,'member','assigned')", [w, member])
  if (mode === 'departments') await pool.query('INSERT INTO workspace_group_members(group_id,user_id) VALUES($1,$2)', [common.id, member])
  const create = (patch: Partial<Parameters<typeof createWorkspaceChatSession>[0]> = {}) => createWorkspaceChatSession({
    assistantId: assistant, starterUserId: member, workspaceId: w, effectiveClearance: 'public', authenticatedHuman: true, ...patch,
  })
  const revision = async () => (await pool.query('SELECT revision::text FROM workspace_access_policies WHERE workspace_id=$1', [w])).rows[0].revision as string
  const project = randomUUID()
  await pool.query("INSERT INTO workspace_projects(id,workspace_id,name,normalized_name,created_by) VALUES($1,$2,$1::uuid::text,$1::uuid::text,$3)", [project, w, owner])
  return { w, owner, member, assistant, common, other, create, revision, project }
}

async function linkedFeishuTopic(workspaceId: string, assistantId: string, userId: string) {
  const channelId = (await pool.query("INSERT INTO channels(workspace_id,channel_type,display_name) VALUES($1,'feishu','Fictional channel') RETURNING id", [workspaceId])).rows[0].id
  const integrationId = (await pool.query("INSERT INTO channel_integrations(channel_id,channel_type,credentials) VALUES($1,'feishu',decode('00','hex')) RETURNING id", [channelId])).rows[0].id
  await pool.query('INSERT INTO channel_assistants(channel_id,assistant_id) VALUES($1,$2)', [channelId, assistantId])
  const providerUserId = `ou_${randomUUID()}`
  const link = (await pool.query("INSERT INTO linked_identities(user_id,provider,provider_id) VALUES($1,'feishu',$2) RETURNING id,extract(epoch FROM linked_at)::text AS generation", [userId, providerUserId])).rows[0]
  await pool.query("INSERT INTO channel_routes(assistant_id,provider,provider_id) VALUES($1,'feishu',$2)", [assistantId, providerUserId])
  return (topic: string) => findOrCreateSession({ assistantId, userId, workspaceId,
    channelType: 'feishu', channelId: `oc_fixture:thread:om_${topic}` },
  { accountLinkId: link.id, linkedAtGeneration: link.generation, linkedAssistantId: assistantId, providerUserId, integrationId })
}

// Deliberately fabricate BOTH sides under the non-bypass application role.
// Matching receipt/row labels (and permissive execution GUCs) are not grants.
async function pairedSharedInsert(f: Awaited<ReturnType<typeof fixture>>, patch: {
  team?: string | null; compartments?: string[]; project?: string | null;
  sensitivity?: string; actor?: string; ownerPolicyProbe?: true
} = {}) {
  // Current RLS allows no direct shared INSERT by app_user. Explicit owner
  // probes isolate the trigger's independent scope proof, never product access.
  const client = await (patch.ownerPolicyProbe ? pool : getAppPool()).connect(), channelId = randomUUID()
  const actor = patch.actor ?? f.member, groupId = patch.team === undefined ? f.common.id : patch.team
  const compartments = patch.compartments ?? (groupId === null ? [] : [f.common.key])
  const projectId = patch.project ?? null, sensitivity = patch.sensitivity ?? 'internal'
  const revision = await f.revision()
  try {
    await client.query('BEGIN'); await applyRLSGucs(client, actor)
    await client.query("SELECT set_config('app.agent_compartments','null',true),set_config('app.agent_project_ids','null',true),set_config('app.agent_clearance','confidential',true)")
    await client.query("SELECT set_config('app.session_creation_admission',$1,true)", [JSON.stringify({
      protocol:'1',provenance:'authenticated_chat_root',workspaceId:f.w,policyRevision:revision,actor,
      userId:actor,assistantId:f.assistant,channelType:'web',channelId,appId:'Use Brian',appOrigin:'chat',
      visibility:'workspace',mode:null,anchorKind:'none',sensitivity,groupId,projectId,compartments,
    })])
    const row = (await client.query(`INSERT INTO sessions(assistant_id,user_id,workspace_id,channel_type,channel_id,app_id,app_origin,
      visibility,effective_clearance,context_group_id,context_project_id,context_compartments)
      VALUES($1,$2,$3,'web',$4,'Use Brian','chat','workspace',$5,$6,$7,$8)
      RETURNING id,visibility,effective_clearance,context_group_id,context_project_id,context_compartments`,
    [f.assistant,actor,f.w,channelId,sensitivity,groupId,projectId,compartments])).rows[0]
    await client.query('COMMIT'); return row
  } finally { await client.query('ROLLBACK'); client.release() }
}

describe('[COMP:api/feishu-route] member access at the receiving session', () => {
  it('offers only current verified private chats for this bot and rechecks access on selection', async () => {
    const f = await fixture()
    const { listFeishuPrivateChatsForRouting } = await import('../channels-store.js')
    const chatId = 'oc_' + randomUUID()
    await pool.query("UPDATE users SET name='Fixture member' WHERE id=$1", [f.member])
    const bot = async () => {
      const channelId = (await pool.query("INSERT INTO channels(workspace_id,channel_type,display_name) VALUES($1,'feishu',$2) RETURNING id", [f.w, randomUUID()])).rows[0].id
      const integrationId = (await pool.query(`INSERT INTO channel_integrations(channel_id,channel_type,credentials,config)
        VALUES($1,'feishu',decode('00','hex'),$2) RETURNING id`, [channelId, { seenChats: [{ chatId, chatType: 'p2p' }] }])).rows[0].id
      return { channelId, integrationId }
    }
    const { channelId, integrationId } = await bot()
    const list = (actor = f.owner, assistant?: string) => listFeishuPrivateChatsForRouting(actor, f.w, [channelId], assistant)
    const link = await pool.query(`INSERT INTO linked_identities(user_id,provider,provider_id,metadata)
      VALUES($1,'feishu',$2,$3) RETURNING id`, [f.member, 'ou_' + randomUUID(), { channelId: chatId }])
    const metadata = (fields: Record<string, string>) => pool.query('UPDATE linked_identities SET metadata=$2 WHERE id=$1',
      [link.rows[0].id, { channelId: chatId, ...fields }])
    const expected = [{ channelId, memberId: f.member, chatId, name: 'Fixture member' }]
    expect(await list()).toEqual(expected) // existing private claim, before integration IDs
    expect(await list(f.member)).toEqual([])
    await metadata({ reason: 'email-discovery' })
    expect(await list()).toEqual([])
    const other = await bot()
    await metadata({})
    expect(await list()).toEqual([]) // ambiguous legacy claim
    await metadata({ integrationId, chatType: 'group' })
    expect(await list()).toEqual([])
    await metadata({ integrationId, chatType: 'p2p' })
    expect(await listFeishuPrivateChatsForRouting(f.owner, f.w, [other.channelId])).toEqual([])
    expect(await list(f.owner, f.assistant)).toEqual(expected)
    const { channelsRoutes } = await import('../../routes/channels.js')
    const { createWorkspaceStore } = await import('../workspace-store.js')
    const { createDbChannelIntegrationStore } = await import('../channel-integrations.js')
    const { resolveRoutingForSurface } = await import('../channels-store.js')
    const app = express()
    app.use(express.json())
    app.use((req, _res, next) => { req.userId = f.owner; next() })
    app.use('/api', channelsRoutes({
      workspaceStore: createWorkspaceStore(),
      integrationStore: createDbChannelIntegrationStore(Buffer.alloc(32)),
    }))
    const url = `/api/workspaces/${f.w}/channels/${channelId}`
    const detail = await request(app).get(url).expect(200)
    expect(detail.body.channel.feishuPrivateChats).toEqual([{ chatId, memberId: f.member, name: 'Fixture member' }])
    const selection = { assistantId: f.assistant, externalSurfaceId: chatId, feishuMemberId: f.member }
    await request(app).post(url + '/assistants').send(selection).expect(200)
    expect(await resolveRoutingForSurface(channelId, chatId)).toMatchObject({ assistantId: f.assistant })
    expect(await resolveRoutingForSurface(other.channelId, chatId)).toBeNull()
    await pool.query('UPDATE assistants SET blocked_user_ids=ARRAY[$2::uuid] WHERE id=$1', [f.assistant, f.member])
    expect(await list(f.owner, f.assistant)).toEqual([])
    await request(app).post(url + '/assistants').send(selection).expect(409)
    await pool.query("UPDATE channel_integrations SET config=$2 WHERE id=$1", [integrationId, { seenChats: [{ chatId, chatType: 'group' }] }])
    expect(await list()).toEqual([])
    await pool.query("UPDATE channel_integrations SET config=$2 WHERE id=$1", [integrationId, { seenChats: [{ chatId, chatType: 'p2p' }] }])
    await pool.query('DELETE FROM linked_identities WHERE id=$1', [link.rows[0].id])
    expect(await list()).toEqual([])
  })

  it('changes the default in place and keeps a private exception out of the member directory', async () => {
    const f = await fixture()
    const { attachAssistant, listChannelAssistants, resolveRoutingForSurface } = await import('../channels-store.js')
    const { feishuAssistantAllowed } = await import('../channel-user-store.js')
    const restricted = randomUUID()
    await pool.query("UPDATE workspace_members SET clearance=CASE WHEN user_id=$2 THEN 'confidential' ELSE 'internal' END WHERE workspace_id=$1", [f.w, f.owner])
    await pool.query("INSERT INTO assistants(id,name,owner_user_id,workspace_id,kind,clearance) VALUES($1,'Private assistant',$2,$3,'standard','confidential')", [restricted, f.owner, f.w])
    const channelId = (await pool.query("INSERT INTO channels(workspace_id,channel_type,display_name,clearance) VALUES($1,'feishu','Fixture','internal') RETURNING id",[f.w])).rows[0].id
    const original = await attachAssistant(f.owner, { channelId, assistantId: restricted, modelAlias: 'standard' })
    const exception = await attachAssistant(f.owner, { channelId, assistantId: restricted, externalSurfaceId: 'oc_special' })
    expect(await listChannelAssistants(f.member, channelId)).toEqual([])
    for (const identity of ['profile', 'linked'] as const) {
      expect(await feishuAssistantAllowed(restricted, f.member, 'join', identity)).toBe(false)
    }
    expect((await pool.query('SELECT 1 FROM assistant_members WHERE assistant_id=$1 AND user_id=$2',[restricted, f.member])).rows).toEqual([])
    const saved = await attachAssistant(f.owner, { channelId, assistantId: f.assistant, externalSurfaceId: null })
    expect(saved).toMatchObject({ id: original.id, assistantId: f.assistant, modelAlias: 'standard' })
    expect(await resolveRoutingForSurface(channelId, 'oc_new')).toEqual(saved)
    expect(await resolveRoutingForSurface(channelId, 'oc_special')).toEqual(exception)
    expect(await listChannelAssistants(f.member, channelId)).toEqual([saved])
  })

  it('permits unlinked guest chat only on a public assistant and respects an explicit block', async () => {
    const f = await fixture()
    const { feishuAssistantAllowed } = await import('../channel-user-store.js')
    const guest = randomUUID()
    await pool.query("INSERT INTO users(id,auth_provider,auth_provider_id) VALUES($1::uuid,'channel',$1::text)", [guest])
    expect(await feishuAssistantAllowed(f.assistant, guest, 'join', 'profile')).toBe(false)
    await pool.query("UPDATE assistants SET clearance='public' WHERE id=$1", [f.assistant])
    expect(await feishuAssistantAllowed(f.assistant, guest, 'join', 'profile')).toBe(true)
    await pool.query("UPDATE assistants SET blocked_user_ids=ARRAY[$2::uuid] WHERE id=$1", [f.assistant, guest])
    expect(await feishuAssistantAllowed(f.assistant, guest, 'check', 'profile')).toBe(false)
  })

  it('denies a hidden assistant on both first use and resume despite direct membership and a valid route', async () => {
    const f = await fixture()
    const { feishuAssistantAllowed } = await import('../channel-user-store.js')
    const start = await linkedFeishuTopic(f.w, f.assistant, f.member)
    await pool.query("UPDATE workspace_members SET clearance='internal' WHERE workspace_id=$1 AND user_id=$2", [f.w, f.member])
    expect(await feishuAssistantAllowed(f.assistant, f.member, 'join', 'linked')).toBe(true)
    const session = await start('existing')
    await pool.query("UPDATE assistants SET clearance='confidential' WHERE id=$1", [f.assistant])
    expect(await feishuAssistantAllowed(f.assistant, f.member, 'join', 'linked')).toBe(false)
    expect(await feishuAssistantAllowed(f.assistant, f.member, 'check', 'profile')).toBe(false)
    await expect(start('existing')).rejects.toMatchObject({ axis: 'workspace' })
    await expect(start('fresh')).rejects.toMatchObject({ axis: 'workspace' })
    expect((await pool.query('SELECT id FROM sessions WHERE assistant_id=$1',[f.assistant])).rows).toEqual([{ id: session.id }])
    await pool.query("UPDATE assistants SET clearance='internal',blocked_user_ids=ARRAY[$2::uuid] WHERE id=$1", [f.assistant, f.member])
    await expect(start('existing')).rejects.toMatchObject({ axis: 'workspace' })
    await pool.query("UPDATE assistants SET blocked_user_ids='{}' WHERE id=$1", [f.assistant])
    expect((await start('existing')).id).toBe(session.id)
  })
})

describe('ordinary shared session admission (real PostgreSQL)', () => {
  it('[COMP:api/context-scope-resolver] ready v2 shared Chat POST commits its authenticated receipt and exact destination', async () => {
    const f = await fixture('departments')
    await pool.query('UPDATE workspaces SET department_read_v2=true WHERE id=$1', [f.w])
    await pool.query("UPDATE assistants SET kind='primary' WHERE id=$1", [f.assistant])
    const app = express(); app.use(express.json())
    app.use((req, _res, next) => { req.userId = f.owner; next() })
    app.use('/api/sessions', sessionRoutes())
    const general = await request(app).post('/api/sessions/workspace').send({ workspaceId: f.w })
    expect(general.status, JSON.stringify(general.body)).toBe(201)
    expect(general.body).toMatchObject({ assistantId: f.assistant, contextGroupId: null })
    expect((await pool.query('SELECT visibility,effective_clearance,context_group_id,context_compartments FROM sessions WHERE id=$1', [general.body.id])).rows[0])
      .toEqual({ visibility: 'workspace', effective_clearance: 'internal', context_group_id: null, context_compartments: [] })
    const selected = await f.create({ starterUserId: f.owner, contextGroupId: f.common.id })
    expect(selected).toMatchObject({ contextGroupId: f.common.id, contextCompartments: [f.common.key] })
    await pool.query('UPDATE assistants SET default_workspace_group_id=$2 WHERE id=$1', [f.assistant, f.common.id])
    expect(await f.create({ starterUserId: f.owner })).toMatchObject({ contextGroupId: f.common.id })
    expect(await f.create({ starterUserId: f.owner, contextGroupId: null })).toMatchObject({ contextGroupId: null, contextCompartments: [] })
    const count = async () => Number((await pool.query('SELECT count(*) FROM sessions WHERE workspace_id=$1', [f.w])).rows[0].count)
    const before = await count()
    await expect(f.create({ authenticatedHuman: undefined })).rejects.toMatchObject({ code: 'session_admission_unsupported' })
    await expect(f.create({ starterUserId: randomUUID() })).rejects.toMatchObject({ code: 'context_not_available' })
    await expect(f.create({ starterUserId: f.owner, expectedPolicyRevision: '0' })).rejects.toMatchObject({ code: 'access_policy_conflict' })
    expect(await count()).toBe(before)
    await expect(pool.query(`INSERT INTO sessions(assistant_id,user_id,workspace_id,channel_type,channel_id,app_origin,visibility,effective_clearance)
      VALUES($1,$2,$3,'web',$4,'chat','workspace','internal')`, [f.assistant,f.owner,f.w,randomUUID()]))
      .rejects.toMatchObject({ code: '42501', message: 'workspace_creation_admission_required' })
  })
  it.each(['slack', 'feishu'])('[COMP:api/channel-room] ready v2 provider room retains actual integration and public guest audience (%s)', async channelType => {
    const f = await fixture('departments')
    await pool.query('UPDATE workspaces SET department_read_v2=true WHERE id=$1', [f.w])
    const channel = (await pool.query("INSERT INTO channels(workspace_id,channel_type,display_name) VALUES($1,$2,'Fictional channel') RETURNING id", [f.w, channelType])).rows[0].id
    const integration = (await pool.query("INSERT INTO channel_integrations(channel_id,channel_type,credentials) VALUES($1,$2,decode('00','hex')) RETURNING id", [channel, channelType])).rows[0].id
    const guest = randomUUID()
    await pool.query('INSERT INTO users(id,auth_provider_id) VALUES($1::uuid,$1::text)', [guest])
    const input = { workspaceId:f.w,channelIntegrationId:integration,assistantId:f.assistant,channelType,channelId:randomUUID(),starterUserId:guest }
    const { room, created } = await findOrCreateChannelRoom(input)
    expect(created).toBe(true)
    expect(room).toMatchObject({ visibility:'workspace',anchorKind:'channel',effectiveClearance:'public',contextGroupId:null,contextCompartments:[] })
    expect((await findOrCreateChannelRoom(input)).room.id).toBe(room.id)
    await expect(findOrCreateChannelRoom({ ...input, channelId:randomUUID(),channelIntegrationId:randomUUID() })).rejects.toMatchObject({ code:'context_not_available' })
  })
  it('caps new member DMs across providers without changing group or existing sessions', async () => {
    const f = await fixture('departments')
    // Operator clearance comes from the role, even for an older member row.
    await pool.query("UPDATE workspace_members SET clearance='internal' WHERE workspace_id=$1 AND user_id=$2", [f.w, f.owner])
    const create = (channelType: string, userId = f.owner, channelId: string = randomUUID(), providerGroup = false) =>
      findOrCreateSession({ assistantId: f.assistant, userId, channelType, channelId, providerGroup })
    const envelope = async (id: string) => (await pool.query('SELECT visibility,cap FROM conversation_envelopes WHERE session_id=$1', [id])).rows[0]
    const dm = await create('slack')
    expect(dm.effectiveClearance).toBe('internal')
    expect(await envelope(dm.id)).toEqual({ visibility: 'private_by_kind', cap: 'internal' })
    expect((await create('slack', f.owner, randomUUID(), true)).effectiveClearance).toBeNull()
    await pool.query("UPDATE assistants SET clearance='confidential' WHERE id=$1", [f.assistant])
    expect((await create('slack', f.owner, dm.channelId)).effectiveClearance).toBe('internal')
    expect(await envelope((await create('discord')).id)).toMatchObject({ cap: 'confidential' })
    await pool.query("UPDATE workspace_members SET clearance='public' WHERE workspace_id=$1 AND user_id=$2", [f.w, f.member])
    expect(await envelope((await create('msteams', f.member)).id)).toMatchObject({ cap: 'public' })
    await pool.query("UPDATE assistants SET clearance='public' WHERE id=$1", [f.assistant])
    expect(await envelope((await create('whatsapp')).id)).toMatchObject({ cap: 'public' })
  })

  it.each(['feishu', 'slack', 'telegram', 'whatsapp'] as const)('[COMP:api/context-scope-resolver] binds only new verified %s DMs to the member home', async channelType => {
    const f = await fixture('departments')
    await pool.query('UPDATE workspaces SET department_read_v2=true WHERE id=$1', [f.w])
    await pool.query('UPDATE assistants SET default_workspace_group_id=$2 WHERE id=$1', [f.assistant, f.other.id])
    for (const department of [f.common, f.other]) {
      await pool.query(`INSERT INTO department_edges(workspace_id,department_id,principal_kind,assistant_id,clearance,origin)
        VALUES($1,$2,'assistant',$3,'internal','store') ON CONFLICT DO NOTHING`, [f.w, department.id, f.assistant])
    }
    const channel = (await pool.query("INSERT INTO channels(workspace_id,channel_type,display_name) VALUES($1,$2,'Fictional channel') RETURNING id", [f.w, channelType])).rows[0].id
    const integrationId = (await pool.query("INSERT INTO channel_integrations(channel_id,channel_type,credentials) VALUES($1,$2,decode('00','hex')) RETURNING id", [channel, channelType])).rows[0].id
    await pool.query('INSERT INTO channel_assistants(channel_id,assistant_id) VALUES($1,$2)', [channel, f.assistant])
    const providerUserId = `ou_${randomUUID()}`
    const identity = (await pool.query(`INSERT INTO linked_identities(user_id,provider,provider_id,linked_at)
      VALUES($1,$3,$2,'2026-01-01T00:00:00.000001Z') RETURNING id,extract(epoch FROM linked_at)::text AS generation`, [f.member, providerUserId, channelType])).rows[0]
    await pool.query('INSERT INTO channel_routes(assistant_id,provider,provider_id) VALUES($1,$3,$2)', [f.assistant, providerUserId, channelType])
    const link = { accountLinkId: identity.id, linkedAtGeneration: identity.generation, linkedAssistantId: f.assistant, providerUserId, integrationId }
    const address = { assistantId: f.assistant, userId: f.member, workspaceId: f.w, channelType }
    const start = (topic: string) => findOrCreateSession({ ...address, channelId: `oc_fixture:thread:om_${topic}` }, link)
    const owner = await pool.connect()
    const setHome = async (id: string | null) => {
      try {
        await owner.query('BEGIN')
        await applyRLSGucs(owner, f.member)
        await owner.query("SELECT department_set_home($1,'user',$2,$3)", [f.w, f.member, id])
        await owner.query('COMMIT')
      } finally { await owner.query('ROLLBACK') }
    }
    try {
      expect(await start('absent_home')).toMatchObject({ contextGroupId: f.other.id })
      await setHome(f.common.id)
      expect(await findOrCreateSession({ ...address, channelId: 'oc_fixture:thread:om_no_explicit_link' }))
        .toMatchObject({ contextGroupId: f.other.id })
      await expect(findOrCreateSession({ ...address, channelId: 'group', providerGroup: true }, link)).rejects.toThrow()
      await expect(findOrCreateSession({ ...address, channelId: 'wrong-account' }, { ...link, providerUserId: 'other' }))
        .rejects.toMatchObject({ code: 'context_not_available' })
      const restricted = await findOrCreateSession({ ...address, channelId: 'restricted', effectiveClearance: 'public' }, link)
      expect(restricted).toMatchObject({ contextGroupId: f.common.id, effectiveClearance: 'public' })
      const selected = await start('selected')
      expect(selected).toMatchObject({ visibility: 'personal', contextGroupId: f.common.id,
        contextCompartments: [f.common.key], effectiveClearance: 'internal' })
      expect((await pool.query('SELECT visibility,cap,compartments FROM conversation_envelopes WHERE session_id=$1', [selected.id])).rows[0])
        .toEqual({ visibility: 'private_by_kind', cap: 'internal', compartments: [f.common.key] })
      await pool.query("UPDATE department_edges SET expires_at=now()-interval '1 second' WHERE department_id=$1 AND assistant_id=$2", [f.common.id, f.assistant])
      await expect(start('denied')).rejects.toMatchObject({ code: 'context_not_available', axis: 'team' })
      expect(await start('selected')).toMatchObject({ id: selected.id, contextGroupId: f.common.id })
      await setHome(null)
      expect(await start('later')).toMatchObject({ contextGroupId: f.other.id })
      await pool.query('UPDATE assistants SET blocked_user_ids=ARRAY[$2::uuid] WHERE id=$1', [f.assistant, f.member])
      await expect(start('selected')).rejects.toMatchObject({ code: 'context_not_available' })
      await pool.query("UPDATE assistants SET blocked_user_ids='{}' WHERE id=$1", [f.assistant])
      await pool.query('DELETE FROM channel_assistants WHERE channel_id=$1', [channel])
      await expect(start('rerouted')).rejects.toMatchObject({ code: 'context_not_available' })
      await pool.query('INSERT INTO channel_assistants(channel_id,assistant_id) VALUES($1,$2)', [channel, f.assistant])
      await pool.query('UPDATE linked_identities SET linked_at=linked_at+interval \'1 microsecond\' WHERE id=$1', [identity.id])
      await expect(start('relinked')).rejects.toMatchObject({ code: 'context_not_available' })
      const refreshed = (await pool.query('SELECT extract(epoch FROM linked_at)::text AS generation FROM linked_identities WHERE id=$1', [identity.id])).rows[0]
      await expect(findOrCreateSession({ ...address, channelId: 'oc_fixture:thread:om_fresh_link' },
        { ...link, linkedAtGeneration: refreshed.generation, linkedAssistantId: null })).rejects.toMatchObject({ code: 'context_not_available' })
      expect(await findOrCreateSession({ ...address, channelId: 'oc_fixture:thread:om_fresh_link' },
        { ...link, linkedAtGeneration: refreshed.generation })).toMatchObject({ contextGroupId: f.other.id })
      await pool.query('DELETE FROM workspace_members WHERE workspace_id=$1 AND user_id=$2', [f.w, f.member])
      // Removal revokes the assistant itself, including a previously valid topic.
      for (const channelId of [selected.channelId, 'oc_fixture:thread:om_former_member']) {
        await expect(findOrCreateSession({ ...address, channelId },
          { ...link, linkedAtGeneration: refreshed.generation })).rejects.toMatchObject({ code: 'context_not_available' })
      }
      await pool.query('DELETE FROM linked_identities WHERE id=$1', [identity.id])
      await expect(start('unlinked')).rejects.toMatchObject({ code: 'context_not_available' })
      expect((await pool.query("SELECT 1 FROM sessions WHERE workspace_id=$1 AND channel_id IN ('oc_fixture:thread:om_denied','oc_fixture:thread:om_rerouted','oc_fixture:thread:om_relinked','oc_fixture:thread:om_unlinked')", [f.w])).rowCount).toBe(0)
    } finally { owner.release() }
  })
  it('[COMP:api/context-scope-resolver] confines linked private Feishu Project reads to the saved recipient and live grant', async () => {
    const f = await fixture('departments')
    await pool.query('UPDATE workspaces SET department_read_v2=true,project_shared_spaces=true WHERE id=$1', [f.w])
    await pool.query(`INSERT INTO department_edges(workspace_id,department_id,principal_kind,assistant_id,clearance,origin)
      VALUES($1,$2,'assistant',$3,'internal','store') ON CONFLICT DO NOTHING`, [f.w, f.common.id, f.assistant])
    await pool.query(`INSERT INTO department_edges(workspace_id,department_id,principal_kind,user_id,clearance,origin)
      VALUES($1,$2,'user',$3,'internal','store') ON CONFLICT DO NOTHING`, [f.w, f.common.id, f.owner])
    const otherProject = randomUUID()
    await pool.query("INSERT INTO workspace_projects(id,workspace_id,name,normalized_name,created_by) VALUES($1,$2,$1::uuid::text,$1::uuid::text,$3)", [otherProject, f.w, f.member])
    for (const project of [f.project, otherProject]) {
      await pool.query("INSERT INTO project_shared_scopes(project_id,workspace_id,origin,status) VALUES($1,$2,'created','active')", [project, f.w])
      await pool.query('INSERT INTO project_shared_owners(workspace_id,project_id,user_id) VALUES($1,$2,$3)', [f.w, project, f.member])
      await pool.query("INSERT INTO project_shared_members(workspace_id,project_id,principal_kind,assistant_id,origin) VALUES($1,$2,'assistant',$3,'invited')", [f.w, project, f.assistant])
    }
    const start = await linkedFeishuTopic(f.w, f.assistant, f.owner)
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await applyRLSGucs(client, f.owner)
      await client.query("SELECT department_set_home($1,'user',$2,$3)", [f.w, f.owner, f.common.id])
      await client.query('COMMIT')
    } finally { await client.query('ROLLBACK'); client.release() }
    const projectLabel = `project:${f.project}`
    const addTask = async (labels: string[], userId: string | null = null) => (await pool.query(
      "INSERT INTO tasks(workspace_id,user_id,title,sensitivity,compartments) VALUES($1,$2,'Fixture task','internal',$3) RETURNING id", [f.w, userId, labels])).rows[0].id
    const allowed = await addTask([projectLabel])
    const ids = [allowed, await addTask([`project:${otherProject}`]), await addTask([projectLabel], f.member), await addTask([projectLabel, f.other.key])]
    const resolve = async (session: Awaited<ReturnType<typeof start>>) => resolveExecutionContextSystem({
      userId: f.owner, assistant: (await findAssistantById(f.assistant))!, workspaceId: f.w, session, sessionAuthority: session, memberMode: 'member',
      identity: { kind: 'attended', principal: { kind: 'workspace_member', userId: f.owner, authenticationKind: 'verified_channel' } },
      ownership: { kind: 'workspace', workspaceId: f.w },
      lifecycle: { abortSignal: new AbortController().signal, sessionId: session.id, channelType: 'feishu', channelId: 'oc_fixture' },
      maximumAccess: { ...roomAudienceCeiling(f.w, session), userId: f.owner },
    })
    const visible = async (session: Awaited<ReturnType<typeof start>>, operation: 'read' | 'mutation') => {
      const { turnScope } = await resolve(session)
      expect(turnScope.writeCompartments).toEqual([f.common.key])
      const predicate = buildAccessPredicate(turnScope.access, { startIdx: 2, operation })
      return (await pool.query(`SELECT id FROM tasks WHERE id = ANY($1::uuid[]) AND ${predicate.sql}`, [ids, ...predicate.params])).rows.map(row => row.id)
    }
    const general = await start('without_project')
    expect(general.contextProjectId).toBeNull()
    expect(await visible(general, 'read')).toEqual([])
    await pool.query('UPDATE assistants SET default_project_id=$2 WHERE id=$1', [f.assistant, f.project])
    const selected = await start('selected_project')
    expect(selected).toMatchObject({ contextGroupId: f.common.id, contextProjectId: f.project, contextCompartments: [projectLabel, f.common.key] })
    expect((await pool.query('SELECT compartments,project_ids FROM conversation_envelopes WHERE session_id=$1', [selected.id])).rows)
      .toEqual([{ compartments: [projectLabel, f.common.key], project_ids: [f.project] }])
    expect(await visible(selected, 'read')).toEqual([allowed])
    expect(await visible(selected, 'mutation')).toEqual([])
    await pool.query('UPDATE assistants SET default_project_id=$2 WHERE id=$1', [f.assistant, otherProject])
    const resumed = await start('selected_project')
    expect(resumed).toMatchObject({ id: selected.id, contextProjectId: f.project })
    expect(await visible(resumed, 'read')).toEqual([allowed])
    await pool.query("UPDATE project_shared_members SET expires_at=now()-interval '1 second' WHERE assistant_id=$1 AND project_id=$2", [f.assistant, f.project])
    await expect(resolve(resumed)).rejects.toMatchObject({ code: 'context_not_available', axis: 'project' })
  })

  it('app-role paired forgeries cannot choose unauthorized same-workspace Team/Project or bypass assistant caps', async () => {
    const f = await fixture('departments')
    const role = (await getAppPool().query('SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user')).rows[0]
    expect(role).toEqual({rolsuper:false,rolbypassrls:false})
    await expect(pairedSharedInsert(f,{project:f.project})).rejects.toMatchObject({code:'42501',message:'workspace_creation_scope_unavailable'})
    await expect(pairedSharedInsert(f,{team:f.other.id,compartments:[f.other.key]})).rejects.toMatchObject({code:'42501'})
    await expect(pairedSharedInsert(f,{team:null})).rejects.toMatchObject({code:'42501'})
    expect(await pairedSharedInsert(f,{team:null,ownerPolicyProbe:true})).toMatchObject({visibility:'workspace',context_group_id:null,context_compartments:[]})
    expect(await f.create({contextGroupId:f.common.id})).toMatchObject({visibility:'workspace',contextGroupId:f.common.id,effectiveClearance:'internal'})
    await pool.query('INSERT INTO workspace_project_members(project_id,user_id) VALUES($1,$2)',[f.project,f.member])
    await pool.query("UPDATE assistants SET project_scope_mode='assigned',team_scope_mode='assigned' WHERE id=$1",[f.assistant])
    await expect(pairedSharedInsert(f,{project:f.project})).rejects.toMatchObject({code:'42501'})
    await pool.query('INSERT INTO workspace_group_assistants(group_id,assistant_id) VALUES($1,$2)',[f.common.id,f.assistant])
    await expect(pairedSharedInsert(f,{project:f.project})).rejects.toMatchObject({code:'42501'})
    await pool.query('INSERT INTO assistant_project_grants(project_id,assistant_id) VALUES($1,$2)',[f.project,f.assistant])
    expect(await pairedSharedInsert(f,{project:f.project,ownerPolicyProbe:true})).toMatchObject({context_project_id:f.project,visibility:'workspace'})
    expect(await f.create({contextGroupId:f.common.id,contextProjectId:f.project})).toMatchObject({contextProjectId:f.project,contextGroupId:f.common.id})
    await pool.query("UPDATE assistants SET compartments='{}' WHERE id=$1",[f.assistant])
    await expect(pairedSharedInsert(f)).rejects.toMatchObject({code:'42501'})
    await pool.query('UPDATE assistants SET compartments=NULL WHERE id=$1',[f.assistant])
    await pool.query("UPDATE workspace_members SET compartments='{}' WHERE workspace_id=$1 AND user_id=$2",[f.w,f.member])
    await expect(pairedSharedInsert(f)).rejects.toMatchObject({code:'42501'})
    await pool.query('UPDATE workspace_members SET compartments=NULL WHERE workspace_id=$1 AND user_id=$2',[f.w,f.member])
    await pool.query("UPDATE workspace_projects SET status='archived' WHERE id=$1",[f.project])
    await expect(pairedSharedInsert(f,{project:f.project})).rejects.toMatchObject({code:'42501'})
    await pool.query('UPDATE workspace_access_policies SET default_department_id=NULL WHERE workspace_id=$1',[f.w])
    await pool.query("UPDATE workspace_groups SET status='archived' WHERE id=$1",[f.common.id])
    await expect(pairedSharedInsert(f)).rejects.toMatchObject({code:'42501'})
  })
  it('app-role paired receipts cannot bypass Simple placement, current sensitivity, or nonready policy', async () => {
    const f = await fixture()
    expect(await f.create()).toMatchObject({visibility:'workspace',contextGroupId:f.common.id,effectiveClearance:'internal'})
    await expect(pairedSharedInsert(f)).rejects.toMatchObject({code:'42501'})
    expect(await pairedSharedInsert(f,{ownerPolicyProbe:true})).toMatchObject({context_group_id:f.common.id})
    // Owner has authority over both Teams; Simple still only permits its default.
    await expect(pairedSharedInsert(f,{actor:f.owner,team:f.other.id,compartments:[f.other.key]})).rejects.toMatchObject({code:'42501'})
    await expect(pairedSharedInsert(f,{team:null})).rejects.toMatchObject({code:'42501'})
    for (const sensitivity of ['public','confidential']) await expect(pairedSharedInsert(f,{sensitivity})).rejects.toMatchObject({code:'42501'})
    await pool.query("UPDATE workspace_members SET clearance='public' WHERE workspace_id=$1 AND user_id=$2",[f.w,f.member])
    await expect(pairedSharedInsert(f)).rejects.toMatchObject({code:'42501'})
    await pool.query("UPDATE workspace_access_policies SET setup_state='legacy' WHERE workspace_id=$1",[f.w])
    await expect(pairedSharedInsert(f)).rejects.toMatchObject({code:'42501',message:'workspace_creation_policy_not_ready'})
    // Legacy writers without an admission claim keep historical compatibility.
    expect(await f.create({authenticatedHuman:undefined})).toMatchObject({visibility:'workspace'})
  })
  it('SQL blocks old shared writers, forged conflict resumes, and draft roots; private rows stay private', async () => {
    const f = await fixture()
    const old = await f.create()
    const sql = `INSERT INTO sessions(assistant_id,user_id,workspace_id,channel_type,channel_id,app_origin,visibility,mode)
      VALUES($1,$2,$3,'web',$4,'chat',$5,$6)
      ON CONFLICT(assistant_id,user_id,channel_type,channel_id,app_id) WHERE visibility='personal' DO UPDATE SET last_active_at=now()`
    for (const [channel, visibility, mode] of [[randomUUID(), 'workspace', null], [old.channelId, 'workspace', null], [randomUUID(), 'owner', 'draft']]) {
      await expect(pool.query(sql, [f.assistant, f.member, f.w, channel, visibility, mode])).rejects.toMatchObject({ code: '42501' })
    }
    await expect(pool.query(sql, [f.assistant, f.member, f.w, randomUUID(), 'owner', null])).rejects.toMatchObject({ code: '42501' })
    const foreign = await fixture()
    await pool.query("UPDATE workspace_access_policies SET setup_state='legacy' WHERE workspace_id=$1", [foreign.w])
    await expect(pool.query(sql, [foreign.assistant, f.member, f.w, randomUUID(), 'workspace', null])).rejects.toMatchObject({ code: '42501' })
    await expect(pool.query(sql, [f.assistant, f.member, foreign.w, randomUUID(), 'workspace', null])).rejects.toMatchObject({ code: '42501' })
  })
  it('SQL consumes an exact current chat receipt once and rejects altered partitions, actor, policy and envelope', async () => {
    const f = await fixture(), client = await pool.connect()
    const input: Parameters<typeof admitSessionCreate>[1] = { assistantId: f.assistant, userId: f.member, workspaceId: f.w,
      channelType: 'web', channelId: randomUUID(), appOrigin: 'chat' }
    const sql = `INSERT INTO sessions(assistant_id,user_id,workspace_id,channel_type,channel_id,app_id,app_origin,
      visibility,effective_clearance,context_group_id,context_project_id,context_compartments)
      VALUES($1,$2,$3,$4,$5,$6,$7,'workspace',$8,$9,$10,$11) RETURNING id`
    try {
      await client.query('BEGIN')
      await applyRLSGucs(client, f.member)
      const admitted = await admitSessionCreate(client, input, true)
      const values = [f.assistant, f.member, f.w, 'web', input.channelId, 'Use Brian', 'chat',
        admitted.effectiveClearance, admitted.contextGroupId, admitted.contextProjectId, admitted.contextCompartments]
      for (const [index, value] of [[0, (await fixture()).assistant], [1, f.owner], [4, randomUUID()], [5, 'other'],
        [6, 'workflow'], [7, 'public']] as const) {
        await client.query('SAVEPOINT mismatch')
        const changed = [...values]; changed[index] = value
        await expect(client.query(sql, changed)).rejects.toMatchObject({ code: '42501' })
        await client.query('ROLLBACK TO SAVEPOINT mismatch')
      }
      await client.query('SAVEPOINT stale')
      await client.query('UPDATE workspace_access_policies SET revision=revision+1 WHERE workspace_id=$1', [f.w])
      await expect(client.query(sql, values)).rejects.toMatchObject({ code: '42501' })
      await client.query('ROLLBACK TO SAVEPOINT stale')
      expect((await client.query(sql, values)).rows).toHaveLength(1)
      await client.query('SAVEPOINT consumed')
      await expect(client.query(sql, values)).rejects.toMatchObject({ code: '42501' })
      await client.query('ROLLBACK TO SAVEPOINT consumed')
      await client.query('COMMIT')
    } finally { await client.query('ROLLBACK'); client.release() }
  })
  it('Simple omission uses common, explicit null conflicts, and scope persists with canonical sensitivity', async () => {
    const f = await fixture()
    expect(await f.create()).toMatchObject({ contextGroupId: f.common.id, contextCompartments: [f.common.key], effectiveClearance: 'internal' })
    await expect(f.create({ contextGroupId: null })).rejects.toMatchObject({ code: 'access_mode_destination_conflict', status: 409 })
    await expect(f.create({ contextGroupId: f.other.id, starterUserId: f.owner })).rejects.toMatchObject({ code: 'access_mode_destination_conflict' })
    const stale = await f.revision()
    await pool.query("UPDATE assistants SET clearance='confidential' WHERE id=$1", [f.assistant])
    await expect(f.create({ expectedPolicyRevision: stale })).rejects.toMatchObject({ code: 'access_policy_conflict' })
    await expect(f.create()).rejects.toMatchObject({ code: 'context_not_available' })
  })
  it('Departments requires selection or an authorized bound assistant default, never unions memberships', async () => {
    const f = await fixture('departments')
    await expect(f.create()).rejects.toMatchObject({ code: 'context_selection_required' })
    expect(await f.create({ contextGroupId: f.common.id })).toMatchObject({ contextCompartments: [f.common.key] })
    expect(await f.create({ contextGroupId: null })).toMatchObject({ contextGroupId: null, contextCompartments: [] })
    await pool.query('UPDATE assistants SET default_workspace_group_id=$2 WHERE id=$1', [f.assistant, f.common.id])
    expect(await f.create()).toMatchObject({ contextGroupId: f.common.id })
    await pool.query('UPDATE assistants SET default_workspace_group_id=$2 WHERE id=$1', [f.assistant, f.other.id])
    await expect(f.create()).rejects.toMatchObject({ code: 'context_not_available' })
  })
  it('rejects foreign, archived, missing membership, assistant audience and direct caps', async () => {
    const f = await fixture('departments'), foreign = await fixture()
    await expect(f.create({ contextGroupId: '' })).rejects.toMatchObject({ code: 'context_not_available' })
    await expect(f.create({ contextGroupId: foreign.common.id, starterUserId: f.owner })).rejects.toMatchObject({ code: 'context_not_available' })
    await pool.query("UPDATE workspace_groups SET status='archived' WHERE id=$1", [f.other.id])
    await expect(f.create({ contextGroupId: f.other.id, starterUserId: f.owner })).rejects.toMatchObject({ code: 'context_not_available' })
    await pool.query("UPDATE assistants SET team_scope_mode='assigned' WHERE id=$1", [f.assistant])
    await expect(f.create({ contextGroupId: f.common.id })).rejects.toMatchObject({ code: 'context_not_available' })
    await pool.query("UPDATE assistants SET team_scope_mode='all' WHERE id=$1", [f.assistant])
    await pool.query("UPDATE workspace_members SET compartments='{}' WHERE workspace_id=$1 AND user_id=$2", [f.w, f.member])
    await expect(f.create({ contextGroupId: f.common.id })).rejects.toMatchObject({ code: 'context_not_available' })
    await pool.query('DELETE FROM workspace_members WHERE workspace_id=$1 AND user_id=$2', [f.w, f.member])
    await expect(f.create({ contextGroupId: f.common.id })).rejects.toMatchObject({ code: 'context_not_available' })
  })
  it('preserves Project floors and intersects assistant and executing ceilings', async () => {
    const f = await fixture()
    await pool.query('UPDATE assistants SET default_project_id=$2 WHERE id=$1', [f.assistant, f.project])
    await expect(f.create()).rejects.toMatchObject({ code: 'context_not_available' })
    await pool.query('INSERT INTO workspace_project_members(project_id,user_id) VALUES($1,$2)', [f.project, f.member])
    expect(await f.create()).toMatchObject({ contextProjectId: f.project, contextGroupId: f.common.id })
    await expect(runWithAgentAccess({ workspaceId: f.w, userId: f.member, clearance: 'internal', compartments: [], mutationCompartments: [], projectIds: null }, () => f.create())).rejects.toMatchObject({ code: 'context_not_available' })
    await pool.query("UPDATE assistants SET project_scope_mode='assigned',default_project_id=NULL WHERE id=$1", [f.assistant])
    await expect(f.create({ contextProjectId: f.project })).rejects.toMatchObject({ code: 'context_not_available' })
  })
  it('leaves personal and historical explicit-null sessions unchanged and blocks unverified shared creation', async () => {
    const f = await fixture()
    const identity = { assistantId: f.assistant, userId: f.member, channelType: 'web', channelId: randomUUID(), appOrigin: 'chat' }
    await pool.query("UPDATE workspace_access_policies SET setup_state='legacy' WHERE workspace_id=$1", [f.w])
    const personal = await findOrCreateSession(identity)
    await pool.query("UPDATE workspace_access_policies SET setup_state='ready' WHERE workspace_id=$1", [f.w])
    expect(personal).toMatchObject({ visibility: 'personal', contextGroupId: null })
    for (const starterUserId of [f.member, f.owner]) {
      await expect(f.create({ authenticatedHuman: undefined, starterUserId })).rejects.toMatchObject({ code: 'session_admission_unsupported' })
    }
    await expect(findOrCreateSession({ ...identity, channelType: 'doc_thread', visibility: 'workspace', workspaceId: f.w })).rejects.toMatchObject({ code: 'session_admission_unsupported' })
    await pool.query("UPDATE workspace_access_policies SET setup_state='legacy' WHERE workspace_id=$1", [f.w])
    const sharedIdentity = { ...identity, channelId: randomUUID(), visibility: 'workspace' as const, workspaceId: f.w, contextGroupId: null }
    const old = await findOrCreateSession(sharedIdentity)
    await pool.query("UPDATE workspace_access_policies SET setup_state='ready' WHERE workspace_id=$1", [f.w])
    await pool.query('UPDATE assistants SET default_workspace_group_id=$2 WHERE id=$1', [f.assistant, f.common.id])
    expect(await findOrCreateSession({ ...sharedIdentity, contextGroupId: f.common.id, expectedPolicyRevision: 'stale-resume' })).toMatchObject({ id: old.id, contextGroupId: null, contextCompartments: [] })
    expect(await findOrCreateSession(identity)).toMatchObject({ id: personal.id, contextGroupId: null })
    for (const channelType of ['telegram', 'public_api']) {
      expect(await findOrCreateSession({ ...identity, channelType, contextGroupId: null })).toMatchObject({ contextGroupId: null, visibility: 'personal' })
    }
  })
  it('does not borrow a foreign legacy assistant policy for a ready output workspace', async () => {
    const target = await fixture(), foreign = await fixture()
    await pool.query("UPDATE workspace_access_policies SET setup_state='legacy' WHERE workspace_id=$1", [foreign.w])
    // Transfers now fail before CHECK constraints are evaluated. The original
    // workspace-required invariant remains, rather than manufacturing a null fixture.
    await expect(pool.query('UPDATE assistants SET workspace_id=NULL WHERE id=$1', [foreign.assistant]))
      .rejects.toThrow('assistant_transfer_admission_required')
    expect((await pool.query("SELECT convalidated FROM pg_constraint WHERE conrelid='assistants'::regclass AND conname='assistants_workspace_required'")).rows).toEqual([{ convalidated: true }])
    const identity = { assistantId: foreign.assistant, userId: target.member, channelType: 'doc_thread', channelId: randomUUID(), visibility: 'workspace' as const, workspaceId: target.w }
    await expect(findOrCreateSession(identity)).rejects.toMatchObject({ code: 'context_not_available' })
    expect((await pool.query('SELECT id FROM sessions WHERE workspace_id=$1', [target.w])).rows).toHaveLength(0)
    // The historical cross-workspace comment-thread behavior is unchanged
    // when neither workspace participates in ready-mode admission.
    await pool.query("UPDATE workspace_access_policies SET setup_state='legacy' WHERE workspace_id=$1", [target.w])
    const historical = await findOrCreateSession(identity)
    await pool.query("UPDATE workspace_access_policies SET setup_state='ready' WHERE workspace_id=$1", [target.w])
    expect(await findOrCreateSession({ ...identity, channelType: historical.channelType, appOrigin: historical.appOrigin })).toMatchObject({ id: historical.id, contextGroupId: null })
  })
  it('locks a resumed identity so deletion cannot turn compatibility replay into a new INSERT', async () => {
    const f = await fixture()
    await pool.query("UPDATE workspace_access_policies SET setup_state='legacy' WHERE workspace_id=$1", [f.w])
    const identity = { assistantId: f.assistant, userId: f.member, channelType: 'web', channelId: randomUUID(), visibility: 'workspace' as const, workspaceId: f.w, contextGroupId: null }
    const historical = await findOrCreateSession(identity)
    await pool.query("UPDATE workspace_access_policies SET setup_state='ready' WHERE workspace_id=$1", [f.w])
    const writer = await pool.connect(), remover = await pool.connect()
    try {
      await writer.query('BEGIN')
      expect(await admitSessionCreate(writer, identity, false)).toMatchObject({ contextGroupId: null })
      await remover.query('BEGIN')
      await remover.query("SET LOCAL lock_timeout='100ms'")
      await expect(remover.query('DELETE FROM sessions WHERE id=$1', [historical.id])).rejects.toMatchObject({ code: '55P03' })
    } finally {
      await remover.query('ROLLBACK'); remover.release()
      await writer.query('ROLLBACK'); writer.release()
    }
  })
  it('waits for workspace metadata changes then rejects a stale revision without inserting', async () => {
    const f = await fixture(), revision = await f.revision(), client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query('SELECT id FROM workspaces WHERE id=$1 FOR UPDATE', [f.w])
      await client.query("UPDATE workspace_members SET clearance='public' WHERE workspace_id=$1 AND user_id=$2", [f.w, f.member])
      const pending = f.create({ expectedPolicyRevision: revision })
      const assertion = expect(pending).rejects.toMatchObject({ code: 'access_policy_conflict' })
      let waiting = false
      for (let i = 0; i < 100 && !waiting; i++) {
        waiting = (await pool.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query='SELECT id FROM workspaces WHERE id=$1 FOR UPDATE'")).rows.length > 0
        if (!waiting) await new Promise(resolve => setTimeout(resolve, 10))
      }
      expect(waiting).toBe(true)
      await client.query('COMMIT')
      await assertion
      expect((await pool.query('SELECT id FROM sessions WHERE assistant_id=$1', [f.assistant])).rows).toHaveLength(0)
    } finally { await client.query('ROLLBACK'); client.release() }
  })
  it('blocks an unadmitted transfer while session admission waits, preserving the original workspace', async () => {
    const f = await fixture(), destination = await fixture(), client = await pool.connect()
    // SQL640 prohibits this formerly possible transfer. Do not disable that
    // barrier merely to manufacture a committed pointer change for a fixture.
    await pool.query("UPDATE workspace_access_policies SET setup_state='legacy' WHERE workspace_id=$1", [f.w])
    let pending: Promise<unknown> | undefined
    try {
      await client.query('BEGIN')
      await client.query('SELECT id FROM workspaces WHERE id=$1 FOR UPDATE', [f.w])
      pending = f.create().then(session => ({ session }), error => ({ error }))
      let waiting = false
      for (let i = 0; i < 100 && !waiting; i++) {
        waiting = (await pool.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query='SELECT id FROM workspaces WHERE id=$1 FOR UPDATE'")).rows.length > 0
        if (!waiting) await new Promise(resolve => setTimeout(resolve, 10))
      }
      expect(waiting).toBe(true)
      await client.query('SAVEPOINT transfer_attempt')
      await expect(client.query('UPDATE assistants SET workspace_id=$2 WHERE id=$1', [f.assistant, destination.w]))
        .rejects.toThrow('assistant_transfer_admission_required')
      await client.query('ROLLBACK TO SAVEPOINT transfer_attempt')
      await client.query('COMMIT')
      expect(await pending).toMatchObject({ session: { assistantId: f.assistant } })
      expect((await pool.query('SELECT workspace_id FROM sessions WHERE assistant_id=$1', [f.assistant])).rows).toEqual([{ workspace_id: f.w }])
      expect((await pool.query('SELECT id FROM sessions WHERE workspace_id=$1', [destination.w])).rows).toEqual([])
    } finally { await client.query('ROLLBACK'); client.release(); await pending }
  })

})

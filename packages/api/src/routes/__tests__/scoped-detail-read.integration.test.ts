import { randomUUID } from 'node:crypto'
import pg from 'pg'
import request from 'supertest'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { getAppPool, getPool } from '../../db/client.js'
import { createDbEntitiesStore } from '../../db/entities-store.js'
import { createDbEntityLinksStore } from '../../db/entity-links-store.js'
import { createDbKnowledgeStore } from '../../db/knowledge-store.js'
import { createDbRetrievalStore } from '../../db/retrieval-store.js'
import { createDbWorkspaceGroupStore } from '../../db/workspace-group-store.js'
import { createWorkspaceStore } from '../../db/workspace-store.js'
import { resolveWorkspaceViewpoint } from '../../db/workspace-viewpoint.js'
import { brainRoutes } from '../brain.js'
import { contextScopeRoutes } from '../context-scopes.js'
import { createTestApp } from './helpers.js'

const { assertLocalFixture } = await import(new URL('../../../../../scripts/crm/local-fixture.mjs', import.meta.url).href)
await assertLocalFixture()

const pool = getPool()
const q = (sql: string, values: unknown[]) => pool.query(sql, values)
const groupStore = createDbWorkspaceGroupStore()
const links = createDbEntityLinksStore()
const entitiesStore = createDbEntitiesStore({ entityLinks: links })

async function fixture() {
  const workspace = randomUUID(), owner = randomUUID(), member = randomUUID(), assistant = randomUUID()
  await q('INSERT INTO users(id,auth_provider_id) SELECT id,id::text FROM unnest($1::uuid[]) AS id', [[owner, member]])
  await q("INSERT INTO workspaces(id,name,owner_user_id,department_read_v2) VALUES($1,'Scoped detail fixture',$2,false)", [workspace, owner])
  await q(`INSERT INTO workspace_members(workspace_id,user_id,role,clearance,team_scope_mode)
    VALUES ($1,$2,'owner','internal','legacy'),($1,$3,'member','internal','legacy')`, [workspace, owner, member])
  await q("INSERT INTO assistants(id,workspace_id,name,kind,clearance) VALUES($1,$2,'Fixture assistant','primary','internal')", [assistant, workspace])
  return { workspace, owner, member, assistant,
    team: (key: string) => groupStore.createTeam(owner, workspace, { key, name: key }),
    v2: () => q('UPDATE workspaces SET department_read_v2=true WHERE id=$1', [workspace]),
  }
}

type DriverRead = [sql: string, values: unknown[]]
function driverReads() {
  const spy = vi.spyOn(pg.Client.prototype, 'query')
  return {
    clear: () => spy.mockClear(),
    restore: () => spy.mockRestore(),
    matching: (predicate: (sql: string, values: unknown[]) => boolean) =>
      (spy.mock.calls as readonly unknown[][]).filter((call): call is DriverRead =>
        typeof call[0] === 'string' && Array.isArray(call[1]) && predicate(call[0], call[1])),
  }
}

afterAll(async () => { await getAppPool().end(); await pool.end() })

describe('[COMP:brain/entity-rollup-http] scoped edge names', () => {
  it.each([false, true])('batches visible, repeated and unavailable entity targets with v2=%s', async (v2) => {
    const f = await fixture()
    await q('UPDATE workspace_members SET compartments=$3 WHERE workspace_id=$1 AND user_id=$2', [f.workspace, f.member, []])
    const hiddenTeam = await f.team('restricted')
    if (v2) await f.v2()
    const root = randomUUID(), visible = randomUUID(), hidden = randomUUID(), retired = randomUUID()
    const expired = randomUUID(), retracted = randomUUID(), nonEntity = randomUUID(), empty = randomUUID()
    await q(`INSERT INTO entities(id,workspace_id,kind,display_name,source,sensitivity,compartments,
        created_by_user_id,valid_from,valid_to,superseded_by,retracted_at)
      VALUES ($1,$8,'project','Rollup','model','internal','{}',$9,now()-interval '2 days',NULL,NULL,NULL),
             ($2,$8,'project','Visible target','model','internal','{}',$9,now()-interval '2 days',NULL,NULL,NULL),
             ($3,$8,'project','Hidden target','model','internal',$10,$9,now()-interval '2 days',NULL,NULL,NULL),
             ($4,$8,'project','Retired predecessor','model','internal','{}',$9,now()-interval '2 days',now()-interval '1 day',$2,NULL),
             ($5,$8,'project','Expired target','model','internal','{}',$9,now()-interval '2 days',now()-interval '1 day',NULL,NULL),
             ($6,$8,'project','Retracted target','model','internal','{}',$9,now()-interval '2 days',now()-interval '1 day',NULL,now()-interval '1 day'),
             ($7,$8,'project','No edges','model','internal','{}',$9,now()-interval '2 days',NULL,NULL,NULL)`,
    [root, visible, hidden, retired, expired, retracted, empty, f.workspace, f.owner, [hiddenTeam.compartmentKey]])

    const edges = [
      ['mentioned', visible, 'Visible target'],
      ['depends_on', hidden, '(unknown)'],
      ['mentioned', retired, '(unknown)'],
      ['depends_on', visible, 'Visible target'],
      ['mentioned', expired, '(unknown)'],
      ['mentioned', retracted, '(unknown)'],
      ['depends_on', nonEntity, '(unknown)'],
      ['mentioned', hidden, '(unknown)'],
    ]
    await q(`INSERT INTO entity_links(workspace_id,source_kind,source_id,target_kind,target_id,edge_type,
        source,sensitivity,assistant_id,created_at)
      SELECT $1,'entity',$2,CASE WHEN target_id=$4 THEN 'task' ELSE 'entity' END,target_id,edge_type,
        'model','internal',$3,now()-ordinality*interval '1 second'
      FROM unnest($5::text[],$6::uuid[]) WITH ORDINALITY AS target(edge_type,target_id,ordinality)`,
    [f.workspace, root, f.assistant, nonEntity, edges.map(([kind]) => kind), edges.map(([, id]) => id)])

    const app = createTestApp('/api/brain', brainRoutes({
      entitiesStore, entityLinksStore: links, retrievalStore: createDbRetrievalStore(),
      knowledgeStore: createDbKnowledgeStore(),
    }), { userId: f.member })
    const ctx = (await resolveWorkspaceViewpoint(f.member, f.workspace))!
    if (v2) expect(ctx.departmentRead?.departments).not.toHaveProperty(hiddenTeam.id)
    const targetIds = edges.flatMap(([, id]) => id === nonEntity ? [] : [id])
    const targetReads = driverReads()
    const reads = () => targetReads.matching((sql, [ids]) =>
      sql.includes('FROM entities') && (Array.isArray(ids) || targetIds.includes(String(ids))))

    try {
      // The former loop opened one current, actor-scoped point read per edge.
      const oldLabels = await Promise.all(targetIds.map(async (id) => (await entitiesStore.getById(ctx, id))?.displayName ?? '(unknown)'))
      expect(oldLabels).toEqual(edges.filter(([, id]) => id !== nonEntity).map(([, , name]) => name))
      expect(reads()).toHaveLength(7)

      targetReads.clear()
      const response = await request(app).get(`/api/brain/entities/${root}?workspaceId=${f.workspace}`).expect(200)
      expect(response.body.embedded.edges).toEqual(edges.map(([kind, id, targetName]) =>
        ({ kind, targetEntityId: id === nonEntity ? '' : id, targetName })))
      expect(reads()).toHaveLength(1)
      expect(reads()[0][1][0]).toEqual([...new Set(targetIds)])

      targetReads.clear()
      const withoutEdges = await request(app).get(`/api/brain/entities/${empty}?workspaceId=${f.workspace}`).expect(200)
      expect(withoutEdges.body.embedded.edges).toEqual([])
      expect(reads()).toHaveLength(0)
    } finally {
      targetReads.restore()
    }
  })
})

describe('[COMP:api/context-scope-routes] keyed Team detail', () => {
  it.each([false, true])('preserves the directory and legacy grant projection with v2=%s', async (v2) => {
    const f = await fixture()
    const selected = await f.team('selected'), sibling = await f.team('sibling')
    const archived = await f.team('archived'), hidden = await f.team('hidden')
    const directory = await f.team('directory')
    const all = await f.team('all')
    const labels = [sibling, archived, hidden].map((team) => team.compartmentKey!)
    await groupStore.setTeamReadBundle(f.owner, selected.id, { readAll: false, compartmentKeys: labels })
    await groupStore.setTeamAssistant(f.owner, selected.id, f.assistant, true)
    await groupStore.addMember(f.owner, selected.id, f.member)
    await groupStore.setTeamReadBundle(f.owner, all.id, { readAll: true, compartmentKeys: [sibling.compartmentKey!] })
    await q("UPDATE workspace_groups SET status='archived', directory_visibility='workspace' WHERE id=$1", [archived.id])
    await q("UPDATE workspace_groups SET directory_visibility='workspace' WHERE id=$1", [directory.id])
    await q('UPDATE workspace_members SET compartments=$3 WHERE workspace_id=$1 AND user_id=$2',
      [f.workspace, f.member, [selected.compartmentKey, sibling.compartmentKey, archived.compartmentKey]])
    if (v2) await f.v2()

    const teamApp = (userId: string) => createTestApp('/api', contextScopeRoutes({ workspaceStore: createWorkspaceStore() }), { userId })
    const path = `/api/workspaces/${f.workspace}/groups`
    const app = teamApp(f.member)
    const driver = driverReads()
    const groupReads = () => driver.matching((sql) => /FROM workspace_groups g\b/.test(sql))

    try {
      const verifySelected = async () => {
        driver.clear()
        const list = await request(app).get(path).expect(200)
        expect(groupReads()).toHaveLength(2)
        const summary = list.body.groups.find((team: { id: string }) => team.id === selected.id)
        expect(summary).toMatchObject({ id: selected.id, memberCount: 2,
          readGrantGroupIds: [selected.id, sibling.id, archived.id].sort() })
        expect(list.body.groups.map((team: { id: string }) => team.id)).not.toContain(hidden.id)
        driver.clear()
        const detail = await request(app).get(`${path}/${selected.id}`).expect(200)
        expect(detail.body.group).toEqual({ ...summary,
          members: [{ userId: f.member, name: null, email: null }],
          assistantIds: [f.assistant],
        })
        expect(groupReads()).toHaveLength(1)
        expect(groupReads()[0][1]).toEqual([f.workspace, f.member, selected.id])
        return list.body.groups.length
      }

      const smallListSize = await verifySelected()
      await q(`INSERT INTO workspace_groups(id,workspace_id,name,kind,key,compartment_key,created_by,directory_visibility)
        SELECT id,$1,'Sibling '||n,'team','sibling-'||n,'team:'||id,$2,
          CASE WHEN n%2=0 THEN 'workspace' ELSE 'members' END
        FROM (SELECT generate_series(1,100) AS n,gen_random_uuid() AS id) pairs`, [f.workspace, f.owner])
      expect(await verifySelected()).toBe(smallListSize + 50)
      const ownerDetail = await request(teamApp(f.owner)).get(`${path}/${selected.id}`).expect(200)
      expect(ownerDetail.body.group.readGrantGroupIds).toEqual([selected.id, sibling.id, archived.id, hidden.id].sort())
      const allDetail = await request(teamApp(f.owner)).get(`${path}/${all.id}`).expect(200)
      expect(allDetail.body.group).toMatchObject({ readAll: true, readGrantGroupIds: [] })
      const archivedDetail = await request(app).get(`${path}/${archived.id}`).expect(200)
      expect(archivedDetail.body.group).toMatchObject({ status: 'archived', readGrantGroupIds: [archived.id] })
      const directoryDetail = await request(app).get(`${path}/${directory.id}`).expect(200)
      expect(directoryDetail.body.group.readGrantGroupIds).toEqual([])

      const sharing = await groupStore.createGroup(f.owner, f.workspace, 'Fixture sharing group')
      for (const id of [hidden.id, sharing.id, randomUUID(), 'malformed']) {
        const denial = await request(app).get(`${path}/${id}`).expect(404)
        expect(denial.body).toEqual({ error: 'not_found' })
      }
      const foreignWorkspace = randomUUID()
      await q("INSERT INTO workspaces(id,name,owner_user_id) VALUES($1,'Other detail fixture',$2)", [foreignWorkspace, f.owner])
      await q("INSERT INTO workspace_members(workspace_id,user_id,role) VALUES($1,$2,'owner')", [foreignWorkspace, f.owner])
      const foreign = await groupStore.createTeam(f.owner, foreignWorkspace, { name: 'Foreign', key: 'foreign' })
      const ownerApp = teamApp(f.owner)
      await request(ownerApp).get(`/api/workspaces/${foreignWorkspace}/groups/${foreign.id}`).expect(200)
      expect((await request(ownerApp).get(`${path}/${foreign.id}`).expect(404)).body).toEqual({ error: 'not_found' })
    } finally {
      driver.restore()
    }
  })
})

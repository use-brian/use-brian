import { randomUUID } from 'node:crypto'
import express from 'express'
import request from 'supertest'
import { afterAll, describe, expect, it } from 'vitest'
import { getAppPool, getPool } from '../../db/client.js'
import { createDbSkillStore, createDbWorkspaceSkillStore } from '../../db/skill-store.js'
import { createDbWorkspaceSkillFilesStore } from '../../db/workspace-skill-files-store.js'
import { createDbWorkspaceSkillEnablementStore } from '../../db/workspace-skill-enablement-store.js'
import { createPendingApprovalsStore } from '../../db/pending-approvals-store.js'
import { createWorkspaceStore } from '../../db/workspace-store.js'
import { listAccessibleAssistants } from '../../db/users.js'
import { listBrainInbox, countBrainInbox, getBrainInboxRow } from '../../db/brain-inbox-store.js'
import { getSkillDraftContext } from '../../skills/draft-context.js'
import { skillApprovalsRoutes } from '../skill-approvals.js'
import { skillRoutes } from '../skills.js'

const { assertLocalFixture } = await import(new URL('../../../../../scripts/crm/local-fixture.mjs', import.meta.url).href)
await assertLocalFixture()

describe('[COMP:api/skills-route] member Skills library and published catalog', () => {
  const pool = getPool()
  afterAll(async () => { await getAppPool().end(); await pool.end() })

  it('projects member-readable skills, files and proposals and preserves unlisted recipients when narrowing access', async () => {
    const owner = randomUUID(), member = randomUUID(), workspace = randomUUID()
    for (const id of [owner, member]) await pool.query('INSERT INTO users(id,auth_provider_id) VALUES($1::uuid,$1::text)', [id])
    await pool.query("INSERT INTO workspaces(id,name,owner_user_id,department_read_v2) VALUES($1,'Skills fixture',$2,false)", [workspace, owner])
    await pool.query(`INSERT INTO workspace_members(workspace_id,user_id,role,clearance)
      VALUES ($1,$2,'owner','confidential'),($1,$3,'member','internal')`, [workspace, owner, member])
    const visible = randomUUID(), hidden = randomUUID()
    await pool.query(`INSERT INTO assistants(id,workspace_id,name,kind,clearance)
      VALUES($1,$3,'Team helper','standard','internal'),($2,$3,'Restricted helper','standard','confidential')`, [visible, hidden, workspace])

    const workspaceStore = createWorkspaceStore()
    const workspaceSkillStore = createDbWorkspaceSkillStore()
    const enablementStore = createDbWorkspaceSkillEnablementStore()
    const fileStore = createDbWorkspaceSkillFilesStore()
    const approvalsStore = createPendingApprovalsStore()
    const app = express()
    app.use(express.json(), (req, _res, next) => { req.userId = member; next() })
    app.use('/skills/approvals', skillApprovalsRoutes({ workspaceStore, workspaceSkillStore, enablementStore, fileStore, approvalsStore }))
    app.use('/skills', skillRoutes({ workspaceStore, workspaceSkillStore, workspaceSkillEnablementStore: enablementStore,
      workspaceSkillFilesStore: fileStore, listWorkspaceAssistants: listAccessibleAssistants, skillStore: createDbSkillStore() }))

    const add = async (sensitivity: 'internal' | 'confidential', name: string) => workspaceSkillStore.create(owner, workspace, {
      name, slug: 'fixture-' + randomUUID(), description: name, content: name + ' instructions', sensitivity, allAssistants: true,
    })
    const shared = await add('internal', 'Team procedure')
    const privateSkill = await add('confidential', 'Restricted procedure')
    for (const skill of [shared, privateSkill]) {
      await fileStore.upsert(owner, { workspaceSkillId: skill.rowId, kind: 'reference', name: 'guide.md', content: skill.name })
      await approvalsStore.createStagedSkillUpdate({ workspaceId: workspace, approverUserId: member, originatingAssistantId: null,
        targetSkillId: skill.rowId, proposedPatch: { newContent: skill.name + ' patch' } })
    }

    const library = await request(app).get('/skills/workspace').query({ workspaceId: workspace }).expect(200)
    expect(library.body.skills.map((row: { rowId: string }) => row.rowId)).toEqual([shared.rowId])
    expect(library.body.skills[0].enabledAssistantIds).toEqual([visible])
    expect(await workspaceSkillStore.getByIdForMember(owner, privateSkill.rowId)).toMatchObject({ name: privateSkill.name })
    await request(app).get('/skills/' + privateSkill.rowId + '/files').expect(404)
    await request(app).get('/skills/' + privateSkill.rowId + '/access').expect(404)
    expect((await request(app).get('/skills/' + shared.rowId + '/files').expect(200)).body.files).toHaveLength(1)
    await request(app).post('/skills/' + privateSkill.rowId + '/confirm').send({ workspaceId: workspace }).expect(404)
    expect((await getSkillDraftContext(member, workspace)).existingSkills.map(s => s.name)).toEqual([shared.name])

    const edges = []
    for (const [skill, assistant] of [[shared.rowId, visible], [shared.rowId, hidden], [privateSkill.rowId, visible]]) {
      const edge = await pool.query(`INSERT INTO entity_links(workspace_id,source_kind,source_id,target_kind,target_id,edge_type,source,sensitivity,user_id)
        VALUES($1,'skill',$2,'assistant',$3,'learned_from','model','internal',$4) RETURNING id`, [workspace, skill, assistant, member])
      edges.push(edge.rows[0].id)
    }
    const inbox = { workspaceId: workspace, userId: member, primitive: 'entity_link' as const }
    expect((await listBrainInbox(inbox)).rows.map(row => row.id)).toEqual([edges[0]])
    expect((await countBrainInbox(inbox)).byPrimitive.entity_link).toBe(1)
    expect(await getBrainInboxRow({ ...inbox, rowId: edges[1] })).toBeNull()
    expect(await getBrainInboxRow({ ...inbox, rowId: edges[2] })).toBeNull()
    const queue = (await request(app).get('/skills/approvals').query({ workspaceId: workspace }).expect(200)).body
    expect(queue.approvals.map((row: { targetSkill: { id: string } }) => row.targetSkill.id)).toEqual([shared.rowId])
    expect(JSON.stringify(queue)).not.toContain(privateSkill.name)

    await request(app).get('/skills/catalog/' + shared.slug).expect(404)
    await workspaceSkillStore.publish(owner, workspace, shared.rowId)
    expect((await request(app).get('/skills/catalog/' + shared.slug).expect(200)).body.skill).toMatchObject({ content: shared.content })
    await request(app).get('/skills/catalog/' + privateSkill.slug).expect(404)

    const access = await request(app).put('/skills/' + shared.rowId + '/access').send({ enabledAssistantIds: [] }).expect(200)
    expect(access.body.assistants).toEqual([{ id: visible, name: 'Team helper', enabled: false }])
    expect((await enablementStore.listForSkill(shared.rowId)).map(row => row.assistantId)).toEqual([hidden])
  })
})

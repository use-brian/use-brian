import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

// Model the earlier 8401 ledger in the disposable fixture. Both new migrations
// are data-only; keep the previously completed workspaces and their receipts.
export async function verifyInterimUpgrade(db, owner, homeFile, migrate) {
  const interim = randomUUID(), archived = randomUUID(), project = randomUUID()
  const existing = await db.query('SELECT * FROM owned_workspace_department_project_cutovers ORDER BY workspace_id')
  assert.equal((await db.query('DELETE FROM _migrations WHERE name IN ($1,$2)',
    [homeFile, '8402_finish_interim_workspace_projects.sql'])).rowCount, 2)
  await db.query(`INSERT INTO workspaces(id,name,owner_user_id) VALUES($1,'Interim workspace',$2)`, [interim,owner])
  await db.query(`INSERT INTO workspace_members(workspace_id,user_id,role,clearance) VALUES($1,$2,'owner','confidential')`, [interim,owner])
  await db.query(`INSERT INTO workspace_groups(id,workspace_id,name,created_by,kind,key,compartment_key,status)
    VALUES($1,$2,'Home',$3,'team','home',$4,'archived')`, [archived,interim,owner,`team:${archived}`])
  await db.query(`INSERT INTO workspace_projects(id,workspace_id,name,normalized_name,created_by)
    VALUES($1,$2,'Interim','interim',$3)`, [project,interim,owner])
  assert.equal((await migrate()).appliedCount, 2)
  assert.deepEqual((await db.query('SELECT * FROM owned_workspace_department_project_cutovers WHERE workspace_id<>$1 ORDER BY workspace_id', [interim])).rows, existing.rows)
  assert.deepEqual((await db.query(`SELECT name,key,status FROM workspace_groups WHERE id=$1`, [archived])).rows,
    [{name:'Home',key:'home',status:'archived'}])
  assert.deepEqual((await db.query(`SELECT d.name,d.key,p.name AS project,c.retired_projects FROM workspace_groups d
    JOIN workspace_projects p ON p.workspace_id=d.workspace_id AND p.department_id=d.id
    JOIN owned_workspace_department_project_cutovers c ON c.workspace_id=d.workspace_id
    WHERE d.workspace_id=$1 AND d.status='active' AND p.id<>$2`, [interim,project])).rows,
    [{name:'Home (2)',key:'home-2',project:'Interim',retired_projects:1}])
}

// Exercise both real application writers, not just direct fixture INSERTs.
export async function verifyHomeOnboarding(admin, app) {
  const { createProjectSharedStore } = await import('../../packages/api/src/db/project-shared-store.ts')
  const { findOrCreateUser } = await import('../../packages/api/src/db/users.ts')
  const { createWorkspaceStore } = await import('../../packages/api/src/db/workspace-store.ts')
  const { user } = await findOrCreateUser({authProvider:'dev', authProviderId:randomUUID(), name:'Home fixture'})
  const manual = await createWorkspaceStore().create(user.id,'Manual workspace','Home fixture')
  const { rows } = await admin.query(`SELECT w.id,d.id AS department FROM workspaces w
    JOIN workspace_groups d ON d.workspace_id=w.id AND d.kind='team' AND d.name='Home' AND d.status='active'
    JOIN owned_workspace_department_project_cutovers c ON c.workspace_id=w.id AND c.retired_projects=0
    WHERE w.owner_user_id=$1 AND w.project_shared_spaces AND w.department_read_v2`,[user.id])
  assert.equal(rows.length,2)
  assert.equal(new Set(rows.map(w=>w.id)).size,2)
  assert.ok(rows.some(w=>w.id===manual.id))
  for(const w of rows) {
    assert.deepEqual(await createProjectSharedStore().capability(user.id,w.id), {
      enabled:true, canConfigure:false, departmentRequired:true, eligibleDepartmentIds:[w.department],
    })
    const client = await app.connect()
    try {
      await client.query('BEGIN')
      await client.query("SELECT set_config('app.current_user_id',$1,true)",[user.id])
      const { rows:[{id}] } = await client.query(`SELECT create_native_department_project($1,$2,'First project',NULL,NULL,'{}','{}') AS id`,[w.id,w.department])
      assert.ok(id)
      await client.query('COMMIT')
    } catch (error) { await client.query('ROLLBACK'); throw error }
    finally { client.release() }
  }
}

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

export async function verifyQuarantineGovernance(db, { workspace, project, task, owner, lead }) {
  const { createProjectSharedStore } = await import('../../packages/api/src/db/project-shared-store.ts')
  const { getAppPool } = await import('../../packages/api/src/db/client.ts')
  assert.equal((await getAppPool().query('SELECT current_user')).rows[0].current_user, 'app_user')
  const store = createProjectSharedStore()
  const missing = { code: 'project_not_found', status: 404 }
  const stale = { code: 'project_revision_stale', status: 409 }
  const recover = (actor, revision, w = workspace) => store.recover(actor, project, owner, 'Restore ownership', revision, w)
  const status = (actor, state, revision) => store.setStatus(actor, project, state, 'Governance review', revision, workspace)
  async function checkVisibility(actor, visible) {
    await db.query("SELECT set_config('app.current_user_id',$1,false)", [actor])
    assert.equal((await db.query('SELECT id FROM tasks WHERE workspace_id=$1 AND id=$2', [workspace, task])).rowCount, Number(visible))
    assert.equal((await db.query('SELECT id FROM workspace_projects WHERE workspace_id=$1 AND id=$2', [workspace, project])).rowCount, Number(visible))
    if (!visible) await assert.rejects(store.roster(actor, workspace, project), missing)
  }

  // The workspace owner needs ordinary project membership to see the active scope.
  const start = (await store.roster(lead, workspace, project)).revision
  const joined = await store.setMember(lead, project, { kind: 'user', id: owner }, null, start)
  await checkVisibility(owner, true)
  const held = await status(owner, 'quarantined', joined)
  assert.equal(held, joined + 1)
  await checkVisibility(owner, false)
  await checkVisibility(lead, false)
  await assert.rejects(recover(lead, held), missing)
  await assert.rejects(status(lead, 'active', held), missing)
  await assert.rejects(recover(owner, held, randomUUID()), missing)
  await assert.rejects(recover(owner, joined), stale)
  const recovered = await recover(owner, held)
  assert.equal(recovered, held + 1)
  assert.equal(await recover(owner, held), recovered) // already an owner: stale replay is a no-op
  await checkVisibility(owner, false)
  await assert.rejects(status(owner, 'active', held), stale)
  const active = await status(owner, 'active', recovered)
  assert.equal(active, recovered + 1)
  assert.equal(await status(owner, 'active', recovered), active)
  await checkVisibility(owner, true)
  const roster = await store.roster(owner, workspace, project)
  assert.equal(roster.status, 'active')
  assert.equal(roster.myRole, 'owner')
  assert.equal(roster.revision, active)
}

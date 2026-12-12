import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

export async function verifyQuarantineGovernance(db, { workspace, project, task, owner, lead, retainedOwner, shortenEdge, removeRetainedOwnerEdge }) {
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
  const beforeLoss = await store.addOwner(lead, project, retainedOwner, joined)
  await shortenEdge() // a still-live but nonpermanent department edge cannot support ownership
  const held = beforeLoss + 1
  await checkVisibility(owner, false)
  await checkVisibility(lead, false)
  await assert.rejects(recover(lead, held), missing)
  await assert.rejects(status(lead, 'active', held), missing)
  await assert.rejects(recover(owner, held, randomUUID()), missing)
  await assert.rejects(status(owner, 'active', held), { code: 'department_project_owner_requires_permanent_membership' })
  await assert.rejects(store.recover(owner, project, lead, 'Invalid replacement', held, workspace),
    { code: 'department_project_owner_requires_permanent_membership' })
  // A target already on the owner set is not a stale no-op while cleanup remains.
  await assert.rejects(store.recover(owner, project, retainedOwner, 'Restore ownership', beforeLoss, workspace), stale)
  await assert.rejects(recover(owner, beforeLoss), stale)
  const recovered = await recover(owner, held)
  assert.equal(recovered, held + 1)
  assert.equal(await recover(owner, held), recovered) // already an owner: stale replay is a no-op
  await checkVisibility(owner, false)
  await assert.rejects(status(owner, 'active', held), stale)
  const active = await status(owner, 'active', recovered)
  assert.equal(active, recovered + 1)
  assert.equal(await status(owner, 'active', recovered), active)
  await checkVisibility(owner, true)
  await checkVisibility(lead, false)
  await checkVisibility(retainedOwner, true)
  const roster = await store.roster(owner, workspace, project)
  assert.deepEqual(new Set(roster.members.filter(m => m.isOwner).map(m => m.principal.id)), new Set([owner, retainedOwner]))
  assert.ok(!roster.members.some(m => m.principal.id === lead))
  assert.deepEqual(roster.audit.filter(e => e.action === 'recovered').map(e => [e.actorUserId,e.principalId,e.reason]),
    [[owner,owner,'Restore ownership']])
  assert.equal(roster.status, 'active')
  assert.equal(roster.myRole, 'owner')
  assert.equal(roster.revision, active)

  // A DELETE also quarantines. This time the replacement is already an owner:
  // cleanup alone must be audited and bump once, even on retry.
  await removeRetainedOwnerEdge()
  await checkVisibility(owner, false)
  const repaired = await recover(owner, active + 1)
  assert.equal(repaired, active + 2)
  assert.equal(await recover(owner, active + 1), repaired)
  await status(owner, 'active', repaired)
  await checkVisibility(retainedOwner, false)
  const final = await store.roster(owner, workspace, project)
  assert.ok(!final.members.some(m => m.principal.id === retainedOwner))
  assert.equal(final.audit.filter(e => e.action === 'recovered').length, 2)
}

import { randomUUID } from 'node:crypto'
import { PGlite } from '@electric-sql/pglite'
import type { PoolClient } from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { rejectNativeScalarProject } from '../scalar-project-admission.js'
import { withPagePlacement } from '../page-placement-admission.js'
import { createGoal } from '../goals.js'

const db = new PGlite()
const w = randomUUID(), dept = randomUUID(), native = randomUUID(), seed = randomUUID(), legacy = randomUUID()
const hidden = randomUUID(), parent = randomUUID(), focusedParent = randomUUID(), user = randomUUID()
const writerPool = vi.hoisted(() => vi.fn())
vi.mock('../client.js', () => ({
  // The fixture sets a non-owner role for the entire connection below.
  withRLSTransaction: (_actor: string, work: (client: PGlite) => unknown) => db.transaction(tx => Promise.resolve(work(tx as unknown as PGlite))),
  getAppPool: () => ({ connect: async () => db }), applyRLSGucs: vi.fn(), rollbackAndRelease: vi.fn(),
  getPool: writerPool, query: vi.fn(), queryWithRLS: vi.fn(),
}))
vi.mock('../../workspace-access/admission-policy-read.js', () => ({ readAdmissionPolicy: async () => undefined }))
const classify = (workspace: string, ids: string[], kind: 'page' | 'goal') =>
  db.transaction(tx => rejectNativeScalarProject(tx as unknown as PoolClient, workspace, ids, kind))
beforeAll(async () => {
  await db.exec(`CREATE ROLE app_user; CREATE TABLE workspace_projects(workspace_id uuid, id uuid);
    GRANT SELECT ON workspace_projects TO app_user; SET ROLE app_user`)
  // Pre-8388: neither department column existed. No undefined-column failure.
  await db.exec(`RESET ROLE; INSERT INTO workspace_projects VALUES ('${w}', '${legacy}'); SET ROLE app_user`)
  await expect(classify(w, [legacy], 'goal')).resolves.toBeUndefined()
  await db.exec(`RESET ROLE; ALTER TABLE workspace_projects ADD COLUMN department_id uuid, ADD COLUMN department_seed_source_project_id uuid;
    INSERT INTO workspace_projects VALUES ('${w}','${native}','${dept}',null), ('${w}','${hidden}','${dept}',null), ('${w}','${seed}','${dept}','${legacy}');
    ALTER TABLE workspace_projects ENABLE ROW LEVEL SECURITY;
    CREATE POLICY visible ON workspace_projects FOR SELECT USING (id <> '${hidden}');
    CREATE TABLE workspaces(id uuid); INSERT INTO workspaces VALUES ('${w}');
    CREATE TABLE saved_views(id uuid, workspace_id uuid, project_id uuid, shared_project_id uuid);
    INSERT INTO saved_views VALUES ('${parent}','${w}',null,'${native}'), ('${focusedParent}','${w}','${native}',null);
    CREATE TABLE project_shared_scopes(workspace_id uuid,project_id uuid,status text);
    ALTER TABLE workspaces ADD COLUMN project_shared_spaces boolean DEFAULT true;
    ALTER TABLE workspace_projects ADD COLUMN status text DEFAULT 'active';
    CREATE FUNCTION saved_view_operation_scope_allows(uuid,text,uuid,uuid,boolean,uuid) RETURNS boolean LANGUAGE sql AS 'SELECT $4=$6';
    INSERT INTO project_shared_scopes VALUES ('${w}','${legacy}','active'), ('${w}','${native}','active');
    GRANT SELECT,UPDATE ON workspaces TO app_user; GRANT SELECT ON saved_views,project_shared_scopes TO app_user; SET ROLE app_user`)
}, 30_000)
afterAll(() => db.close())
it('does not classify a historic, seed, hidden or foreign-workspace Project as an accessible native Project', async () => {
  await expect(classify(w, [legacy, seed], 'page')).resolves.toBeUndefined()
  await expect(classify(randomUUID(), [native], 'goal')).rejects.toMatchObject({ status: 404 })
  await db.exec('RESET ROLE')
  await expect(classify(w, [native, hidden], 'page')).rejects.toMatchObject({ code: 'context_not_available', status: 404 })
  expect((await db.query<{owner: boolean}>("SELECT current_user <> 'app_user' AS owner")).rows[0].owner).toBe(true)
  await db.exec('SET ROLE app_user')
})
it.each([{ projectId: native }, { nestParentId: focusedParent }])('refuses scalar Page placement before the write callback', async input => {
  const write = vi.fn()
  await expect(withPagePlacement(w, user, input, write)).rejects.toMatchObject({ code: 'native_project_page_unsupported', status: 409 })
  expect(write).not.toHaveBeenCalled()
})
it('admits paired native collection placement, not a conflicting focus or hidden project', async () => {
  const write = vi.fn(async () => 'written')
  await expect(withPagePlacement(w, user, { sharedProjectId: native }, write)).resolves.toBe('written')
  expect(write).toHaveBeenCalledWith(db, { projectId: native, teamspaceId: null, sharedProjectId: native }, undefined)
  await expect(withPagePlacement(w, user, { sharedProjectId: hidden }, write)).rejects.toMatchObject({ status: 404 })
  await expect(withPagePlacement(w, user, { nestParentId: parent }, write)).rejects.toMatchObject({ status: 409 })
  expect(write).toHaveBeenCalledTimes(1)
})
it('still admits a historic shared collection through ordinary placement', async () => {
  const write = vi.fn(async () => 'written')
  await expect(withPagePlacement(w, user, { sharedProjectId: legacy }, write)).resolves.toBe('written')
  expect(write).toHaveBeenCalledWith(db, { projectId: legacy, teamspaceId: null, sharedProjectId: legacy }, undefined)
})
it('rejects a native explicit Goal before opening the Goal writer', async () => {
  await expect(createGoal({ workspaceId: w, createdByUserId: user, contextProjectId: native, outcome: 'x', doneWhen: { kind: 'subtasks' } }))
    .rejects.toMatchObject({ code: 'native_project_goal_unsupported', status: 409 })
  expect(writerPool).not.toHaveBeenCalled()
})

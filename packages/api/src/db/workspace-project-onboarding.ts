import type pg from 'pg'
import { createDbWorkspaceGroupStore } from './workspace-group-store.js'

/** Only for a newly inserted workspace, after both owner and primary exist.
 * The caller owns the creation transaction. Never re-enable an existing scope. */
export async function initializeWorkspaceProjects(client: pg.PoolClient, workspaceId: string, owner: string) {
  const activated = await client.query(`UPDATE workspaces w SET project_shared_spaces=true
    WHERE w.id=$1 AND w.owner_user_id=$2 AND w.department_read_v2
      AND EXISTS (SELECT FROM workspace_members WHERE workspace_id=w.id AND user_id=$2 AND role='owner')
      AND NOT EXISTS (SELECT FROM workspace_projects WHERE workspace_id=w.id)
      AND NOT EXISTS (SELECT FROM project_shared_scopes WHERE workspace_id=w.id)
      AND NOT EXISTS (SELECT FROM workspace_groups WHERE workspace_id=w.id AND kind='team')`, [workspaceId, owner])
  if (activated.rowCount !== 1) throw new Error('native_project_onboarding_requires_new_workspace')
  await createDbWorkspaceGroupStore(client).createTeam(owner, workspaceId, { name: 'Home', key: 'home' })
  await client.query(`INSERT INTO owned_workspace_department_project_cutovers(workspace_id,owner_id,retired_projects)
    VALUES($1,$2,0)`, [workspaceId, owner])
}

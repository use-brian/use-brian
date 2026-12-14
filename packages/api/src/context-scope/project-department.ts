import { query } from '../db/client.js'

export type ProjectDepartment = { id: string; active: boolean }

/** Project binding metadata only, never content or a grant. NULL is a legacy
 * Project; undefined means the workspace-local Project no longer exists.
 * to_jsonb keeps pre-8388 installs compatible without catching SQL failures.
 */
export async function readProjectDepartment(workspaceId: string, projectId: string, execute: typeof query = query):
Promise<ProjectDepartment | null | undefined> {
  const { rows } = await execute<{ id: string | null; active: boolean }>(`
    SELECT (to_jsonb(p)->>'department_id')::uuid AS id,
      (p.status = 'active' AND d.id IS NOT NULL) AS active
    FROM workspace_projects p
    LEFT JOIN workspace_groups d ON d.workspace_id = p.workspace_id
      AND d.id = (to_jsonb(p)->>'department_id')::uuid AND d.kind = 'team' AND d.status = 'active'
      AND d.compartment_key = 'team:' || d.id::text
    WHERE p.workspace_id = $1 AND p.id = $2`, [workspaceId, projectId])
  const row = rows[0]
  return row === undefined ? undefined : row.id === null ? null : { id: row.id, active: row.active }
}

/** Stored room labels are an audience, not an actor grant. Never infer a
 * missing axis from a selected ID or accept additional recipient scopes. */
export function hasDepartmentProjectRoomLabels(labels: readonly string[] | null | undefined,
  departmentId: string, projectId: string): boolean {
  return labels?.length === 2 && labels.includes(`team:${departmentId}`) && labels.includes(`project:${projectId}`)
}

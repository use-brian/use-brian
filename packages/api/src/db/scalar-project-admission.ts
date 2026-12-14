import type { PoolClient } from 'pg'
import { applyRLSGucs, getAppPool, getPool, withRLSTransaction } from './client.js'
import { WorkspaceAccessError } from '../workspace-access/policy.js'

/** Refusal only. Use an actor-bound app client: a caller must not learn that
 * a hidden Project is native. 8397 remains the final transactional backstop. */
export async function rejectNativeScalarProject(client: PoolClient, workspaceId: string,
  ids: (string | null | undefined)[], kind: 'goal' | 'page') {
  const projects = ids.filter((id): id is string => !!id)
  if (!projects.length) return
  await checkProjects(client, workspaceId, projects, kind)
}

// All callers own a transaction. Limit the role switch to the lookup: the
// embedded/dev app pool can itself be an owner connection that bypasses RLS.
async function checkProjects(client: PoolClient, workspaceId: string, projects: string[], kind: 'goal' | 'page',
  actor?: { userId: string; assistantId?: string }) {
  await client.query('SAVEPOINT scalar_project_reader')
  try {
    await client.query('SET LOCAL ROLE app_user')
    if (actor) await applyRLSGucs(client, actor.userId, actor.assistantId)
    const result = await client.query<{ unavailable: boolean; native: boolean }>(`
      SELECT bool_or(p.id IS NULL) AS unavailable,
        bool_or(to_jsonb(p)->>'department_id' IS NOT NULL AND to_jsonb(p)->>'department_seed_source_project_id' IS NULL) AS native
      FROM unnest($2::uuid[]) requested(id)
      LEFT JOIN workspace_projects p ON p.workspace_id=$1 AND p.id=requested.id`, [workspaceId, projects])
    if (result.rows[0]?.unavailable !== false) throw new WorkspaceAccessError('context_not_available', 404)
    if (result.rows[0].native) throw new WorkspaceAccessError(`native_project_${kind}_unsupported`, 409)
  } finally {
    await client.query('ROLLBACK TO SAVEPOINT scalar_project_reader')
    await client.query('RELEASE SAVEPOINT scalar_project_reader')
  }
}

export async function rejectNativeGoalProject(userId: string | null | undefined, workspaceId: string,
  projectId: string | string[] | null | undefined, assistantId?: string, ownerTransaction?: PoolClient) {
  const ids = Array.isArray(projectId) ? projectId : projectId ? [projectId] : []
  if (!ids.length || !userId) return
  // Embedded deployments share one pool/connection. Never wait on a second
  // checkout while holding that connection, or classify under its owner role.
  if (ownerTransaction && getAppPool() === getPool()) {
    await checkProjects(ownerTransaction, workspaceId, ids, 'goal', { userId, assistantId })
    return
  }
  await withRLSTransaction(userId, client => rejectNativeScalarProject(client, workspaceId, ids, 'goal'), assistantId)
}

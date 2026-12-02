import type { Request, Response } from 'express'
import type { WorkspaceStore } from '../db/workspace-store.js'

/** Queue reads conceal workspaces the caller is not a member of. */
export async function requireApprovalQueueWorkspace(
  req: Request,
  res: Response,
  workspaceStore: Pick<WorkspaceStore, 'getRole'>,
) {
  const userId = (req as { userId?: string }).userId
  if (!userId) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  const workspaceId =
    typeof req.query.workspaceId === 'string' ? req.query.workspaceId : null
  if (!workspaceId) {
    res.status(400).json({ error: 'workspaceId query param is required' })
    return
  }
  const role = await workspaceStore.getRole(userId, workspaceId)
  if (!role) {
    res.status(404).json({ error: 'Not found' })
    return
  }
  return { userId, workspaceId }
}

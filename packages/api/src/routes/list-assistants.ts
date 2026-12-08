import type { Request, Response } from 'express'
import { z } from 'zod'
import { isWorkspaceMember } from '../db/home-store.js'
import { listAccessibleAssistants } from '../db/users.js'
import { WorkspaceAccessError } from '../workspace-access/policy.js'
import { listChatAssistants } from '../workspace-access/chat-assistants.js'

const chatRosterQuery = z.object({
  purpose: z.literal('chat'),
  audience: z.enum(['personal', 'workspace']).default('personal'),
  workspaceId: z.string().uuid(),
  contextGroupId: z.string().uuid().optional(),
  contextProjectId: z.string().uuid().optional(),
})

export async function listAssistants(req: Request, res: Response): Promise<void> {
  const userId = req.userId
  if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return }
  res.set('Cache-Control', 'private, no-store')
  try {
    // A malformed or unsupported discovery request must never fall through
    // to the broader Studio directory.
    if (req.query.purpose !== undefined) {
      const parsed = chatRosterQuery.safeParse(req.query)
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid chat roster request' })
        return
      }
      const { workspaceId, audience, contextGroupId, contextProjectId } = parsed.data
      const rows = await listChatAssistants(userId, workspaceId, { audience, contextGroupId, contextProjectId })
      res.json({ purpose: 'chat', eligibility: 'creation', workspaceId, audience,
        contextGroupId: contextGroupId ?? null, contextProjectId: contextProjectId ?? null, assistants: rows })
      return
    }
    const rawWorkspaceId = req.query.workspaceId
    const workspaceId =
      typeof rawWorkspaceId === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawWorkspaceId)
        ? rawWorkspaceId
        : null
    if (rawWorkspaceId !== undefined && !workspaceId) {
      res.status(400).json({ error: 'Invalid workspaceId' })
      return
    }
    const rows = await listAccessibleAssistants(userId, workspaceId)
    if (!rows.length && workspaceId && !await isWorkspaceMember(userId, workspaceId)) {
      res.status(404).json({ error: 'workspace_not_found' })
      return
    }
    res.json({
      purpose: 'directory',
      assistants: rows.map((r) => ({
        id: r.id, name: r.name, role: r.role,
        placementDepartmentId: r.placementDepartmentId, placementDepartmentName: r.placementDepartmentName,
        description: r.systemPrompt ? r.systemPrompt.slice(0, 120) : null,
        memoryCount: r.memoryCount, iconSeed: r.iconSeed ?? 0,
        workspaceId: r.workspaceId,
        defaultModelAlias: r.defaultModelAlias,
        clearance: r.clearance, kind: r.kind, appType: r.appType,
      })),
    })
  } catch (err) {
    if (err instanceof WorkspaceAccessError) {
      res.status(err.status).json({ error: err.code })
      return
    }
    console.error('[assistants] list failed:', err)
    res.status(500).json({ error: 'Failed to list assistants' })
  }
}

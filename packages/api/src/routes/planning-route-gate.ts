import type { Response } from 'express'
import { resolvePlanningAccess } from '../content-planning/access.js'

/** Admission for assistant-scoped planning routes (not workspace-only routes). */
export function createPlanningRouteGate(resolver?: typeof resolvePlanningAccess) {
  const resolveAccess = resolver ?? resolvePlanningAccess
  return async function admit(
    permission: 'member' | 'draft',
    req: { userId?: string; params: { assistantId: string } },
    res: Response,
  ) {
    if (!req.userId) {
      res.status(401).json({ error: 'Unauthorized' })
      return null
    }
    const ctx = await resolveAccess(req.userId, req.params.assistantId)
    if (!ctx) {
      res.status(403).json({ error: 'Not a member of this workspace.' })
      return null
    }
    if (permission === 'draft' && !ctx.canDraft) {
      res.status(403).json({
        error: 'Draft permission required. Ask a workspace admin to grant you draft access.',
      })
      return null
    }
    return ctx
  }
}

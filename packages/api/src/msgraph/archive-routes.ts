import { Router, type Request, type Response } from 'express'
import { z } from 'zod'
import { teamsChatId } from './archive-graph.js'
import { MsGraphError } from './client.js'
import { MsGraphTokenError } from './token.js'
import { TeamsArchiveBindingError, type createTeamsArchiveSelections } from './archive-sync.js'
import type { createTeamsArchiveAccountResolver, TeamsArchiveOwner } from './archive-account.js'

const uuid = z.string().uuid()
const selection = z.object({
  chatId: teamsChatId,
  includeHistory: z.boolean(),
  label: z.string().max(1024).optional(),
})
type Dependencies = {
  mayManage(owner: TeamsArchiveOwner): Promise<boolean>
  resolve: ReturnType<typeof createTeamsArchiveAccountResolver>
  selections: ReturnType<typeof createTeamsArchiveSelections>
}

export function teamsArchiveRoutes(deps: Dependencies | null): Router {
  const router = Router()
  router.use('/:instanceId', async (req, res, next) => {
    if (!req.userId) { res.sendStatus(401); return }
    const workspaceId = uuid.safeParse(req.query.workspaceId)
    const instanceId = uuid.safeParse(req.params.instanceId)
    if (!workspaceId.success || !instanceId.success) { res.status(400).json({ error: 'invalid_archive_scope' }); return }
    if (!deps) { res.status(503).json({ error: 'message_store_unavailable' }); return }
    const owner = { ownerUserId: req.userId, workspaceId: workspaceId.data, instanceId: instanceId.data }
    if (!await deps.mayManage(owner)) { res.sendStatus(404); return }
    res.locals.archiveOwner = owner
    res.setHeader('Cache-Control', 'no-store')
    next()
  })

  function handle(run: (d: Dependencies, owner: TeamsArchiveOwner, req: Request, res: Response) => Promise<void>) {
    return async (req: Request, res: Response) => {
      try {
        await run(deps!, res.locals.archiveOwner, req, res)
      } catch (err) {
        if (err instanceof TeamsArchiveBindingError) { res.status(409).json({ error: 'archive_binding_conflict' }); return }
        if (err instanceof MsGraphTokenError && err.isInvalidGrant) {
          res.status(409).json({ error: 'teams_reconnect_required' }); return
        }
        if (err instanceof MsGraphError) {
          const status = [400, 403, 404, 409, 429].includes(err.status) ? err.status : err.status === 401 ? 409 : 502
          res.status(status).json({ error: status === 409 ? 'teams_reconnect_required' : 'teams_chat_unavailable' })
          return
        }
        res.status(503).json({ error: 'teams_archive_unavailable' })
      }
    }
  }

  router.get('/:instanceId/chats', handle(async (d, owner, req, res) => {
    const cursor = z.string().url().max(16384).optional().safeParse(req.query.cursor)
    if (!cursor.success) { res.status(400).json({ error: 'invalid_page_cursor' }); return }
    const { graph, accountId } = await d.resolve(owner)
    res.json(await graph.list(accountId, cursor.data))
  }))
  router.get('/:instanceId/selections', handle(async (d, owner, _req, res) => {
    const rows = await d.selections.list(owner)
    res.json({ selections: rows.map(({ lastSyncAt, status, ...row }) => ({
      ...row, lastSyncedAt: lastSyncAt, status: status === 'listening' ? 'current' : status,
    })) })
  }))
  router.put('/:instanceId/selections', handle(async (d, owner, req, res) => {
    const input = selection.safeParse(req.body)
    if (!input.success) { res.status(400).json({ error: 'invalid_chat_selection' }); return }
    const { accountId, tenantId, graph } = await d.resolve(owner)
    const item = await graph.getChat(input.data.chatId, accountId)
    await d.selections.add({ ...owner, accountId, tenantId }, {
      chatId: item.id, label: item.label === item.id ? input.data.label || item.id : item.label,
      includeHistory: input.data.includeHistory,
    })
    res.sendStatus(204)
  }))
  router.delete('/:instanceId/selections', handle(async (d, owner, req, res) => {
    const id = teamsChatId.safeParse(req.body?.chatId)
    if (!id.success) { res.status(400).json({ error: 'invalid_chat_selection' }); return }
    await d.selections.remove(owner, id.data)
    res.sendStatus(204)
  }))
  return router
}

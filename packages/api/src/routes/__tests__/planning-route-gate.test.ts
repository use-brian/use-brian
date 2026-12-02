import express, { type ErrorRequestHandler } from 'express'
import request from 'supertest'
import { expect, it, vi } from 'vitest'
import { contentIdeasRoutes } from '../content-ideas.js'
import { contentPlanRoutes } from '../content-plan.js'
import { contentPlanningRoutes, type PlanningAccessContext } from '../content-planning.js'

const reader: PlanningAccessContext = {
  userId: 'reader', workspaceId: 'workspace', role: 'member', canDraft: false,
}

function setup() {
  const app = express()
  app.use((req, _res, next) => {
    if (req.get('x-user')) req.userId = 'reader'
    next()
  })
  const resolveAccess = vi.fn(async (): Promise<PlanningAccessContext | null> => reader)
  const resolveWorkspaceAccess = vi.fn(async () => true)
  app.use(contentPlanRoutes({ resolveAccess }))
  app.use(contentIdeasRoutes({ resolveAccess }))
  app.use(contentPlanningRoutes({ resolveAccess, resolveWorkspaceAccess }))
  return { app, resolveAccess, resolveWorkspaceAccess }
}

it.each(['plan-slots', 'ideas', 'draft-sessions'])(
  'checks identity, membership, then draft permission before validating POST %s',
  async endpoint => {
    const { app, resolveAccess } = setup()
    const post = () => request(app).post(`/assistant/${endpoint}`)
    await post().expect(401, { error: 'Unauthorized' })
    expect(resolveAccess).not.toHaveBeenCalled()
    resolveAccess.mockResolvedValueOnce(null)
    await post().set('x-user', 'reader').expect(403, { error: 'Not a member of this workspace.' })
    expect(resolveAccess).toHaveBeenCalledWith('reader', 'assistant')
    await post().set('x-user', 'reader').expect(403, {
      error: 'Draft permission required. Ask a workspace admin to grant you draft access.',
    })
    resolveAccess.mockResolvedValueOnce({ ...reader, canDraft: true })
    await post().set('x-user', 'reader').expect(400)
  },
)

it('admits a non-drafting member to post-preview validation', async () => {
  const { app } = setup()
  await request(app).post('/assistant/draft-sessions/session/post-preview')
    .set('x-user', 'reader').expect(400, { error: 'Body must be { url: http(s) URL }' })
})

it('uses workspace membership alone for team profiles', async () => {
  const { app, resolveAccess, resolveWorkspaceAccess } = setup()
  await request(app).get('/team/workspace/profiles').expect(401)
  expect(resolveWorkspaceAccess).not.toHaveBeenCalled()
  await request(app).get('/team/workspace/profiles').set('x-user', 'reader').expect(200)
  expect(resolveWorkspaceAccess).toHaveBeenCalledWith('reader', 'workspace')
  expect(resolveAccess).not.toHaveBeenCalled()
})

it('propagates a resolver failure to Express rather than denying membership', async () => {
  const { app, resolveAccess } = setup()
  const failure = new Error('resolver unavailable')
  resolveAccess.mockRejectedValueOnce(failure)
  const onError = vi.fn()
  const handle: ErrorRequestHandler = (error, _req, res, _next) => {
    onError(error)
    res.sendStatus(500)
  }
  app.use(handle)
  await request(app).get('/assistant/ideas').set('x-user', 'reader').expect(500)
  expect(onError).toHaveBeenCalledWith(failure)
})

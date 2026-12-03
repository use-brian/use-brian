/**
 * Unit tests for the workspace management routes.
 * Component tag: [COMP:api/workspaces-route].
 *
 * Mocks `query` / `findUserById` and mounts workspaceRoutes() with an
 * injected mock store. Verifies POST / (name + purpose validation, the
 * non-paid additional-workspace cap, create), GET /, GET /:workspaceId
 * (membership gate, detail shape), the requireWorkspaceRole level gate
 * on PATCH (admin) and DELETE (owner), the add-member lookup, and the
 * per-address `emailStatus` on POST /:workspaceId/invitations.
 */

import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest'
import request from 'supertest'
import { createTestApp } from './helpers.js'

vi.mock('../../db/client.js', () => ({
  query: vi.fn(),
  queryWithRLS: vi.fn(),
  getPool: vi.fn(),
}))
vi.mock('../../db/users.js', () => ({
  findUserById: vi.fn(),
}))
vi.mock('../../db/workspace-flush.js', () => {
  class WorkspaceFlushNotOwnerError extends Error {}
  return {
    flushWorkspaceData: vi.fn(),
    WorkspaceFlushNotOwnerError,
  }
})
vi.mock('../../db/workspace-member-directory.js',()=>({readWorkspaceMemberDirectory:vi.fn()}))
// Partial mock: only the transcription-prefs setter is stubbed (the route
// calls it as a free function, not via the injected store); everything else
// (InvalidRecordingBlueprintError, the free helper functions) stays real.
vi.mock('../../db/workspace-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../db/workspace-store.js')>()
  return { ...actual, setWorkspaceTranscriptionPrefs: vi.fn() }
})

import { workspaceRoutes } from '../workspaces.js'
import { query, queryWithRLS } from '../../db/client.js'
import { findUserById } from '../../db/users.js'
import {
  InvalidRecordingBlueprintError,
  setWorkspaceTranscriptionPrefs,
} from '../../db/workspace-store.js'
import { flushWorkspaceData, WorkspaceFlushNotOwnerError } from '../../db/workspace-flush.js'
import {readWorkspaceMemberDirectory} from '../../db/workspace-member-directory.js'
import { CrmOperationsError } from '@use-brian/core/crm/operations-types.js'

const mockQuery = vi.mocked(query)
const mockRls = vi.mocked(queryWithRLS)
const mockFindUser = vi.mocked(findUserById)
const mockSetTranscriptionPrefs = vi.mocked(setWorkspaceTranscriptionPrefs)
const mockMemberDirectory=vi.mocked(readWorkspaceMemberDirectory)

const workspaceStore = {
  getRole: vi.fn(),
  create: vi.fn(),
  list: vi.fn(),
  updatePickerPreferences: vi.fn(),
  get: vi.fn(),
  listMembers: vi.fn(),
  update: vi.fn(),
  setDefaultRecordingBlueprint: vi.fn(),
  delete: vi.fn(),
  countFreeOwned: vi.fn(),
  transferOwnership: vi.fn(),
  updateMemberRole: vi.fn(),
}

const auditStore = { append: vi.fn(), list: vi.fn() }

function app(userId?: string) {
  return createTestApp(
    '/api/workspaces',
    workspaceRoutes({
      workspaceStore: workspaceStore as never,
      auditStore: auditStore as never,
    }),
    userId ? { userId } : undefined,
  )
}

function appWithIconStorage(
  userId: string,
  blobClient: { deleteBlob: ReturnType<typeof vi.fn> },
  filesResolver: { forUri: ReturnType<typeof vi.fn> },
) {
  return createTestApp(
    '/api/workspaces',
    workspaceRoutes({
      workspaceStore: workspaceStore as never,
      auditStore: auditStore as never,
      blobClient: blobClient as never,
      filesResolver: filesResolver as never,
    }),
    { userId },
  )
}

const LONG_PURPOSE = 'Share infrastructure and project decisions for the team.'

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  delete process.env.USEBRIAN_EDITION
  delete process.env.NEXT_PUBLIC_USEBRIAN_EDITION
})

describe('[COMP:api/workspaces-route] POST /', () => {
  it('rejects an unauthenticated request with 401', async () => {
    expect((await request(app()).post('/api/workspaces').send({})).status).toBe(401)
  })

  it('requires a name', async () => {
    expect((await request(app('u-1')).post('/api/workspaces').send({ purpose: LONG_PURPOSE })).status).toBe(400)
  })

  it.each([undefined, '', '   ', ' Plan ', 'x'.repeat(500)])('accepts optional purpose %j', async (purpose) => {
    process.env.USEBRIAN_EDITION = 'oss'
    mockFindUser.mockResolvedValueOnce({ id: 'u-1' } as never)
    workspaceStore.create.mockResolvedValueOnce({ id: 'ws-new', name: 'Workspace' })
    const res = await request(app('u-1')).post('/api/workspaces').send({ name: 'Workspace', purpose })
    expect(res.status).toBe(201)
    expect(workspaceStore.create).toHaveBeenCalledWith('u-1', 'Workspace', purpose?.trim() ?? '')
  })

  it.each([null, 42, {}, [], 'x'.repeat(501)].map(purpose => [purpose]))('rejects invalid purpose %j', async (purpose) => {
    expect((await request(app('u-1')).post('/api/workspaces').send({ name: 'Workspace', purpose })).status).toBe(400)
    expect(workspaceStore.create).not.toHaveBeenCalled()
  })

  it('caps a non-paid user at 2 owned free workspaces (Personal counts)', async () => {
    mockFindUser.mockResolvedValueOnce({ id: 'u-1' } as never)
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 } as never) // owns no paid workspace
    workspaceStore.countFreeOwned.mockResolvedValueOnce(2) // Personal + 1 already
    const res = await request(app('u-1'))
      .post('/api/workspaces')
      .send({ name: 'Third WS', purpose: LONG_PURPOSE })
    expect(res.status).toBe(403)
    expect(res.body.error).toBe('plan_required')
  })

  it('lets a non-paid user create a second free workspace (under the cap)', async () => {
    mockFindUser.mockResolvedValueOnce({ id: 'u-1' } as never)
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 } as never) // owns no paid workspace
    workspaceStore.countFreeOwned.mockResolvedValueOnce(1) // only Personal so far
    workspaceStore.create.mockResolvedValueOnce({ id: 'ws-2', name: 'Second WS' })
    const res = await request(app('u-1'))
      .post('/api/workspaces')
      .send({ name: 'Second WS', purpose: LONG_PURPOSE })
    expect(res.status).toBe(201)
    expect(res.body.id).toBe('ws-2')
  })

  it('creates a workspace for a user who owns a paid workspace (cap lifted)', async () => {
    mockFindUser.mockResolvedValueOnce({ id: 'u-1' } as never)
    mockQuery.mockResolvedValueOnce({ rows: [{ ok: 1 }], rowCount: 1 } as never) // owns a paid workspace
    workspaceStore.create.mockResolvedValueOnce({ id: 'ws-new', name: 'New WS' })
    const res = await request(app('u-1'))
      .post('/api/workspaces')
      .send({ name: 'New WS', purpose: LONG_PURPOSE })
    expect(res.status).toBe(201)
    expect(res.body.id).toBe('ws-new')
  })

  it('does not apply the hosted workspace cap in OSS', async () => {
    process.env.USEBRIAN_EDITION = 'oss'
    mockFindUser.mockResolvedValueOnce({ id: 'u-1' } as never)
    workspaceStore.create.mockResolvedValueOnce({ id: 'ws-new', name: 'New WS' })

    const res = await request(app('u-1'))
      .post('/api/workspaces')
      .send({ name: 'New WS', purpose: LONG_PURPOSE })

    expect(res.status).toBe(201)
    expect(mockQuery).not.toHaveBeenCalled()
    expect(workspaceStore.countFreeOwned).not.toHaveBeenCalled()
  })

  it('does not apply the hosted workspace cap in Outpost', async () => {
    process.env.USEBRIAN_EDITION = 'outpost'
    mockFindUser.mockResolvedValueOnce({ id: 'u-1' } as never)
    workspaceStore.create.mockResolvedValueOnce({ id: 'ws-new', name: 'New WS' })

    const res = await request(app('u-1'))
      .post('/api/workspaces')
      .send({ name: 'New WS', purpose: LONG_PURPOSE })

    expect(res.status).toBe(201)
    expect(mockQuery).not.toHaveBeenCalled()
    expect(workspaceStore.countFreeOwned).not.toHaveBeenCalled()
  })
})

describe('[COMP:api/workspaces-route] GET / and GET /:workspaceId', () => {
  it('lists the user\'s workspaces with the legacy teams alias', async () => {
    workspaceStore.list.mockResolvedValueOnce([{ id: 'ws-1' }])
    const res = await request(app('u-1')).get('/api/workspaces')
    expect(res.status).toBe(200)
    expect(res.body.workspaces).toEqual([{ id: 'ws-1' }])
    expect(res.body.teams).toEqual([{ id: 'ws-1' }])
  })

  it('rejects a non-member from reading workspace detail with 403', async () => {
    workspaceStore.getRole.mockResolvedValueOnce(null)
    expect((await request(app('u-1')).get('/api/workspaces/ws-1')).status).toBe(403)
  })

  it('returns 404 when the workspace does not exist', async () => {
    workspaceStore.getRole.mockResolvedValueOnce('member')
    workspaceStore.get.mockResolvedValueOnce(null)
    expect((await request(app('u-1')).get('/api/workspaces/ws-1')).status).toBe(404)
  })

  it('returns the workspace detail with members and assistants for a member', async () => {
    workspaceStore.getRole.mockResolvedValueOnce('member')
    workspaceStore.get.mockResolvedValueOnce({ id: 'ws-1', name: 'WS' })
    workspaceStore.listMembers.mockResolvedValueOnce([{ userId: 'u-1' }])
    mockRls.mockResolvedValueOnce({
      rows: [{ id: 'a-1', name: 'Bot', kind: 'primary' }],
      rowCount: 1,
    } as never)
    const res = await request(app('u-1')).get('/api/workspaces/ws-1')
    expect(res.status).toBe(200)
    expect(res.body.role).toBe('member')
    expect(res.body.primaryAssistantId).toBe('a-1')
  })
})

describe('[COMP:api/workspace-member-directory] GET /:workspaceId/member-directory',()=>{
  const workspaceId='00000000-0000-4000-8000-000000000010'
  it('requires authentication and hides malformed workspace identities',async()=>{
    expect((await request(app()).get(`/api/workspaces/${workspaceId}/member-directory`)).status).toBe(401)
    expect((await request(app('00000000-0000-4000-8000-000000000001')).get('/api/workspaces/not-a-uuid/member-directory')).status).toBe(404)
    expect(mockMemberDirectory).not.toHaveBeenCalled()
  })
  it('publishes only the bounded reader response without HTTP caching',async()=>{
    const viewerId='00000000-0000-4000-8000-000000000001'
    mockMemberDirectory.mockResolvedValueOnce({status:200,body:{workspaceId,viewerId,validForMs:12_000,members:[{memberId:'00000000-0000-4000-8000-000000000101',userId:viewerId,name:'Ari Example',email:'ari@example.com',avatarUrl:null,role:'member',canDraft:true}]}})
    const res=await request(app(viewerId)).get(`/api/workspaces/${workspaceId}/member-directory`)
    expect(res.status).toBe(200)
    expect(res.headers['cache-control']).toBe('private, no-store')
    expect(res.headers.etag).toBeUndefined()
    expect(res.body).toMatchObject({workspaceId,viewerId,validForMs:12_000,members:[{memberId:'00000000-0000-4000-8000-000000000101',role:'member',canDraft:true}]})
    expect(mockMemberDirectory).toHaveBeenCalledWith(viewerId,workspaceId)
  })
  it.each([
    {status:404 as const,body:{error:'member_directory_unavailable' as const}},
    {status:409 as const,body:{error:'member_directory_changed' as const}},
  ])('forwards a generic $status refusal',async reply=>{
    mockMemberDirectory.mockResolvedValueOnce(reply)
    const res=await request(app('00000000-0000-4000-8000-000000000001')).get(`/api/workspaces/${workspaceId}/member-directory`)
    expect(res.status).toBe(reply.status);expect(res.body).toEqual(reply.body)
  })
})

describe('[COMP:api/workspaces-route] PATCH /:workspaceId/picker-preferences', () => {
  it('requires at least one preference and rejects pinned plus hidden', async () => {
    expect(
      (await request(app('u-1'))
        .patch('/api/workspaces/ws-1/picker-preferences')
        .send({})).status,
    ).toBe(400)
    expect(
      (await request(app('u-1'))
        .patch('/api/workspaces/ws-1/picker-preferences')
        .send({ pinned: true, hidden: true })).status,
    ).toBe(400)
    expect(workspaceStore.updatePickerPreferences).not.toHaveBeenCalled()
  })

  it('lets a member update only their own picker row', async () => {
    workspaceStore.updatePickerPreferences.mockResolvedValueOnce({
      pickerPinnedAt: '2026-08-17T00:00:00.000Z',
      pickerHiddenAt: null,
      pickerLastOpenedAt: null,
    })

    const res = await request(app('u-1'))
      .patch('/api/workspaces/ws-1/picker-preferences')
      .send({ pinned: true })

    expect(res.status).toBe(200)
    expect(res.body.pickerPinnedAt).toBe('2026-08-17T00:00:00.000Z')
    expect(workspaceStore.updatePickerPreferences).toHaveBeenCalledWith(
      'u-1',
      'ws-1',
      { pinned: true },
    )
  })

  it('returns 404 when the caller has no membership row', async () => {
    workspaceStore.updatePickerPreferences.mockResolvedValueOnce(null)
    const res = await request(app('u-1'))
      .patch('/api/workspaces/ws-missing/picker-preferences')
      .send({ opened: true })
    expect(res.status).toBe(404)
  })
})

describe('[COMP:api/workspaces-route] requireWorkspaceRole gate', () => {
  it('PATCH /:workspaceId requires at least an admin role', async () => {
    workspaceStore.getRole.mockResolvedValueOnce('member')
    const res = await request(app('u-1')).patch('/api/workspaces/ws-1').send({ name: 'Renamed' })
    expect(res.status).toBe(403)
    expect(res.body.error).toContain('admin')
  })

  it('rejects an admin changing a member role before the store mutation', async () => {
    workspaceStore.getRole.mockResolvedValueOnce('admin')
    const res = await request(app('u-1')).patch('/api/workspaces/ws-1/members/u-2').send({ role: 'admin' })
    expect(res.status).toBe(403)
    expect(res.body.error).toContain('owner')
    expect(workspaceStore.updateMemberRole).not.toHaveBeenCalled()
  })

  it('PATCH /:workspaceId updates name for an admin', async () => {
    workspaceStore.getRole.mockResolvedValueOnce('admin')
    workspaceStore.update.mockResolvedValueOnce({ id: 'ws-1', name: 'Renamed' })
    const res = await request(app('u-1')).patch('/api/workspaces/ws-1').send({ name: 'Renamed' })
    expect(res.status).toBe(200)
    expect(res.body.name).toBe('Renamed')
  })

  it.each(['', '   ', ' Plan ', 'x'.repeat(500)])('allows admins to clear or edit purpose %j', async (purpose) => {
    workspaceStore.getRole.mockResolvedValueOnce('admin')
    workspaceStore.update.mockResolvedValueOnce({ id: 'ws-1', purpose: purpose.trim() })
    const res = await request(app('u-1')).patch('/api/workspaces/ws-1').send({ purpose })
    expect(res.status).toBe(200)
    expect(workspaceStore.update).toHaveBeenCalledWith('u-1', 'ws-1', { purpose: purpose.trim() })
  })

  it.each([null, 42, {}, [], 'x'.repeat(501)].map(purpose => [purpose]))('rejects invalid purpose updates %j', async (purpose) => {
    workspaceStore.getRole.mockResolvedValueOnce('admin')
    expect((await request(app('u-1')).patch('/api/workspaces/ws-1').send({ purpose })).status).toBe(400)
    expect(workspaceStore.update).not.toHaveBeenCalled()
  })

  it('DELETE /:workspaceId requires the owner role', async () => {
    workspaceStore.getRole.mockResolvedValueOnce('admin')
    const res = await request(app('u-1')).delete('/api/workspaces/ws-1')
    expect(res.status).toBe(403)
    expect(res.body.error).toContain('owner')
  })

  it('DELETE /:workspaceId removes the workspace for an owner', async () => {
    workspaceStore.getRole.mockResolvedValueOnce('owner')
    workspaceStore.delete.mockResolvedValueOnce(true)
    expect((await request(app('u-1')).delete('/api/workspaces/ws-1')).status).toBe(204)
  })

  it('DELETE /:workspaceId removes its uploaded icon from the recorded backend', async () => {
    const historicalClient = { deleteBlob: vi.fn().mockResolvedValue(undefined) }
    const blobClient = { deleteBlob: vi.fn() }
    const filesResolver = {
      forUri: vi.fn().mockResolvedValue(historicalClient),
    }
    workspaceStore.getRole.mockResolvedValueOnce('owner')
    workspaceStore.delete.mockResolvedValueOnce(true)
    mockQuery.mockResolvedValueOnce({
      rows: [{
        iconUrl: 'https://api.example/api/workspace-icons/ws-1?v=12345678',
        iconStorageKey: 'workspaces/ws-1/workspace-icons/icon-1',
        iconStorageUri: 's3://bucket/workspaces/ws-1/workspace-icons/icon-1',
      }],
      rowCount: 1,
    } as never)

    const res = await request(appWithIconStorage('u-1', blobClient, filesResolver))
      .delete('/api/workspaces/ws-1')

    expect(res.status).toBe(204)
    expect(filesResolver.forUri).toHaveBeenCalledWith(
      'ws-1',
      's3://bucket/workspaces/ws-1/workspace-icons/icon-1',
    )
    expect(historicalClient.deleteBlob).toHaveBeenCalledWith(
      'workspaces/ws-1/workspace-icons/icon-1',
    )
    expect(blobClient.deleteBlob).not.toHaveBeenCalled()
  })

  it('DELETE /:workspaceId/data requires the owner role', async () => {
    workspaceStore.getRole.mockResolvedValueOnce('admin')
    const res = await request(app('u-1')).delete('/api/workspaces/ws-1/data')
    expect(res.status).toBe(403)
    expect(vi.mocked(flushWorkspaceData)).not.toHaveBeenCalled()
  })

  it('DELETE /:workspaceId/data flushes for the owner and reports counts', async () => {
    workspaceStore.getRole.mockResolvedValueOnce('owner')
    vi.mocked(flushWorkspaceData).mockResolvedValueOnce({
      deleted: { tasks: 1287, workflows: 225, memories: 0 },
      total: 1512,
    })
    const res = await request(app('u-1')).delete('/api/workspaces/ws-1/data')
    expect(res.status).toBe(200)
    expect(res.body.ok).toBe(true)
    expect(res.body.total).toBe(1512)
    expect(res.body.deleted.tasks).toBe(1287)
    expect(vi.mocked(flushWorkspaceData)).toHaveBeenCalledWith('u-1', 'ws-1')
  })

  it('DELETE /:workspaceId/data maps the store owner re-check to 403', async () => {
    workspaceStore.getRole.mockResolvedValueOnce('owner')
    vi.mocked(flushWorkspaceData).mockRejectedValueOnce(new WorkspaceFlushNotOwnerError())
    const res = await request(app('u-1')).delete('/api/workspaces/ws-1/data')
    expect(res.status).toBe(403)
  })

  it('DELETE /:workspaceId/data exposes a suppression-policy blocker as 409', async () => {
    workspaceStore.getRole.mockResolvedValueOnce('owner')
    vi.mocked(flushWorkspaceData).mockRejectedValueOnce(new CrmOperationsError('conflict',
      'Address suppression requires owner review.', { reason: 'suppression_policy_unconfigured' }))
    const res = await request(app('u-1')).delete('/api/workspaces/ws-1/data')
    expect(res.status).toBe(409)
    expect(res.body).toEqual({ error: 'conflict',message: 'Address suppression requires owner review.',
      details: { reason: 'suppression_policy_unconfigured' } })
  })

  it('POST /:workspaceId/members 404s an email with no matching user', async () => {
    workspaceStore.getRole.mockResolvedValueOnce('admin')
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 } as never)
    const res = await request(app('u-1'))
      .post('/api/workspaces/ws-1/members')
      .send({ email: 'nobody@example.com' })
    expect(res.status).toBe(404)
  })
})

describe('[COMP:api/workspaces-route] POST /:workspaceId/transfer-ownership', () => {
  it('requires the owner role (admin → 403)', async () => {
    workspaceStore.getRole.mockResolvedValueOnce('admin')
    const res = await request(app('u-1'))
      .post('/api/workspaces/ws-1/transfer-ownership')
      .send({ newOwnerUserId: 'u-2' })
    expect(res.status).toBe(403)
    expect(workspaceStore.transferOwnership).not.toHaveBeenCalled()
  })

  it('400s when newOwnerUserId is missing', async () => {
    workspaceStore.getRole.mockResolvedValueOnce('owner')
    const res = await request(app('u-1'))
      .post('/api/workspaces/ws-1/transfer-ownership')
      .send({})
    expect(res.status).toBe(400)
    expect(workspaceStore.transferOwnership).not.toHaveBeenCalled()
  })

  it('transfers for the owner and appends the audit event', async () => {
    workspaceStore.getRole.mockResolvedValueOnce('owner')
    workspaceStore.transferOwnership.mockResolvedValueOnce('transferred')
    const res = await request(app('u-1'))
      .post('/api/workspaces/ws-1/transfer-ownership')
      .send({ newOwnerUserId: 'u-2' })
    expect(res.status).toBe(200)
    expect(res.body.ok).toBe(true)
    expect(workspaceStore.transferOwnership).toHaveBeenCalledWith('u-1', 'ws-1', 'u-2')
    expect(auditStore.append).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'workspace.ownership_transferred',
        actorUserId: 'u-1',
        subjectId: 'u-2',
        details: { fromUserId: 'u-1', toUserId: 'u-2' },
      }),
    )
  })


  it('maps not_a_member to 400', async () => {
    workspaceStore.getRole.mockResolvedValueOnce('owner')
    workspaceStore.transferOwnership.mockResolvedValueOnce('not_a_member')
    const res = await request(app('u-1'))
      .post('/api/workspaces/ws-1/transfer-ownership')
      .send({ newOwnerUserId: 'u-stranger' })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('new_owner_not_member')
  })

  it('maps already_owner to 400', async () => {
    workspaceStore.getRole.mockResolvedValueOnce('owner')
    workspaceStore.transferOwnership.mockResolvedValueOnce('already_owner')
    const res = await request(app('u-1'))
      .post('/api/workspaces/ws-1/transfer-ownership')
      .send({ newOwnerUserId: 'u-1' })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('already_owner')
  })

  it('maps the store not_owner re-check to 403', async () => {
    workspaceStore.getRole.mockResolvedValueOnce('owner')
    workspaceStore.transferOwnership.mockResolvedValueOnce('not_owner')
    const res = await request(app('u-1'))
      .post('/api/workspaces/ws-1/transfer-ownership')
      .send({ newOwnerUserId: 'u-2' })
    expect(res.status).toBe(403)
  })

  it('maps recipient_free_cap to 403 plan_required', async () => {
    workspaceStore.getRole.mockResolvedValueOnce('owner')
    workspaceStore.transferOwnership.mockResolvedValueOnce('recipient_free_cap')
    const res = await request(app('u-1'))
      .post('/api/workspaces/ws-free/transfer-ownership')
      .send({ newOwnerUserId: 'u-2' })
    expect(res.status).toBe(403)
    expect(res.body.error).toBe('plan_required')
  })
})

describe('[COMP:api/workspaces-route] PATCH /:workspaceId default recording blueprint (migration 291)', () => {
  const BP = '11111111-1111-4111-8111-111111111111'

  it('sets a valid blueprint default (200, routed to the store setter)', async () => {
    workspaceStore.getRole.mockResolvedValueOnce('admin')
    workspaceStore.setDefaultRecordingBlueprint.mockResolvedValueOnce({
      id: 'ws-1', name: 'WS', defaultRecordingBlueprintId: BP,
    })
    const res = await request(app('u-1'))
      .patch('/api/workspaces/ws-1')
      .send({ defaultRecordingBlueprintId: BP })
    expect(res.status).toBe(200)
    expect(res.body.defaultRecordingBlueprintId).toBe(BP)
    expect(workspaceStore.setDefaultRecordingBlueprint).toHaveBeenCalledWith('u-1', 'ws-1', BP)
    // The name/purpose update path is not touched when only the blueprint changes.
    expect(workspaceStore.update).not.toHaveBeenCalled()
  })

  it('clears the default with null (200)', async () => {
    workspaceStore.getRole.mockResolvedValueOnce('admin')
    workspaceStore.setDefaultRecordingBlueprint.mockResolvedValueOnce({
      id: 'ws-1', name: 'WS', defaultRecordingBlueprintId: null,
    })
    const res = await request(app('u-1'))
      .patch('/api/workspaces/ws-1')
      .send({ defaultRecordingBlueprintId: null })
    expect(res.status).toBe(200)
    expect(res.body.defaultRecordingBlueprintId).toBeNull()
    expect(workspaceStore.setDefaultRecordingBlueprint).toHaveBeenCalledWith('u-1', 'ws-1', null)
  })

  it('400s a cross-workspace / non-blueprint template (store throws InvalidRecordingBlueprintError)', async () => {
    workspaceStore.getRole.mockResolvedValueOnce('admin')
    workspaceStore.setDefaultRecordingBlueprint.mockRejectedValueOnce(
      new InvalidRecordingBlueprintError('Blueprint not found in this workspace'),
    )
    const res = await request(app('u-1'))
      .patch('/api/workspaces/ws-1')
      .send({ defaultRecordingBlueprintId: BP })
    expect(res.status).toBe(400)
    expect(res.body.error).toContain('Blueprint not found')
  })

  it('400s a malformed (non-uuid) blueprint id at the boundary, never hitting the store', async () => {
    workspaceStore.getRole.mockResolvedValueOnce('admin')
    const res = await request(app('u-1'))
      .patch('/api/workspaces/ws-1')
      .send({ defaultRecordingBlueprintId: 'not-a-uuid' })
    expect(res.status).toBe(400)
    expect(workspaceStore.setDefaultRecordingBlueprint).not.toHaveBeenCalled()
  })

  it('requires at least an admin role (member → 403)', async () => {
    workspaceStore.getRole.mockResolvedValueOnce('member')
    const res = await request(app('u-1'))
      .patch('/api/workspaces/ws-1')
      .send({ defaultRecordingBlueprintId: BP })
    expect(res.status).toBe(403)
    expect(workspaceStore.setDefaultRecordingBlueprint).not.toHaveBeenCalled()
  })
})

describe('[COMP:api/workspaces-route] PATCH /:workspaceId transcription preferences (migration 332)', () => {
  it('sets the Chinese script (200, routed to the store setter, fresh row returned)', async () => {
    workspaceStore.getRole.mockResolvedValueOnce('admin')
    mockSetTranscriptionPrefs.mockResolvedValueOnce({
      ok: true,
      prefs: { chineseScript: 'traditional' },
    })
    workspaceStore.get.mockResolvedValueOnce({
      id: 'ws-1', name: 'WS', transcriptionPrefs: { chineseScript: 'traditional' },
    })
    const res = await request(app('u-1'))
      .patch('/api/workspaces/ws-1')
      .send({ transcriptionPrefs: { chineseScript: 'traditional' } })
    expect(res.status).toBe(200)
    expect(res.body.transcriptionPrefs).toEqual({ chineseScript: 'traditional' })
    expect(mockSetTranscriptionPrefs).toHaveBeenCalledWith('u-1', 'ws-1', {
      chineseScript: 'traditional',
    })
    // The name/purpose update path is not touched when only the prefs change.
    expect(workspaceStore.update).not.toHaveBeenCalled()
  })

  it('clears back to Auto with null (200)', async () => {
    workspaceStore.getRole.mockResolvedValueOnce('admin')
    mockSetTranscriptionPrefs.mockResolvedValueOnce({ ok: true, prefs: {} })
    workspaceStore.get.mockResolvedValueOnce({
      id: 'ws-1', name: 'WS', transcriptionPrefs: {},
    })
    const res = await request(app('u-1'))
      .patch('/api/workspaces/ws-1')
      .send({ transcriptionPrefs: { chineseScript: null } })
    expect(res.status).toBe(200)
    expect(res.body.transcriptionPrefs).toEqual({})
    expect(mockSetTranscriptionPrefs).toHaveBeenCalledWith('u-1', 'ws-1', {
      chineseScript: null,
    })
  })

  it('400s an unknown script value at the boundary, never hitting the setter', async () => {
    workspaceStore.getRole.mockResolvedValueOnce('admin')
    const res = await request(app('u-1'))
      .patch('/api/workspaces/ws-1')
      .send({ transcriptionPrefs: { chineseScript: 'kanji' } })
    expect(res.status).toBe(400)
    expect(mockSetTranscriptionPrefs).not.toHaveBeenCalled()
  })

  it('400s unsupported keys (languageCode is assistant-only)', async () => {
    workspaceStore.getRole.mockResolvedValueOnce('admin')
    const res = await request(app('u-1'))
      .patch('/api/workspaces/ws-1')
      .send({ transcriptionPrefs: { languageCode: 'yue' } })
    expect(res.status).toBe(400)
    expect(mockSetTranscriptionPrefs).not.toHaveBeenCalled()
  })

  it('requires at least an admin role (member → 403)', async () => {
    workspaceStore.getRole.mockResolvedValueOnce('member')
    const res = await request(app('u-1'))
      .patch('/api/workspaces/ws-1')
      .send({ transcriptionPrefs: { chineseScript: 'traditional' } })
    expect(res.status).toBe(403)
    expect(mockSetTranscriptionPrefs).not.toHaveBeenCalled()
  })

  it('applies both the blueprint and the prefs when sent together (no early return)', async () => {
    workspaceStore.getRole.mockResolvedValueOnce('admin')
    workspaceStore.setDefaultRecordingBlueprint.mockResolvedValueOnce({
      id: 'ws-1', name: 'WS', defaultRecordingBlueprintId: null,
    })
    mockSetTranscriptionPrefs.mockResolvedValueOnce({
      ok: true,
      prefs: { chineseScript: 'simplified' },
    })
    workspaceStore.get.mockResolvedValueOnce({
      id: 'ws-1', name: 'WS', transcriptionPrefs: { chineseScript: 'simplified' },
    })
    const res = await request(app('u-1'))
      .patch('/api/workspaces/ws-1')
      .send({
        defaultRecordingBlueprintId: null,
        transcriptionPrefs: { chineseScript: 'simplified' },
      })
    expect(res.status).toBe(200)
    expect(workspaceStore.setDefaultRecordingBlueprint).toHaveBeenCalled()
    expect(mockSetTranscriptionPrefs).toHaveBeenCalledWith('u-1', 'ws-1', {
      chineseScript: 'simplified',
    })
  })
})


describe('[COMP:api/workspaces-route] standalone token usage', () => {
  const wid = '00000000-0000-4000-8000-000000000001'
  const path = `/api/workspaces/${wid}/token-usage`
  beforeEach(() => { process.env.USEBRIAN_EDITION = 'outpost' })
  it('rejects unauthenticated requests without reading usage', async () => {
    expect((await request(app()).get(path)).status).toBe(401)
    expect(mockQuery).not.toHaveBeenCalled()
  })
  it('rejects nonmembers before aggregation', async () => {
    workspaceStore.getRole.mockResolvedValue(null)
    expect((await request(app('u1')).get(path)).status).toBe(403)
    expect(mockQuery).not.toHaveBeenCalled()
  })
  it('validates ids and keeps hosted billing separate', async () => {
    expect((await request(app('u1')).get('/api/workspaces/bad/token-usage')).status).toBe(400)
    process.env.USEBRIAN_EDITION = 'hosted'
    expect((await request(app('u1')).get(path)).status).toBe(404)
    expect(mockQuery).not.toHaveBeenCalled()
  })
  it('scopes the aggregate to the member workspace and bounded server window', async () => {
    workspaceStore.getRole.mockResolvedValue('member')
    mockQuery.mockResolvedValue({ rows: [{ model: 'example-model', tokens: '1284', estimated_cost_usd: '0.0123', has_unpriced_usage: false }] } as never)
    const res = await request(app('u1')).get(path + '?workspace_id=other&from=1900-01-01')
    expect(res.status).toBe(200)
    expect(workspaceStore.getRole).toHaveBeenCalledWith('u1', wid)
    expect(res.body).toMatchObject({ models: [{ model: 'example-model', modelName: 'example-model', tokens: 1284, estimatedCostUsd: 0.0123, hasUnpricedUsage: false }], estimatedCostUsd: 0.0123, hasUnpricedUsage: false })
    expect(mockQuery).toHaveBeenCalledWith(expect.stringContaining('WHERE workspace_id = $1 AND created_at >= $2 AND created_at < $3'), [wid, res.body.from, res.body.to])
    expect(Date.parse(res.body.to) - Date.parse(res.body.from)).toBe(30 * 86400000)
  })
  it('returns zeros for an empty window and an error for database failure', async () => {
    workspaceStore.getRole.mockResolvedValue('member')
    mockQuery.mockResolvedValueOnce({ rows: [] } as never)
    expect((await request(app('u1')).get(path)).body).toMatchObject({ models: [], estimatedCostUsd: 0, hasUnpricedUsage: false })
    mockQuery.mockRejectedValueOnce(new Error('database unavailable'))
    expect((await request(app('u1')).get(path)).status).toBe(500)
  })
})

describe('[COMP:api/workspaces-route] POST /:workspaceId/invitations email status', () => {
  const invitationStore = { create: vi.fn(), listPending: vi.fn(), revoke: vi.fn() }

  function inviteApp(smtpClient?: { sendWorkspaceInvitation: ReturnType<typeof vi.fn> }) {
    return createTestApp(
      '/api/workspaces',
      workspaceRoutes({
        workspaceStore: workspaceStore as never,
        auditStore: auditStore as never,
        invitationStore: invitationStore as never,
        smtpClient: smtpClient as never,
        appUrl: 'https://app.example.com',
      }),
      { userId: 'u-admin' },
    )
  }

  beforeEach(() => {
    workspaceStore.getRole.mockResolvedValue('admin')
    mockQuery.mockImplementation((async (sql: string) => {
      if (sql.includes('FROM workspaces')) return { rows: [{ name: 'Example Co' }], rowCount: 1 }
      if (sql.includes('SELECT name FROM users')) return { rows: [{ name: 'Inviter' }], rowCount: 1 }
      return { rows: [], rowCount: 0 } // not already a member
    }) as never)
    let n = 0
    invitationStore.create.mockImplementation(async () => ({ token: `tok-${++n}` }))
  })

  afterEach(() => {
    workspaceStore.getRole.mockReset()
    mockQuery.mockReset()
  })

  it('reports sent once the mail server accepts the invitation', async () => {
    const smtpClient = { sendWorkspaceInvitation: vi.fn().mockResolvedValue(undefined) }
    const res = await request(inviteApp(smtpClient))
      .post('/api/workspaces/ws-1/invitations')
      .send({ emails: ['invitee@example.com'], role: 'admin' })

    expect(res.status).toBe(201)
    expect(res.body.results).toEqual([
      {
        email: 'invitee@example.com',
        status: 'invited',
        link: 'https://app.example.com/invite?token=tok-1',
        emailStatus: 'sent',
      },
    ])
    expect(smtpClient.sendWorkspaceInvitation).toHaveBeenCalledWith(
      'invitee@example.com',
      expect.objectContaining({ workspaceName: 'Example Co', role: 'admin' }),
    )
  })

  it('reports failed with the copy-link fallback when the mail server refuses the send', async () => {
    const smtpClient = {
      sendWorkspaceInvitation: vi.fn().mockRejectedValue(new Error('500 5.5.4 Unknown MAIL FROM argument')),
    }
    const res = await request(inviteApp(smtpClient))
      .post('/api/workspaces/ws-1/invitations')
      .send({ emails: 'invitee@example.com' })

    expect(res.status).toBe(201)
    expect(res.body.results[0]).toMatchObject({
      status: 'invited',
      link: 'https://app.example.com/invite?token=tok-1',
      emailStatus: 'failed',
    })
    expect(console.error).toHaveBeenCalledWith(
      '[workspaces] invitation email send failed:',
      expect.any(Error),
    )
  })

  it('reports each address independently in a mixed batch', async () => {
    const smtpClient = {
      sendWorkspaceInvitation: vi.fn(async (to: string) => {
        if (to === 'refused@example.com') throw new Error('550 mailbox unavailable')
      }),
    }
    const res = await request(inviteApp(smtpClient))
      .post('/api/workspaces/ws-1/invitations')
      .send({ emails: ['ok@example.com', 'refused@example.com', 'not-an-email'] })

    expect(res.status).toBe(201)
    expect(res.body.results.map((r: { email: string; status: string; emailStatus?: string }) =>
      [r.email, r.status, r.emailStatus])).toEqual([
      ['ok@example.com', 'invited', 'sent'],
      ['refused@example.com', 'invited', 'failed'],
      ['not-an-email', 'invalid', undefined],
    ])
  })

  it('reports not_configured when the deployment has no SMTP client', async () => {
    const res = await request(inviteApp())
      .post('/api/workspaces/ws-1/invitations')
      .send({ emails: ['invitee@example.com'] })

    expect(res.status).toBe(201)
    expect(res.body.results[0]).toMatchObject({ status: 'invited', emailStatus: 'not_configured' })
  })
})

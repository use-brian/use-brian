/**
 * Regression: GET /api/sessions must scope Recents/History to the requested
 * workspace's primary assistant. Before the fix the route ignored
 * `?workspaceId=` and always fell back to getDefaultAssistant (the Personal
 * workspace's primary), so every other workspace's Recents leaked the user's
 * personal chat history. Mirrors the chat route's assistant resolution.
 *
 * Component tag: [COMP:api/sessions-list].
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import express from 'express'
import request from 'supertest'

vi.mock('../../db/client.js', () => ({ query: vi.fn(), queryWithRLS: vi.fn() }))
vi.mock('../../db/users.js', () => ({
  findOrCreateUser: vi.fn(),
  getDefaultAssistant: vi.fn(),
  getUserAssistant: vi.fn(),
  getUserProfilesByIds: vi.fn(),
  getWorkspacePrimaryAssistant: vi.fn(),
}))
vi.mock('../../db/sessions.js', () => ({
  findSessionByChannel: vi.fn(),
  findSessionById: vi.fn(),
  getSessionMessages: vi.fn(),
  renameSession: vi.fn(),
  countSessionHumans: vi.fn(async () => new Map()),
}))
vi.mock('../../db/workspace-store.js', () => ({
  getWorkspaceRoleSystem: vi.fn(),
  getWorkspaceMembershipWithClearanceSystem: vi.fn(),
  getWorkspaceMembershipWithReadScopeSystem: vi.fn(),
}))
vi.mock('../route-helpers.js', () => ({ resolveUser: vi.fn() }))

import { sessionRoutes, type SessionRouteOptions } from '../sessions.js'
import { DOC_DOCK_RESUME_ROW } from '../_room-binding.js'
import { policyFor } from '../../session-kind.js'
import { query, queryWithRLS } from '../../db/client.js'
import {
  getDefaultAssistant,
  getUserAssistant,
  getWorkspacePrimaryAssistant,
} from '../../db/users.js'
import { resolveUser } from '../route-helpers.js'
import { getWorkspaceMembershipWithReadScopeSystem } from '../../db/workspace-store.js'

const mockQuery = vi.mocked(query)
const mockDefault = vi.mocked(getDefaultAssistant)
const mockUserAssistant = vi.mocked(getUserAssistant)
const mockWorkspacePrimary = vi.mocked(getWorkspacePrimaryAssistant)
const mockResolveUser = vi.mocked(resolveUser)

const USER_ID = '11111111-1111-1111-1111-111111111111'
const WS_ID = '22222222-2222-2222-2222-222222222222'
const WS_PRIMARY_ASSISTANT_ID = '33333333-3333-3333-3333-333333333333'
const PERSONAL_PRIMARY_ASSISTANT_ID = '44444444-4444-4444-4444-444444444444'
const EXPLICIT_ASSISTANT_ID = '55555555-5555-5555-5555-555555555555'

function assistant(id: string) {
  return { id } as never
}

function makeApp(options: SessionRouteOptions = {}) {
  const app = express()
  app.use('/api/sessions', sessionRoutes(options))
  return app
}

beforeEach(() => {
  vi.resetAllMocks()
  mockResolveUser.mockResolvedValue({ id: USER_ID } as never)
  mockQuery.mockResolvedValue({ rows: [], rowCount: 0 } as never)
  vi.mocked(queryWithRLS).mockResolvedValue({ rows: [] } as never)
  vi.mocked(getWorkspaceMembershipWithReadScopeSystem).mockResolvedValue({ clearance: 'internal', compartments: [], projectIds: null } as never)
})

describe('[COMP:api/sessions-list] GET /api/sessions workspace scoping', () => {
  it('resolves the workspace primary assistant when ?workspaceId is given (no leak)', async () => {
    mockWorkspacePrimary.mockResolvedValue(assistant(WS_PRIMARY_ASSISTANT_ID))

    await request(makeApp())
      .get(`/api/sessions?appOrigin=chat&workspaceId=${WS_ID}`)
      .expect(200)

    expect(mockWorkspacePrimary).toHaveBeenCalledWith(USER_ID, WS_ID)
    // The Personal-workspace fallback MUST NOT fire — that was the leak.
    expect(mockDefault).not.toHaveBeenCalled()
    // The list query is scoped to the workspace's assistant, not the personal one.
    const params = mockQuery.mock.calls[0][1] as unknown[]
    expect(params[0]).toBe(WS_PRIMARY_ASSISTANT_ID)
    expect(params[1]).toBe(USER_ID)
  })

  it('returns [] (not personal history) when the user is not a member of the workspace', async () => {
    mockWorkspacePrimary.mockResolvedValue(null)

    const res = await request(makeApp())
      .get(`/api/sessions?appOrigin=chat&workspaceId=${WS_ID}`)
      .expect(200)

    expect(res.body).toEqual([])
    expect(mockDefault).not.toHaveBeenCalled()
    expect(mockQuery).not.toHaveBeenCalled()
  })

  it('honours an explicit ?assistantId over workspaceId', async () => {
    mockUserAssistant.mockResolvedValue(assistant(EXPLICIT_ASSISTANT_ID))

    await request(makeApp())
      .get(`/api/sessions?assistantId=${EXPLICIT_ASSISTANT_ID}&workspaceId=${WS_ID}`)
      .expect(200)

    expect(mockUserAssistant).toHaveBeenCalledWith(USER_ID, EXPLICIT_ASSISTANT_ID)
    expect(mockWorkspacePrimary).not.toHaveBeenCalled()
    expect(mockDefault).not.toHaveBeenCalled()
    expect((mockQuery.mock.calls[0][1] as unknown[])[0]).toBe(EXPLICIT_ASSISTANT_ID)
  })

  it('falls back to the default assistant when neither param is given (back-compat)', async () => {
    mockDefault.mockResolvedValue(assistant(PERSONAL_PRIMARY_ASSISTANT_ID))

    await request(makeApp()).get('/api/sessions?appOrigin=chat').expect(200)

    expect(mockDefault).toHaveBeenCalledWith(USER_ID)
    expect(mockWorkspacePrimary).not.toHaveBeenCalled()
    expect((mockQuery.mock.calls[0][1] as unknown[])[0]).toBe(PERSONAL_PRIMARY_ASSISTANT_ID)
  })
})

/**
 * The doc dock's resume and the chat route's cross-assistant send policy are
 * two halves of ONE contract: the dock keeps the thread when you switch
 * assistant (a per-turn re-address), so any row the resume attaches must be a
 * row another workspace assistant is allowed to answer on.
 *
 * They drifted. The resume accepted `channel_type='notification'` and the
 * pre-migration-187 `app_origin IS NULL` back-compat; the `docSurface` policy accepts
 * neither. On 2026-09-01 a workspace's newest owner row was the
 * `channel_id='notifications'` inbox thread, so the dock attached it and every
 * send after an assistant switch died on "Session does not belong to this
 * assistant" - unrecoverable from the UI, because the dock has no new-chat
 * control and each rejection bumped `last_active_at`, re-electing the same row.
 *
 * Component tag: [COMP:api/sessions-list].
 */
describe('[COMP:api/sessions-list] doc-dock workspace-scope resume', () => {
  it('only returns rows the cross-assistant send policy can re-address', () => {
    // The invariant itself. The list query is BUILT from this constant, so
    // widening the resume without widening the `docSurface` policy fails here.
    expect(policyFor(DOC_DOCK_RESUME_ROW).docSurface).toBe(true)
  })

  it('binds the doc surface shape instead of the wide back-compat filter', async () => {
    mockWorkspacePrimary.mockResolvedValue(assistant(WS_PRIMARY_ASSISTANT_ID))

    await request(makeApp())
      .get(`/api/sessions?scope=workspace&workspaceId=${WS_ID}&appOrigin=doc`)
      .expect(200)

    const [sql, params] = mockQuery.mock.calls[0] as [string, unknown[]]
    // Scoped across the workspace's assistants, still the caller's own rows.
    expect(params[0]).toBe(WS_ID)
    expect(params[1]).toBe(USER_ID)
    // …and narrowed to exactly the addressable shape.
    expect(params[2]).toBe(DOC_DOCK_RESUME_ROW.channelType)
    expect(params[3]).toBe(DOC_DOCK_RESUME_ROW.appOrigin)
    expect(sql).toContain('s.channel_type = $3')
    expect(sql).toContain('s.app_origin = $4')
    // The two shapes that produced the dead thread must not be reachable.
    expect(sql).not.toContain('app_origin IS NULL')
    expect(sql).not.toContain("'notification'")
  })

  it('leaves the per-assistant Recents list on the wide back-compat filter', async () => {
    mockUserAssistant.mockResolvedValue(assistant(EXPLICIT_ASSISTANT_ID))

    await request(makeApp())
      .get(`/api/sessions?assistantId=${EXPLICIT_ASSISTANT_ID}&appOrigin=doc`)
      .expect(200)

    const [sql, params] = mockQuery.mock.calls[0] as [string, unknown[]]
    // Recents is a HISTORY list, not a resume target - it never re-addresses,
    // so legacy null-origin and inbox rows stay visible there.
    expect(sql).toContain('app_origin IS NULL')
    expect(sql).toContain("anchor_kind IN ('none', 'inbox', 'channel')")
    expect(params).toHaveLength(6)
  })

  it('ignores scope=workspace without a workspaceId (falls back to the assistant list)', async () => {
    mockUserAssistant.mockResolvedValue(assistant(EXPLICIT_ASSISTANT_ID))

    await request(makeApp())
      .get(`/api/sessions?scope=workspace&assistantId=${EXPLICIT_ASSISTANT_ID}&appOrigin=doc`)
      .expect(200)

    const [sql, params] = mockQuery.mock.calls[0] as [string, unknown[]]
    expect(sql).toContain('s.assistant_id = $1')
    expect(params[0]).toBe(EXPLICIT_ASSISTANT_ID)
  })

  it('scope=workspace&channels=all lifts the surface filter but keeps personal history (chat audit list)', async () => {
    mockWorkspacePrimary.mockResolvedValue(assistant(WS_PRIMARY_ASSISTANT_ID))

    await request(makeApp())
      .get(`/api/sessions?scope=workspace&channels=all&workspaceId=${WS_ID}`)
      .expect(200)

    const [sql, params] = mockQuery.mock.calls[0] as [string, unknown[]]
    expect(sql).toContain('a.workspace_id = $1')
    expect(sql).toContain("s.visibility = 'personal'")
    expect(sql).toContain('s.channel_type as "channelType"')
    expect(sql).not.toContain('s.channel_type = $3')
    expect(sql).not.toContain("s.channel_type IN ('web'")
    expect(params).toEqual([WS_ID, USER_ID, null, null, []])
  })

  it('channels=all is ignored without scope=workspace', async () => {
    mockUserAssistant.mockResolvedValue(assistant(EXPLICIT_ASSISTANT_ID))

    await request(makeApp())
      .get(`/api/sessions?channels=all&assistantId=${EXPLICIT_ASSISTANT_ID}`)
      .expect(200)

    const [sql, params] = mockQuery.mock.calls[0] as [string, unknown[]]
    expect(sql).toContain("s.channel_type = 'web'")
    expect(sql).toContain("anchor_kind IN ('none', 'inbox', 'channel')")
    expect(params).toHaveLength(6)
  })
})

describe('[COMP:api/sessions-list] GET /api/sessions/workspace obeys the read gate (L4)', () => {
  it('omits a room bound to a Team the caller cannot reach, keeps one within reach', async () => {
    const { getWorkspaceMembershipWithReadScopeSystem } = await import('../../db/workspace-store.js')
    const { getUserProfilesByIds } = await import('../../db/users.js')
    vi.mocked(getWorkspaceMembershipWithReadScopeSystem).mockResolvedValue({
      role: 'member', clearance: 'confidential', compartments: ['team:sales'], projectIds: null,
    } as never)
    vi.mocked(getUserProfilesByIds).mockResolvedValue(new Map() as never)
    const row = (id: string, compartments: string[]) => ({
      id, title: id, channelId: id, lastActiveAt: new Date(), status: 'idle', starterUserId: USER_ID,
      effectiveClearance: 'internal', assistantId: WS_PRIMARY_ASSISTANT_ID, visibility: 'workspace', mode: null,
      contextGroupId: null, contextProjectId: null, contextCompartments: compartments,
    })
    mockQuery.mockResolvedValueOnce({ rows: [row('reachable', ['team:sales']), row('hidden', ['team:finance'])], rowCount: 2 } as never)

    const res = await request(makeApp()).get(`/api/sessions/workspace?workspaceId=${WS_ID}`).expect(200)

    expect(res.body.map((s: { id: string }) => s.id)).toEqual(['reachable'])
    expect(String(mockQuery.mock.calls[0]?.[0])).toContain("s.app_origin = 'chat'")
  })
})

describe('[COMP:api/sessions-list] Project paging', () => {
  it('filters the Project before paging and scans past denied rows', async () => {
    const { getWorkspaceMembershipWithReadScopeSystem } = await import('../../db/workspace-store.js')
    const { getUserProfilesByIds } = await import('../../db/users.js')
    vi.mocked(getWorkspaceMembershipWithReadScopeSystem).mockResolvedValue({ role:'member',clearance:'internal',compartments:[],projectIds:null } as never)
    vi.mocked(getUserProfilesByIds).mockResolvedValue(new Map() as never)
    const project='66666666-6666-4666-8666-666666666666'
    const row=(id:string,clearance:string)=>({id,title:id,channelId:id,lastActiveAt:new Date('2026-01-01T00:00:00Z'),status:'idle',starterUserId:USER_ID,
      assistantId:WS_PRIMARY_ASSISTANT_ID,visibility:'workspace',mode:null,effectiveClearance:clearance,contextGroupId:null,contextProjectId:project,contextCompartments:[]})
    mockQuery.mockResolvedValueOnce({rows:Array.from({length:100},(_,i)=>row(`hidden-${i}`,'confidential'))} as never)
      .mockResolvedValueOnce({rows:[row('visible','internal')]} as never)
    const res=await request(makeApp()).get(`/api/sessions/workspace?workspaceId=${WS_ID}&contextProjectId=${project}`).expect(200)
    expect(res.body.map((r:{id:string})=>r.id)).toEqual(['visible'])
    expect(mockQuery.mock.calls[0][1]).toEqual([WS_ID,project,null,null,[],USER_ID])
    expect(mockQuery.mock.calls[1][1]).toEqual([WS_ID,project,'2026-01-01T00:00:00.000Z','hidden-99',[],USER_ID])
  })
})


describe('[COMP:api/sessions-list] provider labels follow read admission', () => {
  it('enriches admitted rows only and tolerates metadata failures', async () => {
    const makeRows = () => ['internal', 'confidential'].map((clearance, index) => ({
      id: `session-${index}`, userId: USER_ID, visibility: 'personal', mode: null,
      channelId: `C${index}`, channelType: 'slack', appOrigin: null, anchorKind: 'none',
      lastActiveAt: new Date('2026-01-01'), status: 'idle', assistantId: WS_PRIMARY_ASSISTANT_ID,
      effectiveClearance: clearance, contextCompartments: [], contextProjectId: null, contextGroupId: null,
    }))
    mockWorkspacePrimary.mockResolvedValue(assistant(WS_PRIMARY_ASSISTANT_ID))
    vi.mocked(getWorkspaceMembershipWithReadScopeSystem).mockResolvedValue({
      clearance: 'internal', compartments: [], projectIds: null,
      departmentAccess: { principal: { kind: 'user', id: USER_ID },
        snapshot: { workspaceId: WS_ID, base: { [`user:${USER_ID}`]: 'internal' }, edges: [] } },
    } as never)
    const resolveChannelNames = vi.fn().mockResolvedValue(new Map([['session-0', '#engineering']]))
    mockQuery.mockResolvedValueOnce({ rows: makeRows() } as never)
    const response = await request(makeApp({ resolveChannelNames })).get(`/api/sessions?scope=workspace&channels=all&workspaceId=${WS_ID}`).expect(200)
    expect(resolveChannelNames).toHaveBeenCalledWith({ userId: USER_ID, workspaceId: WS_ID, rows: [expect.objectContaining({ id: 'session-0' })] })
    expect(response.body).toEqual([expect.objectContaining({ id: 'session-0', channelName: '#engineering' })])
    resolveChannelNames.mockRejectedValue(new Error('metadata unavailable'))
    mockQuery.mockResolvedValueOnce({ rows: makeRows() } as never)
    const fallback = await request(makeApp({ resolveChannelNames })).get(`/api/sessions?scope=workspace&channels=all&workspaceId=${WS_ID}`).expect(200)
    expect(fallback.body).toEqual([expect.objectContaining({ id: 'session-0', channelId: 'C0' })])
  })
})

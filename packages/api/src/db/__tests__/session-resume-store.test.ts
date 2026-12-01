import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../client.js', () => ({
  query: vi.fn(),
}))

import { createDbSessionResumeStore } from '../session-resume-store.js'
import { query } from '../client.js'

const mockQuery = vi.mocked(query)
const store = createDbSessionResumeStore()

const STARTING_ACCESS = {
  workspaceId: 'workspace-1',
  userId: 'user-1',
  clearance: 'internal' as const,
  compartments: ['product'],
  mutationCompartments: ['product'],
  projectIds: ['project-1'],
  visibilityAssistantIds: ['asst-1'],
}

beforeEach(() => {
  mockQuery.mockReset()
})

const SAMPLE_ROW = {
  sessionId: 'sess-1',
  approvalId: 'app-1',
  suspendedToolName: 'gmailSendMessage',
  suspendedToolInput: { to: 'user@example.com', subject: 'hi' },
  loopStepIndex: 3,
  createdAt: new Date('2026-05-14T00:00:00Z'),
}

describe('[COMP:api/session-resume-store] create', () => {
  it('inserts and returns the row when no prior row exists', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [SAMPLE_ROW], rowCount: 1 } as never)

    const row = await store.create({
      sessionId: 'sess-1',
      approvalId: 'app-1',
      suspendedToolName: 'gmailSendMessage',
      suspendedToolInput: { to: 'user@example.com', subject: 'hi' },
      loopStepIndex: 3,
      workerRunIds: ['11111111-1111-4111-8111-111111111111'],
      startingAccessCeiling: STARTING_ACCESS,
    })

    expect(row).toEqual(SAMPLE_ROW)
    const [sql, params] = mockQuery.mock.calls[0]
    expect(sql).toContain('INSERT INTO session_resume_points')
    expect(sql).toContain('ON CONFLICT (session_id) DO NOTHING')
    expect(params).toEqual([
      'sess-1',
      'app-1',
      'gmailSendMessage',
      JSON.stringify({
        __useBrianResumeVersion: 3,
        toolInput: { to: 'user@example.com', subject: 'hi' },
        startingAccessCeiling: STARTING_ACCESS,
        workerRunIds: ['11111111-1111-4111-8111-111111111111'],
      }),
      3,
    ])
  })

  it('on PK conflict, re-reads the existing row and returns it', async () => {
    // First call: INSERT ... ON CONFLICT DO NOTHING → empty RETURNING.
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 } as never)
    // Second call: SELECT for the existing row.
    mockQuery.mockResolvedValueOnce({ rows: [SAMPLE_ROW], rowCount: 1 } as never)

    const row = await store.create({
      sessionId: 'sess-1',
      approvalId: 'app-1',
      suspendedToolName: 'gmailSendMessage',
      suspendedToolInput: { to: 'user@example.com', subject: 'hi' },
      loopStepIndex: 3,
      workerRunIds: [],
      startingAccessCeiling: STARTING_ACCESS,
    })

    expect(row).toEqual(SAMPLE_ROW)
    expect(mockQuery).toHaveBeenCalledTimes(2)
    const [reselect] = mockQuery.mock.calls[1]
    expect(reselect).toContain('SELECT')
    expect(reselect).toContain('WHERE session_id = $1')
  })

  it('round-trips a frozen connector source and descriptor version separately from model arguments', async () => {
    const connectorTarget = { serverName: 'connector:fictional', version: 'a'.repeat(64) }
    const args = { title: 'Frozen task' }
    mockQuery.mockImplementationOnce(async (_sql, params) => ({
      rows: [{ ...SAMPLE_ROW, suspendedToolName: 'create_task', suspendedToolInput: JSON.parse(String(params?.[3])) }],
      rowCount: 1,
    }) as never)
    const row = await store.create({ sessionId: 'sess-1', approvalId: 'app-1', suspendedToolName: 'create_task',
      suspendedToolInput: args, connectorTarget, loopStepIndex: 3, workerRunIds: [], startingAccessCeiling: STARTING_ACCESS })
    expect(row).toMatchObject({ connectorTarget, suspendedToolInput: args })
  })

  it('stores and decodes the selected profile and logical tier in JSONB', async () => {
    const storedInput = {
      __useBrianResumeVersion: 3,
      toolInput: { to: 'user@example.com' },
      selectedCustomModel: 'custom:profile-1',
      selectedTier: 'max',
      selectedLegacyByo: false,
      startingAccessCeiling: STARTING_ACCESS,
      workerRunIds: ['22222222-2222-4222-8222-222222222222'],
    }
    mockQuery.mockResolvedValueOnce({
      rows: [{ ...SAMPLE_ROW, suspendedToolInput: storedInput }],
      rowCount: 1,
    } as never)

    const row = await store.create({
      sessionId: 'sess-1',
      approvalId: 'app-1',
      suspendedToolName: 'gmailSendMessage',
      suspendedToolInput: { to: 'user@example.com' },
      loopStepIndex: 3,
      selectedCustomModel: 'custom:profile-1',
      selectedTier: 'max',
      selectedLegacyByo: false,
      workerRunIds: ['22222222-2222-4222-8222-222222222222'],
      startingAccessCeiling: STARTING_ACCESS,
    })

    expect(row).toMatchObject({
      suspendedToolInput: { to: 'user@example.com' },
      selectedCustomModel: 'custom:profile-1',
      selectedTier: 'max',
      selectedLegacyByo: false,
      workerRunIds: ['22222222-2222-4222-8222-222222222222'],
      startingAccessCeiling: STARTING_ACCESS,
    })
    expect(mockQuery.mock.calls[0][1]?.[3]).toBe(JSON.stringify(storedInput))
  })

  it.each([
    [{}, undefined],
    [{ webSearchAllowance: 'research' }, 'research'],
    [{ webSearchAllowance: 2 }, 2],
    [{ webSearchAllowance: false }, 0],
    [{ webSearchAllowance: -1 }, 0],
  ])('decodes only host-owned search policy from the checkpoint envelope %j', async (host, expected) => {
    mockQuery.mockResolvedValueOnce({ rows: [{ ...SAMPLE_ROW, suspendedToolInput: {
      __useBrianResumeVersion: 3, toolInput: { webSearchAllowance: 'research' }, ...host,
    } }], rowCount: 1 } as never)
    expect((await store.getBySessionId('sess-1'))?.webSearchAllowance).toBe(expected)
  })

  it('decodes legacy envelopes without inventing a starting authority ceiling', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{
        ...SAMPLE_ROW,
        suspendedToolInput: {
          __useBrianResumeVersion: 1,
          toolInput: { to: 'user@example.com' },
        },
      }],
      rowCount: 1,
    } as never)

    const row = await store.getBySessionId('sess-1')
    expect(row).toMatchObject({ suspendedToolInput: { to: 'user@example.com' } })
    expect(row).not.toHaveProperty('startingAccessCeiling')
  })

  it('withholds a malformed version-2 starting ceiling', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{
        ...SAMPLE_ROW,
        suspendedToolInput: {
          __useBrianResumeVersion: 2,
          toolInput: { to: 'user@example.com' },
          startingAccessCeiling: { workspaceId: 'workspace-1', userId: 'user-1' },
        },
      }],
      rowCount: 1,
    } as never)

    const row = await store.getBySessionId('sess-1')
    expect(row).not.toHaveProperty('startingAccessCeiling')
  })

  it('fails a malformed version-3 worker boundary closed to an empty run set', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{
        ...SAMPLE_ROW,
        suspendedToolInput: {
          __useBrianResumeVersion: 3,
          toolInput: { to: 'user@example.com' },
          startingAccessCeiling: STARTING_ACCESS,
          workerRunIds: 'not-an-array',
        },
      }],
      rowCount: 1,
    } as never)

    const row = await store.getBySessionId('sess-1')
    expect(row).toMatchObject({ workerRunIds: [] })
  })
})

describe('[COMP:api/session-resume-store] getBySessionId / getByApprovalId', () => {
  it('returns the row when found by session id', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [SAMPLE_ROW], rowCount: 1 } as never)
    const row = await store.getBySessionId('sess-1')
    expect(row).toEqual(SAMPLE_ROW)
    const [sql, params] = mockQuery.mock.calls[0]
    expect(sql).toContain('WHERE session_id = $1')
    expect(params).toEqual(['sess-1'])
  })

  it('returns null when no row matches the session id', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 } as never)
    expect(await store.getBySessionId('sess-missing')).toBeNull()
  })

  it('returns the row when found by approval id', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [SAMPLE_ROW], rowCount: 1 } as never)
    const row = await store.getByApprovalId('app-1')
    expect(row).toEqual(SAMPLE_ROW)
    const [sql, params] = mockQuery.mock.calls[0]
    expect(sql).toContain('WHERE approval_id = $1')
    expect(params).toEqual(['app-1'])
  })

  it('returns null when no row matches the approval id', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 } as never)
    expect(await store.getByApprovalId('app-missing')).toBeNull()
  })
})

describe('[COMP:api/session-resume-store] deleteBySessionId / deleteByApprovalId', () => {
  it('deleteBySessionId returns true when a row was removed', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 1 } as never)
    expect(await store.deleteBySessionId('sess-1')).toBe(true)
    const [sql, params] = mockQuery.mock.calls[0]
    expect(sql).toContain('DELETE FROM session_resume_points')
    expect(sql).toContain('WHERE session_id = $1')
    expect(params).toEqual(['sess-1'])
  })

  it('deleteBySessionId returns false when no row matched', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 } as never)
    expect(await store.deleteBySessionId('sess-missing')).toBe(false)
  })

  it('deleteByApprovalId returns true when a row was removed', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 1 } as never)
    expect(await store.deleteByApprovalId('app-1')).toBe(true)
    const [sql, params] = mockQuery.mock.calls[0]
    expect(sql).toContain('WHERE approval_id = $1')
    expect(params).toEqual(['app-1'])
  })

  it('deleteByApprovalId returns false when no row matched', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 } as never)
    expect(await store.deleteByApprovalId('app-missing')).toBe(false)
  })
})

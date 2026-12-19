import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ContextScopeAccumulator } from '@use-brian/agent-runtime/security/context-scope.js'
import { createExecutionContext, executionToolContext } from '@use-brian/agent-runtime/security/execution-context.js'
import type { ScopeSource } from '@use-brian/agent-runtime/security/derived-scope.js'
import type { Session } from '../sessions.js'
import { createTurnDeliveryAdmission } from '../../context-scope/admission.js'
import { TurnStoppedError, TurnLeaseLostError } from '../../turn/lease.js'
import { withSessionMessagePublication } from '../session-context-revisions.js'
import { reservePublicationConnection } from '../publication-connection.js'

const db = vi.hoisted(() => ({ query: vi.fn(), appQuery: vi.fn(), connect: vi.fn(), appConnect: vi.fn(),
  status: vi.fn(), release: vi.fn(), rollback: vi.fn(), ancestry: vi.fn() }))
vi.mock('../client.js', async importOriginal => ({
  ...await importOriginal<typeof import('../client.js')>(),
  getPool: () => ({ connect: db.connect, query: db.status, options: { max: 2 } }),
  getAppPool: () => ({ connect: db.appConnect }),
  applyRLSGucs: vi.fn(), rollbackAndRelease: db.rollback,
  runWithAgentAccess: async (_access: unknown, run: () => Promise<unknown>) => run(),
}))
vi.mock('../../application-platform/external-source-ancestry.js', () => ({
  readExternalSourceAncestors: async () => [], readReplyExternalAncestors: db.ancestry,
}))
vi.mock('../../application-platform/field-evidence.js', () => ({ readApplicationFieldAncestors: async () => [] }))
vi.mock('../../application-platform/source-runtime.js', () => ({ getSharedRetainedSourceAuthority: () => undefined }))
vi.mock('../../application-platform/execution-context.js', () => ({
  applyApplicationRLSContext: vi.fn(), releaseApplicationTransactionBinding: vi.fn(), getApplicationExecutionBinding: () => undefined,
}))
vi.mock('../../context-scope/caller-evidence.js', () => ({ validateCallerScopeEvidence: async () => ({}) }))
vi.mock('../../context-scope/attended-audience.js', () => ({
  createAttendedDeliveryAudienceAuthorizer: vi.fn(), admitAttendedAudienceEvidence: async (_execution: unknown, evidence: unknown) => evidence,
}))

const source = (id: string): ScopeSource => ({ workspaceId: 'workspace', userId: null, assistantId: null,
  sensitivity: 'internal', compartments: [], projectIds: [], resourceKind: 'memory', resourceId: id, version: '1' })
function fixture(channelId = 'channel') {
  const abort = new AbortController()
  const assertCurrent = vi.fn(async () => {}), execute = vi.fn(async <T>(run: () => Promise<T>) => run())
  const execution = createExecutionContext({
    identity: { kind: 'attended', principal: { kind: 'workspace_member', userId: 'actor', authenticationKind: 'native_session' } },
    ownership: { kind: 'workspace', workspaceId: 'workspace' },
    access: { workspaceId: 'workspace', userId: 'actor', assistantId: 'assistant', assistantKind: 'standard',
      clearance: 'confidential', compartments: null, mutationCompartments: null, projectIds: null, visibilityAssistantIds: ['assistant'] },
    writeDefaults: { compartments: [], projectIds: [] }, authority: { assertCurrent, execute: <T>(run: () => Promise<T>) => execute(run) as Promise<T> },
    lifecycle: { abortSignal: abort.signal, sessionId: 'session', channelType: 'web', channelId },
  })
  const accumulator = new ContextScopeAccumulator({ sources: [source('initial')] })
  const session: Session = { id: 'session', workspaceId: 'workspace', assistantId: 'assistant', userId: 'actor',
    channelType: 'web', channelId, visibility: 'personal', anchorKind: 'none', appOrigin: 'chat', mode: 'conversation',
    effectiveClearance: 'internal', contextGroupId: null, contextCompartments: [], contextProjectId: null,
    appId: 'chat', status: 'running', compactSummary: null, compactionCount: 0, compactBoundarySequence: null,
    title: null, downgradeNoticeSent: false, downgradeNoticePinMessageId: null, anchorRef: null, clearanceSource: 'assistant',
    contextLockedAt: null, createdAt: new Date(0), lastActiveAt: new Date(0) }
  const context = { ...executionToolContext(execution, { appId: 'chat' }), scopeAccumulator: accumulator }
  const admission = createTurnDeliveryAdmission(execution, accumulator, session, undefined, source('parent'))!
  return { execution, accumulator, session, context, admission, abort, assertCurrent, execute }
}
beforeEach(() => {
  vi.resetAllMocks()
  db.ancestry.mockResolvedValue([])
  db.connect.mockResolvedValue({ query: db.query, release: db.release })
  db.appConnect.mockResolvedValue({ query: db.appQuery, release: db.release })
  db.query.mockImplementation(async (sql: string) => ({ rows: sql.includes('transactionId') ? [{ transactionId: '123' }] : [] }))
  db.appQuery.mockImplementation(async (sql: string) => ({ rows: sql.includes('AS bypass') ? [{ bypass: false }] : [] }))
})
async function admitted() {
  const f = fixture()
  await f.admission.authorizeDelivery(f.context)
  const admittedReply = f.admission.retainAdmittedReply(f.context, 'token')!
  const authority = { execution: f.execution, accumulator: f.accumulator }
  const save = (run: () => Promise<string> = async () => 'saved', stopped = false) =>
    withSessionMessagePublication(authority, f.accumulator.evidence.sources!, run,
      { admittedReply, ...(stopped ? { stoppedTurnToken: 'token' } : { turnToken: 'token' }) })
  return { ...f, authority, admittedReply, save }
}
const statements = () => db.query.mock.calls.map(call => call[0] as string)
describe('[COMP:api/native-turn-frame] admitted native reply owner publication', () => {
  it('keeps one reader slot free when two governed publications share a two-connection pool', async () => {
    const release = await reservePublicationConnection()
    const acquired = vi.fn()
    const queued = reservePublicationConnection().then(unlock => { acquired(); unlock() })
    await Promise.resolve()
    expect(acquired).not.toHaveBeenCalled()
    release()
    await queued
    expect(acquired).toHaveBeenCalledOnce()
  })
  it('refuses a direct observation without a configured connector before writing', async () => {
    const f = await admitted()
    f.accumulator.note({ sources: [{ ...source('new'), resourceKind: 'external_source' }] })
    await expect(f.save()).rejects.toMatchObject({ code: 'scope_source_changed' })
    expect(db.connect).not.toHaveBeenCalled()
  })
  it('rolls back if an external obligation appears on a previously native-only batch', async () => {
    const f = await admitted()
    db.ancestry.mockResolvedValueOnce([{ ...source('new'), resourceKind: 'external_source' }])
    await expect(f.save()).rejects.toMatchObject({ code: 'scope_source_changed' })
    expect(db.rollback).toHaveBeenCalledOnce()
    expect(statements()).not.toContain('COMMIT')
  })
  it('saves after revocation on the independent owner pool without pre/postcommit authority queries', async () => {
    const f = await admitted()
    f.assertCurrent.mockRejectedValue(new Error('revoked'))
    f.execute.mockRejectedValue(new Error('revoked'))
    const write = vi.fn(async () => 'saved')
    await expect(f.save(write)).resolves.toBe('saved')
    expect(write).toHaveBeenCalledOnce()
    expect(db.connect).toHaveBeenCalledOnce()
    expect(db.appConnect).not.toHaveBeenCalled()
    expect(db.appQuery).not.toHaveBeenCalled()
    expect(statements()).toContain('SET CONSTRAINTS ALL IMMEDIATE')
    expect(statements().at(-1)).toBe('COMMIT')
    const carrier = db.query.mock.calls.find(call => (call[0] as string).startsWith('INSERT INTO pg_temp.native_admitted_reply_retention'))!
    expect(JSON.parse(carrier[1][0])).toMatchObject({ turnToken: 'token', sessionId: 'session', sources: [source('initial')] })
    expect(f.assertCurrent).not.toHaveBeenCalled()
    expect(f.execute).not.toHaveBeenCalled()
    expect(db.rollback).not.toHaveBeenCalled()
    expect(db.release).toHaveBeenCalledOnce()
  })
  it('keeps generic publication live without a retention capability', async () => {
    const f = await admitted()
    f.assertCurrent.mockRejectedValue(new Error('revoked'))
    const write = vi.fn(async () => 'saved')
    await expect(withSessionMessagePublication(f.authority, f.accumulator.evidence.sources!, write)).rejects.toThrow('revoked')
    expect(f.assertCurrent).toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
    expect(db.connect).not.toHaveBeenCalled()
  })
  it.each(['integrity', 'technical', 'source mutation'] as const)('rolls back %s before commit', async failure => {
    const f = await admitted()
    if (failure === 'integrity') db.query.mockImplementation(async (sql: string) => {
      if (sql === 'SET CONSTRAINTS ALL IMMEDIATE') throw Object.assign(new Error('deferred integrity'), { code: '23514' })
      return { rows: [] }
    })
    const write = vi.fn(async () => {
      if (failure === 'technical') throw new Error('disk failure')
      if (failure === 'source mutation') f.accumulator.note({ sources: [source('mid-write')] })
      return 'saved'
    })
    await expect(f.save(write)).rejects.toThrow()
    expect(write).toHaveBeenCalledOnce()
    expect(statements()).not.toContain('COMMIT')
    expect(db.rollback).toHaveBeenCalledOnce()
    expect(f.assertCurrent).not.toHaveBeenCalled()
    expect(f.execute).not.toHaveBeenCalled()
  })
  it('allows Stop retention but not generic abort or lease loss', async () => {
    const stopped = await admitted()
    stopped.abort.abort(new TurnStoppedError())
    await expect(stopped.save(undefined, true)).resolves.toBe('saved')
    for (const reason of [new Error('abort'), new TurnLeaseLostError()]) {
      const f = await admitted()
      f.abort.abort(reason)
      const write = vi.fn(async () => 'saved')
      await expect(f.save(write, true)).rejects.toThrow()
      expect(write).not.toHaveBeenCalled()
    }
  })
  it.each(['committed', 'aborted', 'in progress'] as const)('resolves uncertain COMMIT as %s without replay', async status => {
    const f = await admitted()
    db.query.mockImplementation(async (sql: string) => {
      if (sql === 'COMMIT') throw new Error('connection lost')
      return { rows: sql.includes('transactionId') ? [{ transactionId: '123' }] : [] }
    })
    db.status.mockResolvedValue({ rows: [{ status }] })
    const write = vi.fn(async () => 'saved')
    if (status === 'committed') await expect(f.save(write)).resolves.toBe('saved')
    else await expect(f.save(write)).rejects.toMatchObject({ retrySafe: false,
      operationMayHaveExecuted: status !== 'aborted', publicationOutcome: status === 'aborted' ? 'rolled_back' : 'unknown' })
    expect(write).toHaveBeenCalledOnce()
    expect(statements().filter(sql => sql === 'COMMIT')).toHaveLength(1)
    expect(db.release).toHaveBeenCalledWith(true)
    expect(db.rollback).not.toHaveBeenCalled()
    expect(f.assertCurrent).not.toHaveBeenCalled()
    expect(f.execute).not.toHaveBeenCalled()
  })
})

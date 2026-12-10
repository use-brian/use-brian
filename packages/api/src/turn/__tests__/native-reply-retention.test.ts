import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ContextScopeAccumulator } from '@use-brian/agent-runtime/security/context-scope.js'
import { createExecutionContext, executionToolContext } from '@use-brian/agent-runtime/security/execution-context.js'
import type { ScopeSource } from '@use-brian/agent-runtime/security/derived-scope.js'
import type { Session } from '../../db/sessions.js'
import { createTurnDeliveryAdmission } from '../../context-scope/admission.js'
import { admitAttendedAudienceEvidence } from '../../context-scope/attended-audience.js'
import { admittedNativeReplyRetentionBinding as binding } from '../native-reply-retention.js'
import { TurnStoppedError, TurnLeaseLostError } from '../lease.js'

vi.mock('../../context-scope/attended-audience.js', () => ({
  createAttendedDeliveryAudienceAuthorizer: vi.fn(), admitAttendedAudienceEvidence: vi.fn(),
}))
vi.mock('../../application-platform/execution-context.js', () => ({ getApplicationExecutionBinding: () => undefined }))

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
  vi.mocked(admitAttendedAudienceEvidence).mockImplementation(async (_execution, evidence) => evidence)
})

describe('opaque native reply retention', () => {
  async function admitted() {
    const f = fixture()
    await f.admission.authorizeDelivery(f.context)
    const cap = f.admission.retainAdmittedReply(f.context, 'turn-token')!
    const authority = { execution: f.execution, accumulator: f.accumulator }
    const check = (stopped = false) => binding(cap, authority, f.accumulator.evidence.sources!, 'turn-token', stopped)
    return { ...f, cap, authority, check }
  }
  it('continues after revocation without any live authority or audience provider', async () => {
    const f = await admitted()
    vi.mocked(admitAttendedAudienceEvidence).mockRejectedValue(new Error('revoked'))
    f.assertCurrent.mockRejectedValue(new Error('revoked'))
    f.execute.mockRejectedValue(new Error('revoked'))
    const calls = vi.mocked(admitAttendedAudienceEvidence).mock.calls.length
    expect(Object.isFrozen(f.cap)).toBe(true)
    expect(f.check()).toMatchObject({ sessionId: 'session', actorUserId: 'actor', turnToken: 'turn-token' })
    expect(f.check()).toMatchObject({ destination: { channelId: 'channel' } })
    expect(f.assertCurrent).not.toHaveBeenCalled()
    expect(f.execute).not.toHaveBeenCalled()
    expect(admitAttendedAudienceEvidence).toHaveBeenCalledTimes(calls)
  })
  it('refuses copied, serialized and fabricated capabilities', async () => {
    const f = await admitted()
    for (const cap of [{ ...f.cap }, JSON.parse(JSON.stringify(f.cap)), Object.freeze({})]) {
      expect(() => binding(cap, f.authority, f.accumulator.evidence.sources!, 'token', false)).toThrow('scope_source_changed')
    }
  })
  it.each(['execution', 'accumulator', 'destination', 'ceiling', 'source', 'token'] as const)('refuses replacement of %s', async change => {
    const f = await admitted()
    let sources = f.accumulator.evidence.sources!, token = 'turn-token'
    if (change === 'execution') f.authority.execution = fixture().execution
    if (change === 'accumulator') f.authority.accumulator = new ContextScopeAccumulator(f.accumulator.evidence)
    if (change === 'destination') f.authority.execution = fixture('other').execution
    if (change === 'ceiling') f.execution.security.ceiling.visibilityAssistantIds!.push('other')
    if (change === 'source') sources = [source('replacement')]
    if (change === 'token') token = 'different-turn-token'
    expect(() => binding(f.cap, f.authority, sources, token, false)).toThrow()
  })
  it('accepts independently admitted appends only with the complete current main-loop source set', async () => {
    const f = await admitted(), initial = f.accumulator.evidence.sources!
    f.accumulator.note({ sources: [source('tool')] })
    await f.admission.authorizeDelivery(f.context)
    expect(() => binding(f.cap, f.authority, initial, 'turn-token', false)).toThrow()
    expect(() => binding(f.cap, f.authority, [source('tool')], 'turn-token', false)).toThrow()
    expect(() => binding(f.cap, f.authority, [...f.accumulator.evidence.sources!, source('extra')], 'turn-token', false)).toThrow()
    expect(f.check()).toMatchObject({ sessionId: 'session' })
  })
  it('permits Stop retention of delivered text, not resumed delivery', async () => {
    const f = await admitted()
    f.abort.abort(new TurnStoppedError())
    expect(f.check(true)).toMatchObject({ sessionId: 'session' })
    expect(() => f.check(false)).toThrow()
    await expect(f.admission.authorizeBufferedDelivery(f.context)).rejects.toThrow()
  })
  it.each([new Error('abort'), new TurnLeaseLostError()])('never treats generic abort or lease loss as Stop (%s)', async reason => {
    const f = await admitted()
    f.abort.abort(reason)
    expect(() => f.check(true)).toThrow()
  })
  it('preserves explicit disposal even on the Stop path', async () => {
    const f = await admitted()
    f.admission.dispose()
    f.abort.abort(new TurnStoppedError())
    expect(() => f.check(true)).toThrow()
  })
  it('keeps a genuine in-flight refusal sticky even when it settles after Stop', async () => {
    const f = await admitted()
    let reject!: (error: Error) => void
    const pending = new Promise<never>((_resolve, fail) => { reject = fail })
    vi.mocked(admitAttendedAudienceEvidence).mockReturnValueOnce(pending)
    const refused = expect(f.admission.authorizeDelivery(f.context)).rejects.toThrow('concurrent refusal')
    f.abort.abort(new TurnStoppedError())
    reject(new Error('concurrent refusal'))
    await refused
    expect(() => f.check(true)).toThrow('concurrent refusal')
  })
  it('can retain previously delivered text after a Stop-induced delivery refusal', async () => {
    const f = await admitted()
    f.abort.abort(new TurnStoppedError())
    await expect(f.admission.authorizeBufferedDelivery(f.context)).rejects.toBe(f.abort.signal.reason)
    expect(f.check(true)).toMatchObject({ sessionId: 'session' })
  })
  it('preserves sticky delivery refusal after the provider recovers', async () => {
    const f = await admitted()
    vi.mocked(admitAttendedAudienceEvidence).mockRejectedValueOnce(new Error('local refusal'))
    await expect(f.admission.authorizeDelivery(f.context)).rejects.toThrow('local refusal')
    expect(() => f.check()).toThrow('local refusal')
    f.abort.abort(new TurnStoppedError())
    expect(() => f.check(true)).toThrow('local refusal')
  })
})

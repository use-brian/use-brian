import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  createChatSearchCheckpoint,
  runSessionResume,
  type SessionResumeDeps,
  type SessionResumeReplay,
  type ResumeReplayParams,
} from '../chat.js'
import type { SessionResumeStore, SessionResumePoint } from '../../db/session-resume-store.js'
import type { PendingApprovalsStore, PendingApproval } from '../../db/pending-approvals-store.js'
import type { AccessCeiling } from '@use-brian/agent-runtime/security/access-ceiling.js'

// ─────────────────────────────────────────────────────────────────────
// `runSessionResume` orchestrator (WU-6.4 — Path B durable chat resume).
// This file pins the lifecycle contract the poll worker depends on:
//   * idempotent on missing resume_point
//   * skip when approval still pending
//   * fail on session_id mismatch
//   * delete resume_point only when replay returns 'completed'
// The actual tool replay (mocked via `replay`) is wired in apps/api.
// ─────────────────────────────────────────────────────────────────────

const STARTING_ACCESS: AccessCeiling = {
  workspaceId: 'ws-1',
  userId: 'user-1',
  clearance: 'internal',
  compartments: ['product'],
  mutationCompartments: ['product'],
  projectIds: ['project-1'],
  visibilityAssistantIds: ['assistant-1'],
}

const SAMPLE_POINT: SessionResumePoint = {
  sessionId: 'sess-1',
  approvalId: 'app-1',
  suspendedToolName: 'gmailSendMessage',
  suspendedToolInput: { to: 'user@example.com' },
  loopStepIndex: 2,
  selectedCustomModel: 'custom:profile-1',
  selectedTier: 'max',
  workerRunIds: ['11111111-1111-4111-8111-111111111111'],
  startingAccessCeiling: STARTING_ACCESS,
  createdAt: new Date('2026-05-14T00:00:00Z'),
}

function makeApproval(overrides: Partial<PendingApproval> = {}): PendingApproval {
  return {
    id: 'app-1',
    workspaceId: 'ws-1',
    workflowRunId: 'run-1',
    workflowStepRunId: 'step-1',
    toolName: 'gmailSendMessage',
    arguments: { to: 'user@example.com' },
    approverUserId: 'user-1',
    deliveryChannelType: 'web',
    deliveryChannelId: null,
    status: 'approved',
    expiresAt: null,
    respondedAt: new Date('2026-05-14T00:01:00Z'),
    respondedBy: 'user-1',
    rejectReason: null,
    createdAt: new Date('2026-05-14T00:00:00Z'),
    kind: 'tool_invocation',
    blockingSessionId: 'sess-1',
    approvalPayload: {},
    originatingAssistantId: null,
    answerText: null,
    ...overrides,
  } as PendingApproval
}

function makeStubResumeStore(point: SessionResumePoint | null) {
  return {
    create: vi.fn(),
    reserveWebSearchQueries: vi.fn(),
    getBySessionId: vi.fn(),
    getByApprovalId: vi.fn().mockResolvedValue(point),
    deleteBySessionId: vi.fn().mockResolvedValue(true),
    deleteByApprovalId: vi.fn().mockResolvedValue(true),
  } satisfies SessionResumeStore as unknown as SessionResumeStore & {
    deleteBySessionId: ReturnType<typeof vi.fn>
    getByApprovalId: ReturnType<typeof vi.fn>
  }
}

function makeStubApprovalsStore(approval: PendingApproval | null) {
  return {
    create: vi.fn(),
    createToolInvocation: vi.fn(),
    createStagedSkillUpdate: vi.fn(),
    createStagedSkillCreation: vi.fn(),
    findPendingStagedSkillUpdate: vi.fn(),
    findPendingStagedSkillCreation: vi.fn(),
    createWorkflowRefinement: vi.fn(),
    findPendingWorkflowRefinement: vi.fn(),
    createStagedWrite: vi.fn(),
    createQuestion: vi.fn(),
    createBrowserSkillSend: vi.fn(),
    createBrowserSkillAudit: vi.fn(),
    createEmailSenderCard: vi.fn(),
    expireById: vi.fn(),
    recordExternalQuestionAnswer: vi.fn(),
    recordAnswer: vi.fn(),
    listSkillApprovals: vi.fn(),
    listPendingForWorkspace: vi.fn(),
    findBlockingQuestion: vi.fn(),
    countPendingForUser: vi.fn(),
    getById: vi.fn(),
    getByIdSystem: vi.fn().mockResolvedValue(approval),
    reviseWorkflowEmailBody: vi.fn(),
    respond: vi.fn(),
    expireDue: vi.fn(),
    expireDueQuestions: vi.fn(),
    // Wave 3 admin-side surface — not exercised by this test.
    listForAdmin: vi.fn(),
    rankWorkspacesForAdmin: vi.fn(),
    getByIdForAdmin: vi.fn(),
    forceExpireForAdmin: vi.fn(),
  } satisfies PendingApprovalsStore as unknown as PendingApprovalsStore
}

function makeDeps(opts: {
  point: SessionResumePoint | null
  approval: PendingApproval | null
  replay?: SessionResumeReplay
}): SessionResumeDeps {
  return {
    sessionResumeStore: makeStubResumeStore(opts.point),
    pendingApprovalsStore: makeStubApprovalsStore(opts.approval),
    replay: opts.replay ?? vi.fn(async () => 'completed' as const),
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('[COMP:brain/session-resume-worker] runSessionResume', () => {
  it("returns 'skipped' when the resume_point row is missing (idempotent re-fire)", async () => {
    const replay = vi.fn<SessionResumeReplay>(async () => 'completed')
    const deps = makeDeps({ point: null, approval: makeApproval(), replay })
    const outcome = await runSessionResume(deps, { sessionId: 'sess-1', approvalId: 'app-1' })
    expect(outcome).toEqual({ status: 'skipped', reason: 'resume_point_missing' })
    expect(replay).not.toHaveBeenCalled()
  })

  it("returns 'failed' when the resume_point's session_id disagrees with the trigger payload", async () => {
    const replay = vi.fn<SessionResumeReplay>(async () => 'completed')
    const deps = makeDeps({
      point: { ...SAMPLE_POINT, sessionId: 'other-session' },
      approval: makeApproval(),
      replay,
    })
    const outcome = await runSessionResume(deps, { sessionId: 'sess-1', approvalId: 'app-1' })
    expect(outcome.status).toBe('failed')
    expect(replay).not.toHaveBeenCalled()
  })

  it("returns 'failed' when the approval row is missing (defensive against broken FK CASCADE)", async () => {
    const replay = vi.fn<SessionResumeReplay>(async () => 'completed')
    const deps = makeDeps({ point: SAMPLE_POINT, approval: null, replay })
    const outcome = await runSessionResume(deps, { sessionId: 'sess-1', approvalId: 'app-1' })
    expect(outcome).toEqual({ status: 'failed', reason: 'approval_missing' })
    expect(replay).not.toHaveBeenCalled()
  })

  it('never replays an external approval even with a durable native checkpoint', async () => {
    const replay = vi.fn<SessionResumeReplay>(async () => 'completed')
    const deps = makeDeps({ point: SAMPLE_POINT, approval: makeApproval({ kind: 'external_action', approverUserId: null }), replay })
    expect(await runSessionResume(deps, { sessionId: 'sess-1', approvalId: 'app-1' })).toEqual({
      status: 'skipped', reason: 'external_approval_not_resumable',
    })
    expect(replay).not.toHaveBeenCalled()
  })

  it("returns 'skipped' when approval is still pending (poll worker fired too early)", async () => {
    const replay = vi.fn<SessionResumeReplay>(async () => 'completed')
    const deps = makeDeps({
      point: SAMPLE_POINT,
      approval: makeApproval({ status: 'pending' }),
      replay,
    })
    const outcome = await runSessionResume(deps, { sessionId: 'sess-1', approvalId: 'app-1' })
    expect(outcome).toEqual({ status: 'skipped', reason: 'approval_still_pending' })
    expect(replay).not.toHaveBeenCalled()
    expect((deps.sessionResumeStore.deleteBySessionId as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled()
  })

  it('approved: calls replay with the suspended state and deletes the resume_point on success', async () => {
    const capturedParams: ResumeReplayParams[] = []
    const replay: SessionResumeReplay = async (p) => {
      capturedParams.push(p)
      return 'completed'
    }
    const deps = makeDeps({ point: SAMPLE_POINT, approval: makeApproval({ status: 'approved' }), replay })

    const outcome = await runSessionResume(deps, { sessionId: 'sess-1', approvalId: 'app-1' })
    expect(outcome).toEqual({ status: 'completed' })
    expect(capturedParams).toHaveLength(1)
    expect(capturedParams[0]).toEqual({
      approvalActorUserId: 'user-1',
      sessionId: 'sess-1',
      approvalId: 'app-1',
      suspendedToolName: 'gmailSendMessage',
      suspendedToolInput: { to: 'user@example.com' },
      loopStepIndex: 2,
      selectedCustomModel: 'custom:profile-1',
      selectedTier: 'max',
      workerRunIds: ['11111111-1111-4111-8111-111111111111'],
      startingAccessCeiling: STARTING_ACCESS,
      approvalStatus: 'approved',
      rejectReason: null,
      answerText: null,
      approvalKind: 'tool_invocation',
    })
    expect((deps.sessionResumeStore.deleteBySessionId as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith('sess-1')
  })

  it('rejected: hands the reject_reason through and still deletes the resume_point', async () => {
    const replay = vi.fn<SessionResumeReplay>(async () => 'completed')
    const deps = makeDeps({
      point: SAMPLE_POINT,
      approval: makeApproval({ status: 'rejected', rejectReason: 'too risky' }),
      replay,
    })
    const outcome = await runSessionResume(deps, { sessionId: 'sess-1', approvalId: 'app-1' })
    expect(outcome).toEqual({ status: 'completed' })
    const params = replay.mock.calls[0][0]
    expect(params.approvalStatus).toBe('rejected')
    expect(params.rejectReason).toBe('too risky')
    expect((deps.sessionResumeStore.deleteBySessionId as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith('sess-1')
  })

  it('expired: surfaces the expired status to the replay', async () => {
    const replay = vi.fn<SessionResumeReplay>(async () => 'completed')
    const deps = makeDeps({
      point: SAMPLE_POINT,
      approval: makeApproval({ status: 'expired' }),
      replay,
    })
    const outcome = await runSessionResume(deps, { sessionId: 'sess-1', approvalId: 'app-1' })
    expect(outcome).toEqual({ status: 'completed' })
    expect(replay.mock.calls[0][0].approvalStatus).toBe('expired')
  })

  it("when replay returns 'deferred', leaves the resume_point in place for a retry", async () => {
    const replay = vi.fn<SessionResumeReplay>(async () => 'deferred')
    const deps = makeDeps({ point: SAMPLE_POINT, approval: makeApproval({ status: 'approved' }), replay })
    const outcome = await runSessionResume(deps, { sessionId: 'sess-1', approvalId: 'app-1' })
    expect(outcome).toEqual({ status: 'skipped', reason: 'replay_deferred' })
    expect((deps.sessionResumeStore.deleteBySessionId as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled()
  })

  it('when replay throws, the resume_point is NOT deleted and the error propagates', async () => {
    const replay = vi.fn<SessionResumeReplay>(async () => {
      throw new Error('replay exploded')
    })
    const deps = makeDeps({ point: SAMPLE_POINT, approval: makeApproval({ status: 'approved' }), replay })
    await expect(
      runSessionResume(deps, { sessionId: 'sess-1', approvalId: 'app-1' }),
    ).rejects.toThrow('replay exploded')
    expect((deps.sessionResumeStore.deleteBySessionId as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled()
  })

  it("returns 'skipped' for unsupported approval statuses (e.g. superseded)", async () => {
    const replay = vi.fn<SessionResumeReplay>(async () => 'completed')
    const deps = makeDeps({
      point: SAMPLE_POINT,
      approval: makeApproval({ status: 'superseded' }),
      replay,
    })
    const outcome = await runSessionResume(deps, { sessionId: 'sess-1', approvalId: 'app-1' })
    expect(outcome.status).toBe('skipped')
    expect((outcome as { reason: string }).reason).toContain('superseded')
    expect(replay).not.toHaveBeenCalled()
  })
})

describe('[COMP:api/session-resume-store] live checkpoint ownership', () => {
  it.each([true, false])('charges only a checkpoint created by this turn (previous approval owned: %s)', async ownsFirst => {
    const live = createChatSearchCheckpoint(() => false)
    const store = makeStubResumeStore(SAMPLE_POINT)
    const writes = vi.spyOn(store, 'create').mockResolvedValue(SAMPLE_POINT)
    const reserve = vi.spyOn(store, 'reserveWebSearchQueries').mockResolvedValue(true)
    const checkpoint = { ...SAMPLE_POINT, workerRunIds: [], startingAccessCeiling: STARTING_ACCESS }
    if (ownsFirst) await live.write(store, checkpoint)
    // The table keeps exactly one row per session until the turn completes.
    await live.write(store, { ...checkpoint, approvalId: 'app-2' })
    const send = vi.fn(async () => ({ data: 'source' }))
    await live.budget.dispatch({ query: 'fictional topic' }, {
      assistantId: 'a', userId: 'u', sessionId: SAMPLE_POINT.sessionId, appId: 'Use Brian',
      channelType: 'web', channelId: 'c', abortSignal: new AbortController().signal,
    }, send)
    expect(writes).toHaveBeenLastCalledWith(expect.objectContaining({ approvalId: 'app-2', webSearchAllowance: 4 }))
    expect(send).toHaveBeenCalledTimes(ownsFirst ? 1 : 0)
    if (ownsFirst) expect(reserve).toHaveBeenCalledWith(SAMPLE_POINT.sessionId, SAMPLE_POINT.approvalId, 1)
    else expect(reserve).not.toHaveBeenCalled()
  })
})

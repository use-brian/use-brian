import { retainInitialReadEvidence } from '../../turn/initial-read-authority.js'
import { describe, it, expect, vi, beforeEach } from 'vitest'

// Mock the DB module before importing the route module under test so that
// runProactiveCompaction's DB helpers are spy-able. `toStampedMessages`
// stays real because it's a pure function that we want to exercise end-to-
// end (its 1:1 mapping is part of the refactored flow's back-map contract).
// `vi.hoisted` lets the mock fns share a reference with the test body
// despite vi.mock's hoisting behavior.
const { mockSetCompactSummaryAndBoundary, mockFindSessionById, mockReadCompactSummary, mockSourceAuthority } = vi.hoisted(() => ({
  mockSetCompactSummaryAndBoundary: vi.fn(),
  mockFindSessionById: vi.fn(),
  mockReadCompactSummary: vi.fn(async () => null),
  mockSourceAuthority: vi.fn(async () => {}),
}))

vi.mock('../../db/sessions.js', async () => {
  const actual = await vi.importActual<typeof import('../../db/sessions.js')>('../../db/sessions.js')
  return {
    ...actual,
    setCompactSummaryAndBoundary: mockSetCompactSummaryAndBoundary,
    findSessionById: mockFindSessionById,
    readCompactSummary: mockReadCompactSummary,
  }
})
vi.mock('../../context-scope/admission.js', () => ({ admitModelInput: mockSourceAuthority }))

// `recordOverheadUsage` touches the (here-unmocked) UsageStore only when
// a usageStore is passed, so tests omit it and the helper no-ops.

import {
  findRecentSplit, houseKeepEpisodic, runProactiveCompaction,
  recentTailBudgetTokens, RECENT_TAIL_BUDGET_RATIO,
} from '../proactive-compaction.js'
import { createCompactionCircuitBreaker, compactionThreshold, estimateTokens } from '@use-brian/agent-runtime/compaction/compact.js'
import { ContextScopeAccumulator } from '@use-brian/agent-runtime/security/context-scope.js'
import { createExecutionContext } from '@use-brian/agent-runtime/security/execution-context.js'
import { bindScopeSources, boundScopeSources } from '@use-brian/agent-runtime/security/source-evidence.js'
import type { AnalyticsLogger } from '@use-brian/core/analytics/logger.js'
import type { EpisodicMemoryRecord, EpisodicStore } from '@use-brian/core/memory/episodic-types.js'
import type { MemoryStore } from '@use-brian/core/memory/types.js'
import type { UsageStore } from '@use-brian/agent-runtime/billing/cost-tracker.js'
import type { Message, LLMProvider, StreamChunk } from '@use-brian/agent-runtime/providers/types.js'
import type { ScopeSource } from '@use-brian/agent-runtime/security/derived-scope.js'
import type { Session, SessionMessage } from '../../db/sessions.js'

const userText = (text: string): Message => ({
  role: 'user',
  content: [{ type: 'text', text }],
})
const assistant = (text: string): Message => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
})

const toolRound = (id: string, resultText: string): Message[] => ([
  { role: 'assistant', content: [{ type: 'tool_use', id, name: 'webSearch', input: { q: 'x' } }] },
  { role: 'user', content: [{ type: 'tool_result', toolUseId: id, name: 'webSearch', content: resultText }] },
])
/** A budget large enough that every fixture below fits in the tail. */
const UNBOUNDED = 1_000_000

describe('[COMP:api/proactive-compaction] findRecentSplit — current user turn is never compacted', () => {
  it('keeps the current user turn in recent and the head non-empty on short unconditional histories (cron regression)', () => {
    // Reproduces the prod shape behind the 2026-04-17 01:00 UTC empty-delivery
    // bug: 6 prior messages + 1 new user turn, unconditional compaction. The
    // old logic walked back to idx=0 (messages[0] is also a user) which left
    // `compactable` empty and the caller then dropped the whole tail.
    const messages: Message[] = [
      userText('每日行程同 Email 重點總結。'),         // 0 — prior run
      assistant('…'),                                  // 1
      userText('每日行程同 Email 重點總結。'),         // 2 — manual retry
      userText('每日行程同 Email 重點總結。'),         // 3 — manual retry (previous turn pair floor)
      assistant('…'),                                  // 4
      assistant('…'),                                  // 5 — real answer
      userText('每日行程同 Email 重點總結。'),         // 6 — current turn
    ]

    const split = findRecentSplit(messages, { tailBudgetTokens: UNBOUNDED })

    // The whole history fits the budget, so the walk-back reaches 0; the
    // snap lands on the previous-turn-pair floor (3), not the current turn.
    expect(split).toBe(3)
    expect(messages.slice(split)).toContain(messages[6])
    expect(messages.slice(0, split)).toHaveLength(3)
  })

  it('snaps to the current turn when the floor is itself the head (two user turns only)', () => {
    const messages: Message[] = [userText('first'), assistant('a'), userText('current')]
    expect(findRecentSplit(messages, { tailBudgetTokens: UNBOUNDED })).toBe(2)
  })

  it('returns 0 for a single-user-message session (degenerate; caller handles empty compactable)', () => {
    const messages: Message[] = [userText('hi')]
    expect(findRecentSplit(messages, { tailBudgetTokens: UNBOUNDED })).toBe(0)
  })

  it('returns 0 when the only user messages are tool_result turns (no plain user text)', () => {
    const messages: Message[] = [
      { role: 'user', content: [{ type: 'tool_result', toolUseId: 't1', name: 'x', content: 'y' }] },
      assistant('a'),
    ]
    expect(findRecentSplit(messages, { tailBudgetTokens: UNBOUNDED })).toBe(0)
  })

  it('returns 0 for an empty messages array', () => {
    expect(findRecentSplit([], { tailBudgetTokens: UNBOUNDED })).toBe(0)
  })
})

describe('[COMP:api/proactive-compaction] findRecentSplit — token-budgeted tail', () => {
  const messages: Message[] = [
    userText('old question, long enough to weigh a few tokens'),   // 0
    assistant('old answer, long enough to weigh a few tokens'),    // 1
    userText('q1 long enough to weigh a few tokens'),              // 2
    assistant('a1 long enough to weigh a few tokens'),             // 3
    userText('q2 long enough to weigh a few tokens'),              // 4
    assistant('a2 long enough to weigh a few tokens'),             // 5
    assistant('a2b long enough to weigh a few tokens'),            // 6
    userText('q3 long enough to weigh a few tokens'),              // 7 — previous turn pair floor
    assistant('a3 long enough to weigh a few tokens'),             // 8
    userText('current turn'),                                      // 9
  ]

  it('anchors at the earliest plain user turn whose tail fits the budget', () => {
    const budget = estimateTokens(messages.slice(4))
    expect(findRecentSplit(messages, { tailBudgetTokens: budget })).toBe(4)
  })

  it('moves the anchor forward one user turn when the budget is one token short', () => {
    const budget = estimateTokens(messages.slice(4)) - 1
    expect(findRecentSplit(messages, { tailBudgetTokens: budget })).toBe(7)
  })

  it('never anchors on an assistant turn or a tool_result even when the budget lands there', () => {
    // slice(5) fits but index 5 is an assistant turn; the anchor must be the
    // next plain user turn inside the budget (7), not 5 or 6.
    const budget = estimateTokens(messages.slice(5))
    expect(findRecentSplit(messages, { tailBudgetTokens: budget })).toBe(7)
  })

  it('floors the tail at the previous turn pair even when it blows the budget (oversized tool result)', () => {
    const withBigTool: Message[] = [
      userText('q1'),                                   // 0
      assistant('a1'),                                  // 1
      userText('q2 — what was the source?'),            // 2 — floor
      ...toolRound('t1', 'x'.repeat(40_000)),           // 3, 4 — ~10k tokens
      assistant('a2'),                                  // 5
      userText('current'),                              // 6
    ]
    // Budget far below the tool result: the budget anchor alone would be 6.
    const split = findRecentSplit(withBigTool, { tailBudgetTokens: 50 })
    expect(split).toBe(2)
    expect(estimateTokens(withBigTool.slice(split))).toBeGreaterThan(50)
  })

  it('keeps the whole small history verbatim only up to the floor when everything fits (unconditional cron)', () => {
    // A history that fits the budget entirely must still leave a non-empty
    // head to summarize; the snap lands on the floor, not on the current turn.
    expect(findRecentSplit(messages, { tailBudgetTokens: UNBOUNDED })).toBe(7)
  })

  it('does not count the prepended system summary as a tail anchor', () => {
    const withSummary: Message[] = [{ role: 'system', content: '[Conversation compacted]' }, ...messages]
    const budget = estimateTokens(messages.slice(4))
    expect(findRecentSplit(withSummary, { tailBudgetTokens: budget })).toBe(5) // index 4 shifted by the summary row
  })
})

describe('[COMP:api/proactive-compaction] recentTailBudgetTokens — derived from the compaction trigger', () => {
  it('is RECENT_TAIL_BUDGET_RATIO of the effective threshold, channel multiplier included', () => {
    expect(RECENT_TAIL_BUDGET_RATIO).toBe(0.15)
    expect(recentTailBudgetTokens('pro', 'web')).toBe(Math.round(compactionThreshold('pro', 'web') * 0.15))
    expect(recentTailBudgetTokens('pro', 'web')).toBe(9_000)
    expect(recentTailBudgetTokens('standard', 'web')).toBe(6_300)
    expect(recentTailBudgetTokens('pro', 'messaging')).toBe(4_500)
    expect(recentTailBudgetTokens('standard', 'messaging')).toBe(3_150)
  })
})

// ── Episodic housekeeping ───────────────────────────────────────

function record(partial: Partial<EpisodicMemoryRecord>): EpisodicMemoryRecord {
  return {
    id: partial.id ?? 'e1',
    userId: 'u1',
    assistantId: 'a1',
    sessionId: 's1',
    topicLabel: partial.topicLabel ?? 'topic',
    summary: partial.summary ?? 'summary',
    messageSpan: { fromSequence: 1, toSequence: 2, turnCount: 1 },
    entityRefs: null,
    createdAt: new Date(),
    lastAccessedAt: new Date(),
    accessCount: partial.accessCount ?? 0,
    survivalCount: partial.survivalCount ?? 0,
  }
}

function makeEpisodicStore(rows: EpisodicMemoryRecord[]): EpisodicStore {
  return {
    create: vi.fn(),
    fetchByTopic: vi.fn(),
    fetchBySession: vi.fn(),
    listTopicsBySession: vi.fn(),
    listBySession: vi.fn(async () => rows),
    deleteById: vi.fn(),
    incrementSurvivalCount: vi.fn(),
  }
}

function makeMemoryStore(): MemoryStore {
  return {
    create: vi.fn(async (params) => ({
      id: 'm1',
      type: params.type,
      scope: params.scope ?? 'shared',
      summary: params.summary,
      detail: params.detail ?? null,
      tags: params.tags ?? [],
      confidence: params.confidence ?? 0.5,
    })),
  } as unknown as MemoryStore
}

describe('[COMP:api/proactive-compaction] episodic housekeeping authority', () => {
  // Evict/keep/promote, complete derivation, rollback and concurrency positives
  // now execute against real guarded SQL in attended-consumers integration.
  it('refuses housekeeping without canonical authority before reading counters or writing', async () => {
    const store = makeEpisodicStore([record({ id: 'fictional-episode', accessCount: 4, survivalCount: 2 })])
    const memoryStore = makeMemoryStore()
    await expect(houseKeepEpisodic({ episodicStore: store, memoryStore,
      sessionId: 's1', assistantId: 'a1', userId: 'u1',
    })).rejects.toMatchObject({ reason: 'authority_changed' })
    expect(store.listBySession).not.toHaveBeenCalled()
    expect(store.deleteById).not.toHaveBeenCalled()
    expect(store.incrementSurvivalCount).not.toHaveBeenCalled()
    expect(memoryStore.create).not.toHaveBeenCalled()
  })
})

// ── runProactiveCompaction — persistence invariants (Fix 1a) ─────────
//
// These tests protect the partition invariant introduced by the
// compaction-persistence restructure: `sessions.compact_boundary_sequence`
// = seq of the first RECENT (non-compactable) row; summary goes in
// `sessions.compact_summary`; no synthetic system rows are written to
// `session_messages`. Regression gate against the Hinson bug — a race
// where a mid-turn compaction stranded tool_use/tool_result/asst_text
// rows above the cursor, producing a Gemini 400 "function call turn".

function makeSessionMessage(partial: Partial<SessionMessage> & { sequenceNum: number; role: SessionMessage['role']; content: SessionMessage['content'] }): SessionMessage {
  return {
    id: partial.id ?? `m_${partial.sequenceNum}`,
    sessionId: partial.sessionId ?? 's1',
    sequenceNum: partial.sequenceNum,
    role: partial.role,
    content: partial.content,
    createdAt: partial.createdAt ?? new Date('2026-04-19T04:30:00Z'),
    replyToText: partial.replyToText ?? null,
    topicLabel: partial.topicLabel ?? null,
    topicConfidence: partial.topicConfidence ?? null,
    channelMessageId: partial.channelMessageId ?? null,
    senderUserId: partial.senderUserId ?? null,
    senderAssistantId: null,
    attachments: partial.attachments ?? [],
  }
}

function makeSession(partial: Partial<Session> = {}): Session {
  return {
    anchorKind: 'none',
    anchorRef: null,
    clearanceSource: 'assistant',
    id: partial.id ?? 's1',
    assistantId: partial.assistantId ?? 'a1',
    userId: partial.userId ?? 'u1',
    channelType: partial.channelType ?? 'telegram',
    channelId: partial.channelId ?? 'c1',
    appId: partial.appId ?? 'Use Brian',
    appOrigin: partial.appOrigin ?? null,
    status: partial.status ?? 'idle',
    compactSummary: partial.compactSummary ?? null,
    compactionCount: partial.compactionCount ?? 0,
    compactBoundarySequence: partial.compactBoundarySequence ?? null,
    title: partial.title ?? null,
    downgradeNoticeSent: partial.downgradeNoticeSent ?? false,
    downgradeNoticePinMessageId: partial.downgradeNoticePinMessageId ?? null,
    mode: partial.mode ?? null,
    visibility: partial.visibility ?? 'owner',
    effectiveClearance: partial.effectiveClearance ?? null,
    contextGroupId: partial.contextGroupId ?? null,
    contextProjectId: partial.contextProjectId ?? null,
    contextCompartments: partial.contextCompartments ?? [],
    contextLockedAt: partial.contextLockedAt ?? null,
    createdAt: partial.createdAt ?? new Date(),
    lastActiveAt: partial.lastActiveAt ?? new Date(),
  }
}

/**
 * Mock LLM provider that yields a fixed summary text as a single
 * text_delta. Suffices for compactConversation (which uses collectStream)
 * and for extractMemoriesBeforeCompaction (which tolerates empty/invalid
 * JSON by falling back to regex-only facts).
 */
function mockProviderWithSummary(summaryText: string): LLMProvider {
  return {
    createSession() {
      return {} as never
    },
    async *stream(): AsyncGenerator<StreamChunk> {
      yield { type: 'text_delta', text: summaryText } as StreamChunk
    },
  } as unknown as LLMProvider
}

function baseParams(overrides: Partial<Parameters<typeof runProactiveCompaction>[0]> = {}) {
  return {
    sessionMessages: overrides.sessionMessages ?? [],
    timezone: overrides.timezone ?? 'UTC',
    session: overrides.session ?? makeSession(),
    tier: overrides.tier ?? 'standard',
    channelClass: overrides.channelClass ?? 'messaging',
    profile: overrides.profile ?? 'linear',
    provider: overrides.provider ?? mockProviderWithSummary('compacted summary body'),
    systemPrompt: overrides.systemPrompt ?? 'You are a test assistant.',
    assistantId: overrides.assistantId ?? 'a1',
    userId: overrides.userId ?? 'u1',
    ownerId: overrides.ownerId ?? 'u1',
    channelType: overrides.channelType ?? 'telegram',
    memoryStore: overrides.memoryStore ?? ({
      getIndex: vi.fn(async () => []),
      create: vi.fn(),
    } as unknown as MemoryStore),
    unconditional: overrides.unconditional,
    analytics: overrides.analytics,
    circuitBreaker: overrides.circuitBreaker,
    authority: overrides.authority,
    persistSessionSummary: overrides.persistSessionSummary ?? false,
  } as Parameters<typeof runProactiveCompaction>[0]
}

describe('[COMP:api/proactive-compaction] canonical native assembly boundaries', () => {
  beforeEach(() => {
    mockReadCompactSummary.mockReset().mockResolvedValue(null)
    mockSourceAuthority.mockReset().mockResolvedValue(undefined)
    mockSetCompactSummaryAndBoundary.mockReset()
  })
  const source: ScopeSource = { workspaceId: 'fictional-workspace', resourceKind: 'session_message', resourceId: 'fictional-message',
    version: '1', userId: null, assistantId: null, sensitivity: 'internal', compartments: [], projectIds: [] }
  function native(authenticationKind: 'native_session' | 'credential_attribution' = 'native_session') {
    const authority = { assertCurrent: vi.fn(async () => {}), execute: async <T>(run: () => Promise<T>) => run() }
    const execution = createExecutionContext({
      identity: { kind: 'attended', principal: { kind: 'workspace_member', userId: 'u1', authenticationKind } },
      ownership: { kind: 'workspace', workspaceId: source.workspaceId },
      access: { workspaceId: source.workspaceId, userId: 'u1', assistantId: 'a1', assistantKind: 'primary',
        clearance: 'internal', compartments: [], mutationCompartments: [], projectIds: [], visibilityAssistantIds: [] },
      writeDefaults: { compartments: [], projectIds: [] }, authority,
      lifecycle: { sessionId: 's1', channelType: 'web', channelId: 'c1', abortSignal: new AbortController().signal },
    })
    const modelContext = { execution, accumulator: new ContextScopeAccumulator() }
    const stream = vi.fn<LLMProvider['stream']>(async function* () { yield { type: 'text_delta', text: 'Fictional compact summary' } })
    const params = { ...baseParams({ sessionMessages: [bindScopeSources(makeSessionMessage({ sequenceNum: 1, role: 'user',
      content: [{ type: 'text', text: 'Fictional current request' }] }), [source])], provider: { ...mockProviderWithSummary(''), stream } }),
      modelContext, authority, persistLongTermContext: false }
    return { params, modelContext, authority, stream }
  }
  it('forwards canonical membership with prior-summary offset and leaves prior context unassigned', async () => {
    const c = native()
    const key = `topic:v2:${'a'.repeat(64)}`
    mockReadCompactSummary.mockResolvedValueOnce(bindScopeSources({ id: 'old-summary', summary: 'Earlier context', boundarySequence: 10 }, [source]) as never)
    mockSetCompactSummaryAndBoundary.mockImplementationOnce(async (_id, summary, boundarySequence) => ({ id: 'new-summary', summary, boundarySequence }))
    c.stream.mockImplementation(async function* () {
      yield { type: 'text_delta', text: '## TOPIC: t0\nTrip planning.\n## TOPIC: unassigned\nEarlier context retained.' }
    })
    const result = await runProactiveCompaction({ ...c.params, persistSessionSummary: true, unconditional: true, profile: 'multi-topic',
      sessionMessages: [
        makeSessionMessage({ sequenceNum: 10, role: 'user', content: 'Trip', topicLabel: key }),
        makeSessionMessage({ sequenceNum: 20, role: 'assistant', content: 'Answer' }),
        makeSessionMessage({ sequenceNum: 30, role: 'user', content: 'Previous tail' }),
        makeSessionMessage({ sequenceNum: 40, role: 'user', content: 'Current' }),
      ],
    })
    expect(result.compacted).toBe(true)
    const request = c.stream.mock.calls.at(-1)![0]
    expect(request.messages[0].content).toBe('Earlier context')
    const prompt = String(request.messages.at(-1)?.content)
    expect(prompt).toContain('"token":"t0","messageIndexes":[1,2]')
    expect(prompt).toContain('"token":"unassigned","messageIndexes":[0]')
    expect(result.messages[0].content).toContain('Earlier context retained.')
    expect(result.messages[0].content).toContain('Trip planning.')
    expect(result.messages[0].content).not.toContain(key)
  })
  it('keeps the lease and source tags without repeating the full proof for pure assembly', async () => {
    const c = native(), result = await runProactiveCompaction(c.params)
    expect(result.compacted).toBe(false)
    expect(c.authority.assertCurrent).toHaveBeenCalledOnce()
    expect(mockSourceAuthority).not.toHaveBeenCalled()
    expect(c.stream).not.toHaveBeenCalled()
    expect(boundScopeSources(result.messages[0])).toEqual([source])
    expect(c.modelContext.accumulator.evidence.sources).toEqual([source])
    expect(mockSetCompactSummaryAndBoundary).not.toHaveBeenCalled()
  })
  it('uses complete record rows without falling back to the saved summary', async () => {
    const c = native()
    const readCompleteRecord = vi.fn(async () => c.params.sessionMessages)
    const result = await runProactiveCompaction({ ...c.params, persistSessionSummary: true, readCompleteRecord })
    expect(readCompleteRecord).toHaveBeenCalledWith(c.modelContext)
    expect(mockReadCompactSummary).not.toHaveBeenCalled()
    expect(result.messages).toHaveLength(1)
    expect(boundScopeSources(result.messages[0])).toEqual([source])
    expect(c.modelContext.accumulator.evidence.sources).toEqual([source])
  })
  it('retains the independently admitted summary read and its evidence on the pure path', async () => {
    const c = native(), summarySource = { ...source, resourceKind: 'session_context_revision', resourceId: 'fictional-summary' }
    const summary = bindScopeSources({ id: 'fictional-summary', summary: 'Fictional prior context', boundarySequence: 1 }, [summarySource])
    mockReadCompactSummary.mockImplementationOnce(async () => {
      c.modelContext.accumulator.note({ sources: [summarySource] })
      return summary as never
    })
    const result = await runProactiveCompaction({ ...c.params, persistSessionSummary: true })
    expect(mockReadCompactSummary).toHaveBeenCalledWith('s1', c.modelContext)
    expect(boundScopeSources(result.messages[0])).toEqual([summarySource])
    expect(c.modelContext.accumulator.evidence.sources).toEqual(expect.arrayContaining([source, summarySource]))
    expect(mockSourceAuthority).not.toHaveBeenCalled()
  })
  it('refuses bound rows without a model binding before any awaited lease or provider', async () => {
    const c = native()
    await expect(runProactiveCompaction({ ...c.params, modelContext: undefined })).rejects.toMatchObject({ reason: 'authority_changed' })
    expect(c.authority.assertCurrent).not.toHaveBeenCalled()
    expect(c.stream).not.toHaveBeenCalled()
  })
  it.each(['binding', 'execution', 'accumulator', 'authority', 'method'] as const)('refuses %s replacement during the initial lease', async change => {
    const c = native()
    c.authority.assertCurrent.mockImplementationOnce(async () => {
      if (change === 'binding') c.params.modelContext = { ...c.modelContext }
      if (change === 'execution') c.modelContext.execution = native().modelContext.execution
      if (change === 'accumulator') c.modelContext.accumulator = new ContextScopeAccumulator()
      if (change === 'authority') c.params.authority = native().authority
      if (change === 'method') c.authority.assertCurrent = vi.fn(async () => {})
    })
    await expect(runProactiveCompaction(c.params)).rejects.toMatchObject({ reason: 'authority_changed' })
    expect(c.stream).not.toHaveBeenCalled()
    expect(mockSourceAuthority).not.toHaveBeenCalled()
  })
  it.each(['custom', 'unknown'] as const)('keeps the conservative full proof for %s authority', async kind => {
    const c = native(kind === 'unknown' ? 'credential_attribution' : 'native_session')
    if (kind === 'custom') c.params.authority = { ...c.authority }
    expect((await runProactiveCompaction(c.params)).compacted).toBe(false)
    expect(mockSourceAuthority).toHaveBeenCalledOnce()
  })
  it('refuses binding replacement during the independently admitted summary read', async () => {
    const c = native()
    c.params.persistSessionSummary = true
    mockReadCompactSummary.mockImplementationOnce(async () => {
      c.params.modelContext = { ...c.modelContext }
      return null
    })
    await expect(runProactiveCompaction(c.params)).rejects.toMatchObject({ reason: 'authority_changed' })
    expect(c.stream).not.toHaveBeenCalled()
    expect(mockSourceAuthority).not.toHaveBeenCalled()
  })
  it('rechecks an independently retained room projection before dispatching a compaction model', async () => {
    const c = native()
    const check = vi.fn(async () => { throw new Error('Fictional projection withdrawn') })
    retainInitialReadEvidence(c.modelContext.execution, 'channel:projected-room-text', check)
    await expect(runProactiveCompaction({ ...c.params, unconditional: true })).rejects.toMatchObject({ reason: 'authority_changed' })
    expect(check).toHaveBeenCalled()
    expect(c.stream).not.toHaveBeenCalled()
    expect(mockSetCompactSummaryAndBoundary).not.toHaveBeenCalled()
  })
  it('retains full admission before actual compaction and refuses before dispatch', async () => {
    const c = native()
    mockSourceAuthority.mockRejectedValueOnce(Object.assign(new Error('Fictional source withdrawn'), { reason: 'authority_changed' }))
    await expect(runProactiveCompaction({ ...c.params, unconditional: true })).rejects.toMatchObject({ reason: 'authority_changed' })
    expect(mockSourceAuthority).toHaveBeenCalledOnce()
    expect(c.stream).not.toHaveBeenCalled()
    expect(mockSetCompactSummaryAndBoundary).not.toHaveBeenCalled()
  })

  it.each(['extraction', 'summary'] as const)('awaits reported %s spend after closing authority refuses all writes', async stage => {
    const c = native()
    const refusal = Object.assign(new Error('Synthetic closing authority refusal'), { reason: 'authority_changed', retrySafe: false })
    let releaseBilling!: () => void
    const billing = new Promise<void>(resolve => { releaseBilling = resolve })
    const recordUsage = vi.fn(async () => { await billing })
    const params = { ...c.params, unconditional: true, persistLongTermContext: stage === 'extraction',
      ownerId: 'original-payer', modelTier: 'standard', providerKeySource: 'user' as 'user' | 'platform',
      usageStore: { recordUsage } as unknown as UsageStore,
      sessionMessages: [
        bindScopeSources(makeSessionMessage({ sequenceNum: 1, role: 'user', content: [{ type: 'text', text: 'Earlier fictional request' }] }), [source]),
        bindScopeSources(makeSessionMessage({ sequenceNum: 2, role: 'assistant', content: [{ type: 'text', text: 'Earlier fictional answer' }] }), [source]),
        bindScopeSources(makeSessionMessage({ sequenceNum: 3, role: 'user', content: [{ type: 'text', text: 'Current fictional request' }] }), [source]),
      ],
    }
    c.stream.mockImplementation(async function* () {
      yield { type: 'message_start', model: 'gemini-flash' }
      yield { type: 'text_delta', text: stage === 'extraction' ? '[]' : 'Fictional summary' }
      yield { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 11, outputTokens: 3 } }
    })
    c.authority.execute = async <T>(run: () => Promise<T>): Promise<T> => {
      const result = await run()
      if (result && typeof result === 'object' && (stage === 'extraction' ? 'facts' in result : 'boundaryMessage' in result)) {
        params.ownerId = 'successor-payer'; params.providerKeySource = 'platform'
        throw refusal
      }
      return result
    }
    let settled = false
    const outcome = runProactiveCompaction(params).then(value => { settled = true; return value }, error => { settled = true; return error })
    await vi.waitFor(() => expect(recordUsage).toHaveBeenCalledOnce())
    expect(settled).toBe(false)
    expect(recordUsage).toHaveBeenCalledWith(expect.objectContaining({ userId: 'original-payer', actorUserId: 'u1', assistantId: 'a1', sessionId: 's1',
      model: 'gemini-flash', inputTokens: 11, outputTokens: 3, providerKeySource: 'user', actualCostUsd: 0,
      source: stage === 'extraction' ? 'overhead:extraction' : 'overhead:compaction',
    }))
    expect(mockSetCompactSummaryAndBoundary).not.toHaveBeenCalled()
    expect(params.memoryStore.create).not.toHaveBeenCalled()
    releaseBilling()
    expect(await outcome).toBe(refusal)
    expect(recordUsage).toHaveBeenCalledOnce()
    expect(mockSetCompactSummaryAndBoundary).not.toHaveBeenCalled()
  })

})

describe('[COMP:api/proactive-compaction] runProactiveCompaction — persistence invariants', () => {
  beforeEach(() => {
    mockSetCompactSummaryAndBoundary.mockReset()
    mockFindSessionById.mockReset()
  })

  it('withholds an uncertified session scalar on the in-memory fast path', async () => {
    const sessionMessages = [
      makeSessionMessage({ sequenceNum: 10, role: 'user', content: [{ type: 'text', text: 'hi' }] }),
    ]
    const result = await runProactiveCompaction(baseParams({
      sessionMessages,
      session: makeSession({ compactSummary: 'previously summarized context', compactBoundarySequence: 5 }),
      unconditional: false,
    }))

    expect(result.compacted).toBe(false)
    expect(result.messages).toHaveLength(1)
    expect(result.messages[0].role).toBe('user')
    expect(JSON.stringify(result.messages)).not.toContain('previously summarized context')
    // DB write must not fire on the fast path.
    expect(mockSetCompactSummaryAndBoundary).not.toHaveBeenCalled()
  })

  it('does not turn a legacy scalar into context when admitted history is empty', async () => {
    const result = await runProactiveCompaction(baseParams({
      sessionMessages: [],
      session: makeSession({ compactSummary: 'old summary', compactBoundarySequence: 5 }),
      unconditional: false,
    }))

    expect(result.compacted).toBe(false)
    expect(result.messages).toEqual([])
    expect(mockSetCompactSummaryAndBoundary).not.toHaveBeenCalled()
  })

  it('keeps filtered audience compaction ephemeral and ignores durable hidden state', async () => {
    const sessionStateStore = {
      purgeResolvedOlderThan: vi.fn(async () => 0),
    }
    const result = await runProactiveCompaction({
      ...baseParams({
        sessionMessages: [
          makeSessionMessage({ sequenceNum: 10, role: 'user', content: [{ type: 'text', text: 'visible old question' }] }),
          makeSessionMessage({ sequenceNum: 11, role: 'assistant', content: [{ type: 'text', text: 'visible old answer' }] }),
          makeSessionMessage({ sequenceNum: 12, role: 'user', content: [{ type: 'text', text: 'visible current question' }] }),
        ],
        session: makeSession({
          compactSummary: 'hidden workspace summary',
          compactBoundarySequence: 9,
        }),
        unconditional: true,
      }),
      persistLongTermContext: false,
      persistSessionSummary: false,
      sessionStateStore: sessionStateStore as never,
    })

    expect(result.compacted).toBe(true)
    expect(JSON.stringify(result.messages)).not.toContain('hidden workspace summary')
    expect(mockSetCompactSummaryAndBoundary).not.toHaveBeenCalled()
    expect(sessionStateStore.purgeResolvedOlderThan).not.toHaveBeenCalled()
  })

  it('preserves the current user anchor in ephemeral unconditional compaction', async () => {
    // Build a session where findRecentSplit will anchor the last user msg
    // as recent and everything before it as compactable. Sequence spans
    // 100..105, last user text at 105.
    const sessionMessages: SessionMessage[] = [
      makeSessionMessage({ sequenceNum: 100, role: 'user', content: [{ type: 'text', text: 'old question' }] }),
      makeSessionMessage({ sequenceNum: 101, role: 'assistant', content: [{ type: 'text', text: 'old answer' }] }),
      makeSessionMessage({ sequenceNum: 102, role: 'user', content: [{ type: 'text', text: 'follow-up' }] }),
      makeSessionMessage({ sequenceNum: 103, role: 'assistant', content: [{ type: 'text', text: 'follow-up reply' }] }),
      makeSessionMessage({ sequenceNum: 104, role: 'user', content: [{ type: 'text', text: 'another' }] }),
      makeSessionMessage({ sequenceNum: 105, role: 'assistant', content: [{ type: 'text', text: 'another reply' }] }),
      makeSessionMessage({ sequenceNum: 106, role: 'user', content: [{ type: 'text', text: 'current turn' }] }),
    ]

    const result = await runProactiveCompaction(baseParams({
      sessionMessages,
      session: makeSession({ compactBoundarySequence: null }),
      unconditional: true,
    }))

    expect(result.compacted).toBe(true)
    expect(mockSetCompactSummaryAndBoundary).not.toHaveBeenCalled()
    expect(result.messages[0].role).toBe('system')
    expect(JSON.stringify(result.messages.at(-1))).toContain('current turn')
    // Actual first-recent cursor publication is asserted through the real
    // canonical writer, not a mocked rowCount/boolean return.

  })

  it.each(['external guest', 'shared room'])('compacts an %s session without reading personal memory or writing long-term context', async (audience) => {
    mockSetCompactSummaryAndBoundary.mockImplementation(async (_id, summary, boundarySequence) => ({
      id: 'fictional-compact-summary', summary, boundarySequence,
    }))
    const sessionMessages: SessionMessage[] = [
      makeSessionMessage({ sequenceNum: 100, role: 'user', content: [{ type: 'text', text: 'old question' }] }),
      makeSessionMessage({ sequenceNum: 101, role: 'assistant', content: [{ type: 'text', text: 'old answer' }] }),
      makeSessionMessage({ sequenceNum: 102, role: 'user', content: [{ type: 'text', text: 'current turn' }] }),
    ]
    const memoryStore = {
      getIndexSystem: vi.fn(async () => []),
      create: vi.fn(),
    } as unknown as MemoryStore
    const episodicStore = makeEpisodicStore([])
    const chatEpisodeIngestor = vi.fn(async () => undefined)

    const result = await runProactiveCompaction({
      ...baseParams({
        sessionMessages,
        session: makeSession({ compactBoundarySequence: null }),
        unconditional: true,
        memoryStore,
      }),
      episodicStore,
      workspaceId: 'ws_1',
      chatEpisodeIngestor,
      profile: 'multi-topic',
      provider: mockProviderWithSummary('## TOPIC: calibration [ACTIVE]\nThe original instrument was a prism.\nMESSAGE_SPAN: from=100 to=101 turns=1'),
      persistLongTermContext: false,
      persistSessionSummary: audience !== 'shared room',
    })

    expect(result.compacted).toBe(true)
    expect(result.messages[0]).toMatchObject({ role: 'system', content: expect.stringContaining('The original instrument was a prism.') })
    expect(result.episodes).toEqual([])
    expect(memoryStore.getIndexSystem).not.toHaveBeenCalled()
    expect(memoryStore.create).not.toHaveBeenCalled()
    expect(episodicStore.listBySession).not.toHaveBeenCalled()
    expect(episodicStore.create).not.toHaveBeenCalled()
    expect(chatEpisodeIngestor).not.toHaveBeenCalled()
    expect(mockSetCompactSummaryAndBoundary).toHaveBeenCalledTimes(audience === 'shared room' ? 0 : 1)
  })

  it('propagates authority loss instead of trimming or running later derived writes', async () => {
    const chatEpisodeIngestor = vi.fn(async () => undefined)
    const authorityError = Object.assign(new Error('authority changed'), {
      reason: 'authority_changed',
      retrySafe: false,
      operationMayHaveExecuted: true,
    })
    const authority = {
      assertCurrent: vi.fn(async () => undefined),
      execute: vi.fn(async <T>(operation: () => Promise<T>) => {
        await operation()
        throw authorityError
      }),
    }
    const sessionMessages: SessionMessage[] = [
      makeSessionMessage({ sequenceNum: 100, role: 'user', content: [{ type: 'text', text: 'old question' }] }),
      makeSessionMessage({ sequenceNum: 101, role: 'assistant', content: [{ type: 'text', text: 'old answer' }] }),
      makeSessionMessage({ sequenceNum: 102, role: 'user', content: [{ type: 'text', text: 'current turn' }] }),
    ]

    await expect(runProactiveCompaction(baseParams({
      sessionMessages,
      unconditional: true,
      persistLongTermContext: false,
      workspaceId: 'ws_1',
      chatEpisodeIngestor,
      authority,
      memoryStore: {
        getIndexSystem: vi.fn(async () => []),
        create: vi.fn(),
      } as unknown as MemoryStore,
    }))).rejects.toBe(authorityError)
    expect(mockSetCompactSummaryAndBoundary).not.toHaveBeenCalled()
    expect(chatEpisodeIngestor).not.toHaveBeenCalled()
  })

  it('refuses an unadmitted CAS winner instead of adopting its raw scalar', async () => {
    const sessionMessages: SessionMessage[] = [
      makeSessionMessage({ sequenceNum: 200, role: 'user', content: [{ type: 'text', text: 'a' }] }),
      makeSessionMessage({ sequenceNum: 201, role: 'assistant', content: [{ type: 'text', text: 'b' }] }),
      makeSessionMessage({ sequenceNum: 202, role: 'user', content: [{ type: 'text', text: 'c' }] }),
    ]
    // Guard fails (someone else compacted between our read and write).
    mockSetCompactSummaryAndBoundary.mockResolvedValueOnce(false)
    mockFindSessionById.mockResolvedValueOnce(makeSession({
      compactSummary: 'winner summary written by the concurrent turn',
      compactBoundarySequence: 201,
    }))
    const episodicStore = makeEpisodicStore([])

    await expect(runProactiveCompaction(baseParams({
      sessionMessages,
      session: makeSession({ compactBoundarySequence: null }),
      unconditional: true,
      episodicStore,
      persistSessionSummary: true,
    }))).rejects.toMatchObject({ reason: 'authority_changed' })
    expect(episodicStore.create).not.toHaveBeenCalled()
    expect(mockFindSessionById).not.toHaveBeenCalled()

  })

  it('does not feed an uncertified DTO summary into an ephemeral model', async () => {
    const sessionMessages: SessionMessage[] = [
      makeSessionMessage({ sequenceNum: 300, role: 'user', content: [{ type: 'text', text: 'distinctive-content-abc' }] }),
      makeSessionMessage({ sequenceNum: 301, role: 'assistant', content: [{ type: 'text', text: 'reply-xyz' }] }),
      makeSessionMessage({ sequenceNum: 302, role: 'user', content: [{ type: 'text', text: 'current' }] }),
    ]
    const streamedMessages: Message[][] = []
    const provider: LLMProvider = {
      createSession() { return {} as never },
      async *stream(req: { messages: Message[] }): AsyncGenerator<StreamChunk> {
        streamedMessages.push(req.messages)
        yield { type: 'text_delta', text: 'fresh summary' } as StreamChunk
      },
    } as unknown as LLMProvider

    await runProactiveCompaction(baseParams({
      sessionMessages,
      session: makeSession({
        compactSummary: 'PREVIOUS-SUMMARY-MARKER',
        compactBoundarySequence: 290,
      }),
      unconditional: true,
      provider,
    }))

    // At least one stream call happened (extraction + summarization). None
    // of them should have been given the PREVIOUS-SUMMARY-MARKER content —
    // only the admitted certified summary may contribute to a later round.
    const anyHadPreviousSummary = streamedMessages.some((msgs) =>
      msgs.some((m) =>
        typeof m.content === 'string'
          ? m.content.includes('PREVIOUS-SUMMARY-MARKER')
          : m.content.some((b) => b.type === 'text' && b.text.includes('PREVIOUS-SUMMARY-MARKER')),
      ),
    )
    expect(anyHadPreviousSummary).toBe(false)
  })

  it('caps the in-memory summary including its marker at 8000 chars', async () => {
    const sessionMessages: SessionMessage[] = [
      makeSessionMessage({ sequenceNum: 400, role: 'user', content: [{ type: 'text', text: 'old' }] }),
      makeSessionMessage({ sequenceNum: 401, role: 'assistant', content: [{ type: 'text', text: 'reply' }] }),
      makeSessionMessage({ sequenceNum: 402, role: 'user', content: [{ type: 'text', text: 'current' }] }),
    ]

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const result = await runProactiveCompaction(baseParams({
        sessionMessages,
        unconditional: true,
        provider: mockProviderWithSummary('x'.repeat(12_000)),
      }))

      const summary = result.messages[0].content
      expect(typeof summary).toBe('string')
      expect(summary.length).toBeLessThanOrEqual(8_000)
      expect(summary).toMatch(/\[summary truncated at cap\]$/)
      expect(mockSetCompactSummaryAndBoundary).not.toHaveBeenCalled()
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('summary cap fired'))
    } finally {
      warnSpy.mockRestore()
    }
  })
})

// ── runProactiveCompaction — self-heal resilience (parts 3 + 4) ──────
//
// The over-limit wedge fix: compaction must never pass through full
// over-limit history, the breaker must degrade-not-deadlock, and over-limit
// heals must be observable. See docs/architecture/context-engine/compaction.md
// → "Compaction resilience" and provider-abstraction.md → "Context-budget".

function throwingProvider(err: Error): LLMProvider {
  return {
    createSession() { return {} as never },
    async *stream(): AsyncGenerator<StreamChunk> {
      throw err
      // eslint-disable-next-line no-unreachable
      yield { type: 'text_delta', text: '' } as StreamChunk
    },
  } as unknown as LLMProvider
}

/** A captured-events analytics logger. */
function makeAnalytics(): { logger: AnalyticsLogger; events: Array<{ eventName: string; metadata: Record<string, unknown> }> } {
  const events: Array<{ eventName: string; metadata: Record<string, unknown> }> = []
  return {
    logger: { logEvent: (e: { eventName: string; metadata: Record<string, unknown> }) => events.push(e) } as unknown as AnalyticsLogger,
    events,
  }
}

/** A normal-sized, compactable 7-message session (current user turn at the tail). */
function compactableMessages(): SessionMessage[] {
  return [
    makeSessionMessage({ sequenceNum: 100, role: 'user', content: [{ type: 'text', text: 'old question' }] }),
    makeSessionMessage({ sequenceNum: 101, role: 'assistant', content: [{ type: 'text', text: 'old answer' }] }),
    makeSessionMessage({ sequenceNum: 102, role: 'user', content: [{ type: 'text', text: 'follow-up' }] }),
    makeSessionMessage({ sequenceNum: 103, role: 'assistant', content: [{ type: 'text', text: 'reply' }] }),
    makeSessionMessage({ sequenceNum: 104, role: 'user', content: [{ type: 'text', text: 'another' }] }),
    makeSessionMessage({ sequenceNum: 105, role: 'assistant', content: [{ type: 'text', text: 'another reply' }] }),
    makeSessionMessage({ sequenceNum: 106, role: 'user', content: [{ type: 'text', text: 'current turn' }] }),
  ]
}

describe('[COMP:api/proactive-compaction] runProactiveCompaction — self-heal resilience', () => {
  beforeEach(() => {
    mockSetCompactSummaryAndBoundary.mockReset()
    mockFindSessionById.mockReset()
  })

  it('on compaction failure, returns a fit-to-budget history — NOT the full over-limit input', async () => {
    // A single ~1.1M-token tool_result blows past Gemini's 1M window. Before
    // the fix the catch returned the FULL history → the next turn 400'd. Now
    // it must return a clamped, under-limit history.
    const huge = 'x'.repeat(4_400_000) // ≈1.1M tokens
    const sessionMessages: SessionMessage[] = [
      makeSessionMessage({ sequenceNum: 100, role: 'user', content: [{ type: 'tool_result', toolUseId: 'a', name: 'listScheduledJobs', content: huge }] }),
      makeSessionMessage({ sequenceNum: 101, role: 'assistant', content: [{ type: 'text', text: 'ok' }] }),
      makeSessionMessage({ sequenceNum: 102, role: 'user', content: [{ type: 'text', text: 'Done' }] }),
    ]
    const result = await runProactiveCompaction(baseParams({
      sessionMessages,
      unconditional: true,
      provider: throwingProvider(new Error('Gemini API error 503: upstream unavailable')),
      circuitBreaker: createCompactionCircuitBreaker(),
    }))

    expect(result.compacted).toBe(false)
    // The decisive assertion: the returned history fits the model window.
    expect(estimateTokens(result.messages)).toBeLessThan(1_048_576)
  })

  it('does NOT open the breaker on overflow failures (the wrapper owns those)', async () => {
    const breaker = createCompactionCircuitBreaker()
    const overflow = throwingProvider(new Error('Gemini API error 400: input token count exceeds the maximum number of tokens allowed 1048576'))
    for (let i = 0; i < 5; i++) {
      await runProactiveCompaction(baseParams({
        sessionMessages: compactableMessages(),
        unconditional: true,
        provider: overflow,
        circuitBreaker: breaker,
      }))
    }
    expect(breaker.isOpen).toBe(false)
  })

  it('opens on systemic (non-overflow) failures and an open breaker skips the summariser', async () => {
    const breaker = createCompactionCircuitBreaker()
    const down = throwingProvider(new Error('Gemini API error 503: service unavailable'))
    for (let i = 0; i < 3; i++) {
      await runProactiveCompaction(baseParams({
        sessionMessages: compactableMessages(),
        unconditional: true,
        provider: down,
        circuitBreaker: breaker,
      }))
    }
    expect(breaker.isOpen).toBe(true)

    // With the breaker open, compaction (and pre-compaction extraction) must be
    // skipped entirely — degrade straight to the deterministic trim.
    let streamCalls = 0
    const spy: LLMProvider = {
      createSession() { return {} as never },
      async *stream(): AsyncGenerator<StreamChunk> {
        streamCalls++
        yield { type: 'text_delta', text: 'summary' } as StreamChunk
      },
    } as unknown as LLMProvider
    const result = await runProactiveCompaction(baseParams({
      sessionMessages: compactableMessages(),
      unconditional: true,
      provider: spy,
      circuitBreaker: breaker,
    }))
    expect(streamCalls).toBe(0)
    expect(result.compacted).toBe(false)
  })

  it('half-opens after the cooldown and closes on a successful probe (no deadlock)', async () => {
    let clock = 1_000_000
    const breaker = createCompactionCircuitBreaker(() => clock)
    const down = throwingProvider(new Error('Gemini API error 503'))
    for (let i = 0; i < 3; i++) {
      await runProactiveCompaction(baseParams({
        sessionMessages: compactableMessages(),
        unconditional: true,
        provider: down,
        circuitBreaker: breaker,
      }))
    }
    expect(breaker.isOpen).toBe(true)

    clock += 61_000 // past the 60s cooldown → half-open
    expect(breaker.isOpen).toBe(false)

    const result = await runProactiveCompaction(baseParams({
      sessionMessages: compactableMessages(),
      unconditional: true,
      provider: mockProviderWithSummary('recovered summary'),
      circuitBreaker: breaker,
    }))
    expect(result.compacted).toBe(true)
    expect(breaker.isOpen).toBe(false) // probe succeeded → fully closed
  })

  it('emits session_autohealed when an over-limit session is compacted back under the window', async () => {
    const huge = 'x'.repeat(4_400_000) // ≈1.1M tokens — over the 1M window
    const sessionMessages: SessionMessage[] = [
      makeSessionMessage({ sequenceNum: 100, role: 'user', content: [{ type: 'tool_result', toolUseId: 'a', name: 'listScheduledJobs', content: huge }] }),
      makeSessionMessage({ sequenceNum: 101, role: 'assistant', content: [{ type: 'text', text: 'ok' }] }),
      makeSessionMessage({ sequenceNum: 102, role: 'user', content: [{ type: 'text', text: 'Done' }] }),
    ]
    const { logger, events } = makeAnalytics()
    await runProactiveCompaction(baseParams({
      sessionMessages,
      unconditional: true,
      provider: mockProviderWithSummary('compacted summary body'),
      analytics: logger,
    }))

    const healed = events.find((e) => e.eventName === 'session_autohealed')
    expect(healed).toBeDefined()
    expect(healed!.metadata.compacted).toBe(true)
    expect(healed!.metadata.healed_via).toBe('compaction')
    expect(healed!.metadata.pre_tokens as number).toBeGreaterThan(1_048_576)
  })

  it('does NOT emit session_autohealed for a normal-sized session', async () => {
    const { logger, events } = makeAnalytics()
    await runProactiveCompaction(baseParams({
      sessionMessages: compactableMessages(),
      unconditional: true,
      provider: mockProviderWithSummary('summary'),
      analytics: logger,
    }))
    expect(events.find((e) => e.eventName === 'session_autohealed')).toBeUndefined()
  })
})


describe('stable-topic proactive compaction membership', () => {
  it.each([null, '(uncategorized)', '   '])('uses exact keys and host spans; invalid user key %s breaks inheritance', async invalidKey => {
    const key = `topic:v2:${'b'.repeat(64)}`
    const rows = [
      makeSessionMessage({ sequenceNum: 10, role: 'user', content: 'Trip', topicLabel: key }),
      makeSessionMessage({ sequenceNum: 11, role: 'assistant', content: [{ type: 'tool_use', id: 'call', name: 'search', input: {} }] }),
      makeSessionMessage({ sequenceNum: 12, role: 'user', content: [{ type: 'tool_result', toolUseId: 'call', name: 'search', content: 'Result' }] }),
      makeSessionMessage({ sequenceNum: 20, role: 'user', content: 'Legacy topic', topicLabel: 'EXACT Legacy!' }),
      makeSessionMessage({ sequenceNum: 21, role: 'assistant', content: 'Legacy answer' }),
      makeSessionMessage({ sequenceNum: 40, role: 'user', content: 'Trip again', topicLabel: key }),
      makeSessionMessage({ sequenceNum: 41, role: 'assistant', content: 'Trip answer' }),
      makeSessionMessage({ sequenceNum: 50, role: 'user', content: 'Unclassified', topicLabel: invalidKey }),
      makeSessionMessage({ sequenceNum: 51, role: 'assistant', content: 'Unknown answer', topicLabel: key }),
      makeSessionMessage({ sequenceNum: 60, role: 'user', content: 'Previous tail' }),
      makeSessionMessage({ sequenceNum: 70, role: 'user', content: 'Current' }),
    ]
    const requests: Message[][] = []
    const provider = { ...mockProviderWithSummary(''), async *stream(request: { messages: Message[] }) {
      requests.push(request.messages)
      yield { type: 'text_delta' as const, text: '## TOPIC: t0 [ACTIVE]\nTrip facts.\n## TOPIC: t1\nLegacy facts.\n## TOPIC: unassigned\nUnknown facts.' }
    } }
    const result = await runProactiveCompaction(baseParams({ sessionMessages: rows, profile: 'multi-topic', unconditional: true, provider }))
    const prompt = String(requests.at(-1)?.at(-1)?.content)
    expect(prompt).toContain('"token":"t0","messageIndexes":[0,1,2,5,6]')
    expect(prompt).toContain('"token":"t1","messageIndexes":[3,4]')
    expect(prompt).toContain('"token":"unassigned","messageIndexes":[7,8]')
    expect(result.episodes.map(e => [e.topicLabel, e.messageSpan])).toEqual([
      [key, { fromSequence: 10, toSequence: 41, turnCount: 2 }],
      ['EXACT Legacy!', { fromSequence: 20, toSequence: 21, turnCount: 1 }],
    ])
    expect(result.messages[0].content).toContain('Unknown facts.')
  })

  it.each(['unknown', 'unassigned', 'topic:v2:invalid'])('preserves the exact admitted legacy key %s despite token-like spelling', async legacyKey => {
    const key = `topic:v2:${'e'.repeat(64)}`
    const result = await runProactiveCompaction(baseParams({ profile: 'multi-topic', unconditional: true,
      provider: mockProviderWithSummary('## TOPIC: t0\nAcorn facts.\n## TOPIC: t1\nBirch facts.'), sessionMessages: [
        makeSessionMessage({ sequenceNum: 1, role: 'user', content: 'Acorn planning', topicLabel: key }),
        makeSessionMessage({ sequenceNum: 2, role: 'assistant', content: 'Acorn reply' }),
        makeSessionMessage({ sequenceNum: 3, role: 'user', content: 'Birch planning', topicLabel: legacyKey }),
        makeSessionMessage({ sequenceNum: 4, role: 'assistant', content: 'Birch reply' }),
        makeSessionMessage({ sequenceNum: 5, role: 'user', content: 'Previous tail' }),
        makeSessionMessage({ sequenceNum: 6, role: 'user', content: 'Current' }),
      ],
    }))
    expect(result.episodes.map(episode => episode.topicLabel)).toEqual([key, legacyKey])
    expect(result.messages[0].content).toContain('Acorn facts.')
    expect(result.messages[0].content).toContain('Birch facts.')
  })

  it.each(['multi-topic', 'linear'] as const)('keeps legacy behavior without compacted opaque keys (%s)', async profile => {
    const stream = vi.fn<LLMProvider['stream']>(async function* () { yield { type: 'text_delta', text: '## TOPIC: legacy name\nFacts' } })
    const result = await runProactiveCompaction(baseParams({ profile, unconditional: true,
      provider: { ...mockProviderWithSummary(''), stream }, sessionMessages: [
        makeSessionMessage({ sequenceNum: 1, role: 'user', content: 'Legacy', topicLabel: 'Legacy CASE' }),
        makeSessionMessage({ sequenceNum: 2, role: 'assistant', content: 'Answer' }),
        makeSessionMessage({ sequenceNum: 3, role: 'user', content: 'Previous tail' }),
        makeSessionMessage({ sequenceNum: 4, role: 'user', content: 'Current', topicLabel: `topic:v2:${'c'.repeat(64)}` }),
      ],
    }))
    expect(result.compacted).toBe(true)
    expect(String(stream.mock.calls.at(-1)![0].messages.at(-1)?.content)).not.toContain('HOST_GROUPS_JSON')
    if (profile === 'multi-topic') expect(result.episodes[0].topicLabel).toBe('legacy name')
  })
})

/**
 * [COMP:api/room-mechanics] — multiplayer room turn semantics (pure seams).
 *
 * The room model (docs/plans/multiplayer-chat.md P1): posting is free, the
 * assistant speaks only when addressed, an addressed message runs exactly one
 * coalesced sender-attributed turn, and a mention landing mid-turn arms
 * exactly one follow-up. Each rule lives behind an exported pure function so
 * the invariant is testable without a database or provider:
 *
 *   - `detectRoomAddress` (T3) — server-side turn-vs-post decision.
 *   - `roomTurnAdmission` (T5) — queue-depth-one.
 *   - `mayResolveRoomConfirmation` (T11/D8) — addresser-or-admin write gate.
 *   - room admission (D2, unified-sessions D11) — no workspace session is busy-rejected.
 *   - `coalesceConsecutiveUserMessages` (T4) — many posts, one labeled user
 *     turn, strict (user, assistant) alternation restored.
 *
 * Spec: docs/architecture/features/chat-app.md → "The room model".
 */

import { readFileSync } from 'node:fs'
import { policyFor } from '../../session-kind.js'
import { describe, it, expect, vi } from 'vitest'
import {
  buildRoomResponseCoordinationBlock,
  crossAssistantSendPolicy,
  detectRoomAddress,
  mayAssistantAnswerInRoom,
  mayResolveRoomConfirmation,
  publishRoomTurnActivity,
  roomTurnAdmission,
  turnStopOutcome,
} from '../chat.js'
import {
  COALESCE_MAX_MERGED_ROWS,
  coalesceConsecutiveUserMessages,
  toStampedMessages,
  type SessionMessage,
} from '../../db/sessions.js'

describe('[COMP:api/room-mechanics] shared live activity (T13)', () => {
  it('attributes research and worker activity to the room turn sender', () => {
    const publishSessionEvent = vi.fn()

    publishRoomTurnActivity({
      mirror: true,
      sessionId: 'room-1',
      senderUserId: 'user-1',
      event: 'status',
      data: { phase: 'research_starting' },
      publishSessionEvent,
    })
    publishRoomTurnActivity({
      mirror: true,
      sessionId: 'room-1',
      senderUserId: 'user-1',
      event: 'worker_start',
      data: { workerId: 'worker-2', description: 'Check valuation multiples' },
      publishSessionEvent,
    })

    expect(publishSessionEvent).toHaveBeenNthCalledWith(1, {
      kind: 'turn_activity',
      sessionId: 'room-1',
      payload: {
        turnId: null,
        event: 'status',
        senderUserId: 'user-1',
        phase: 'research_starting',
      },
    })
    expect(publishSessionEvent).toHaveBeenNthCalledWith(2, {
      kind: 'turn_activity',
      sessionId: 'room-1',
      payload: {
        turnId: null,
        event: 'worker_start',
        senderUserId: 'user-1',
        workerId: 'worker-2',
        description: 'Check valuation multiples',
      },
    })
  })

  it('caps mirrored inputs without truncating the sender direct stream', () => {
    const publishSessionEvent = vi.fn()

    publishRoomTurnActivity({
      mirror: true,
      sessionId: 'room-1',
      senderUserId: 'user-1',
      event: 'tool_input',
      data: { id: 'tool-1', name: 'webSearch', input: { query: 'x'.repeat(5_000) } },
      publishSessionEvent,
    })

    expect(publishSessionEvent).toHaveBeenCalledWith({
      kind: 'turn_activity',
      sessionId: 'room-1',
      payload: {
        turnId: null,
        event: 'tool_input',
        senderUserId: 'user-1',
        id: 'tool-1',
        name: 'webSearch',
        input: {},
      },
    })
  })

  it('does not put activity on the shared bus while the mirror is off (a personal chat whose direct stream is alive)', () => {
    const publishSessionEvent = vi.fn()

    publishRoomTurnActivity({
      mirror: false,
      sessionId: 'private-1',
      senderUserId: 'user-1',
      event: 'status',
      data: { phase: 'research_starting' },
      publishSessionEvent,
    })

    expect(publishSessionEvent).not.toHaveBeenCalled()
  })
})

describe('[COMP:api/room-mechanics] detectRoomAddress (T3)', () => {
  const name = 'Brian'

  it('matches a typed @mention, case-insensitively', () => {
    expect(detectRoomAddress({ message: 'hey @Brian what do you think?', assistantName: name })).toBe(true)
    expect(detectRoomAddress({ message: 'hey @brian?', assistantName: name })).toBe(true)
    expect(detectRoomAddress({ message: '@BRIAN summarize this', assistantName: name })).toBe(true)
  })

  it('matches a multi-word assistant name as inserted by autocomplete', () => {
    expect(
      detectRoomAddress({
        message: 'ok @Acme Primary Assistant take it from here',
        assistantName: 'Acme Primary Assistant',
      }),
    ).toBe(true)
  })

  it('does NOT address on a bare name without @ (talking ABOUT is not talking TO)', () => {
    expect(detectRoomAddress({ message: 'brian should handle this later', assistantName: name })).toBe(false)
  })

  it('honors the Ask affordance and reply-to-assistant triggers', () => {
    expect(detectRoomAddress({ message: 'what is our runway?', assistantName: name, ask: true })).toBe(true)
    expect(
      detectRoomAddress({ message: 'can you expand on that?', assistantName: name, replyToAssistant: true }),
    ).toBe(true)
  })

  it('a plain message addresses nobody', () => {
    expect(detectRoomAddress({ message: 'shipping friday then?', assistantName: name })).toBe(false)
  })

  it('never addresses on an empty assistant name (defensive)', () => {
    expect(detectRoomAddress({ message: '@ hello', assistantName: '' })).toBe(false)
  })
})

describe('[COMP:api/room-mechanics] roomTurnAdmission — queue depth one (T5)', () => {
  it('runs immediately when no turn is in flight', () => {
    expect(roomTurnAdmission({ status: 'idle', waiterArmed: false })).toBe('run')
    expect(roomTurnAdmission({ status: 'timeout', waiterArmed: false })).toBe('run')
  })

  it('a mention landing mid-turn arms THE follow-up turn', () => {
    expect(roomTurnAdmission({ status: 'running', waiterArmed: false })).toBe('wait')
  })

  it('further mentions fold into the armed follow-up — exactly one runs', () => {
    expect(roomTurnAdmission({ status: 'running', waiterArmed: true })).toBe('fold')
  })
})

describe('[COMP:api/room-mechanics] mayResolveRoomConfirmation (T11/D8)', () => {
  it('the addresser may resolve', () => {
    expect(
      mayResolveRoomConfirmation({ jwtUserId: 'u-1', addresserUserId: 'u-1', workspaceRole: 'member' }),
    ).toBe(true)
  })

  it('a workspace admin or owner may resolve', () => {
    expect(
      mayResolveRoomConfirmation({ jwtUserId: 'u-2', addresserUserId: 'u-1', workspaceRole: 'admin' }),
    ).toBe(true)
    expect(
      mayResolveRoomConfirmation({ jwtUserId: 'u-2', addresserUserId: 'u-1', workspaceRole: 'owner' }),
    ).toBe(true)
  })

  it('a non-addresser member is refused — even the room starter', () => {
    expect(
      mayResolveRoomConfirmation({ jwtUserId: 'u-2', addresserUserId: 'u-1', workspaceRole: 'member' }),
    ).toBe(false)
    expect(
      mayResolveRoomConfirmation({ jwtUserId: 'u-2', addresserUserId: 'u-1', workspaceRole: null }),
    ).toBe(false)
  })

  it('an unknown addresser (restarted process) falls back to admin-only', () => {
    expect(
      mayResolveRoomConfirmation({ jwtUserId: 'u-1', addresserUserId: undefined, workspaceRole: 'member' }),
    ).toBe(false)
    expect(
      mayResolveRoomConfirmation({ jwtUserId: 'u-1', addresserUserId: undefined, workspaceRole: 'admin' }),
    ).toBe(true)
  })
})

describe('[COMP:api/room-mechanics] no busy gate on the human path (D2, D11)', () => {
  it('every workspace session takes room admission, drafts included', () => {
    for (const row of [
      { channelType: 'web', anchorKind: null, visibility: 'workspace', appOrigin: 'chat' },
      { channelType: 'web', anchorKind: null, visibility: 'workspace', mode: 'draft' },
      { channelType: 'doc_thread', anchorKind: null, visibility: 'workspace' },
    ]) {
      expect(policyFor(row).admission).toBe('room')
    }
  })
})

// ── Coalesced assembly (T4) ──────────────────────────────────────

function userRow(
  text: string,
  senderUserId: string | null,
  at: string,
): SessionMessage {
  return {
    id: `m-${text.slice(0, 8)}-${at}`,
    sessionId: 's-1',
    role: 'user',
    content: [{ type: 'text', text }],
    sequenceNum: 0,
    createdAt: new Date(at),
    replyToText: null,
    topicLabel: null,
    topicConfidence: null,
    channelMessageId: null,
    senderUserId,
    senderAssistantId: null,
    attachments: [],
  }
}

function assistantRow(text: string): SessionMessage {
  return { ...userRow(text, null, '2026-07-31T10:00:00Z'), role: 'assistant' }
}

const NAMES = new Map([
  ['u-alice', 'Alice'],
  ['u-bob', 'Bob'],
  ['u-caro', 'Caro'],
])

describe('[COMP:api/room-mechanics] coalesceConsecutiveUserMessages (T4)', () => {
  it('N posts + one addressed message assemble into ONE user turn carrying every stamped Name: line', () => {
    const rows = [
      assistantRow('sure — anything else?'),
      userRow('shipping friday then?', 'u-alice', '2026-07-31T10:01:00Z'),
      userRow('yes, pending the QA pass', 'u-bob', '2026-07-31T10:02:00Z'),
      userRow('@Brian summarize the decision', 'u-caro', '2026-07-31T10:03:00Z'),
    ]
    const stamped = toStampedMessages(rows, 'UTC', NAMES)
    const out = coalesceConsecutiveUserMessages(stamped)

    // Strict alternation restored: [assistant, user].
    expect(out.map((m) => m.role)).toEqual(['assistant', 'user'])

    const blocks = out[1].content as Array<{ type: string; text: string }>
    const joined = blocks.map((b) => b.text).join('\n')
    expect(joined).toContain('Alice: shipping friday then?')
    expect(joined).toContain('Bob: yes, pending the QA pass')
    expect(joined).toContain('Caro: @Brian summarize the decision')
    // Attribution order is chronological — the backlog reads as the jam
    // happened.
    expect(joined.indexOf('Alice:')).toBeLessThan(joined.indexOf('Bob:'))
    expect(joined.indexOf('Bob:')).toBeLessThan(joined.indexOf('Caro:'))
  })

  it('fixes the pre-existing aborted-turn edge in a personal session (no sender names)', () => {
    const rows = [
      userRow('first try (turn aborted)', null, '2026-07-31T10:01:00Z'),
      userRow('second try', null, '2026-07-31T10:02:00Z'),
    ]
    const out = coalesceConsecutiveUserMessages(toStampedMessages(rows, 'UTC'))
    expect(out).toHaveLength(1)
    expect(out[0].role).toBe('user')
  })

  it('never merges a tool_result-bearing user message (pairing invariant)', () => {
    const toolResultRow: SessionMessage = {
      ...userRow('x', null, '2026-07-31T10:01:00Z'),
      content: [{ type: 'tool_result', toolUseId: 't1', content: 'ok' }],
    }
    const rows = [
      assistantRow('calling a tool'),
      toolResultRow,
      userRow('a post that landed mid-turn', 'u-alice', '2026-07-31T10:02:00Z'),
      userRow('another post', 'u-bob', '2026-07-31T10:03:00Z'),
    ]
    const out = coalesceConsecutiveUserMessages(rows)
    // The tool_result row stays its own message; only the two plain posts
    // merge.
    expect(out).toHaveLength(3)
    expect(
      (out[1].content as Array<{ type: string }>)[0].type,
    ).toBe('tool_result')
    expect(out[2].content as Array<{ type: string }>).toHaveLength(2)
  })

  it('caps a merge group at the most recent 100 rows with one omission note (T12)', () => {
    const rows = Array.from({ length: COALESCE_MAX_MERGED_ROWS + 5 }, (_, i) =>
      userRow(`post ${i}`, 'u-alice', '2026-07-31T10:01:00Z'),
    )
    const out = coalesceConsecutiveUserMessages(rows)
    expect(out).toHaveLength(1)
    const blocks = out[0].content as Array<{ type: string; text: string }>
    // 1 omission note + the most recent 100 rows.
    expect(blocks).toHaveLength(COALESCE_MAX_MERGED_ROWS + 1)
    expect(blocks[0].text).toContain('omitted')
    expect(blocks[1].text).toContain('post 5')
    expect(blocks[blocks.length - 1].text).toContain(`post ${COALESCE_MAX_MERGED_ROWS + 4}`)
  })

  it('leaves an already-alternating history untouched', () => {
    const rows = [
      userRow('hi', null, '2026-07-31T10:01:00Z'),
      assistantRow('hello'),
      userRow('bye', null, '2026-07-31T10:02:00Z'),
    ]
    const out = coalesceConsecutiveUserMessages(rows)
    expect(out).toHaveLength(3)
    expect(out[0]).toBe(rows[0])
  })

  it('merges multiple separate groups independently', () => {
    const rows = [
      userRow('a1', 'u-alice', '2026-07-31T10:01:00Z'),
      userRow('a2', 'u-bob', '2026-07-31T10:02:00Z'),
      assistantRow('reply'),
      userRow('b1', 'u-alice', '2026-07-31T10:03:00Z'),
      userRow('b2', 'u-bob', '2026-07-31T10:04:00Z'),
    ]
    const out = coalesceConsecutiveUserMessages(rows)
    expect(out.map((m) => m.role)).toEqual(['user', 'assistant', 'user'])
  })
})

describe('[COMP:api/room-mechanics] multi-assistant rooms (T9)', () => {
  it('gives each responder a separate, complementary coordination role', () => {
    const assistants = [
      { id: 'a-brian', name: 'Brian' },
      { id: 'a-hinson', name: 'Hinson' },
    ]
    const first = buildRoomResponseCoordinationBlock({
      assistants,
      currentAssistantId: 'a-brian',
    })
    const second = buildRoomResponseCoordinationBlock({
      assistants,
      currentAssistantId: 'a-hinson',
    })

    expect(first).toContain('responder 1 of 2')
    expect(first).toContain('will answer separately')
    expect(first).toContain('do not speak for them')
    expect(second).toContain('responder 2 of 2')
    expect(second).toContain('have already replied')
    expect(second).toContain('add distinct knowledge instead of repeating')
  })

  it('an assistant may answer only at the room clearance: never above, never below', () => {
    expect(mayAssistantAnswerInRoom({ assistantClearance: 'internal', roomClearance: 'internal' })).toBe(true)
    // Below the room it cannot read the room's envelope or transcript, so
    // every lane would refuse its turn (M5Q-7 variant A): refused up front.
    expect(mayAssistantAnswerInRoom({ assistantClearance: 'public', roomClearance: 'internal' })).toBe(false)
    expect(mayAssistantAnswerInRoom({ assistantClearance: 'internal', roomClearance: 'confidential' })).toBe(false)
    // A confidential-cleared assistant answering an internal room would draw
    // on data the room's readers may not see — refused.
    expect(mayAssistantAnswerInRoom({ assistantClearance: 'confidential', roomClearance: 'internal' })).toBe(false)
    // NULLs collapse to 'internal' (the create-path default).
    expect(mayAssistantAnswerInRoom({ assistantClearance: null, roomClearance: null })).toBe(true)
    expect(mayAssistantAnswerInRoom({ assistantClearance: 'confidential', roomClearance: null })).toBe(false)
  })

  it('labels FOREIGN assistant turns at assembly; the answering assistant keeps its own words unlabeled', () => {
    const gmRow: SessionMessage = {
      ...assistantRow('I checked the deck - looks ready.'),
      senderAssistantId: 'a-gm',
    }
    const salesRow: SessionMessage = {
      ...assistantRow('Pipeline says the deal closes Friday.'),
      senderAssistantId: 'a-sales',
    }
    const legacyRow = assistantRow('An older reply with no voice stamp.')
    const stamped = toStampedMessages(
      [gmRow, userRow('thanks both', 'u-alice', '2026-07-31T10:04:00Z'), salesRow, legacyRow],
      'UTC',
      NAMES,
      { names: new Map([['a-gm', 'Gm']]), currentAssistantId: 'a-sales' },
    )
    const text = (i: number) =>
      (stamped[i].content as Array<{ text: string }>)[0].text
    // Gm's turn is a foreign voice for the Sales-run turn - labeled.
    expect(text(0)).toBe('[Gm]: I checked the deck - looks ready.')
    // Sales' own prior turn stays unlabeled (its own words).
    expect(text(2)).toBe('Pipeline says the deal closes Friday.')
    // Pre-390 rows (no stamp) are left untouched.
    expect(text(3)).toBe('An older reply with no voice stamp.')
  })
})

/**
 * [COMP:api/turn-stop] — what `POST /api/chat/stop` decides.
 *
 * The human half of turn recovery (2026-08-08). A member looking at a spinning
 * Live card cannot tell a working turn from a dead one, so Stop is offered the
 * whole time and the SERVER resolves which of four situations it is in. Getting
 * that branch wrong is expensive in both directions: forcing the lock on a live
 * turn lets a second turn claim a session the first is mid-reply on, and NOT
 * releasing a phantom leaves the room exactly as stuck as before.
 */
describe('[COMP:api/turn-stop] turnStopOutcome', () => {
  it('is a no-op when the turn already ended', () => {
    // Idempotent: two members hitting Stop on the same stuck card both get a
    // calm answer rather than one of them racing into an error.
    expect(turnStopOutcome({ status: 'idle', abortedLocally: false, reclaimedStale: false }))
      .toBe('not_running')
    expect(turnStopOutcome({ status: 'timeout', abortedLocally: true, reclaimedStale: true }))
      .toBe('not_running')
  })

  it('aborts a live turn running in this process', () => {
    expect(turnStopOutcome({ status: 'running', abortedLocally: true, reclaimedStale: false }))
      .toBe('aborted')
  })

  it('reclaims a phantom whose lease already expired', () => {
    expect(turnStopOutcome({ status: 'running', abortedLocally: false, reclaimedStale: true }))
      .toBe('reclaimed')
  })

  it('prefers reclaim over abort when a stale lease and a local handle disagree', () => {
    // A handle we still hold for an expired lease belongs to a turn that is
    // already gone. Reporting `aborted` would claim we stopped something live.
    expect(turnStopOutcome({ status: 'running', abortedLocally: true, reclaimedStale: true }))
      .toBe('reclaimed')
  })

  it('only requests a cancel for a live turn in another process', () => {
    // Deliberately does NOT release the lock: that turn is still writing, and
    // freeing the slot early would let a second turn claim the session.
    expect(turnStopOutcome({ status: 'running', abortedLocally: false, reclaimedStale: false }))
      .toBe('cancel_requested')
  })
})

/**
 * [COMP:api/room-mechanics] — every assistant row the chat route writes is
 * attributed to the assistant that produced it.
 *
 * Source guard, because the writes live inside the SSE handler and cannot be
 * reached without a provider, a database and a live stream. The happy-path
 * write has carried `senderAssistantId` since migration 390; the FALLBACK
 * writes (empty-turn synthesis, error recovery) did not, and nothing caught
 * it — both typecheck, both unit-test green, and the column is nullable
 * because pre-390 rows legitimately have no stamp.
 *
 * The 2026-08-09 Snapio room is what an unstamped fallback costs. A `@CFO`
 * turn thought-burnt in research mode; the synthesised reply persisted with
 * no stamp, so the room rendered it under the session's bound assistant and
 * the founder read the PRIMARY as refusing a question the CFO answered three
 * minutes later. The quieter half is worse: `toStampedMessages` only prefixes
 * `[Name]:` when a row IS stamped, so on the next turn the primary read
 * "I would need access to ... NetSuite or QuickBooks" as its OWN prior
 * position and inherited a refusal it never made.
 */
describe('[COMP:api/room-mechanics] Assistant-row attribution (source guard)', () => {
  const source = readFileSync(new URL('../chat.ts', import.meta.url), 'utf8')

  /** Every `addSessionMessage({ … })` call, brace-balanced from the literal.
   * Assistant rows now publish through the turn owner (`ownedTurn.publish({ … })`,
   * turn-kernel.md "Reply publication"), so those calls are scanned the same way. */
  function addSessionMessageCalls(src: string, OPEN = 'addSessionMessage({'): string[] {
    const calls: string[] = []
    let from = 0
    for (;;) {
      const start = src.indexOf(OPEN, from)
      if (start === -1) return calls
      let depth = 0
      let i = start + OPEN.length - 1
      for (; i < src.length; i++) {
        if (src[i] === '{') depth++
        else if (src[i] === '}') {
          depth--
          if (depth === 0) break
        }
      }
      calls.push(src.slice(start, i + 1))
      from = i + 1
    }
  }

  it('finds the call sites it means to guard', () => {
    // Check the actual write shapes so consolidating call sites is safe.
    const direct = addSessionMessageCalls(source)
    const published = addSessionMessageCalls(source, 'ownedTurn.publish({')
    expect(direct.some(call => call.includes("role: 'user'"))).toBe(true)
    expect(published.some(call => call.includes("disposition: 'reply'") && call.includes('rows: assembled.rows'))).toBe(true)
    const closings = published.filter(call => call.includes("disposition: 'closing'"))
    expect(closings.length).toBeGreaterThan(0)
    for (const closing of closings) expect(closing).toContain("role: 'assistant'")
    // The buffered reply's rows come from the shared assembly, stamped once.
    expect(addSessionMessageCalls(source, 'assembleTurnPublication(pendingAssistantTurns, {')).toHaveLength(1)
  })

  it('stamps senderAssistantId on every assistant-role write', () => {
    const unstamped = [...addSessionMessageCalls(source), ...addSessionMessageCalls(source, 'ownedTurn.publish({')]
      .filter((call) => /role: 'assistant'/.test(call))
      .filter((call) => !/senderAssistantId/.test(call))
    // Name the offenders — a bare count tells the next session nothing.
    expect(unstamped.map((c) => c.replace(/\s+/g, ' ').slice(0, 120))).toEqual([])
    for (const assembly of addSessionMessageCalls(source, 'assembleTurnPublication(pendingAssistantTurns, {')) {
      expect(assembly).toMatch(/sender: \{ senderAssistantId: assistant\.id \}/)
      // Host-observation lead rows are assistant rows too.
      expect(assembly).toMatch(/role: 'assistant'[^}]*senderAssistantId: assistant\.id/)
    }
  })
})

describe('[COMP:api/room-mechanics] crossAssistantSendPolicy — per-turn addressing', () => {
  // The whole cross-assistant matrix behind the chat route's exception
  // (chat-app.md → "Choosing an assistant"): rooms are addressable capped by
  // their read floor; the DOC dock's personal thread is addressable with no
  // cap (owner-only audience); everything else stays strictly bound.
  const base = {
    isSharedSession: false,
    isDocSurfaceSession: false,
    sameWorkspace: true,
    assistantClearance: null as string | null,
    sessionClearance: null as string | null,
  }

  it('allows a same-workspace pick on the doc thread — no clearance cap', () => {
    expect(
      crossAssistantSendPolicy({ ...base, isDocSurfaceSession: true }),
    ).toBe('allow')
    // The exact case the room floor would refuse: a confidential-cleared
    // assistant on a personal (null-clearance) session. The doc thread's
    // audience is its owner alone, so the switcher must be able to offer
    // every assistant the user can reach.
    expect(
      crossAssistantSendPolicy({
        ...base,
        isDocSurfaceSession: true,
        assistantClearance: 'confidential',
      }),
    ).toBe('allow')
  })

  it('rejects any cross-workspace id, doc and room alike', () => {
    expect(
      crossAssistantSendPolicy({
        ...base,
        isDocSurfaceSession: true,
        sameWorkspace: false,
      }),
    ).toBe('reject')
    expect(
      crossAssistantSendPolicy({
        ...base,
        isSharedSession: true,
        sameWorkspace: false,
      }),
    ).toBe('reject')
  })

  it('keeps the room read-floor cap for shared sessions', () => {
    expect(
      crossAssistantSendPolicy({ ...base, isSharedSession: true }),
    ).toBe('allow')
    expect(
      crossAssistantSendPolicy({
        ...base,
        isSharedSession: true,
        assistantClearance: 'confidential',
        sessionClearance: 'internal',
      }),
    ).toBe('clearance_refused')
    // Cleared below the room: it could not read it (M5Q-7 variant A).
    expect(
      crossAssistantSendPolicy({
        ...base,
        isSharedSession: true,
        assistantClearance: 'internal',
        sessionClearance: 'confidential',
      }),
    ).toBe('clearance_below')
  })

  it('a session that is BOTH shared and doc-surface gets the stricter room rule', () => {
    expect(
      crossAssistantSendPolicy({
        ...base,
        isSharedSession: true,
        isDocSurfaceSession: true,
        assistantClearance: 'confidential',
        sessionClearance: 'internal',
      }),
    ).toBe('clearance_refused')
  })

  it('an ordinary personal thread stays strictly assistant-bound', () => {
    expect(crossAssistantSendPolicy(base)).toBe('reject')
  })

  it('a personal chat (a room with one human, chat-parity T3) takes any same-workspace assistant, uncapped', () => {
    // Its only reader is its owner: no wider audience for the floor to protect.
    expect(
      crossAssistantSendPolicy({
        ...base,
        isSharedSession: true,
        ownerOnly: true,
        assistantClearance: 'confidential',
      }),
    ).toBe('allow')
    expect(
      crossAssistantSendPolicy({ ...base, isSharedSession: true, ownerOnly: true, sameWorkspace: false }),
    ).toBe('reject')
  })

  it('the chat route gate actually runs through the policy', () => {
    // Source guard: the route must feed BOTH per-turn-addressable kinds into
    // the shared policy rather than re-growing an inline room-only check.
    const src = readFileSync(new URL('../chat.ts', import.meta.url), 'utf8')
    expect(src).toContain('crossAssistantSendPolicy({')
    expect(src).toContain("isDocSurfaceSession: policyFor(session).crossAssistantSend === 'doc'")
    expect(src).toContain("isSharedSession: policyFor(session).crossAssistantSend === 'room'")
    expect(src).toContain("ownerOnly: policyFor(session).read.rule === 'owner'")
  })
})

describe('[COMP:api/room-mechanics] one shared-audience definition', () => {
  // Input stamping and the delivery gate must agree on who the audience is,
  // or every turn in a shape only one of them calls shared is refused.
  const shape = (over: Record<string, string | null>) => ({
    visibility: 'owner', channelType: 'web', anchorKind: null, appOrigin: 'chat', mode: null, ...over,
  })

  it('treats doc comment threads, Feed threads and live drafts as shared audiences', () => {
    for (const session of [
      shape({ channelType: 'doc_thread', anchorKind: null, appOrigin: null, visibility: 'workspace' }),
      shape({ channelType: 'feed_thread', anchorKind: null, appOrigin: null, visibility: 'workspace' }),
      shape({ mode: 'draft' }),
    ]) {
      expect(policyFor(session).deliveryCeiling.ceiling).toBe('audience')
      expect(policyFor(session).context.personalMemory).toBe(false)
      // The narrower web-room predicate keeps its own lifecycle meaning.
      expect(policyFor(session).crossAssistantSend).not.toBe('room')
    }
    expect(policyFor(shape({ visibility: 'workspace' })).deliveryCeiling.ceiling).toBe('audience')
    expect(policyFor(shape({})).deliveryCeiling.ceiling).toBe('owner')
  })

  it('is the policy both the chat route and the delivery gate use', () => {
    const chat = readFileSync(new URL('../chat.ts', import.meta.url), 'utf8')
    const delivery = readFileSync(new URL('../../context-scope/delivery-authority.ts', import.meta.url), 'utf8')
    expect(chat).toContain('sharedAudience: !policyFor(session).context.personalMemory')
    expect(delivery).toContain("policyFor(session).deliveryCeiling.ceiling === 'audience'")
    expect(delivery).not.toMatch(/visibility === 'workspace' \|\| [a-zA-Z.]*mode === 'draft'/)
  })

  it('a resumed turn keeps the shared-audience reads and passes the audience gate before saving', () => {
    const resume = readFileSync(new URL('../session-resume-replay.ts', import.meta.url), 'utf8')
    expect(resume).toContain('sharedAudience: !policyFor(session).context.personalMemory')
    expect(resume).toContain('sharedAudience: turnScope.access.sharedAudience')
    const gate = resume.indexOf('await authorizeResumeAudience(')
    const save = resume.indexOf("producer: 'turn:resume-output'")
    expect(gate).toBeGreaterThan(0)
    expect(gate).toBeLessThan(save)
  })
})

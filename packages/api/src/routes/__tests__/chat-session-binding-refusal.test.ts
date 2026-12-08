import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/**
 * A pre-turn refusal that writes NO state must still leave a trace.
 *
 * The session-binding gate in `chat.ts` refuses a send after the SSE headers
 * are flushed but before any session, message, lease or turn exists. Its only
 * output was one `event: error` frame — and an autoSend doc build renders that
 * nowhere (the dock stays collapsed). On 2026-09-01 a doc dock that had resumed
 * a `channel_type='notification'` row therefore refused every re-addressed send
 * for ~50 minutes while leaving NOTHING behind: no session row, no
 * `session_messages`, no `turn_events`, no `analytics_events`, no log line. The
 * incident was reconstructible only by subtracting the route's header overhead
 * from Cloud Run's `responseSize` to recover a 74-byte SSE body.
 *
 * So the rule these tests hold: every refusal in that block emits a
 * `chat_setup_error` at `stage: 'session_binding'`, and carries a `code` the
 * client can branch on rather than a bare human sentence.
 *
 * A source scan, not an HTTP round trip: the defect is a MISSING call, and a
 * mock-injected `analytics` stub proves only the paths a test remembers to
 * drive. Same stance as `admin-drift-allbuiltins-grep.test.ts`.
 *
 * [COMP:api/chat-route]
 */
const CHAT_TS = fileURLToPath(new URL('../chat.ts', import.meta.url))
const source = readFileSync(CHAT_TS, 'utf8')

/**
 * The refusal block: from the cross-assistant verdict down to the trusted
 * execution-context resolution that starts the turn. Everything that ends the
 * stream in here is a pre-turn refusal.
 */
function sessionBindingBlock(): string {
  const start = source.indexOf('const verdict = crossAssistantSendPolicy({')
  const end = source.indexOf('const resolvedExecution = await resolveExecutionContextSystem(', start)
  expect(start).toBeGreaterThan(-1)
  expect(end).toBeGreaterThan(start)
  return source.slice(start, end)
}

describe('[COMP:api/chat-route] session-binding refusals are observable', () => {
  it('logs every refusal that ends the stream in the binding block', () => {
    const block = sessionBindingBlock()
    const refusals = block.match(/sendEvent\('error'/g) ?? []
    // clearance · cross-assistant mismatch · room default below its floor ·
    // per-user access · room roster · Office lane · Feed target
    expect(refusals).toHaveLength(7)

    // Each one is answered by a log call. `logSendRefusal` covers the two
    // policy verdicts; the room-default, access and Feed target gates log inline.
    const logged =
      (block.match(/logSendRefusal\(/g) ?? []).length - 1 + // minus its definition
      (block.match(/eventName: 'chat_setup_error'/g) ?? []).length
    expect(logged).toBeGreaterThanOrEqual(refusals.length)
  })

  it('refuses a room default voice bound below the room floor, with the rebind copy', () => {
    // A rebind the old rule admitted (M5Q-7 variant A) leaves a room whose own
    // assistant cannot read it; its default turns are refused here, up front.
    const block = sessionBindingBlock()
    const refusal = block.slice(block.indexOf('} else if ('), block.indexOf('const sessionDenied = await gateSessionRead'))
    expect(refusal).toContain("roomClearanceFit({")
    expect(refusal).toContain("=== 'below'")
    expect(refusal).toContain('code: ASSISTANT_CLEARANCE_BELOW_CONVERSATION')
    expect(refusal).toContain('clearanceBelowRoomDefaultCopy(assistant.name)')
    expect(refusal).toContain("eventName: 'chat_setup_error'")
    expect(refusal).toContain('res.end()')
  })

  it('stamps the refusals with the session_binding stage', () => {
    expect(sessionBindingBlock()).toContain("stage: sanitize('session_binding')")
  })

  it('gives each refusal a machine-readable code', () => {
    const block = sessionBindingBlock()
    for (const code of [
      'assistant_clearance_exceeds_room',
      'session_assistant_mismatch',
      'session_access_denied',
      'feed_context_invalid',
    ]) {
      expect(block).toContain(`code: '${code}'`)
    }
  })

  it('audits an invalid Feed target without recording draft text or target input', () => {
    const block = sessionBindingBlock()
    const refusal = block.slice(block.indexOf('} catch (error) {', block.indexOf('let discoverFeedTurn:')))
    expect(refusal).toContain("error_type: sanitize('feed_context_invalid')")
    expect(refusal).toContain("eventName: 'chat_setup_error'")
    expect(refusal).toContain("stage: sanitize('session_binding')")
    const metadata = refusal.slice(refusal.indexOf('metadata: {'), refusal.indexOf('res.end()'))
    expect(metadata).not.toContain('feedTarget')
    expect(metadata).not.toContain('error.message')
  })

  it('records what the refused session actually was', () => {
    // The 2026-09-01 investigation needed exactly these: the row's surface is
    // what decides the `docSurface` policy, and without it a refusal says only "some
    // session was wrong" — which is where that outage hid.
    const block = sessionBindingBlock()
    expect(block).toContain('session_channel_type')
    expect(block).toContain('session_app_origin')
  })
})

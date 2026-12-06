import type { ContextScopeAccumulator, ScopeEvidence } from '@use-brian/agent-runtime/security/context-scope.js'
import { admitCurrentDeliveryEvidence } from '../context-scope/delivery-authority.js'

/** One original reply, bound by its route to the turn, connection and recipient.
 * Acquiring new evidence requires its own proof against that recipient.
 * [COMP:api/turn-kernel] */
export function createOriginalReplyAdmission({
  accumulator, assertBound, admitEvidence,
}: {
  accumulator: ContextScopeAccumulator
  assertBound: () => void
  admitEvidence: (evidence: ScopeEvidence) => Promise<ScopeEvidence>
}): () => Promise<void> {
  let admittedFootprint: string | undefined
  let pending: Promise<void> | undefined
  let refused: { error: unknown } | undefined

  async function check(): Promise<void> {
    let admitted: ScopeEvidence
    // The existing evidence owner allows one concurrent append. Replacement
    // or loss of a previously observed version invalidates the proof.
    await admitCurrentDeliveryEvidence(accumulator, async evidence => {
      assertBound()
      admitted = await admitEvidence(evidence)
      assertBound()
      return admitted
    }, () => {
      assertBound()
      accumulator.note(admitted)
      admittedFootprint = JSON.stringify(accumulator.evidence)
    })
  }

  return async () => {
    try {
      // Concurrent progress and text share a single check. Every waiter sees
      // the current evidence and binding again before returning.
      for (;;) {
        if (refused) throw refused.error
        assertBound()
        if (JSON.stringify(accumulator.evidence) === admittedFootprint) return
        pending ??= check().catch(error => {
          refused ??= { error }
          throw refused.error
        }).finally(() => { pending = undefined })
        await pending
      }
    } catch (error) {
      refused ??= { error }
      throw refused.error
    }
  }
}

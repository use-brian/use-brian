/** Admit optional context before either its text or its evidence joins a turn.
 * [COMP:api/optional-context]
 */
import type { SessionContextAuthority } from '@use-brian/core/memory/session-state-types.js'
import { ContextScopeAccumulator, type ScopeEvidence } from '@use-brian/agent-runtime/security/context-scope.js'
import type { ExecutionContext } from '@use-brian/agent-runtime/security/execution-context.js'
import { deliveryVerificationReadFailure } from './delivery-failure.js'
import type { DeliveryAudienceDecision } from './delivery-authority.js'

export async function readOptionalContext<T>(input: {
  execution: ExecutionContext
  accumulator: ContextScopeAccumulator
  read: (authority: SessionContextAuthority) => Promise<T>
  evidence: (value: T) => ScopeEvidence
  /** False only when no text, count or other fact from this read is surfaced. */
  contributes?: (value: T) => boolean
  authorize: (evidence: ScopeEvidence) => Promise<DeliveryAudienceDecision>
  fallback: T
}): Promise<T> {
  const { execution, accumulator } = input
  await execution.security.authority.assertCurrent()
  const candidate = new ContextScopeAccumulator()
  try {
    const value = await input.read({ execution, accumulator: candidate })
    await execution.security.authority.assertCurrent()
    if (input.contributes && !input.contributes(value)) return input.fallback
    candidate.note(input.evidence(value))
    if (!candidate.evidence.sources?.length) return input.fallback
    const decision = await input.authorize(candidate.evidence)
    await execution.security.authority.assertCurrent()
    if (!decision.allowed) return input.fallback
    accumulator.note(decision.evidence)
    return value
  } catch (error) {
    // A verified omission is different from an interrupted verification.
    await execution.security.authority.assertCurrent()
    if (deliveryVerificationReadFailure(error)) throw error
    return input.fallback
  }
}

import type { ContextScopeAccumulator, ScopeEvidence } from '@use-brian/agent-runtime/security/context-scope.js'
import { DeliveryAudienceUnverifiedError } from './delivery-authority.js'

/** Legacy delivery owner: authorize the complete floor before admitting output.
 * [COMP:api/delivery-authority]
 * Only a successful, superseded candidate can retry. Denials and authority/source
 * failures propagate immediately; this never replays a tool or an action.
 */
export async function assertStableLegacyDeliveryAudience(
  accumulator: ContextScopeAccumulator,
  read: (evidence: ScopeEvidence) => Promise<ScopeEvidence>,
): Promise<void> {
  for (let candidate = 0; candidate < 32; candidate++) {
    const evidence = accumulator.evidence
    const footprint = JSON.stringify(evidence)
    const admitted = await read(evidence)
    if (JSON.stringify(accumulator.evidence) !== footprint) {
      // Keep admitted high-water labels, never stale lineage: a same-key eager
      // observation may already have advanced while authorization was awaiting.
      const { sensitivity, compartments, projectIds } = admitted
      accumulator.note({ sensitivity, compartments, projectIds })
      continue
    }
    accumulator.note(admitted)
    return
  }
  throw new DeliveryAudienceUnverifiedError(undefined, 'source_unverifiable')
}

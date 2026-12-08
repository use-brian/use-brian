/** Host model admission for detached turn workers. [COMP:workers/preflight] */
import { runPreflight, type PreflightOptions } from '@use-brian/core/workers/preflight.js'
import type { ToolContext } from '@use-brian/agent-runtime/tools/types.js'
import { admitModelSourceEvidence } from '../application-platform/model-source-authority.js'
import { assertInitialReadEvidenceCurrent } from './initial-read-authority.js'

type TurnPreflightOptions = Omit<PreflightOptions, 'context'> & {
  context: ToolContext & Required<Pick<ToolContext, 'executionContext' | 'scopeAccumulator'>>
}

export function runTurnPreflight(options: TurnPreflightOptions) {
  if (!options.context.executionContext.security.destination) return runPreflight(options)
  const admit = async (current: ToolContext) => {
    await admitModelSourceEvidence(current, 'context')
    await assertInitialReadEvidenceCurrent(current.executionContext)
  }
  // Worker results are evidence for the original turn. Its receiving adapter
  // retains ownership of any disclosure to a human or provider channel.
  return runPreflight({ ...options, context: { ...options.context, admitModelInput: admit, admitModelOutput: admit } })
}

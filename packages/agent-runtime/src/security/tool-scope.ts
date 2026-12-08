import type { Tool, ToolContext, ToolResult } from '../tools/types.js'
import { accessScopeLabelFailure, accessScopeVisibilityFailure } from './access-ceiling.js'
import { subsetCompartments } from './compartments.js'
import { scopeGrantContains, type ScopeEvidence } from './context-scope.js'
import { admitDestinationToolResult, destinationAllowsToolInput } from './destination-scope.js'
import { canRead, isSensitivity } from './sensitivity.js'

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(label => typeof label === 'string')
}

/** Use parsed arguments before confirmation and again for a recovered call. */
export function toolInputScopeRefusal(tool: Pick<Tool, 'name' | 'isReadOnly'>, context: ToolContext, input: unknown): string | null {
  const security = context.executionContext?.security
  if (!destinationAllowsToolInput(security?.destination, input)) {
    return 'This conversation cannot use the requested scope. The tool did not run.'
  }
  if (!input || typeof input !== 'object') return null
  const { sensitivity, compartments, projectIds } = input as Record<string, unknown>
  const requestedSensitivity = isSensitivity(sensitivity) ? sensitivity : undefined
  const requestedCompartments = isStringArray(compartments) ? compartments : undefined
  const requestedProjectIds = isStringArray(projectIds) ? projectIds : undefined
  if (tool.isReadOnly && security) {
    if (requestedSensitivity === undefined && !requestedCompartments && !requestedProjectIds) return null
    const failure = accessScopeLabelFailure({
      sensitivity: requestedSensitivity ?? 'public',
      compartments: requestedCompartments ?? [],
      projectIds: requestedProjectIds ?? [],
    }, security.ceiling)
    return failure ? 'The current access cannot read the requested scope. The tool did not run.' : null
  }

  // Authoring uses the assistant's write ceiling. The member's read ceiling
  // can be lower, and a system caller can leave the write grant unspecified.
  const clearance = context.assistantClearance ?? context.clearance
  if (clearance !== undefined && requestedSensitivity && !canRead(clearance, requestedSensitivity)) {
    return `ERROR: sensitivity_exceeds_clearance — "${tool.name}" requested sensitivity '${requestedSensitivity}' but the assistant's clearance is '${clearance}'. Lower the requested sensitivity to '${clearance}' or below.`
  }
  if (requestedCompartments && !subsetCompartments(context.assistantCompartments, requestedCompartments)) {
    return `ERROR: compartment_not_granted — "${tool.name}" requested compartments [${requestedCompartments.join(', ')}] but the assistant is granted [${(context.assistantCompartments ?? []).join(', ')}]. Use a compartment within the assistant's grant.`
  }
  if (requestedProjectIds && !scopeGrantContains(context.assistantProjectIds, requestedProjectIds)) {
    return `ERROR: project_not_granted — "${tool.name}" requested Projects [${requestedProjectIds.join(', ')}] outside the assistant's Project grant.`
  }
  return null
}

/** Admit trusted result evidence before observers, progress, or replay can see it. */
export function admitToolResultScope(context: ToolContext, result: ToolResult, readOnly: boolean): ToolResult {
  const execution = context.executionContext
  const destination = execution?.security.destination
  const admitted = admitDestinationToolResult(destination, context.scopeAccumulator, result, readOnly)
  const evidence = result.scopeEvidence
  if (admitted !== result || !destination || !execution || !evidence) return admitted

  const { ceiling, access } = execution.security
  const actorAdmits = (evidence: ScopeEvidence) => {
    const { sensitivity = 'public', compartments = [], projectIds = [] } = evidence
    return !accessScopeLabelFailure({ sensitivity, compartments, projectIds }, ceiling)
  }
  // The turn-wide floor combines separate reads for safe derivation. Applying
  // an actor tier to that union would make one Department constrain another.
  const sourcesAdmitted = evidence.sources?.every(source =>
    !(access.sharedAudience && source.userId !== null)
    && !accessScopeVisibilityFailure(source, ceiling)
    && actorAdmits(source))
  if (actorAdmits(evidence) && sourcesAdmitted !== false) return result

  return { isError: true, data: readOnly
    ? 'The current access cannot receive the tool result.'
    : 'The current access cannot receive the action result. Check its status before trying again.' }
}

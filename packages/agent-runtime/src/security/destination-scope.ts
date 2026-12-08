import type { ToolResult } from '../tools/types.js'
import { scopeGrantContains, type ContextScopeAccumulator, type ScopeEvidence, type ScopeGrant } from './context-scope.js'
import { canRead, isSensitivity, type Sensitivity } from './sensitivity.js'

/** Verified receiving surface. A null axis explicitly admits all labels on that axis. */
export type ExecutionDestinationScope = Readonly<{
  clearance: Sensitivity
  compartments: ScopeGrant
  projectIds: ScopeGrant
}>

function isScopeLabels(labels: unknown): labels is readonly string[] {
  return Array.isArray(labels) && labels.every(label => typeof label === 'string' && label.trim().length > 0)
}

/** Compare a known capability or data floor with the host-verified destination. */
export function destinationAllowsScope(destination: ExecutionDestinationScope | undefined, floor: {
  sensitivity: unknown
  compartments: readonly string[]
  projectIds: readonly string[]
}): boolean {
  if (destination === undefined) return true
  return isSensitivity(destination.clearance) && isSensitivity(floor.sensitivity) && canRead(destination.clearance, floor.sensitivity)
    && (destination.compartments === null || isScopeLabels(destination.compartments))
    && (destination.projectIds === null || isScopeLabels(destination.projectIds))
    && isScopeLabels(floor.compartments) && scopeGrantContains(destination.compartments, floor.compartments)
    && isScopeLabels(floor.projectIds) && scopeGrantContains(destination.projectIds, floor.projectIds)
}

/** The tool schema owns label defaults and transforms, so callers pass parsed arguments. */
export function destinationAllowsToolInput(destination: ExecutionDestinationScope | undefined, input: unknown): boolean {
  if (!destination || !input || typeof input !== 'object') return true
  const labels = input as Record<string, unknown>
  const { sensitivity = 'public', compartments = [], projectIds = [] } = labels
  return isScopeLabels(compartments) && isScopeLabels(projectIds)
    && destinationAllowsScope(destination, { sensitivity, compartments, projectIds })
}

/** Admit the whole response, including metadata and images, before any consumer observes it. */
export function admitDestinationToolResult(destination: ExecutionDestinationScope | undefined,
  accumulated: ContextScopeAccumulator | undefined, result: ToolResult, readOnly: boolean): ToolResult {
  if (!destination) return result
  const fits = (floor: ScopeEvidence) => destinationAllowsToolInput(destination, floor)
  const evidence = result.scopeEvidence
  if ((!evidence || fits(evidence) && (!evidence.sources || evidence.sources.every(fits)))
    && (!accumulated || fits(accumulated))) return result
  return { isError: true, data: readOnly
    ? 'This conversation cannot receive the tool result.'
    : 'This conversation cannot receive the action result. Check its status before trying again.' }
}

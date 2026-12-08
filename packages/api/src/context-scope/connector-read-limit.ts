/** Source-side projection of the verified conversation and actor. [COMP:api/connector-context] */
import { intersectScopeGrants, scopeGrantContains } from '@use-brian/agent-runtime/security/context-scope.js'
import { destinationAllowsScope } from '@use-brian/agent-runtime/security/destination-scope.js'
import type { ConnectorContextBinding } from './connector-exposure.js'
import { minSensitivity, isSensitivity } from '@use-brian/agent-runtime/security/sensitivity.js'
import type { ExecutionContext } from '@use-brian/agent-runtime/security/execution-context.js'
import { sourceReadLabelsFit, type SourceReadBound } from '@use-brian/brian-app/connector'

type ReadLimit = Pick<SourceReadBound, 'clearance' | 'compartments' | 'projectIds' | 'actorTiers'>

/** The exact label predicate the provider must apply before projecting values.
 * Department tiers are independent of the General tier in permission model v2. */
export function connectorReadLimit(execution: ExecutionContext): ReadLimit | undefined {
  const { ceiling, destination } = execution.security
  if (!destination) return undefined
  const v2 = ceiling.departmentRead
  const clearance = minSensitivity(destination.clearance, v2 ? v2.cap ?? 'confidential' : ceiling.clearance)
  const projectIds = intersectScopeGrants(destination.projectIds, ceiling.projectIds)
  if (!v2) return { clearance, projectIds, compartments: intersectScopeGrants(destination.compartments, ceiling.compartments),
    actorTiers: { general: clearance, departments: null } }

  const bound = (id: string) => v2.binding === null || v2.binding.includes(id)
  const departments = Object.fromEntries(Object.entries(v2.departments).filter(([id]) =>
    bound(id) && (v2.contextDepartment === null || v2.contextDepartment === id)
    && scopeGrantContains(destination.compartments, [`team:${id}`])))
  const labels = [...Object.keys(departments).map(id => `team:${id}`),
    ...Object.keys(v2.projects ?? {}).filter(bound).map(id => `project:${id}`)]
  return { clearance, projectIds, compartments: intersectScopeGrants(destination.compartments, labels),
    actorTiers: { general: v2.base, departments } }
}

export function connectorFloorFits(execution: ExecutionContext | undefined, labels: ConnectorContextBinding & { sensitivity: unknown }): boolean {
  if (!execution?.security.destination) return true
  if (!destinationAllowsScope(execution.security.destination, labels)) return false
  return isSensitivity(labels.sensitivity) && sourceReadLabelsFit({
    sensitivity: labels.sensitivity, compartments: [...labels.compartments], projectIds: [...labels.projectIds],
  }, connectorReadLimit(execution)!)
}

import { AsyncLocalStorage } from 'node:async_hooks'
import { intersectScopeGrants } from '@use-brian/agent-runtime/security/context-scope.js'
import { intersectDepartmentReadGrants, type DepartmentReadGrant } from '@use-brian/agent-runtime/security/department-read.js'
import { minSensitivity } from '@use-brian/agent-runtime/security/sensitivity.js'

/**
 * Trusted execution ceiling propagated through awaits and nested tools.
 * Legacy clearance-only callers remain supported. A complete caller context
 * additionally pins workspace, actor and assistant visibility; nested wrappers
 * can narrow these grants but cannot replace the actor or widen an axis.
 * `applyRLSGucs` publishes the context transaction-locally for the app role,
 * while owner-pool resource queries use the same ceiling in their predicates.
 * Spec: docs/architecture/context-engine/scoped-context.md.
 */
const AGENT_CLEARANCES = ['public', 'internal', 'confidential'] as const
export type AgentClearance = (typeof AGENT_CLEARANCES)[number]

type AgentAccessContext = {
  workspaceId?: string
  userId?: string
  visibilityAssistantIds?: string[] | null
  /** Sticky: a nested execution can narrow to a shared audience, never widen back. */
  sharedAudience?: boolean
  clearance: AgentClearance
  /** undefined = legacy clearance-only wrap; linked Teams fail closed. */
  compartments?: string[] | null
  mutationCompartments?: string[] | null
  /** Project is not an ACL, but page/container reads must retain its boundary. */
  projectIds?: string[] | null
  /** Permission model v2 read authority for a workspace whose v2 flag is on. */
  departmentRead?: DepartmentReadGrant
}

const agentAccessStorage = new AsyncLocalStorage<AgentAccessContext>()

export function runWithAgentClearance<T>(clearance: string | null | undefined, fn: () => T): T {
  const validated = AGENT_CLEARANCES.find((c) => c === clearance)
  // Unknown/absent clearance runs WITHOUT the agent context rather than
  // guessing a tier — the membership model then applies (fail-closed).
  if (!validated) return fn()
  return runWithAgentAccess({clearance:validated,compartments:undefined},fn)
}

type AgentAccessInput = {
  workspaceId?: string
  userId?: string
  visibilityAssistantIds?: string[] | null
  sharedAudience?: boolean
  clearance: string | null | undefined
  compartments: string[] | null | undefined
  mutationCompartments?: string[] | null
  projectIds?: string[] | null | undefined
  departmentRead?: DepartmentReadGrant
}

/** Carry both sensitivity and the resolved Team grant for assistant page access. */
export function runWithAgentAccess<T>(access: AgentAccessInput, fn: () => T): T {
  return withAgentAccess(access, fn)
}

/** Only a transport that has resolved the live receiver may bind a different SQL assistant.
 * The actor and all parent access limits remain in force. */
export function runWithVerifiedReceiverAccess<T>(access: AgentAccessInput, assistantId: string, fn: () => T): T {
  const parent = agentAccessStorage.getStore()
  if ((access.departmentRead || parent?.departmentRead) && access.departmentRead?.assistantId !== assistantId) {
    throw new Error('access_assistant_mismatch')
  }
  return withAgentAccess(access, fn, assistantId)
}

function withAgentAccess<T>(access: AgentAccessInput, fn: () => T, receiverAssistantId?: string): T {
  const clearance = AGENT_CLEARANCES.find((candidate) => candidate === access.clearance)
  if (!clearance) return fn()
  if(access.departmentRead && (
    access.workspaceId!==undefined && access.departmentRead.workspaceId!==access.workspaceId
    || access.userId!==undefined && access.departmentRead.userId!==access.userId
  ))throw new Error('access_actor_mismatch')
  const parent=agentAccessStorage.getStore()
  if(parent?.workspaceId!==undefined&&access.workspaceId!==undefined&&parent.workspaceId!==access.workspaceId
    ||parent?.userId!==undefined&&access.userId!==undefined&&parent.userId!==access.userId)throw new Error('access_actor_mismatch')
  const intersect=(a:string[]|null|undefined,b:string[]|null|undefined)=>
    a===undefined&&b===undefined?undefined:intersectScopeGrants(a??null,b??null)
  const department = parent?.departmentRead && access.departmentRead
    ? intersectDepartmentReadGrants(parent.departmentRead, access.departmentRead)
    : parent?.departmentRead ?? access.departmentRead
  return agentAccessStorage.run({
    workspaceId:parent?.workspaceId??access.workspaceId,userId:parent?.userId??access.userId,
    clearance:parent?minSensitivity(parent.clearance,clearance):clearance,
    compartments:intersect(parent?.compartments,access.compartments),
    mutationCompartments:intersect(
      intersect(parent?.mutationCompartments,access.mutationCompartments===undefined?access.compartments:access.mutationCompartments),
      intersect(parent?.compartments,access.compartments)),
    projectIds:intersect(parent?.projectIds,access.projectIds),
    visibilityAssistantIds:intersect(parent?.visibilityAssistantIds,access.visibilityAssistantIds),
    ...(parent?.sharedAudience||access.sharedAudience?{sharedAudience:true}:{}),
    // Ordinary nested wrappers retain the current SQL identity. The verified
    // transport may switch that identity, but only after intersecting grants.
    ...(department ? { departmentRead: receiverAssistantId ? { ...department, assistantId: receiverAssistantId } : department } : {}),
  },fn)
}

/** A detached copy prevents accidental widening of a retained execution context. */
export function currentAgentAccess(): AgentAccessContext | undefined {
  const current=agentAccessStorage.getStore()
  return current?structuredClone(current):undefined
}

/** The active agent clearance, if this code runs inside an assistant execution wrap. */
export function currentAgentClearance(): AgentClearance | undefined {
  return agentAccessStorage.getStore()?.clearance
}

export function currentAgentCompartments(): string[] | null | undefined {
  return currentAgentAccess()?.compartments
}

export function currentAgentProjectIds(): string[] | null | undefined {
  return currentAgentAccess()?.projectIds
}


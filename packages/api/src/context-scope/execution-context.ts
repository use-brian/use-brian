import {bindPrivateTranscriptCredential} from '../db/private-transcript.js'
/** Trusted API construction for the core execution-context contract. */

import {
  intersectAccessCeilings,
  pinAccessCeiling,
  type AccessCeiling,
} from '@use-brian/agent-runtime/security/access-ceiling.js'
import {
  intersectScopeGrants,
  scopeGrantContains,
  type ScopeEvidence,
} from '@use-brian/agent-runtime/security/context-scope.js'
import {
  createExecutionContext,
  type CreateExecutionContextInput,
  type ExecutionContext,
  type ResolvedExecutionAccess,
} from '@use-brian/agent-runtime/security/execution-context.js'
import type { ExecutionDestinationScope } from '@use-brian/agent-runtime/security/destination-scope.js'
import type { ConversationDestinationSource } from '@use-brian/agent-runtime/security/authority-source.js'
import type { CurrentAuthorityBoundary } from '@use-brian/agent-runtime/tools/types.js'
import {
  createAuthorityLease,
  createSessionAuthorityLease,
  AuthorityChangedError,
  sessionReadBindingCurrent,
  sessionScopeDependencies,
  type SessionAuthoritySnapshot,
} from './authority-lease.js'
import { pinPolicyEpoch, policyEpochFromCurrentSnapshot } from './policy-epoch.js'
import { readSessionAuthorityFacts } from './session-authority-facts.js'
import { conversationReadersActive } from '../db/conversation-visibility.js'
import { minSensitivity } from '@use-brian/agent-runtime/security/sensitivity.js'
import { usesStoredPrivateChat } from '../session-kind.js'
import { hasDepartmentProjectRoomLabels } from './project-department.js'
import { roomAudienceCeiling } from '../routes/_room-binding.js'
import { findAssistantById } from '../db/users.js'
import {authSessionStore} from '../db/auth-session-store.js'
import {
  assertDepartmentProjectFloor,
  ContextNotAvailableError,
  projectRoomAudienceCeiling,
  resolveLiveAccessCeilingSystem,
  resolveTurnScopeSystem,
  type ResolveTurnScopeDeps,
  type ResolveTurnScopeInput,
  type ResolvedTurnScope,
  type TurnScopeAssistant,
} from './resolve-turn-scope.js'

export type ResolveExecutionContextInput = ResolveTurnScopeInput & {
  session?: ResolveTurnScopeInput['session'] & Partial<Pick<SessionAuthoritySnapshot,
    'effectiveClearance' | 'contextCompartments'>> & { anchorKind?: string | null }
  identity: CreateExecutionContextInput['identity']
  ownership: CreateExecutionContextInput['ownership']
  lifecycle: CreateExecutionContextInput['lifecycle']
  surface?: CreateExecutionContextInput['surface']
  attribution?: CreateExecutionContextInput['attribution']
  provenance?: ScopeEvidence
  /** Required for attended/public session runs; absent for request-scoped MCP/system jobs. */
  sessionAuthority?: SessionAuthoritySnapshot
  nativeSessionCredential?:{userId:string;sessionId:string;authVersion:number}
  /** The route resolved an existing attended session under the canonical read gate. */
  existingAttendedSession?: boolean
  credentialCurrent?: () => Promise<boolean>
  /** Optional recipient/surface ceiling that may only narrow this execution. */
  maximumAccess?: AccessCeiling
  /** Live counterpart to maximumAccess; revocation must stop tool execution. */
  maximumAccessCurrent?: () => Promise<AccessCeiling | null>
  /** Server-proven limits of the actual receiving surface, independent of the actor. */
  destination?: ExecutionDestinationScope
  /** The same record/route must remain authorized at each authority boundary. */
  destinationCurrent?: () => Promise<boolean>
  recordDestination?: ConversationDestinationSource
  /** Independent destination ceiling for an anchored surface, such as Office. */
  surfaceDestination?: ExecutionDestinationScope
  /**
   * Labels everything this execution persists, replacing the session-derived
   * write defaults. An Office file chat pins the file's labels so nothing it
   * writes is readable outside the file's audience (office.md "Brian
   * conversation in the file"). Pair it with a `maximumAccess` that admits
   * those labels; the write gate still refuses a label the sender cannot write.
   */
  pinnedWriteDefaults?: { compartments: string[]; projectIds: string[] }
  /**
   * The turn's audience is shared (decision D4): every read in it - automatic
   * context and tools alike - sees only rows with no user owner.
   */
  sharedAudience?: boolean
}

export type ResolvedExecutionContext = {
  executionContext: ExecutionContext
  turnScope: ResolvedTurnScope
}

export type ResolveExecutionContextDeps = ResolveTurnScopeDeps & {
  pinPolicyEpoch?: typeof pinPolicyEpoch
  resolveAssistant?: (id: string) => Promise<TurnScopeAssistant | null>
  resolveScope?: typeof resolveTurnScopeSystem
  resolveLive?: typeof resolveLiveAccessCeilingSystem
  createSessionLease?: (
    input: Parameters<typeof createSessionAuthorityLease>[0],
  ) => CurrentAuthorityBoundary
  createLease?: (
    starting: AccessCeiling,
    resolveCurrent: () => Promise<AccessCeiling | null>,
    policyCurrent?: () => Promise<boolean>,
  ) => CurrentAuthorityBoundary
}

function boundedStartingCeiling(
  access: ResolvedExecutionAccess,
  identity: ResolveExecutionContextInput['identity'],
): AccessCeiling {
  const own = pinAccessCeiling(access)
  return identity.kind === 'delegated'
    ? intersectAccessCeilings(own, identity.parentCeiling)
    : own
}

function boundTurnScope(
  scope: ResolvedTurnScope,
  maximum: AccessCeiling | undefined,
): ResolvedTurnScope {
  if (!maximum) return scope
  const bounded = intersectAccessCeilings(pinAccessCeiling(scope.access), maximum)
  const writeCompartments = scope.writeCompartments.filter((value) =>
    scopeGrantContains(bounded.mutationCompartments, [value]))
  const writeProjectIds = scope.writeProjectIds.filter((value) =>
    scopeGrantContains(bounded.projectIds, [value]))
  return {
    ...scope,
    access: {
      ...scope.access,
      ...(bounded.departmentRead ? { departmentRead: bounded.departmentRead } : {}),
      clearance: bounded.clearance,
      compartments: bounded.compartments,
      mutationCompartments: bounded.mutationCompartments,
      projectIds: bounded.projectIds,
      visibilityAssistantIds: bounded.visibilityAssistantIds,
    },
    effectiveCompartments: bounded.compartments,
    effectiveProjectIds: bounded.projectIds,
    writeCompartments,
    writeProjectIds,
    activeTeam: scope.activeTeam
      && scopeGrantContains(bounded.compartments, [scope.activeTeam.compartmentKey])
      ? scope.activeTeam
      : null,
    activeProject: scope.activeProject
      && scopeGrantContains(bounded.projectIds, [scope.activeProject.id])
      ? scope.activeProject
      : null,
  }
}

export function intersectExecutionDestinations(
  first: ExecutionDestinationScope, second: ExecutionDestinationScope,
): ExecutionDestinationScope {
  return {
    clearance: minSensitivity(first.clearance, second.clearance),
    compartments: intersectScopeGrants(first.compartments, second.compartments),
    projectIds: intersectScopeGrants(first.projectIds, second.projectIds),
  }
}

/** Destination labels narrow the actor's existing grant. They cannot supply a
 * department edge, assistant visibility, or authority to act as a recipient. */
export function boundExecutionCeilingToDestination(
  ceiling: AccessCeiling, destination: ExecutionDestinationScope,
): AccessCeiling {
  const bounded = intersectAccessCeilings(ceiling, {
    workspaceId: ceiling.workspaceId, userId: ceiling.userId,
    clearance: destination.clearance,
    compartments: destination.compartments, mutationCompartments: destination.compartments,
    projectIds: destination.projectIds, visibilityAssistantIds: null,
  })
  const read = bounded.departmentRead
  if (!read) return bounded
  const projects = Object.fromEntries(Object.entries(read.projects ?? {}).filter(([id]) =>
    scopeGrantContains(destination.projectIds, [id])))
  // RLS resolves current v2 edges from cap/binding GUCs. The in-memory tier
  // and roster maps also serve store predicates and remain narrowed.
  const destinationBinding = destination.compartments === null && destination.projectIds === null
    ? null : [...Object.keys(read.departments), ...Object.keys(projects)]
  const binding = intersectScopeGrants(read.binding === null ? null : [...read.binding], destinationBinding)
  const cap = minSensitivity(read.cap ?? destination.clearance, destination.clearance)
  return { ...bounded, departmentRead: { ...read, projects, binding, cap } }
}

export function boundTurnScopeToDestination(scope: ResolvedTurnScope, destination: ExecutionDestinationScope): ResolvedTurnScope {
  return boundTurnScope(scope, boundExecutionCeilingToDestination(pinAccessCeiling(scope.access), destination))
}

/** A finite native start snapshot supplies only scope construction facts;
 * the existing authority lease freshly verifies later effects. */
async function readPrivateSessionStart(input:ResolveExecutionContextInput, workspaceId:string|null,
  deps:ResolveExecutionContextDeps) {
  const session = input.sessionAuthority, credential = input.nativeSessionCredential
  if (!input.existingAttendedSession || !conversationReadersActive() || Object.keys(deps).length
    || !workspaceId || !session || !credential || !input.session || input.sharedAudience || input.ignoreSessionBinding
    || input.credentialCurrent || input.maximumAccess || input.maximumAccessCurrent || input.pinnedWriteDefaults
    || input.surface?.systemRead || (input.memberMode !== undefined && input.memberMode !== 'member' && input.memberMode !== 'enforce')
    || input.identity.kind !== 'attended' || input.identity.principal.kind !== 'workspace_member'
    || input.identity.principal.authenticationKind !== 'native_session' || input.identity.principal.userId !== input.userId
    || input.ownership.kind !== 'workspace' || input.ownership.workspaceId !== workspaceId
    || input.lifecycle.sessionId !== session.id || input.lifecycle.channelType !== 'web'
    || !usesStoredPrivateChat(session) || session.anchorRef != null
    || session.userId !== input.userId || session.assistantId !== input.assistant.id
    || (input.session.contextGroupId ?? null) !== session.contextGroupId
    || (input.session.contextProjectId ?? null) !== session.contextProjectId) return null

  const identity = {workspaceId,principalId:input.userId,assistantId:input.assistant.id}
  const facts = await readSessionAuthorityFacts({workspaceId,userId:input.userId,assistantId:input.assistant.id,
    sessionId:session.id,credential,includeDepartments:true,includePolicy:true})
  if (!facts.session || !facts.assistant || !facts.member || !facts.credentialCurrent
    || !sessionReadBindingCurrent(session,facts.session) || facts.assistant.workspaceId !== workspaceId
    || facts.assistant.id !== input.assistant.id
    || (facts.member.departmentReadV2 === 'true' && !facts.department)) throw new AuthorityChangedError()
  return { assistant:facts.assistant, policy:policyEpochFromCurrentSnapshot(identity,facts.policy),
    scopeDependencies:sessionScopeDependencies(facts) }
}

/** Only an admitted native Chat room certifies this shared destination. Actor
 * grants and assistant defaults alone say nothing about the room's readers. */
function isNativeProjectRoom(input: ResolveExecutionContextInput, projectId: string, departmentId: string): boolean {
  const room = input.sessionAuthority
  return input.identity.kind === 'attended' && input.identity.principal.kind === 'workspace_member'
    && input.identity.principal.authenticationKind === 'native_session' && input.identity.principal.userId === input.userId
    && input.lifecycle.channelType === 'web' && room?.channelType === 'web' && room.id === input.lifecycle.sessionId
    && room.channelId === input.lifecycle.channelId && room.appOrigin === 'chat' && room.visibility === 'workspace'
    && room.anchorKind === 'none' && room.anchorRef == null && room.mode === null && !input.ignoreSessionBinding
    && room.contextGroupId === departmentId && room.contextProjectId === projectId
    && hasDepartmentProjectRoomLabels(room.contextCompartments, departmentId, projectId)
}

/** Resolve current trusted scope and attach the existing sticky live lease. */
export async function resolveExecutionContextSystem(
  input: ResolveExecutionContextInput,
  deps: ResolveExecutionContextDeps = {},
): Promise<ResolvedExecutionContext> {
  if (input.recordDestination && !input.sessionAuthority) throw new AuthorityChangedError()
  if(input.nativeSessionCredential){
    if(input.nativeSessionCredential.userId!==input.userId)throw new AuthorityChangedError()
    input={...input,nativeSessionCredential:Object.freeze(structuredClone(input.nativeSessionCredential))}
  }
  const workspaceId = input.workspaceId ?? input.assistant.workspaceId
  const nativeStart = await readPrivateSessionStart(input,workspaceId,deps)
  const policyCurrent = nativeStart?.policy ?? (workspaceId ? await (deps.pinPolicyEpoch ?? pinPolicyEpoch)({
    workspaceId, principalId: input.userId, assistantId: input.assistant.id,
  }) : undefined)
  if (workspaceId) {
    const assistant = nativeStart?.assistant ?? await (deps.resolveAssistant ?? findAssistantById)(input.assistant.id)
    if (!assistant || assistant.workspaceId !== workspaceId) throw new AuthorityChangedError()
    input = { ...input, assistant }
  }
  const resolveScope = deps.resolveScope ?? resolveTurnScopeSystem
  const resolveLive = deps.resolveLive ?? resolveLiveAccessCeilingSystem
  const scopeDeps: ResolveTurnScopeDeps = nativeStart?.scopeDependencies ?? {
    store: deps.store,
    readProjectDepartment: deps.readProjectDepartment,
    resolveReadCeilings: deps.resolveReadCeilings,
    resolveWorkspaceRole: deps.resolveWorkspaceRole,
  }
  const resolved = await resolveScope(input, scopeDeps)
  const project = resolved.activeProject
  if (project?.departmentId && (input.surface?.systemRead || input.pinnedWriteDefaults
    || (input.sharedAudience && !isNativeProjectRoom(input, project.id, project.departmentId)))) {
    throw new ContextNotAvailableError('project', 'outside_grant')
  }
  let bounded = boundTurnScope(resolved, input.maximumAccess)
  // Stored web-room audiences constrain inputs, not just output delivery. Provider
  // groups have separate approved maxima. Anchored Office/feed threads use their
  // anchor's audience, not the session's usually empty Team/Project labels.
  const anchored = input.session?.anchorKind && !['none', 'doc_thread'].includes(input.session.anchorKind)
  const workspaceMachineRoom = input.identity.kind === 'programmatic'
    && (input.identity.principal.kind === 'brain_key' || input.identity.principal.kind === 'assistant_key')
    && (input.lifecycle.channelType === 'programmatic' || input.lifecycle.channelType === 'assistant_mcp')
  const room = input.sharedAudience && (input.lifecycle.channelType === 'web' || workspaceMachineRoom) && !anchored
    && (input.session || input.sessionAuthority)
    ? { ...input.session, ...input.sessionAuthority }
    : undefined
  if (room) {
    bounded = boundTurnScope(bounded, {
      ...roomAudienceCeiling(bounded.access.workspaceId, {
        effectiveClearance: room.effectiveClearance ?? null,
        contextCompartments: room.contextCompartments ?? [],
        contextProjectId: room.contextProjectId ?? null,
      }),
      // The audience helper uses an anonymous recipient; execution keeps its actor.
      userId: bounded.access.userId,
    })
    // Project rooms additionally exclude Department sources under v2.
    bounded = { ...bounded, access: projectRoomAudienceCeiling(bounded.access, room) }
  }
  const recordDestination = input.recordDestination?.scope ?? input.destination
  const destination = recordDestination && input.surfaceDestination
    ? intersectExecutionDestinations(recordDestination, input.surfaceDestination)
    : recordDestination ?? input.surfaceDestination
  if (destination) bounded = boundTurnScopeToDestination(bounded, destination)
  const turnScope = input.sharedAudience
    ? { ...bounded, access: { ...bounded.access, sharedAudience: true } }
    : bounded
  const access: ResolvedExecutionAccess = {
    ...turnScope.access,
    workspaceId: turnScope.access.workspaceId,
    userId: turnScope.access.userId,
    assistantId: turnScope.access.assistantId,
    assistantKind: turnScope.access.assistantKind,
    clearance: turnScope.access.clearance!,
    compartments: turnScope.access.compartments === undefined
      ? (() => { throw new Error('execution_context_missing:compartments') })()
      : turnScope.access.compartments,
    mutationCompartments: turnScope.access.mutationCompartments === undefined
      ? (() => { throw new Error('execution_context_missing:mutation_compartments') })()
      : turnScope.access.mutationCompartments,
    projectIds: turnScope.access.projectIds === undefined
      ? (() => { throw new Error('execution_context_missing:project_ids') })()
      : turnScope.access.projectIds,
    visibilityAssistantIds: turnScope.access.visibilityAssistantIds === undefined
      ? (turnScope.access.assistantKind === 'primary' ? null : [turnScope.access.assistantId])
      : turnScope.access.visibilityAssistantIds,
    systemRead: input.surface?.systemRead,
    clientSelfMemory: input.surface?.clientSelfMemory,
  }
  const starting = boundedStartingCeiling(access, input.identity)
  assertDepartmentProjectFloor(resolved, starting)
  if (!nativeStart && policyCurrent && !(await policyCurrent.isCurrent())) throw new AuthorityChangedError()
  const authority = input.sessionAuthority
    ? (deps.createSessionLease ?? createSessionAuthorityLease)({
        starting,
        durableSessionSource: input.identity.kind === 'attended'
          && input.identity.principal.kind === 'workspace_member' && !input.sharedAudience
          && input.lifecycle.channelType === 'web' && input.sessionAuthority.userId === input.userId,
        session: input.sessionAuthority,
        executingAssistantId: input.assistant.id,
        userId: input.userId,
        memberMode: input.memberMode,
        ignoreSessionBinding: input.ignoreSessionBinding,
        systemRead: input.surface?.systemRead,
        nativeSessionCredential: input.nativeSessionCredential,
        credentialCurrent: input.credentialCurrent,
        maximumAccessCurrent: input.maximumAccessCurrent,
        destinationCurrent: input.destinationCurrent,
        recordDestination: input.recordDestination,
        policy: policyCurrent,
      })
    : (deps.createLease ?? createAuthorityLease)(starting, async () => {
        if (input.credentialCurrent && !(await input.credentialCurrent())) return null
        if (input.destinationCurrent && !(await input.destinationCurrent())) return null
      if(input.nativeSessionCredential&&(input.nativeSessionCredential.userId!==input.userId||!await authSessionStore.validateAccess(input.nativeSessionCredential,{touch:false})))return null
        let current = await resolveLive(input, scopeDeps)
        current = input.identity.kind === 'delegated'
          ? intersectAccessCeilings(current, input.identity.parentCeiling)
          : current
        if (!input.maximumAccessCurrent) return current
        const maximum = await input.maximumAccessCurrent()
        return maximum
          ? intersectAccessCeilings(current, { ...maximum, userId: current.userId })
          : null
      }, policyCurrent ? () => policyCurrent.isCurrent() : undefined)

  const result = {
    turnScope,
    executionContext: createExecutionContext({
      identity: input.identity,
      ownership: input.ownership,
      access,
      writeDefaults: input.pinnedWriteDefaults
        ? {
            compartments: input.pinnedWriteDefaults.compartments.filter(value =>
              !room || scopeGrantContains(access.mutationCompartments, [value])),
            projectIds: input.pinnedWriteDefaults.projectIds.filter(value =>
              !room || scopeGrantContains(access.projectIds, [value])),
          }
        : { compartments: turnScope.writeCompartments, projectIds: turnScope.writeProjectIds },
      provenance: input.provenance,
      destination,
      authority,
      lifecycle: input.lifecycle,
      surface: input.surface,
      attribution: input.attribution,
    }),
  }
  if(input.nativeSessionCredential)bindPrivateTranscriptCredential(result.executionContext,input.nativeSessionCredential)
  return result
}

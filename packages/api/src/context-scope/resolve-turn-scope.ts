/**
 * The single trusted Team/Project resolver for every model execution path.
 * It converts authenticated transport/session/key state into one immutable
 * TurnScope before prompt assembly or tool injection.
 *
 * [COMP:api/context-scope-resolver]
 */

import {
  pinAccessCeiling,
  intersectAccessCeilings,
  type AccessCeiling,
} from '@use-brian/agent-runtime/security/access-ceiling.js'
import {
  canonicalScopeGrant,
  ContextScopeAccumulator,
  intersectScopeGrants,
  scopeEvidenceFromRows,
  scopeGrantContains,
  type TurnScope,
  type ScopeGrant,
} from '@use-brian/agent-runtime/security/context-scope.js'
import type { DepartmentReadGrant } from '@use-brian/agent-runtime/security/department-read.js'
import type {
  DerivedWriteEvidence,
  ResourceScope,
  ScopeSource,
} from '@use-brian/agent-runtime/security/derived-scope.js'
import { maxSensitivity, minSensitivity, type Sensitivity } from '@use-brian/agent-runtime/security/sensitivity.js'
import { boundScopeSources } from '@use-brian/agent-runtime/security/source-evidence.js'
import {
  createDbContextScopeStore,
  type ContextScopeStore,
  type ContextTeam,
  type WorkspaceProject,
} from '../db/context-scope-store.js'
import { currentAgentAccess } from '../db/agent-access-context.js'
import { getWorkspaceRoleSystem, resolveOperationCeilingsSystem } from '../db/workspace-store.js'
import { query as systemQuery } from '../db/client.js'
import { loadDepartmentSnapshot, resolveDepartmentReadGrant } from './department-resolver.js'
import { readProjectDepartment } from './project-department.js'
import { classifySession, sessionPolicy, type SessionKindRow } from '../session-kind.js'

export type TurnScopeAssistant = {
  id: string
  workspaceId: string | null
  kind: 'primary' | 'standard' | 'app'
  clearance: Sensitivity
  compartments: ScopeGrant
  defaultCompartments?: string[] | null
  teamScopeMode?: 'legacy' | 'all' | 'assigned'
  defaultWorkspaceGroupId?: string | null
  projectScopeMode?: 'all' | 'assigned'
  defaultProjectId?: string | null
}

export type TurnScopeBinding = {
  contextGroupId?: string | null
  contextProjectId?: string | null
  /** A locked session may continue reading an archived historical context. */
  contextLockedAt?: Date | string | null
}

export type ResolvedTurnScope = TurnScope & {
  activeTeam: Pick<ContextTeam, 'id' | 'name' | 'key' | 'compartmentKey' | 'status'> | null
  activeProject: (Pick<WorkspaceProject, 'id' | 'name' | 'status'> & { departmentId?: string }) | null
}

/** Native transcript stamps follow the conversation's hard boundaries. A
 * Project selected for work grouping is still available to tools as context. */
export function nativeTranscriptWriteScope(
  scope: ResolvedTurnScope,
  session: SessionKindRow & { contextProjectId?: string | null; contextCompartments?: string[] | null },
): ResolvedTurnScope {
  const projectId = session.contextProjectId
  if (!projectId || scope.activeProject?.departmentId) return scope
  const label = `project:${projectId}`
  if (session.contextCompartments?.includes(label)) return scope
  const kind = classifySession(session)
  const policy = sessionPolicy(kind)
  // A room can predate conversion of its Project to shared access. Keep a
  // currently required label even when that older room has no such boundary.
  if (policy.read.rule !== 'owner' && (policy.crossAssistantSend !== 'room'
    || kind.lane !== 'conversation' || !session.contextCompartments
    || scope.access.departmentRead?.projects?.[projectId] || scope.writeCompartments.includes(label))) return scope
  return { ...scope, writeProjectIds: scope.writeProjectIds.filter(id => id !== projectId),
    writeCompartments: scope.writeCompartments.filter(value => value !== label) }
}

export class ContextNotAvailableError extends Error {
  readonly code = 'context_not_available'

  constructor(
    readonly axis: 'workspace' | 'team' | 'project',
    readonly reason:
      | 'not_a_member'
      | 'not_found'
      | 'archived'
      | 'outside_grant'
      | 'assistant_not_participant',
  ) {
    super(reason === 'assistant_not_participant'
      ? 'This assistant is not a participant of the project. Add it on the project\'s Access panel, or choose an assistant that is.'
      : `Requested ${axis} context is not available (${reason}).`)
    this.name = 'ContextNotAvailableError'
  }
}

/**
 * Canonical envelope for newly persisted human/session input. A person's own
 * words belong to the thread's audience, not to whichever assistant answered
 * them: the assistant axis stays null so every assistant the owner addresses
 * in the thread (doc-dock switch, room @mention, a consult carrying the
 * message) may read it (scoped-context.md -> decision D2).
 */
export function sessionMessageInputScope(params: {
  scope: ResolvedTurnScope
  workspaceId: string | null | undefined
  userId: string
  sharedAudience?: boolean
}): ResourceScope | undefined {
  if (!params.workspaceId) return undefined
  return {
    workspaceId: params.workspaceId,
    userId: params.sharedAudience ? null : params.userId,
    assistantId: null,
    // Conversation text has no user-controlled sensitivity selector. Use the
    // resolved execution ceiling as a conservative server-owned floor.
    sensitivity: params.scope.access.clearance ?? 'internal',
    compartments: [...(params.scope.writeCompartments ?? [])],
    projectIds: [...(params.scope.writeProjectIds ?? [])],
  }
}

/**
 * Preserve complete ancestry even when a primary reads several visibility
 * partitions. The transcript target keeps its audience and all label floors;
 * the canonical writer applies deriveWriteScope or refuses an incompatible
 * private source. Empty evidence alone uses a scope-only input envelope.
 */
export function turnOutputWrite(params: {
  producer: string
  accumulator: ContextScopeAccumulator
  envelope: ResourceScope | undefined
}): { derivation: DerivedWriteEvidence; derivationTarget?: ResourceScope } | { scope: ResourceScope } {
  const sources = params.accumulator.evidence.sources ?? []
  if (!params.envelope) {
    return { derivation: { producer: params.producer, sources } }
  }
  const envelope = params.envelope
  const union = (a: readonly string[], b: readonly string[]) => [...new Set([...a, ...b])].sort()
  const target = {
    ...envelope,
    sensitivity: maxSensitivity(envelope.sensitivity, params.accumulator.sensitivity),
    compartments: union(envelope.compartments, params.accumulator.compartments),
    projectIds: union(envelope.projectIds, params.accumulator.projectIds),
  }
  return sources.length
    ? { derivation: { producer: params.producer, sources }, derivationTarget: target }
    : { scope: target }
}

export type ResolveTurnScopeInput = {
  userId: string
  assistant: TurnScopeAssistant
  workspaceId?: string | null
  session?: TurnScopeBinding
  key?: TurnScopeBinding
  /** Trusted public-share/key lanes may intentionally publish assistant scope. */
  memberMode?: 'enforce' | 'assistant' | 'member' | 'external'
  /** The recipient envelope, not the storage session, owns shared-provider scope. */
  ignoreSessionBinding?: boolean
  systemRead?: boolean
}

export type ScopeAuthorityFacts = {
  assistant: {teamGrant: ScopeGrant; projectGrant: ScopeGrant} | null
  team: Pick<ContextTeam, 'id' | 'name' | 'key' | 'compartmentKey' | 'status' | 'readBundle'> | null
  project: Pick<WorkspaceProject, 'id' | 'name' | 'status' | 'shared'> | null
}

export type ResolveTurnScopeDeps = {
  /** Complete current authority tuple; no store fallback is permitted. */
  scopeFacts?: ScopeAuthorityFacts
  store?: ContextScopeStore
  readProjectDepartment?: typeof readProjectDepartment
  resolveReadCeilings?: typeof resolveOperationCeilingsSystem
  resolveWorkspaceRole?: typeof getWorkspaceRoleSystem
  /** Permission model v2 snapshot reads, for a workspace whose flag is on. Defaults to the database. */
  departmentRead?: { query: <R>(sql: string, values: unknown[]) => Promise<{ rows: R[] }>; now?: () => Date;
    /** Fresh facts from the session renewal statement, never a previous boundary. */
    facts?: {workspaceId:string;userId:string;assistantId:string;loaded:Awaited<ReturnType<typeof loadDepartmentSnapshot>>} }
}

function selectedBinding(input: ResolveTurnScopeInput): {
  groupId: string | null
  projectId: string | null
  historical: boolean
} {
  if (input.ignoreSessionBinding) {
    return { groupId: null, projectId: null, historical: false }
  }
  // Presence matters: an existing legacy session/key with explicit NULL is
  // company-wide and must not begin inheriting a newly configured assistant
  // default after the fact.
  if (input.session !== undefined) {
    return {
      groupId: input.session.contextGroupId ?? null,
      projectId: input.session.contextProjectId ?? null,
      historical: input.session.contextLockedAt != null,
    }
  }
  if (input.key !== undefined) {
    return {
      groupId: input.key.contextGroupId ?? null,
      projectId: input.key.contextProjectId ?? null,
      historical: false,
    }
  }
  return {
    groupId: input.assistant.defaultWorkspaceGroupId ?? null,
    projectId: input.assistant.defaultProjectId ?? null,
    historical: false,
  }
}

function requireActiveOrHistorical(
  axis: 'team' | 'project',
  status: 'active' | 'archived',
  historical: boolean,
): void {
  if (status === 'archived' && !historical) {
    throw new ContextNotAvailableError(axis, 'archived')
  }
}

/** A nested execution may narrow the caller projection but cannot replace it. */
export function withinExecutingCaller(scope:ResolvedTurnScope):ResolvedTurnScope {
  const parent=currentAgentAccess()
  if(!parent)return scope
  const own=pinAccessCeiling(scope.access)
  const bounded=intersectAccessCeilings(own,{
    ...own,
    workspaceId:parent.workspaceId??own.workspaceId,userId:parent.userId??own.userId,
    departmentRead:parent.departmentRead,
    clearance:parent.clearance,
    compartments:parent.compartments===undefined?own.compartments:parent.compartments,
    mutationCompartments:parent.mutationCompartments===undefined?own.mutationCompartments:parent.mutationCompartments,
    projectIds:parent.projectIds===undefined?own.projectIds:parent.projectIds,
    visibilityAssistantIds:parent.visibilityAssistantIds===undefined?own.visibilityAssistantIds:parent.visibilityAssistantIds,
  })
  assertDepartmentProjectFloor(scope, bounded)
  return {...scope,access:{...scope.access,...bounded},effectiveCompartments:bounded.compartments,effectiveProjectIds:bounded.projectIds}
}

/** A projection may refuse a departmental Project, but cannot erase its
 * native write floor or turn a room into a less restricted destination. */
export function assertDepartmentProjectFloor(scope: ResolvedTurnScope, ceiling: AccessCeiling): void {
  const project = scope.activeProject
  if (!project?.departmentId) return
  const grant = ceiling.departmentRead
  const department = project.departmentId
  if (grant?.contextDepartment !== department || !grant.departments[department]
    || grant.projects?.[project.id] !== 'member'
    || (grant.binding !== null && ![department, project.id].every(id => grant.binding!.includes(id)))
    || !scopeGrantContains(ceiling.mutationCompartments, [`team:${department}`, `project:${project.id}`])
    || !scopeGrantContains(ceiling.projectIds, [project.id])) {
    throw new ContextNotAvailableError('project', 'outside_grant')
  }
}

/**
 * Resolve a turn once. No caller may broaden, reinterpret, or recompute the
 * returned grants; downstream code receives `scope.access` and the same write
 * defaults/accumulator.
 */
export async function resolveTurnScopeSystem(
  input: ResolveTurnScopeInput,
  deps: ResolveTurnScopeDeps = {},
): Promise<ResolvedTurnScope> {
  return resolveScope(input, deps, withinExecutingCaller)
}

/**
 * The same resolution as `resolveTurnScopeSystem` without the executing
 * caller's ambient projection (`withinExecutingCaller`). A lease pins and
 * renews through this, so the two comparisons see the same facts under the
 * same scope wherever the check runs: a narrower call-site projection, such as
 * a shared room's audience around a tool call, is not revocation. Authority
 * metadata only; never used to read content or to widen an execution.
 */
export async function resolveTurnScopeMetadataSystem(
  input: ResolveTurnScopeInput,
  deps: ResolveTurnScopeDeps = {},
): Promise<ResolvedTurnScope> {
  return resolveScope(input, deps, scope => scope)
}

/** Authority metadata only: lease renewal must not mistake inherited narrowing for revocation. */
export async function resolveLiveAccessCeilingSystem(
  input: ResolveTurnScopeInput,
  deps: ResolveTurnScopeDeps = {},
): Promise<AccessCeiling> {
  const strictDeps: ResolveTurnScopeDeps = {
    ...deps,
    resolveReadCeilings: deps.resolveReadCeilings ?? ((userId, workspaceId, clearance, compartments) =>
      resolveOperationCeilingsSystem(userId, workspaceId, clearance, compartments, true)),
  }
  const memberMode = input.memberMode === 'assistant' || input.memberMode === 'external'
    ? input.memberMode
    : 'member'
  const { access } = await resolveScope({ ...input, memberMode }, strictDeps, scope => scope)
  return pinAccessCeiling(access)
}

async function resolveScope(
  input: ResolveTurnScopeInput,
  deps: ResolveTurnScopeDeps,
  applyProjection: (scope: ResolvedTurnScope) => ResolvedTurnScope,
): Promise<ResolvedTurnScope> {
  const workspaceId = input.workspaceId ?? input.assistant.workspaceId
  const resolveReadCeilings = deps.resolveReadCeilings ?? resolveOperationCeilingsSystem
  const externalPrincipal = input.memberMode === 'external'
  // External channel principals never inherit a workspace member's saved
  // Team/Project selection. Legacy sessions created before strict guest
  // authority may still carry those ids; treating them as a requested binding
  // bricks the public guest lane and, worse, makes session metadata look like a
  // grant. Their effective scope is always public General.
  const binding = externalPrincipal
    ? { groupId: null, projectId: null, historical: false }
    : selectedBinding(input)

  if (!workspaceId) {
    return applyProjection({
      access: {
        workspaceId: '',
        userId: input.userId,
        assistantId: input.assistant.id,
        assistantKind: input.assistant.kind,
        clearance: input.assistant.clearance,
        compartments: input.assistant.compartments,
        mutationCompartments: input.assistant.compartments,
        projectIds: null,
        systemRead: input.systemRead,
      },
      activeGroupId: null,
      activeProjectId: null,
      effectiveCompartments: input.assistant.compartments,
      effectiveProjectIds: null,
      writeCompartments: [...new Set(input.assistant.defaultCompartments ?? [])].sort(),
      writeProjectIds: [],
      activeTeam: null,
      activeProject: null,
    })
  }

  if (input.assistant.workspaceId !== workspaceId) {
    throw new ContextNotAvailableError('workspace', 'not_found')
  }

  const oldCeilings = input.memberMode === 'assistant'
    ? {
        clearance: input.assistant.clearance,
        mutationCompartments: input.assistant.teamScopeMode === 'all' ? null : input.assistant.compartments,
        compartments: input.assistant.teamScopeMode === 'all'
          ? null as ScopeGrant
          : input.assistant.compartments,
      }
    : externalPrincipal
      ? await (async () => {
          const role = await (deps.resolveWorkspaceRole ?? getWorkspaceRoleSystem)(
            input.userId,
            workspaceId,
            true,
          )
          if (role !== null) throw new Error('authority_unavailable')
          return {
            clearance: 'public' as const,
            compartments: [] as string[],
            mutationCompartments: [] as string[],
          }
        })()
      : input.memberMode === 'member'
        ? await resolveReadCeilings(
          input.userId,
          workspaceId,
          input.assistant.clearance,
          input.assistant.teamScopeMode === 'all' ? null : input.assistant.compartments,
          true,
        )
        : await resolveReadCeilings(
          input.userId,
          workspaceId,
          input.assistant.clearance,
          input.assistant.teamScopeMode === 'all' ? null : input.assistant.compartments,
        )


  // The legacy fused resolver returns the empty grant for non-members. That is
  // a valid external-client projection, so the typed membership refusal is
  // reserved for assigned-Team resolution where membership is authority.
  if (oldCeilings.mutationCompartments === undefined) throw new Error('authority_unavailable')
  let effectiveCompartments = canonicalScopeGrant(oldCeilings.compartments)
  let mutationCompartments = intersectScopeGrants(effectiveCompartments,
    canonicalScopeGrant(oldCeilings.mutationCompartments))
  let assistantProjectGrant: ScopeGrant = externalPrincipal ? [] : null
  const needsStore =
    input.assistant.teamScopeMode === 'assigned'
    || input.assistant.projectScopeMode === 'assigned'
    || binding.groupId !== null
    || binding.projectId !== null
  const store = needsStore ? (deps.store ?? createDbContextScopeStore()) : deps.store

  if (input.assistant.teamScopeMode === 'assigned') {
    const principal = deps.scopeFacts ? deps.scopeFacts.assistant : await store!.resolveAssistantPrincipalSystem(input.assistant.id, workspaceId)
    if (!principal) throw new ContextNotAvailableError('workspace', 'not_found')
    effectiveCompartments = intersectScopeGrants(effectiveCompartments, principal.teamGrant)
    mutationCompartments = intersectScopeGrants(mutationCompartments, principal.teamGrant)
    assistantProjectGrant = externalPrincipal ? [] : principal.projectGrant
  } else if (input.assistant.projectScopeMode === 'assigned') {
    const principal = deps.scopeFacts ? deps.scopeFacts.assistant : await store!.resolveAssistantPrincipalSystem(input.assistant.id, workspaceId)
    if (!principal) throw new ContextNotAvailableError('workspace', 'not_found')
    assistantProjectGrant = externalPrincipal ? [] : principal.projectGrant
  }

  const flagged = oldCeilings as { departmentReadV2?: boolean; departmentQuery?: typeof systemQuery }
  const lookupDepartment = (projectId: string) => (deps.readProjectDepartment ?? readProjectDepartment)(
    workspaceId, projectId, flagged.departmentQuery)
  // A recipient may replace a legacy storage selection, but cannot erase a
  // departmental Project boundary. External principals cannot act in it either.
  const ignoredProject = externalPrincipal || input.ignoreSessionBinding
    ? selectedBinding({ ...input, ignoreSessionBinding: false }).projectId : null
  if (ignoredProject && await lookupDepartment(ignoredProject)) {
    throw new ContextNotAvailableError('project', 'outside_grant')
  }

  let activeTeam: ResolvedTurnScope['activeTeam'] = null
  if (binding.groupId) {
    const team = deps.scopeFacts ? deps.scopeFacts.team : await store!.getTeamSystem(workspaceId, binding.groupId)
    if (!team || team.id !== binding.groupId) throw new ContextNotAvailableError('team', 'not_found')
    requireActiveOrHistorical('team', team.status, binding.historical)
    if (!scopeGrantContains(effectiveCompartments, [team.compartmentKey])) {
      throw new ContextNotAvailableError('team', 'outside_grant')
    }
    effectiveCompartments = intersectScopeGrants(effectiveCompartments, team.readBundle)
    mutationCompartments = intersectScopeGrants(mutationCompartments, team.readBundle)
    activeTeam = {
      id: team.id,
      name: team.name,
      key: team.key,
      compartmentKey: team.compartmentKey,
      status: team.status,
    }
  }

  let activeProject: ResolvedTurnScope['activeProject'] = null
  let effectiveProjectIds = canonicalScopeGrant(assistantProjectGrant)
  // A shared Project (project-shared-spaces.md) is governed by its roster, not
  // by the legacy assistant Project focus grant; admission is checked below
  // against the v2 grant.
  let sharedProject = false
  let projectDepartmentId: string | null = null
  if (binding.projectId) {
    const project = deps.scopeFacts ? deps.scopeFacts.project : await store!.getProjectSystem(workspaceId, binding.projectId)
    if (!project || project.id !== binding.projectId) throw new ContextNotAvailableError('project', 'not_found')
    const department = await lookupDepartment(project.id)
    if (department === undefined) throw new ContextNotAvailableError('project', 'not_found')
    sharedProject = project.shared === true
    if (department) {
      if (project.status !== 'active' || !department.active) throw new ContextNotAvailableError('project', 'archived')
      if (!sharedProject || !flagged.departmentReadV2 || input.systemRead
        || (binding.groupId !== null && binding.groupId !== department.id)) {
        throw new ContextNotAvailableError('project', 'outside_grant')
      }
      projectDepartmentId = department.id
    }
    requireActiveOrHistorical('project', project.status, binding.historical)
    if (!sharedProject && !scopeGrantContains(assistantProjectGrant, [project.id])) {
      throw new ContextNotAvailableError('project', 'outside_grant')
    }
    effectiveProjectIds = sharedProject ? [project.id] : intersectScopeGrants(assistantProjectGrant, [project.id])
    activeProject = { id: project.id, name: project.name, status: project.status,
      ...(projectDepartmentId ? { departmentId: projectDepartmentId } : {}) }
  }

  // Permission model v2: the membership read above also reports the
  // workspace's v2 flag. For a flagged workspace the read grant is computed
  // from edges and base clearance alone (resolveDepartmentGrant) and decides
  // every read; the legacy-shaped ceilings stay on `access` only as the
  // compatibility envelope persisted by workflow authority and authority
  // leases, until Phases 3-5 move those to the grant.
  if (projectDepartmentId && deps.scopeFacts && !deps.departmentRead?.facts) throw new Error('authority_unavailable')
  let departmentRead = flagged.departmentReadV2
    ? await resolveDepartmentGrant(input, workspaceId, projectDepartmentId ?? binding.groupId, deps.departmentRead
      ?? { query: (flagged.departmentQuery ?? systemQuery) as <R>(sql: string, values: unknown[]) => Promise<{ rows: R[] }> })
    : undefined
  if (projectDepartmentId && activeProject) {
    const department = projectDepartmentId
    const project = activeProject.id
    const tier = departmentRead?.departments[department]
    // No assistant-less probe, owner oversight, temporary legacy grant or
    // published surface can substitute for the two live edge pairs.
    if (!tier || departmentRead?.assistantId !== input.assistant.id || departmentRead.projects?.[project] !== 'member') {
      throw new ContextNotAvailableError('project', 'outside_grant')
    }
    const teamLabel = `team:${department}`
    // Never add a Team label to a legacy/native ceiling that refused it.
    if (!scopeGrantContains(mutationCompartments, [teamLabel])) {
      throw new ContextNotAvailableError('project', 'outside_grant')
    }
    const labels = [`project:${project}`, teamLabel]
    const clearance = minSensitivity(oldCeilings.clearance, departmentRead.base, tier)
    departmentRead = { ...departmentRead, base: clearance, cap: clearance,
      departments: { [department]: clearance }, projects: { [project]: 'member' },
      // SQL RLS recomputes depths from live edges, not these in-memory maps.
      binding: [department, project].sort(),
    }
    return applyProjection({
      access: { workspaceId, userId: input.userId, assistantId: input.assistant.id,
        assistantKind: input.assistant.kind, clearance, compartments: labels,
        mutationCompartments: labels, projectIds: [project], departmentRead },
      activeGroupId: activeTeam?.id ?? null, activeProjectId: project,
      effectiveCompartments: labels, effectiveProjectIds: [project],
      writeCompartments: labels, writeProjectIds: [project], activeTeam, activeProject,
    })
  }
  // Shared Project admission: the bound Project must be admitted for (P, A);
  // its label joins the write stamp only for a member (oversight never writes).
  const projectAdmission = sharedProject && activeProject ? departmentRead?.projects?.[activeProject.id] : undefined
  if (sharedProject && !projectAdmission) {
    // Actionable setup (§4 "Assistants"): name the missing assistant
    // membership instead of an unexplained refusal.
    const query = (deps.departmentRead?.query ?? flagged.departmentQuery ?? systemQuery) as <R>(sql: string, values: unknown[]) => Promise<{ rows: R[] }>
    // Missing shared-Project admission is already authoritative. Diagnostics
    // must not reopen the database from a complete lease snapshot.
    if (deps.scopeFacts) throw new ContextNotAvailableError('project', 'outside_grant')
    const people = await query<{ human: boolean; assistant: boolean }>(
      `SELECT project_member_live($1,'user',$2) OR EXISTS (SELECT 1 FROM workspace_members m WHERE m.workspace_id=$4 AND m.user_id=$2 AND m.role='owner') AS human,
              project_member_live($1,'assistant',$3) AS assistant`, [activeProject!.id, input.userId, input.assistant.id, workspaceId]).catch(() => ({ rows: [] }))
    const row = people.rows[0]
    throw new ContextNotAvailableError('project', row?.human && !row.assistant ? 'assistant_not_participant' : 'outside_grant')
  }
  // Keep the legacy-shaped envelope consistent: a finite compartment ceiling
  // names every admitted Project label, so it never fails closed by accident.
  const projectLabels = (level: 'read' | 'mutation') => Object.entries(departmentRead?.projects ?? {})
    .filter(([, admission]) => level === 'read' || admission === 'member').map(([id]) => `project:${id}`)
  if (effectiveCompartments !== null) effectiveCompartments = canonicalScopeGrant([...effectiveCompartments, ...projectLabels('read')])
  if (mutationCompartments !== null) mutationCompartments = canonicalScopeGrant([...mutationCompartments, ...projectLabels('mutation')])
  return applyProjection({
    access: {
      workspaceId,
      userId: input.userId,
      assistantId: input.assistant.id,
      assistantKind: input.assistant.kind,
      clearance: oldCeilings.clearance,
      compartments: effectiveCompartments,
      mutationCompartments,
      projectIds: effectiveProjectIds,
      systemRead: input.systemRead,
      ...(departmentRead ? { departmentRead } : {}),
    },
    activeGroupId: activeTeam?.id ?? null,
    activeProjectId: activeProject?.id ?? null,
    effectiveCompartments,
    effectiveProjectIds,
    writeCompartments: externalPrincipal
      ? []
      : [...new Set([
          ...(activeTeam ? [activeTeam.compartmentKey] : [...(input.assistant.defaultCompartments ?? [])]),
          ...(projectAdmission === 'member' && activeProject ? [`project:${activeProject.id}`] : []),
        ])].sort(),
    writeProjectIds: externalPrincipal ? [] : activeProject ? [activeProject.id] : [],
    activeTeam,
    activeProject,
  })
}

/**
 * Permission model v2 read grant (workspace flag on): edges and base clearance
 * only, through the reference predicate. No role universe, read bundle, read
 * grant, manager, access or classification mode, Team scope mode or readiness
 * constant is an input. The bound department is ctx.department; an issued
 * anonymous surface acts as (issuer, A) capped at A's clearance (K3); an
 * external principal is anonymous.
 */
async function resolveDepartmentGrant(
  input: ResolveTurnScopeInput,
  workspaceId: string,
  contextDepartment: string | null,
  deps: NonNullable<ResolveTurnScopeDeps['departmentRead']>,
): Promise<DepartmentReadGrant> {
  const external = input.memberMode === 'external'
  // resolveScope already refused an assistant from another workspace, so an
  // id with no assistant row here is a member-only probe (access inspection
  // passes the member's own id): no assistant acts, identity in min().
  const facts=deps.facts
  if(facts&&(facts.workspaceId!==workspaceId||facts.userId!==input.userId||facts.assistantId!==input.assistant.id))throw new Error('authority_unavailable')
  const acting = facts ? true : (await deps.query<{ id: string }>('SELECT id FROM assistants WHERE id = $1 AND workspace_id = $2',
    [input.assistant.id, workspaceId])).rows.length > 0
  const read = {
    workspaceId,
    userId: input.userId,
    assistantId: acting ? input.assistant.id : null,
    contextDepartment,
    credential: input.memberMode === 'assistant' ? { cap: input.assistant.clearance, binding: null } : null,
  }
  const loaded = facts?.loaded ?? await loadDepartmentSnapshot(deps.query, read)
  const principal = external ? { kind: 'anonymous' as const, id: 'anonymous' } : loaded.principal
  return resolveDepartmentReadGrant(loaded.snapshot, principal, read, deps.now?.() ?? new Date())
}

/**
 * D18 relevance (project-shared-spaces.md -> "Turn scope, relevance and
 * delivery"): automatic context (soul, identity, memory index, workspace
 * memories, file index) reads only the turn's bound shared Project. A person
 * admitted to Projects A and B still sees both on explicit reads, but a turn
 * about A never has B's material injected. Narrowing only ever removes
 * Project admission, so it cannot widen anything.
 */
export function automaticContextAccess<T extends Pick<ResolvedTurnScope, 'access'>['access']>(access: T, activeProjectId: string | null): T {
  access = { ...access, memoryContext: { ...(access as import('@use-brian/agent-runtime/security/access-context.js').AccessContext).memoryContext, ...(activeProjectId ? { projectId: activeProjectId } : {}) } }
  const grant = access.departmentRead
  if (!grant?.projects) return access
  const kept = Object.fromEntries(Object.entries(grant.projects).filter(([id]) => id === activeProjectId))
  const { projects: _all, ...rest } = grant
  return { ...access, departmentRead: Object.keys(kept).length ? { ...rest, projects: kept } : rest }
}

/**
 * Destination audience of a shared Project room (D24, §15.2 item 5): the
 * answer is shown to every participant, so the turn reads only what that
 * audience can read. Department admissions are dropped (a Department source
 * is excluded before generation, never routed into the room), only the room's
 * own Project stays admitted, and General reads are capped at the room's read
 * floor. A person who needs a Department source uses a private chat. Only
 * ever narrows.
 */
export function projectRoomAudienceCeiling<T extends Pick<AccessCeiling, 'departmentRead'>>(
  access: T,
  room: { contextCompartments?: readonly string[] | null; effectiveClearance?: string | null } | null | undefined,
): T {
  const grant = access.departmentRead
  const project = (room?.contextCompartments ?? []).find(label => label.startsWith('project:'))?.slice(8)
  if (!grant || !project) return access
  const admitted = grant.projects?.[project]
  const floor = room?.effectiveClearance
  const ranks = { public: 1, internal: 2, confidential: 3 } as const
  const base = floor && floor in ranks && ranks[floor as keyof typeof ranks] < ranks[grant.base] ? floor as typeof grant.base : grant.base
  const { projects: _all, ...rest } = grant
  const department = grant.contextDepartment
  const nativeRoom = department && room?.contextCompartments?.includes(`team:${department}`)
    && grant.binding !== null && grant.binding.includes(department) && grant.binding.includes(project)
  const tier = nativeRoom && department ? grant.departments[department] : null
  const departments = tier && department ? { [department]: floor && floor in ranks && ranks[floor as keyof typeof ranks] < ranks[tier]
    ? floor as typeof tier : tier } : {}
  return { ...access, departmentRead: { ...rest, base, departments, ...(admitted ? { projects: { [project]: admitted } } : {}) } }
}

/** Trusted prompt fact; empty for a legacy company-wide turn. */
export function formatActiveWorkspaceContext(scope: ResolvedTurnScope): string {
  if (!scope.activeTeam && !scope.activeProject) return ''
  const lines = ['# Active workspace context']
  if (scope.activeTeam) {
    lines.push(`Team: ${scope.activeTeam.name} (required scope: ${scope.activeTeam.key})`)
  }
  if (scope.activeProject) lines.push(`Project: ${scope.activeProject.name}`)
  lines.push('Boundary: Only Workspace General plus rows within these scopes are available.')
  return lines.join('\n')
}

/**
 * Note automatic (non-tool) context after its access-filtered rows have been
 * selected for the prompt. Callers pass exactly the surfaced rows, never the
 * pre-filter candidate pool.
 */
export function noteAutomaticScopeEvidence(
  accumulator: ContextScopeAccumulator,
  rows: readonly unknown[],
): void {
  // These rows come directly from access-filtered readers. Never recurse into
  // arbitrary content looking for canonical IDs or accept model citations.
  for (const row of rows) {
    accumulator.note(scopeEvidenceFromRows([row]))
    if (!row || typeof row !== 'object' || boundScopeSources(row).length) continue
    const source = (row as { scopeSource?: ScopeSource }).scopeSource
    if (source) accumulator.noteSource(source)
  }
}

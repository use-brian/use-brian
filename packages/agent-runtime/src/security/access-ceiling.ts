import { WorkspaceCredentialDelegationSchema } from './workspace-delegation.js'
import { intersectDepartmentReadGrants, type DepartmentReadGrant } from './department-read.js'
import type { AccessContext } from './access-context.js'
import type { ResourceScope } from './derived-scope.js'
import { intersectScopeGrants, scopeGrantContains, type ScopeGrant } from './context-scope.js'
import { isSensitivity, minSensitivity, RANK, type Sensitivity } from './sensitivity.js'

/** Trusted server snapshot. Null is explicit universe; no axis may be absent. */
export type AccessCeiling = {
  workspaceId: string
  userId: string
  clearance: Sensitivity
  compartments: ScopeGrant
  mutationCompartments: ScopeGrant
  projectIds: ScopeGrant
  visibilityAssistantIds: ScopeGrant
  departmentRead?: DepartmentReadGrant
}

type AccessScopeFailure = 'workspace' | 'user_visibility' | 'assistant_visibility' | 'clearance' | 'teams' | 'projects'

/** One envelope's visibility, judged alone against the receiver. */
export function accessScopeVisibilityFailure(scope: ResourceScope, ceiling: AccessCeiling): AccessScopeFailure | null {
  if (scope.workspaceId !== ceiling.workspaceId) return 'workspace'
  if (scope.userId !== null && scope.userId !== ceiling.userId) return 'user_visibility'
  if (scope.assistantId !== null && !scopeGrantContains(ceiling.visibilityAssistantIds, [scope.assistantId])) {
    return 'assistant_visibility'
  }
  return null
}

export function accessScopeLabelFailure(
  labels: Pick<ResourceScope, 'sensitivity' | 'compartments' | 'projectIds'>,
  ceiling: AccessCeiling,
): AccessScopeFailure | null {
  if (!scopeGrantContains(ceiling.projectIds, labels.projectIds)) return 'projects'
  const v2=ceiling.departmentRead
  if(v2){
    const departments=labels.compartments.filter(label=>label.startsWith('team:')).map(label=>label.slice(5))
    if(departments.some(id=>!Object.hasOwn(v2.departments,id)
      || v2.contextDepartment!==null && v2.contextDepartment!==id
      || v2.binding!==null && !v2.binding.includes(id)))return 'teams'
    // Shared Project labels: admitted for this ceiling (member or read
    // oversight) and inside a credential binding; never a tier.
    const projects=labels.compartments.filter(label=>label.startsWith('project:')).map(label=>label.slice(8))
    if(projects.some(id=>!v2.projects?.[id] || v2.binding!==null && !v2.binding.includes(id)))return 'teams'
    if(RANK[labels.sensitivity]>RANK[v2.cap??'confidential']
      || (departments.length===0 ? RANK[labels.sensitivity]>RANK[v2.base]
        : departments.some(id=>RANK[labels.sensitivity]>RANK[v2.departments[id]])))return 'clearance'
    return null
  }
  if (RANK[labels.sensitivity] > RANK[ceiling.clearance]) return 'clearance'
  // A legacy ceiling has no Project admission, even as a universe grant.
  if (labels.compartments.some(label => label.startsWith('project:'))) return 'teams'
  if (!scopeGrantContains(ceiling.compartments, labels.compartments)) return 'teams'
  return null
}

/** Durable consent captured from an attended authoring turn. */
export type AuthoringAuthority = {
  workspaceDelegation?: import('./workspace-delegation.js').WorkspaceCredentialDelegation
  version: 1
  assistantId: string
  ceiling: AccessCeiling
}

function grant(value: unknown): ScopeGrant {
  if(value===null)return null
  if(!Array.isArray(value)||value.some(v=>typeof v!=='string'||!v.trim()))throw new Error('access_ceiling_missing')
  return [...new Set(value)].sort()
}

export function pinAccessCeiling(context: AccessContext): AccessCeiling {
  if(typeof context.workspaceId!=='string'||!context.userId||!context.assistantId
    ||!['primary','standard','app'].includes(context.assistantKind)||!isSensitivity(context.clearance)) {
    throw new Error('access_ceiling_missing')
  }
  return {
    workspaceId:context.workspaceId,userId:context.userId,clearance:context.clearance,
    ...departmentSnapshot(context.departmentRead, context),
    compartments:grant(context.compartments),
    mutationCompartments:intersectScopeGrants(grant(context.compartments),grant(context.mutationCompartments===undefined?context.compartments:context.mutationCompartments)),
    projectIds:grant(context.projectIds),
    visibilityAssistantIds:intersectScopeGrants(
      context.assistantKind==='primary'?null:[context.assistantId],
      context.visibilityAssistantIds===undefined?null:grant(context.visibilityAssistantIds),
    ),
  }
}

export function pinAuthoringAuthority(context: AccessContext): AuthoringAuthority {
  return { version: 1, assistantId: context.assistantId, ceiling: pinAccessCeiling(context) }
}

/** Parse persisted JSON without accepting partial or model-authored authority. */
export function parseAuthoringAuthority(value: unknown): AuthoringAuthority | null {
  if (!value || typeof value !== 'object') return null
  const candidate = value as { version?: unknown; assistantId?: unknown; ceiling?: unknown; workspaceDelegation?: unknown }
  if (candidate.version !== 1 || typeof candidate.assistantId !== 'string' || !candidate.assistantId) return null
  if (!candidate.ceiling || typeof candidate.ceiling !== 'object') return null
  const ceiling = candidate.ceiling as AccessCeiling
  try {
    if (!ceiling.workspaceId || !ceiling.userId || !isSensitivity(ceiling.clearance)) return null
    const normalized: AccessCeiling = {
      ...departmentSnapshot(ceiling.departmentRead, ceiling),
      workspaceId: ceiling.workspaceId,
      userId: ceiling.userId,
      clearance: ceiling.clearance,
      compartments: grant(ceiling.compartments),
      mutationCompartments: grant(ceiling.mutationCompartments),
      projectIds: grant(ceiling.projectIds),
      visibilityAssistantIds: grant(ceiling.visibilityAssistantIds),
    }
    const parent = candidate.workspaceDelegation === undefined ? undefined : WorkspaceCredentialDelegationSchema.parse(candidate.workspaceDelegation)
    if (parent && (parent.userId !== normalized.userId || parent.workspaceId !== normalized.workspaceId)) return null
    return { version: 1, assistantId: candidate.assistantId, ceiling: normalized, ...(parent ? { workspaceDelegation: parent } : {}) }
  } catch {
    return null
  }
}

export function intersectAccessCeilings(a: AccessCeiling,b: AccessCeiling): AccessCeiling {
  if(a.workspaceId!==b.workspaceId||a.userId!==b.userId)throw new Error('access_actor_mismatch')
  if(!isSensitivity(a.clearance)||!isSensitivity(b.clearance))throw new Error('access_ceiling_missing')
  return {workspaceId:a.workspaceId,userId:a.userId,clearance:minSensitivity(a.clearance,b.clearance),
    ...intersectDepartments(a,b),
    compartments:intersectScopeGrants(grant(a.compartments),grant(b.compartments)),
    mutationCompartments:intersectScopeGrants(grant(a.mutationCompartments),grant(b.mutationCompartments),grant(a.compartments),grant(b.compartments)),
    projectIds:intersectScopeGrants(grant(a.projectIds),grant(b.projectIds)),
    visibilityAssistantIds:intersectScopeGrants(grant(a.visibilityAssistantIds),grant(b.visibilityAssistantIds)),
  }
}

/** Used after re-resolution: a broader current grant never widens a running turn. */
export function accessCeilingContains(current:AccessCeiling,starting:AccessCeiling):boolean {
  if(starting.departmentRead && (!current.departmentRead || !departmentContains(current.departmentRead,starting.departmentRead)))return false
  const narrowed=intersectAccessCeilings(current,starting)
  const contains=(a:ScopeGrant,b:ScopeGrant)=>a===null?b===null:b!==null&&a.length===b.length&&a.every(v=>b.includes(v))
  return RANK[narrowed.clearance]>=RANK[starting.clearance]
    &&contains(narrowed.compartments,grant(starting.compartments))
    &&contains(narrowed.mutationCompartments,grant(starting.mutationCompartments))
    &&contains(narrowed.projectIds,grant(starting.projectIds))
    &&contains(narrowed.visibilityAssistantIds,grant(starting.visibilityAssistantIds))
}

/** Validate persisted authority as strictly as the legacy axes, and detach it. */
function departmentSnapshot(value: DepartmentReadGrant | undefined, actor: {workspaceId:string;userId:string}): {departmentRead?:DepartmentReadGrant} {
  if(value===undefined)return {}
  if(!value || value.workspaceId!==actor.workspaceId || value.userId!==actor.userId
    || !(value.assistantId===null || typeof value.assistantId==='string' && value.assistantId.length>0)
    || !isSensitivity(value.base) || !(value.cap===null || isSensitivity(value.cap))
    || !(value.contextDepartment===null || typeof value.contextDepartment==='string' && value.contextDepartment.length>0)
    || !value.departments || typeof value.departments!=='object' || Array.isArray(value.departments)
    || Object.entries(value.departments).some(([id,tier])=>!id || !isSensitivity(tier))
    || value.projects!==undefined && (!value.projects || typeof value.projects!=='object' || Array.isArray(value.projects)
      || Object.entries(value.projects).some(([id,level])=>!id || (level!=='member' && level!=='oversight'))))throw new Error('access_ceiling_missing')
  return {departmentRead:{...value,departments:{...value.departments},binding:grant(value.binding),
    ...(value.projects!==undefined?{projects:{...value.projects}}:{})}}
}

function intersectDepartments(a:AccessCeiling,b:AccessCeiling):{departmentRead?:DepartmentReadGrant} {
  const first=departmentSnapshot(a.departmentRead,a).departmentRead
  const second=departmentSnapshot(b.departmentRead,b).departmentRead
  if(first && second)return {departmentRead:intersectDepartmentReadGrants(first,second)}
  const v2=first??second
  if(!v2)return {}
  const legacy=first?b:a
  const departments=Object.fromEntries(Object.entries(v2.departments)
    .filter(([id])=>legacy.compartments===null || legacy.compartments.includes(`team:${id}`))
    .map(([id,tier])=>[id,minSensitivity(tier,legacy.clearance)]))
  // A finite legacy ceiling admits a shared Project only when it names its label.
  const projects=Object.fromEntries(Object.entries(v2.projects??{})
    .filter(([id])=>legacy.compartments===null || legacy.compartments.includes(`project:${id}`)))
  return {departmentRead:{...v2,base:minSensitivity(v2.base,legacy.clearance),departments,projects}}
}

function departmentContains(current:DepartmentReadGrant,starting:DepartmentReadGrant):boolean {
  if(current.workspaceId!==starting.workspaceId || current.userId!==starting.userId)return false
  const rank=(g:DepartmentReadGrant,tier:Sensitivity)=>RANK[minSensitivity(tier,g.cap??'confidential')]
  const reachable=(g:DepartmentReadGrant,id:string)=>
    (g.contextDepartment===null || g.contextDepartment===id) && (g.binding===null || g.binding.includes(id))
  if(rank(current,current.base)<rank(starting,starting.base))return false
  // Every starting Project must remain admitted at an equal or stronger level.
  const level=(value:string|undefined)=>value==='member'?2:value==='oversight'?1:0
  if(Object.entries(starting.projects??{}).some(([id,admission])=>
    (starting.binding===null || starting.binding.includes(id)) && level(current.projects?.[id])<level(admission)))return false
  return Object.entries(starting.departments).every(([id,tier])=>!reachable(starting,id)
    || reachable(current,id) && Object.hasOwn(current.departments,id) && rank(current,current.departments[id])>=rank(starting,tier))
}

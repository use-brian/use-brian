/** Current human context for independently deployed services. [COMP:api/external-services] */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { DepartmentReadGrant } from '@use-brian/agent-runtime/security/department-read.js'
import type { Sensitivity } from '@use-brian/agent-runtime/security/sensitivity.js'
import { query } from '../db/client.js'
import { createDbOAuthAuthorizationStore, parseOAuthBearerToken } from '../db/oauth-authorization-store.js'
import { verifySecret } from '../db/api-key-store.js'
import { decodeDepartmentSnapshot, resolveDepartmentReadGrant } from '../context-scope/department-resolver.js'

export interface ExternalServiceAccess {
  workspaceId: string
  userId: string
  role: string
  clearance: Sensitivity
  departmentRead: DepartmentReadGrant
  departmentNames: Record<string,string>
  projectNames: Record<string,string>
  departmentCompartments: Record<string,string>
  mutationCompartments: string[] | null
  compartments: string[] | null
  projectIds: string[] | null
  projectMode: 'shared' | 'legacy'
}
export interface ExternalServiceContext extends ExternalServiceAccess {
  version: 1
  serviceId: string
  authorizationId: string
  scope: 'read' | 'read_write'
  revision: string
  identity?: { displayName?: string; avatarUrl?: string }
}

// Inspect the original authority so even an empty userinfo marker is rejected.
const avatarUrlSchema = z.string().trim().max(2048).url()
  .regex(/^https?:\/\/[^/?#@\\\s]+(?:[/?#]|$)/i)

/** Authentication/permission metadata only; no business payload on the system pool. */
async function loadExternalServicePrincipal(workspaceId: string, userId: string, includeIdentity = false) {
  const member = (await query<{
    role: string; shared: boolean; name: string | null; avatarUrl: string | null; snapshot: unknown
    departments: Array<{id: string; name: string; compartment: string}>
    projects: Array<{id: string; name: string}>
    compartments: string[] | null; mutationCompartments: string[] | null; legacyProjectIds: string[] | null
  }>(`WITH principal AS MATERIALIZED (
    SELECT m.role, w.project_shared_spaces AS shared, CASE WHEN $3::boolean THEN u.name END AS name,
      CASE WHEN $3::boolean THEN u.avatar_url END AS "avatarUrl",
      read_session_department_facts($1,$2,NULL) AS snapshot,
      effective_member_read_compartments($2,$1) AS compartments,
      effective_member_team_compartments($2,$1) AS "mutationCompartments",
      CASE WHEN w.project_shared_spaces OR m.role IN ('owner','admin') THEN NULL ELSE ARRAY(
        SELECT p.id::text FROM workspace_project_members pm JOIN workspace_projects p ON p.id=pm.project_id
        WHERE pm.user_id=$2 AND p.workspace_id=$1 AND p.status='active'
      ) END AS "legacyProjectIds"
    FROM workspace_members m JOIN workspaces w ON w.id=m.workspace_id
    JOIN users u ON u.id=m.user_id AND u.auth_provider<>'channel'
    WHERE m.workspace_id=$1 AND m.user_id=$2 AND w.department_read_v2
  )
  SELECT principal.*,
    ARRAY(SELECT jsonb_build_object('id',g.id,'name',g.name,'compartment',g.compartment_key)
      FROM workspace_groups g WHERE g.workspace_id=$1 AND g.kind='team' AND g.status='active'
      AND g.id IN (SELECT (edge->>'departmentId')::uuid FROM jsonb_array_elements(snapshot->'edges') AS edge)
      ORDER BY g.id) AS departments,
    ARRAY(SELECT jsonb_build_object('id',p.id,'name',p.name)
      FROM workspace_projects p WHERE p.workspace_id=$1 AND p.status='active'
      AND CASE WHEN shared THEN
        p.id IN (SELECT value::uuid FROM jsonb_array_elements_text(snapshot->'activeProjects'))
      ELSE "legacyProjectIds" IS NULL OR p.id::text=ANY("legacyProjectIds") END
      ORDER BY p.id) AS projects
  FROM principal`, [workspaceId, userId, includeIdentity])).rows[0]
  if (!member) return null
  const input = { workspaceId,userId,assistantId:null }
  const loaded = decodeDepartmentSnapshot(input, member.snapshot)
  const departmentRead = resolveDepartmentReadGrant(loaded.snapshot,loaded.principal,input,new Date())
  // Candidate names come from the same snapshot. The reference predicate
  // still decides which edges are current, including timed expiry and oversight.
  const departments = member.departments.filter(d => Object.hasOwn(departmentRead.departments, d.id))
  departmentRead.departments = Object.fromEntries(departments.map(d => [d.id, departmentRead.departments[d.id]]))
  const projectIds = member.shared ? Object.keys(departmentRead.projects ?? {}) : member.legacyProjectIds
  const admittedProjects = projectIds && new Set(projectIds)
  const projects = member.projects.filter(p => !admittedProjects || admittedProjects.has(p.id))
  const access: ExternalServiceAccess = {workspaceId,userId,departmentNames:Object.fromEntries(departments.map(d=>[d.id,d.name])),projectNames:Object.fromEntries(projects.map(p=>[p.id,p.name])),role:member.role,clearance:departmentRead.base,departmentRead,departmentCompartments:Object.fromEntries(departments.map(d=>[d.id,d.compartment])),
    compartments:member.compartments?.sort()??null,mutationCompartments:member.mutationCompartments?.sort()??null,projectIds:projectIds?.sort()??null,projectMode:member.shared?'shared':'legacy'}
  return { access, name: member.name, avatarUrl: member.avatarUrl }
}
export async function loadExternalServiceAccessSystem(workspaceId: string, userId: string): Promise<ExternalServiceAccess | null> {
  return (await loadExternalServicePrincipal(workspaceId,userId))?.access ?? null
}
type ExternalServiceRequestAuthenticator = (() => Promise<ExternalServiceContext | null>) & {
  credentialCurrent(expected: ExternalServiceContext): Promise<boolean>
}

/** Bind one bearer to one request and resource family. Only the bearer comparison is reusable. */
export function serviceCredential(token: string, serviceId: string, mode: 'canonical' | 'membership') {
  const parsed = token.length <= 128 && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(serviceId)
    ? parseOAuthBearerToken(token, 'oat') : null
  if (!parsed || !/^[A-Za-z0-9_-]{43}$/.test(parsed.secret)) {
    return async () => null
  }
  const {id, secret} = parsed
  const store=createDbOAuthAuthorizationStore({audience:'service',serviceId})
  let verifiedHash: string | undefined
  return async (expectedHash?: string | null) => {
    const row=await store.getByIdSystem(id, mode)
    if (expectedHash && expectedHash!==row?.accessTokenHash) return null
    if (!row?.accessTokenHash || row.revokedAt || !row.accessTokenExpiresAt || row.accessTokenExpiresAt.getTime()<=Date.now()) return null
    if (verifiedHash !== row.accessTokenHash) {
      try { if (!await verifySecret(secret,row.accessTokenHash)) return null } catch { return null }
      verifiedHash = row.accessTokenHash
    }
    return row
  }
}

function profile(principal: {name: string | null; avatarUrl: string | null}) {
  const name = principal.name?.trim()
  const displayName = name && name.length <= 256 ? name : undefined
  const avatarUrl = avatarUrlSchema.safeParse(principal.avatarUrl)
  if (!displayName && !avatarUrl.success) return {}
  return {identity: {
    ...(displayName ? {displayName} : {}),
    ...(avatarUrl.success ? {avatarUrl:avatarUrl.data} : {}),
  }}
}

export {profile as serviceProfile}

export function createExternalServiceRequestAuthenticator(token: string, serviceId: string,
  { includeIdentity = false }: { includeIdentity?: boolean } = {}): ExternalServiceRequestAuthenticator {
  const readCredential = serviceCredential(token,serviceId,'canonical')
  async function credentialCurrent(expected: ExternalServiceContext) {
    const row = await readCredential()
    return !!row && expected.serviceId === serviceId && row.id === expected.authorizationId
      && row.userId === expected.userId && row.workspaceId === expected.workspaceId && row.scope === expected.scope
  }
  async function authenticate(): Promise<ExternalServiceContext | null> {
    const row = await readCredential()
    if (!row) return null
    const principal=await loadExternalServicePrincipal(row.workspaceId,row.userId,includeIdentity)
    if (!principal) return null
    const fresh=await readCredential(row.accessTokenHash)
    if (!fresh || fresh.revokedAt || fresh.accessTokenHash!==row.accessTokenHash || !fresh.accessTokenExpiresAt || fresh.accessTokenExpiresAt.getTime()<=Date.now()
      || fresh.userId!==row.userId || fresh.workspaceId!==row.workspaceId || fresh.scope!==row.scope) return null
    const context={version:1 as const,serviceId,authorizationId:row.id,scope:row.scope,...principal.access}
    const result = { ...context, revision: createHash('sha256').update(JSON.stringify(context)).digest('hex') }
    return includeIdentity ? {...result,...profile(principal)} : result
  }
  return Object.assign(authenticate, {credentialCurrent})
}

export async function authenticateExternalService(token: string, serviceId: string, options?: { includeIdentity?: boolean }): Promise<ExternalServiceContext | null> {
  return createExternalServiceRequestAuthenticator(token, serviceId, options)()
}

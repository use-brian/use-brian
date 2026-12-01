/** Current browser identity authority. [COMP:sandbox/profiles] */
import type { BrowserProfile } from '@use-brian/core/sandbox/profiles.js'
import { intersectDepartmentReadGrants, type DepartmentReadGrant } from '@use-brian/agent-runtime/security/department-read.js'
import { canRead } from '@use-brian/agent-runtime/security/sensitivity.js'
import type { ToolContext } from '@use-brian/agent-runtime/tools/types.js'
import { decodeDepartmentSnapshot, resolveDepartmentReadGrant, type DepartmentReadInput } from '../context-scope/department-resolver.js'
import { currentAgentAccess } from '../db/agent-access-context.js'
import { query } from '../db/client.js'

async function readProfileDepartmentFacts(input: DepartmentReadInput) {
  const { workspaceId, userId, assistantId } = input
  const { rows: [member] } = await query<{ v2: boolean; snapshot: unknown }>(
    `SELECT w.department_read_v2 AS v2, CASE WHEN w.department_read_v2
         THEN read_session_department_facts(wm.workspace_id, wm.user_id, $3) END AS snapshot
       FROM workspace_members wm JOIN workspaces w ON w.id=wm.workspace_id
      WHERE wm.workspace_id=$1 AND wm.user_id=$2`,
    [workspaceId, userId, assistantId],
  )
  if (!member) throw new Error('authority_unavailable')
  if (!member.v2) return null
  const facts = decodeDepartmentSnapshot(input, member.snapshot)
  if (facts.principal.kind !== 'user') throw new Error('authority_unavailable')
  return facts
}

/** Caller must separately renew workspace membership. No administrative bypass. */
export function humanCanReadBrowserProfile(profile: BrowserProfile, userId: string, grant: DepartmentReadGrant | null | undefined): boolean {
  if (profile.scope === 'owner' && profile.ownerUserId !== userId) return false
  if (grant && (grant.userId !== userId || grant.workspaceId !== profile.workspaceId || grant.assistantId !== null)) return false
  if (!profile.departmentId) return !grant || profile.ownerUserId === userId
  if (!grant) return false
  const ceiling = grant.departments[profile.departmentId]
  return Boolean(ceiling && canRead(ceiling, profile.clearance)
    && (grant.contextDepartment === null || grant.contextDepartment === profile.departmentId)
    && (grant.binding === null || grant.binding.includes(profile.departmentId)))
}

export async function resolveHumanBrowserProfileDepartmentRead(userId: string, workspaceId: string): Promise<DepartmentReadGrant | null> {
  const input = { workspaceId, userId, assistantId: null }
  const facts = await readProfileDepartmentFacts(input)
  return facts && resolveDepartmentReadGrant(facts.snapshot, facts.principal, input, new Date())
}

/** Preserve the caller's credential/context ceiling while renewing department edges. */
export async function resolveBrowserProfileDepartmentRead(context: ToolContext): Promise<DepartmentReadGrant | undefined> {
  const workspaceId = context.workspaceId
  if (!workspaceId) throw new Error('authority_unavailable')
  await context.executionContext?.security.authority.assertCurrent()
  const input = { workspaceId, userId: context.userId, assistantId: context.assistantId }
  const facts = await readProfileDepartmentFacts(input)
  const pins = [context.executionContext?.security.access.departmentRead, currentAgentAccess()?.departmentRead]
    .filter((grant): grant is DepartmentReadGrant => grant !== undefined)
  if (!facts) {
    if (pins.length) throw new Error('authority_unavailable')
    return undefined
  }
  if (!pins.length) throw new Error('authority_unavailable')
  for (const pin of pins) {
    if (pin.workspaceId !== workspaceId || pin.userId !== context.userId || pin.assistantId !== context.assistantId) {
      throw new Error('authority_unavailable')
    }
  }
  let grant = resolveDepartmentReadGrant(facts.snapshot, facts.principal, input, new Date())
  for (const pin of pins) grant = intersectDepartmentReadGrants(grant, pin)
  return grant
}

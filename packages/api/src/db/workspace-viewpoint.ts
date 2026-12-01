/** Shared human authority for workspace Brain views and related stores. [COMP:brain/workspace-viewpoint] */

import type { AccessContext } from '@use-brian/agent-runtime/security/access-context.js'
import type { Sensitivity } from '@use-brian/agent-runtime/security/sensitivity.js'
import { query } from './client.js'
import { decodeDepartmentSnapshot, resolveDepartmentReadGrant } from '../context-scope/department-resolver.js'
import { effectiveReadClearance } from './workspace-store.js'

/**
 * Resolve the current member's workspace-wide reflector view. A matching
 * explicit assistant caps both the legacy clearance and the v2 grant. Without
 * a match, the highest-clearance workspace assistant sets the legacy cap and
 * the v2 grant uses the human's own department authority.
 */
export async function resolveWorkspaceViewpoint(
  userId: string,
  workspaceId: string,
  selectedAssistantId?: string | null,
): Promise<AccessContext | null> {
  const { rows: [member] } = await query<{
    departmentReadV2: boolean
    role: 'owner' | 'admin' | 'member'
    clearance: Sensitivity
    compartments: string[] | null
    mutationCompartments: string[] | null
    viewpointId: string | null
    viewpointClearance: Sensitivity | null
    selectedAssistantId: string | null
    malformedSelection: boolean
    departmentSnapshot: unknown
  }>(
    `WITH selection AS MATERIALIZED (
       SELECT CASE WHEN pg_input_is_valid($3::text, 'uuid') THEN $3::text END::uuid AS id,
         $3::text IS NOT NULL AS requested
     )
     SELECT m.role, m.clearance,
       w.department_read_v2 AS "departmentReadV2",
       CASE WHEN m.role NOT IN ('owner', 'admin')
         THEN effective_member_read_compartments(m.user_id, m.workspace_id) END AS compartments,
       CASE WHEN m.role NOT IN ('owner', 'admin')
         THEN effective_member_team_compartments(m.user_id, m.workspace_id) END AS "mutationCompartments",
       COALESCE(selected.id, fallback.id) AS "viewpointId",
       COALESCE(selected.clearance, fallback.clearance) AS "viewpointClearance",
       selected.id AS "selectedAssistantId",
       selection.requested AND selection.id IS NULL AS "malformedSelection",
       CASE WHEN w.department_read_v2
         THEN read_session_department_facts(m.workspace_id, m.user_id, selected.id) END AS "departmentSnapshot"
     FROM workspace_members m
     JOIN workspaces w ON w.id = m.workspace_id
     CROSS JOIN selection
     LEFT JOIN assistants selected ON selected.id = selection.id AND selected.workspace_id = m.workspace_id
     LEFT JOIN LATERAL (
       SELECT a.id, a.clearance
         FROM assistants a
        WHERE selected.id IS NULL AND a.workspace_id = m.workspace_id
          AND (NOT selection.requested OR selection.id IS NOT NULL)
        ORDER BY CASE a.clearance
                   WHEN 'restricted'   THEN 4
                   WHEN 'confidential' THEN 3
                   WHEN 'internal'     THEN 2
                   WHEN 'public'       THEN 1
                   ELSE 0
                 END DESC
        LIMIT 1
     ) fallback ON true
     WHERE m.workspace_id = $1 AND m.user_id = $2`,
    [workspaceId, userId, selectedAssistantId || null],
  )
  if (!member) return null
  if (member.malformedSelection) throw new Error('Invalid workspace assistant ID')

  // The acting member bounds the assistant-derived legacy read ceiling.
  const readClearance = effectiveReadClearance(member.role, member.clearance, member.viewpointClearance ?? 'internal')
  let departmentRead: AccessContext['departmentRead']
  if (member.departmentReadV2) {
    const input = { workspaceId, userId, assistantId: member.selectedAssistantId }
    const { snapshot, principal } = decodeDepartmentSnapshot(input, member.departmentSnapshot)
    // The nested facts reader can observe a membership removal after the outer lookup.
    if (principal.kind !== 'user') return null
    departmentRead = resolveDepartmentReadGrant(snapshot, principal, input, new Date())
  }
  return {
    ...(departmentRead ? { departmentRead } : {}),
    workspaceId,
    userId,
    assistantId: member.viewpointId ?? '00000000-0000-0000-0000-000000000000',
    assistantKind: 'primary',
    clearance: readClearance,
    // Legacy temporary read grants never contribute to mutation reach.
    compartments: member.compartments,
    mutationCompartments: member.mutationCompartments,
  }
}

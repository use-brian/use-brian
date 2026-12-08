import type { SessionContextAuthority } from '@use-brian/core/memory/session-state-types.js'

/** A verified private member turn uses its own ceiling. A shared turn also pins its room. */
export function introspectionSessionScope(workspaceId: string, authority?: SessionContextAuthority) {
  const execution = authority?.execution
  if (!execution || execution.identity.kind !== 'attended' || execution.identity.principal.kind !== 'workspace_member') return null

  const { access, ceiling } = execution.security
  const actor = execution.identity.principal.userId
  if (execution.surface.systemRead || access.systemRead || access.workspaceId !== workspaceId || access.userId !== actor) return null
  const room = execution.lifecycle.sessionId
  if (access.sharedAudience && !room) return null
  return [workspaceId, actor, access.sharedAudience ? room : null, ceiling.visibilityAssistantIds, ceiling.clearance] as const
}

/** Used within a member session query frame. The caller aliases the session s and assistant a. */
export const introspectionSessionPredicate = `
  a.workspace_id = $1 AND public.assistant_visible_to_member($2,a.id)
  AND ($3::uuid IS NULL OR s.id = $3)
  AND ($4::uuid[] IS NULL OR a.id = ANY($4))
  AND sensitivity_rank(a.clearance) <= sensitivity_rank($5)
  AND s.recording_revision IS NULL AND session_recording_read_allowed(s.id)
  AND EXISTS (
    SELECT 1 FROM public.read_conversation_member_tiers(ARRAY[s.id],false) r WHERE r.tier = 'full'
  )`

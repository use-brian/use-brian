import { conversationReadersActive } from '../db/conversation-visibility.js'
import { WorkspaceAccessError } from './policy.js'
import { mayAssistantAnswerInRoom, mayCeilingReadLabel } from '../routes/_room-binding.js'
import type { PoolClient } from 'pg'
import { withRLSTransaction, query } from '../db/client.js'
import { createDbContextScopeStore } from '../db/context-scope-store.js'
import { resolveOperationCeilingsSystem } from '../db/workspace-store.js'
import { ContextNotAvailableError, resolveTurnScopeSystem, type TurnScopeAssistant, type TurnScopeBinding } from '../context-scope/resolve-turn-scope.js'

export type ExistingChatBinding = TurnScopeBinding & { id?: string; contextCompartments?: string[]; anchorKind?: string }
type ChatRosterSelection = TurnScopeBinding & {
  audience?: 'personal' | 'workspace'
  roomClearance?: string | null
  storedSession?: ExistingChatBinding
  candidateIds?: string[]
  checkGroupScopeOnly?: boolean
}
export type ChatAssistant = { id: string; name: string; kind: TurnScopeAssistant['kind']; appType: 'distribution' | null; iconSeed: number }

export function resolveChatScope(client: PoolClient, userId: string, workspaceId: string, assistant: TurnScopeAssistant, binding: TurnScopeBinding) {
  const execute: typeof query = (sql, values) => client.query(sql, values)
  return resolveTurnScopeSystem({ userId, workspaceId, assistant, memberMode: 'member', session: binding }, {
    store: createDbContextScopeStore(client),
    resolveReadCeilings: (uid, wid, clearance, compartments) => resolveOperationCeilingsSystem(uid, wid, clearance, compartments, true, execute),
    resolveWorkspaceRole: async (uid, wid) => (await client.query('SELECT role FROM workspace_members WHERE user_id=$1 AND workspace_id=$2', [uid, wid])).rows[0]?.role ?? null,
  })
}

/** The transcript cap may be raised after a room is created. Owner-only private
 * responders have their own transcript rule and never use this shared-room floor. */
export async function sharedRoomRecordCap(workspaceId: string, sessionId: string, client?: PoolClient) {
  if (!conversationReadersActive()) return null
  const execute: typeof query = client ? (sql, values) => client.query(sql, values) : query
  return (await execute<{ cap: string }>(
    "SELECT cap FROM conversation_envelopes WHERE workspace_id=$1 AND session_id=$2",
    [workspaceId, sessionId],
  )).rows[0]?.cap ?? null
}

export function listSessionChatAssistants(userId: string, workspaceId: string, session: ExistingChatBinding,
  roomClearance?: string | null, candidateIds?: string[], checkGroupScopeOnly = false, client?: PoolClient) {
  return listChatAssistants(userId, workspaceId, {
    ...session, storedSession: session, roomClearance,
    audience: roomClearance === undefined ? 'personal' : 'workspace', candidateIds, checkGroupScopeOnly,
  }, client)
}

/** Actor-scoped discovery uses the same terminal SQL predicate as private chat creation.
 * Only an explicit Team/Project selection needs the additional turn-context grant check. */
export async function listChatAssistants(userId: string, workspaceId: string, selection: ChatRosterSelection = {}, transaction?: PoolClient): Promise<ChatAssistant[]> {
  const { contextGroupId = null, contextProjectId = null, audience, roomClearance, storedSession } = selection
  const recordCap = !selection.checkGroupScopeOnly && roomClearance !== undefined && storedSession?.id
    ? await sharedRoomRecordCap(workspaceId, storedSession.id, transaction) : null
  const read = async (client: PoolClient) => {
    // Fresh personal chat admission additionally checks active Team/Project
    // creation grants. Established sessions use their stored lock and live turn
    // grants. A shared Project uses its own participant roster at creation.
    const sharedProject = audience === 'workspace' && contextProjectId && !storedSession
      ? (await client.query<{ department_id: string | null }>(`SELECT p.department_id
          FROM project_shared_scopes s JOIN workspace_projects p ON p.workspace_id=s.workspace_id AND p.id=s.project_id
          WHERE s.project_id=$1 AND s.workspace_id=$2 AND s.status='active'`, [contextProjectId, workspaceId])).rows[0]
      : undefined
    const { rows } = await client.query<ChatAssistant & TurnScopeAssistant>(`SELECT a.id, a.name, a.kind, a.app_type AS "appType",
      COALESCE(a.icon_seed, 0) AS "iconSeed", a.workspace_id AS "workspaceId", a.clearance, a.compartments,
      a.default_compartments AS "defaultCompartments", a.team_scope_mode AS "teamScopeMode", a.project_scope_mode AS "projectScopeMode"
      FROM assistants a
      LEFT JOIN workspace_groups g ON g.workspace_id = a.workspace_id AND g.id = $3::uuid
      LEFT JOIN workspace_projects p ON p.workspace_id = a.workspace_id AND p.id = $4::uuid
      WHERE a.workspace_id = $2 AND public.assistant_visible_to_member($1, a.id)
        AND ($7::uuid[] IS NULL OR a.id=ANY($7))
        AND (NOT $5::boolean OR a.placement_department_id IS NULL OR EXISTS (
          SELECT 1 FROM workspace_groups placement WHERE placement.id=a.placement_department_id
            AND placement.compartment_key=ANY($6::text[])))
        AND (($3::uuid IS NULL AND $4::uuid IS NULL) OR public.personal_web_session_scope_allows(a.workspace_id, $1, a.id, $3, $4,
          CASE WHEN p.department_id IS NOT NULL THEN ARRAY['project:'||p.id::text,'team:'||p.department_id::text]
            WHEN $3::uuid IS NULL THEN '{}'::text[] ELSE ARRAY[g.compartment_key] END))
      ORDER BY a.created_at, a.id`, [
      userId, workspaceId, storedSession ? null : contextGroupId, storedSession || sharedProject ? null : contextProjectId,
      audience === 'workspace' && storedSession?.anchorKind !== 'channel', storedSession?.contextCompartments ?? [], selection.candidateIds ?? null,
    ])
    // Every matched row already proved membership. Distinguish an empty
    // workspace roster from a former/non-member's inaccessible workspace.
    if (rows.length === 0) {
      const member = await client.query('SELECT 1 FROM workspace_members WHERE workspace_id=$1 AND user_id=$2', [workspaceId, userId])
      if (!member.rows.length) throw new WorkspaceAccessError('workspace_not_found', 404)
    }
    if (sharedProject && contextGroupId && sharedProject.department_id !== contextGroupId) return []
    const recordedSharedProject = audience === 'workspace' && !!contextProjectId
      && storedSession?.contextCompartments?.includes(`project:${contextProjectId}`)
    const assistants: ChatAssistant[] = []
    for (const assistant of rows) {
      if (!selection.checkGroupScopeOnly && roomClearance !== undefined && !mayAssistantAnswerInRoom({
        assistantClearance: assistant.clearance, roomClearance,
      })) continue
      if (recordCap && !mayCeilingReadLabel({ceiling:assistant.clearance, label:recordCap})) continue
      if (contextGroupId || contextProjectId) {
        try {
          const scope = await resolveChatScope(client, userId, workspaceId, assistant, selection)
          if ((sharedProject || recordedSharedProject) && contextProjectId && scope.access.departmentRead?.projects?.[contextProjectId] !== 'member') continue
        } catch (error) {
          if (error instanceof ContextNotAvailableError) continue
          throw error
        }
      }
      const { id, name, kind, appType, iconSeed } = assistant
      assistants.push({ id, name, kind, appType, iconSeed })
    }
    return assistants
  }
  return transaction ? read(transaction) : withRLSTransaction(userId, read)
}

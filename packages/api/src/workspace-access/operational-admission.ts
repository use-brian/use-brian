import { rejectNativeGoalProject } from '../db/scalar-project-admission.js'
import { restoreWorkspaceMcpDelegation } from '../workspace-mcp/delegation.js'
import { createDbCapabilityStore } from '../db/capability-store.js'
/** AUTHORING only. Execution/resume must never call this default selector.
 * Caller owns the transaction through insertion. Human provenance is supplied
 * by a trusted server surface, not inferred from creator/owner or a snapshot.
 */
import type { PoolClient } from 'pg'
import type { WorkflowTrigger } from '@use-brian/core/workflow/types.js'
import { accessCeilingContains, pinAccessCeiling, parseAuthoringAuthority, type AuthoringAuthority } from '@use-brian/agent-runtime/security/access-ceiling.js'
import { captureAuthoringAuthoritySystem, resolveWorkflowAuthoringScope } from '../context-scope/workflow-authority.js'
import { readAdmissionPolicy, usesClassicModeAdmission } from './admission-policy-read.js'
import { admitWorkspaceResource } from './resource-admission.js'
import { WorkspaceAccessError } from './policy.js'

export type OperationalHumanAuthor = {
  userId: string
  assistantId: string
  expectedPolicyRevision?: string
}

export async function lockOperationalPolicy(client: PoolClient, workspaceId: string) {
  await client.query('SELECT id FROM workspaces WHERE id=$1 FOR UPDATE', [workspaceId])
  return readAdmissionPolicy(client, workspaceId)
}

export async function admitOperationalAuthoring(client: PoolClient, input: {
  workspaceId: string
  userId: string
  contextGroupId?: string | null
  contextProjectId?: string | null
  authoringAuthority?: AuthoringAuthority | null
}, human?: OperationalHumanAuthor, resourceKind?: 'goal') {
  const policy = await lockOperationalPolicy(client, input.workspaceId)
  if (!policy || (!policy.departmentReadV2 && !usesClassicModeAdmission(policy))) return input
  // A verified machine delegation is an independent authoring path. It does
  // not claim an authenticated human or replace the finite issued ceiling.
  const parent = input.authoringAuthority?.workspaceDelegation
  let machineAuthor: OperationalHumanAuthor | undefined
  if (parent) {
    if (parent.userId !== input.userId || parent.workspaceId !== input.workspaceId || parent.assistantId !== input.authoringAuthority!.assistantId) {
      throw new WorkspaceAccessError('operational_authoring_proof_required',409)
    }
    const restored = await restoreWorkspaceMcpDelegation(parent,createDbCapabilityStore())
    await restored.context.authority!.assertCurrent()
    if (!accessCeilingContains(restored.context.executionContext!.security.ceiling,input.authoringAuthority!.ceiling)) throw new WorkspaceAccessError('operational_authoring_proof_required',409)
    machineAuthor={userId:input.userId,assistantId:parent.assistantId}
  }
  if (!human && !machineAuthor && policy.departmentReadV2 && input.authoringAuthority) human={userId:input.userId,assistantId:input.authoringAuthority.assistantId}
  const author = machineAuthor ?? human
  if (!policy.departmentReadV2 && policy.setupState !== 'ready') throw new WorkspaceAccessError('access_mode_setup_required', 409)
  if (!author || author.userId !== input.userId) throw new WorkspaceAccessError('operational_authoring_proof_required', 409)
  if (author.expectedPolicyRevision !== undefined && author.expectedPolicyRevision !== policy.revision) {
    throw new WorkspaceAccessError('access_policy_conflict', 409)
  }
  const assistant = (await client.query(`SELECT default_workspace_group_id AS "groupId",home_department_id AS "homeId",default_project_id AS "projectId"
    FROM assistants WHERE id=$1 AND workspace_id=$2`, [author.assistantId, input.workspaceId])).rows[0]
  const member = (await client.query('SELECT user_id FROM workspace_members WHERE workspace_id=$1 AND user_id=$2', [input.workspaceId, author.userId])).rows[0]
  if (!assistant || !member) throw new WorkspaceAccessError('context_not_available', 404)
  const contextGroupId = input.contextGroupId !== undefined ? input.contextGroupId
    : policy.departmentReadV2 ? assistant.homeId ?? assistant.groupId : policy.mode === 'simple' ? policy.defaultDepartmentId : assistant.groupId
  const contextProjectId = input.contextProjectId !== undefined ? input.contextProjectId : assistant.projectId
  // Only Goal writes lack the label array. Check an assistant-selected default
  // here, before workflow-scope admission can mask the unsupported destination.
  if (resourceKind === 'goal' && input.contextProjectId === undefined) {
    await rejectNativeGoalProject(author.userId, input.workspaceId, contextProjectId, author.assistantId, client)
  }
  // V2 permits General when no home/default exists. Only the classic mode
  // protocol requires an explicit selection in that case.
  if (!policy.departmentReadV2 && input.contextGroupId === undefined && !contextGroupId) {
    throw new WorkspaceAccessError(policy.mode === 'simple' ? 'access_mode_default_invalid' : 'context_selection_required', 409)
  }
  const params = { userId: author.userId, workspaceId: input.workspaceId, assistantId: author.assistantId,
    contextGroupId: contextGroupId ?? null, contextProjectId: contextProjectId ?? null }
  // Supplied consent is never replaced with fresh, broader consent.
  const authoringAuthority = input.authoringAuthority ?? await captureAuthoringAuthoritySystem(params, client)
  const scope = await resolveWorkflowAuthoringScope({ ...params, authoringAuthority }, client)
  // The preview intersects ambient execution (including private visibility).
  // Do not persist supplied consent broader than that validated projection.
  if (!accessCeilingContains(pinAccessCeiling(scope.access), authoringAuthority.ceiling)) {
    throw new WorkspaceAccessError('operational_authoring_proof_required', 409)
  }
  await admitWorkspaceResource(client, input.workspaceId, author.userId, {
    expectedPolicyRevision: author.expectedPolicyRevision, visibility: 'workspace', sensitivity: scope.access.clearance!,
    destination: contextGroupId ? { kind: 'department', departmentId: contextGroupId, ...(contextProjectId ? { projectId: contextProjectId } : {}) }
      : { kind: 'general', ...(contextProjectId ? { projectId: contextProjectId } : {}) },
  })
  return { ...input, contextGroupId: params.contextGroupId, contextProjectId: params.contextProjectId, authoringAuthority }
}

/** Schedules have no canonical authoring snapshot contract yet. Do not turn
 * an owner id, model binding, or legacy queue row into renewed consent. */
export async function assertLegacyJobCreation(client: PoolClient, assistantId: string) {
  const read = async (lock = false) => (await client.query(`SELECT workspace_id FROM assistants WHERE id=$1${lock ? ' FOR SHARE' : ''}`, [assistantId])).rows[0]?.workspace_id
  const workspaceId = await read()
  const policy = workspaceId ? await lockOperationalPolicy(client, workspaceId) : undefined
  // Freeze even a non-workspace assistant against transfer into ready mode.
  if (await read(true) !== workspaceId) throw new WorkspaceAccessError('access_policy_conflict', 409)
  if (usesClassicModeAdmission(policy)) throw new WorkspaceAccessError('operational_authoring_proof_required', 409)
}

/** Inheritance, never AUTHORING: revalidate the exact saved workflow principal
 * against live authority, with its persisted explicit binding and no defaults. */
export async function readWorkflowScheduleAuthority(client: PoolClient, workspaceId: string, workflowId: string) {
  await lockOperationalPolicy(client, workspaceId)
  const row = (await client.query<{
    id: string; userId: string; enabled: boolean; trigger: WorkflowTrigger;
    authority: unknown; contextGroupId: string | null; contextProjectId: string | null;
    compartments: string[]; snapshot: Record<string, unknown>;
  }>(`SELECT w.id,COALESCE(w.schedule_authoring_user_id,w.created_by) AS "userId",w.enabled,w.trigger,w.authoring_authority AS authority,
    w.context_group_id AS "contextGroupId",w.context_project_id AS "contextProjectId",
    CASE WHEN cardinality(w.context_compartments)>0 THEN w.context_compartments
         WHEN g.compartment_key IS NULL THEN ARRAY[]::text[] ELSE ARRAY[g.compartment_key] END AS compartments,
    jsonb_build_object('authority',w.authoring_authority,'definition',w.definition,'trigger',w.trigger,
      'groupId',w.context_group_id,'projectId',w.context_project_id,'userId',COALESCE(w.schedule_authoring_user_id,w.created_by),'workspaceId',w.workspace_id) AS snapshot
    FROM workflows w LEFT JOIN workspace_groups g ON g.id=w.context_group_id
    WHERE w.id=$1 AND w.workspace_id=$2 FOR SHARE OF w`, [workflowId, workspaceId])).rows[0]
  const authority = parseAuthoringAuthority(row?.authority)
  if (!row || !row.enabled || row.trigger.kind !== 'schedule' || !authority || authority.ceiling.userId !== row.userId) {
    throw new WorkspaceAccessError('workflow_schedule_authority_unavailable', 409)
  }
  const scope = await resolveWorkflowAuthoringScope({ userId: row.userId, workspaceId,
    assistantId: authority.assistantId, authoringAuthority: authority,
    contextGroupId: row.contextGroupId, contextProjectId: row.contextProjectId }, client)
  if (!accessCeilingContains(pinAccessCeiling(scope.access), authority.ceiling)) {
    throw new WorkspaceAccessError('workflow_schedule_authority_unavailable', 409)
  }
  return { ...row, trigger: row.trigger, authority, assistantId: authority.assistantId,
    projectIds: row.contextProjectId ? [row.contextProjectId] : [] }
}

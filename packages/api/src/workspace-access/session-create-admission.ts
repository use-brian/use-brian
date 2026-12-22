/** Ordinary shared web/chat creation provenance, including ready v2 workspaces.
 * Generic shared writers lack human provenance and fail closed in ready mode;
 * only the classic rollback model supplies access-mode defaults. */
import { classifySession, sessionKindSql } from '../session-kind.js'
import type { PoolClient } from 'pg'
import { scopeGrantContains } from '@use-brian/agent-runtime/security/context-scope.js'
import type { query } from '../db/client.js'
import { resolveRoutingForSurface, resolveTelegramRoutingForSurface } from '../db/channels-store.js'
import { verifiedWechatChannelId } from '../db/channel-identity-bindings.js'
import { providerChannelIdFromSession } from '../db/session-channel-id.js'
import { createDbContextScopeStore } from '../db/context-scope-store.js'
import { resolveOperationCeilingsSystem } from '../db/workspace-store.js'
import { ContextNotAvailableError, resolveTurnScopeSystem, type TurnScopeAssistant } from '../context-scope/resolve-turn-scope.js'
import { hasDepartmentProjectRoomLabels } from '../context-scope/project-department.js'
import { resolveChatScope } from './chat-assistants.js'
import { readAdmissionPolicy, usesClassicModeAdmission } from './admission-policy-read.js'
import { admitWorkspaceResource } from './resource-admission.js'
import { PersonalChatAccessError, WorkspaceAccessError } from './policy.js'

type Input = {
  assistantId: string; userId: string; channelType: string; channelId: string
  appId?: string; appOrigin?: string | null; workspaceId?: string | null
  effectiveClearance?: string | null; contextGroupId?: string | null
  contextProjectId?: string | null; contextCompartments?: string[]
  expectedPolicyRevision?: string
}
/** A Chat app conversation root: the web transport, opened from the chat surface. */
function isPersonalChatRoot(params: { channelType: string; appOrigin?: string | null }): boolean {
  const kind = classifySession({ channelType: params.channelType, appOrigin: params.appOrigin ?? null, anchorKind: null })
  return kind.transport === 'web' && kind.surface === 'chat'
}

export async function admitSessionCreate<T extends Input>(client: PoolClient, params: T, human: boolean): Promise<T> {
  const pointer = (await client.query('SELECT workspace_id FROM assistants WHERE id=$1', [params.assistantId])).rows[0]
  const assistantWorkspaceId: string | null = pointer?.workspace_id ?? null
  // Match INSERT's COALESCE: an explicit output workspace cannot borrow the
  // compatibility policy of a foreign (or workspace-less) assistant.
  const workspaceId: string | null = params.workspaceId ?? assistantWorkspaceId
  for (const id of [...new Set([workspaceId, assistantWorkspaceId].filter((id): id is string => !!id))].sort()) {
    await client.query('SELECT id FROM workspaces WHERE id=$1 FOR UPDATE', [id])
  }
  // Freeze even workspace-less assistants against transfer after inspection.
  // The initial pointer is only a lock address, never authority.
  const current = (await client.query('SELECT workspace_id FROM assistants WHERE id=$1 FOR SHARE', [params.assistantId])).rows[0]
  if (!current) throw new WorkspaceAccessError('context_not_available', 404)
  if (current.workspace_id !== assistantWorkspaceId) throw new WorkspaceAccessError('access_policy_conflict', 409)
  if (!workspaceId) {
    if (human) throw new WorkspaceAccessError('context_not_available', 404)
    return params // A frozen, genuinely workspace-less legacy output.
  }
  // Check identity before admission: a resume is not a new destination choice.
  const existing = (await client.query(`SELECT context_group_id AS "contextGroupId",
    context_project_id AS "contextProjectId", context_compartments AS "contextCompartments"
    FROM sessions WHERE assistant_id=$1 AND user_id=$2 AND channel_type=$3 AND channel_id=$4 AND app_id=$5 FOR SHARE`,
  [params.assistantId, params.userId, params.channelType, params.channelId, params.appId ?? 'Use Brian'])).rows[0]
  if (existing) return { ...params, ...existing }
  const policy = await readAdmissionPolicy(client, workspaceId)
  if (assistantWorkspaceId !== workspaceId) {
    const assistantPolicy = assistantWorkspaceId ? await readAdmissionPolicy(client, assistantWorkspaceId) : null
    if (human || usesClassicModeAdmission(policy) || usesClassicModeAdmission(assistantPolicy)) {
      throw new WorkspaceAccessError('context_not_available', 404)
    }
    // Historical cross-workspace comment threads retain legacy behavior only
    // while BOTH workspaces remain legacy. New ready-mode roots require locality.
  }
  if (params.expectedPolicyRevision !== undefined && params.expectedPolicyRevision !== policy?.revision) {
    throw new WorkspaceAccessError('access_policy_conflict', 409)
  }
  // Provenance is required by SQL independently of the permission-model flag.
  if (!policy || policy.setupState === 'legacy') return params
  const classic = usesClassicModeAdmission(policy)
  if (!human || !isPersonalChatRoot(params)) {
    throw new WorkspaceAccessError('session_admission_unsupported', 409)
  }
  if (params.workspaceId !== workspaceId) throw new WorkspaceAccessError('context_not_available', 404)
  for (const id of [params.contextGroupId, params.contextProjectId]) {
    if (id !== undefined && id !== null && (typeof id !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))) {
      throw new WorkspaceAccessError('context_not_available', 404)
    }
  }
  const member = await client.query('SELECT user_id FROM workspace_members WHERE workspace_id=$1 AND user_id=$2 FOR SHARE', [workspaceId, params.userId])
  if (!member.rows.length) throw new WorkspaceAccessError('context_not_available', 404)
  const assistant = (await client.query<TurnScopeAssistant>(`SELECT id,workspace_id AS "workspaceId",kind,clearance,compartments,
    default_compartments AS "defaultCompartments",team_scope_mode AS "teamScopeMode",
    default_workspace_group_id AS "defaultWorkspaceGroupId",project_scope_mode AS "projectScopeMode",
    default_project_id AS "defaultProjectId" FROM assistants WHERE id=$1 FOR SHARE`, [params.assistantId])).rows[0]
  if (!assistant || assistant.workspaceId !== workspaceId) throw new WorkspaceAccessError('context_not_available', 404)
  const projectId = params.contextProjectId !== undefined ? params.contextProjectId : assistant.defaultProjectId
  // Legacy shared rooms are Project-only. A native room is bound to its
  // Project's owning Department, never an assistant default or another Team.
  const project = projectId ? (await client.query<{ department_id: string | null }>(`SELECT p.department_id
    FROM project_shared_scopes s JOIN workspace_projects p ON p.id=s.project_id AND p.workspace_id=s.workspace_id
    WHERE s.project_id=$1 AND s.workspace_id=$2 AND s.status='active'`, [projectId, workspaceId])).rows[0] : undefined
  const sharedProject = project !== undefined
  const projectDepartment = project?.department_id ?? null
  if (sharedProject && params.contextGroupId && params.contextGroupId !== projectDepartment) {
    throw new WorkspaceAccessError('project_context_department_conflict', 409)
  }
  const groupId = projectDepartment ?? (params.contextGroupId !== undefined ? params.contextGroupId
    : sharedProject ? null
    : classic && policy.mode === 'simple' ? policy.defaultDepartmentId : assistant.defaultWorkspaceGroupId)
  if (classic && params.contextGroupId === undefined && !groupId && !sharedProject) {
    throw new WorkspaceAccessError(policy.mode === 'simple' ? 'access_mode_default_invalid' : 'context_selection_required', 409)
  }
  const scope = await resolveChatScope(client, params.userId, workspaceId, assistant, { contextGroupId: groupId, contextProjectId: projectId })
  const admitted = await admitWorkspaceResource(client, workspaceId, params.userId, {
    expectedPolicyRevision: params.expectedPolicyRevision, visibility: 'workspace', sensitivity: assistant.clearance,
    destination: sharedProject ? { kind: 'project', projectId: projectId! }
      : groupId ? { kind: 'department', departmentId: groupId, ...(projectId ? { projectId } : {}) }
      : { kind: 'general', ...(projectId ? { projectId } : {}) },
  })
  if ((projectDepartment || scope.activeProject?.departmentId) && (!projectDepartment || !projectId
    || scope.activeProject?.departmentId !== projectDepartment || scope.activeProject.id !== projectId
    || !hasDepartmentProjectRoomLabels(admitted.envelope.compartments, projectDepartment, projectId)
    || admitted.envelope.projectIds.length !== 1 || admitted.envelope.projectIds[0] !== projectId)) {
    throw new WorkspaceAccessError('context_not_available', 404)
  }
  const ranks = { public: 0, internal: 1, confidential: 2 }
  if (ranks[admitted.envelope.sensitivity] > ranks[scope.access.clearance ?? 'public']
    || !scopeGrantContains(scope.access.mutationCompartments === undefined ? [] : scope.access.mutationCompartments, admitted.envelope.compartments)
    || !scopeGrantContains(scope.effectiveProjectIds, admitted.envelope.projectIds)) {
    throw new WorkspaceAccessError('context_not_available', 404)
  }
  // Separate, one-use receipt: no generic content receipt or source/channel
  // caller can masquerade as an ordinary authenticated chat root.
  await client.query("SELECT set_config('app.session_creation_admission',$1,true)", [JSON.stringify({
    protocol: '1', provenance: 'authenticated_chat_root', workspaceId,
    policyRevision: policy.revision, actor: params.userId,
    assistantId: params.assistantId, userId: params.userId,
    channelType: params.channelType, channelId: params.channelId,
    appId: params.appId ?? 'Use Brian', appOrigin: params.appOrigin,
    visibility: 'workspace', mode: null, anchorKind: 'none',
    sensitivity: admitted.envelope.sensitivity,
    groupId: groupId ?? null, projectId: projectId ?? null,
    compartments: admitted.envelope.compartments,
  })])
  return { ...params, workspaceId, effectiveClearance: admitted.envelope.sensitivity,
    contextGroupId: groupId ?? null, contextProjectId: projectId ?? null,
    contextCompartments: admitted.envelope.compartments }
}

/**
 * Creation admission for an ANCHORED workspace thread (unified-sessions L12):
 * a doc / Office / feed thread or a feed draft. The anchor decides the
 * thread's audience and the caller has already checked the actor's authority
 * over the anchor (page access, file access, draft collaboration, or a live
 * public-page comment grant for a guest). This mints the one-use
 * `anchored_thread` receipt the database trigger
 * (`require_session_creation_admission`, migration 741) requires in a ready
 * workspace; a legacy workspace needs none. Must run in the same transaction
 * as the insert.
 */
export async function admitAnchoredSession<T extends Input & {
  anchorKind: 'doc_thread' | 'office_file' | 'feed_draft' | 'feed_thread'
  anchorRef?: string | null
  guestAnchor?: true
}>(client: PoolClient, params: T): Promise<T & { workspaceId?: string | null; effectiveClearance?: string | null }> {
  const assistant = (await client.query<{ workspaceId: string | null; clearance: string | null }>(
    'SELECT workspace_id AS "workspaceId", clearance FROM assistants WHERE id=$1 FOR SHARE', [params.assistantId])).rows[0]
  if (!assistant) throw new WorkspaceAccessError('context_not_available', 404)
  const workspaceId = params.workspaceId ?? assistant.workspaceId
  if (!workspaceId) return params
  await client.query('SELECT id FROM workspaces WHERE id=$1 FOR UPDATE', [workspaceId])
  const policy = await readAdmissionPolicy(client, workspaceId)
  const effectiveClearance = params.effectiveClearance ?? assistant.clearance ?? 'internal'
  // Anchored provenance is independent of classic/default-context admission.
  // The SQL creation guard requires this receipt in ready v2 workspaces too;
  // the Page/file/feed anchor still supplies the actual audience and RLS gate.
  if (!policy || policy.setupState === 'legacy') return { ...params, workspaceId, effectiveClearance }
  if (assistant.workspaceId !== workspaceId) throw new WorkspaceAccessError('context_not_available', 404)
  await client.query("SELECT set_config('app.session_creation_admission',$1,true)", [JSON.stringify({
    protocol: '1', provenance: 'anchored_thread', workspaceId,
    policyRevision: policy.revision, actor: params.userId,
    assistantId: params.assistantId, userId: params.userId,
    anchorKind: params.anchorKind,
    ...(params.anchorRef !== undefined && params.anchorRef !== null ? { anchorRef: params.anchorRef } : {}),
    sensitivity: effectiveClearance,
    ...(params.guestAnchor ? { guest: 'true' } : {}),
  })])
  return { ...params, workspaceId, effectiveClearance }
}

/**
 * Creation admission for a CONVERGED CHANNEL ROOM (unified-sessions D15): a
 * provider group bound to the workspace by its channel integration. The
 * binding is the authority, not the sender: the starter may be a guest. Mints
 * the `channel_room` receipt `require_session_creation_admission` checks in a
 * ready workspace (migration 741). A department assistant's room binds its
 * department compartment (the 741 sharing guard requires it). Must run in the
 * insert's transaction.
 */
export async function admitChannelRoom(client: PoolClient, params: {
  assistantId: string
  userId: string
  workspaceId: string
  channelType: string
  channelId: string
  channelIntegrationId: string
}): Promise<{ effectiveClearance: string; contextGroupId: string | null; contextProjectId: string | null; contextCompartments: string[] }> {
  const assistant = (await client.query<{ workspaceId: string | null; clearance: string | null; groupId: string | null; compartment: string | null }>(
    `SELECT a.workspace_id AS "workspaceId", a.clearance, g.id AS "groupId", g.compartment_key AS compartment
       FROM assistants a LEFT JOIN workspace_groups g ON g.id = a.placement_department_id
      WHERE a.id=$1 FOR SHARE OF a`, [params.assistantId])).rows[0]
  if (!assistant || assistant.workspaceId !== params.workspaceId) throw new WorkspaceAccessError('context_not_available', 404)
  const bound = await client.query(
    `SELECT 1 FROM channel_integrations ci JOIN channels c ON c.id = ci.channel_id
      WHERE ci.id=$1 AND c.workspace_id=$2 AND ci.channel_type=$3`,
    [params.channelIntegrationId, params.workspaceId, params.channelType])
  if (!bound.rows.length) throw new WorkspaceAccessError('context_not_available', 404)
  // Resolve only on room admission: delivery authority also reads sessions,
  // whose store imports this module for ordinary session creation.
  const { resolveGroupAudienceSystem } = await import('../context-scope/delivery-authority.js')
  const audience = await resolveGroupAudienceSystem({
    workspaceId: params.workspaceId, assistantId: params.assistantId, userId: params.userId,
    channelType: params.channelType, channelId: params.channelId,
  }, client)
  if (!audience.allowed) throw new WorkspaceAccessError('context_not_available', 404)
  const effectiveClearance = audience.ceiling.clearance
  const compartments = audience.ceiling.compartments ?? []
  const projects = audience.ceiling.projectIds ?? []
  // The session binding supports one Department and one Project. Never flatten
  // an all-of group audience that this schema cannot represent faithfully.
  if (compartments.length > 1 || projects.length > 1) throw new WorkspaceAccessError('context_not_available', 404)
  const group = compartments.length ? (await client.query<{ id: string }>(
    "SELECT id FROM workspace_groups WHERE workspace_id=$1 AND compartment_key=$2 AND kind='team'",
    [params.workspaceId, compartments[0]])).rows[0] : null
  if (compartments.length && !group) throw new WorkspaceAccessError('context_not_available', 404)
  const department = { contextGroupId: group?.id ?? null, contextProjectId: projects[0] ?? null, contextCompartments: compartments }
  await client.query('SELECT id FROM workspaces WHERE id=$1 FOR UPDATE', [params.workspaceId])
  const policy = await readAdmissionPolicy(client, params.workspaceId)
  // The integration/audience above remains authority in both permission models.
  if (!policy || policy.setupState === 'legacy') return { effectiveClearance, ...department }
  await client.query("SELECT set_config('app.session_creation_admission',$1,true)", [JSON.stringify({
    protocol: '1', provenance: 'channel_room', workspaceId: params.workspaceId,
    policyRevision: policy.revision, actor: params.userId,
    assistantId: params.assistantId, userId: params.userId,
    anchorKind: 'channel', sensitivity: effectiveClearance,
    channelType: params.channelType, channelId: params.channelId,
    channelIntegrationId: params.channelIntegrationId,
  })])
  return { effectiveClearance, ...department }
}

/** Constructed from verified transport claims, passed separately from input. */
export type PersonalWebSessionPrincipal = {
  actorUserId: string; authSessionId: string; authVersion: number
}

/** The account link captured at ingress, or a WeChat binding keyed by the session address. */
export type LinkedChannelPrincipal = { providerUserId: string; integrationId: string } & (
  | { accountLinkId: string; linkedAtGeneration: string; linkedAssistantId: string | null }
  | { accountLinkId?: never }
)

async function verifyDmRoute(client: PoolClient, params: Input & { workspaceId: string }, principal: LinkedChannelPrincipal) {
  const { channelType, workspaceId, assistantId, userId, channelId } = params
  let surface: string | null = providerChannelIdFromSession(channelType, channelId)
  let channel: string | null | undefined
  if (channelType === 'wechat') {
    surface = principal.providerUserId
    channel = await verifiedWechatChannelId({ workspaceId, accountId: userId, peerId: surface,
      sessionChannelId: channelId, channelIntegrationId: principal.integrationId }, client)
  } else if (principal.accountLinkId) {
    // A link is global, but the receiving installation and its route are not.
    channel = (await client.query<{ channelId: string }>(`SELECT c.id AS "channelId"
      FROM linked_identities l CROSS JOIN channel_integrations ci JOIN channels c ON c.id=ci.channel_id
      WHERE l.id=$1 AND l.provider=$8 AND l.provider_id=$2 AND l.user_id=$3
        AND l.metadata->>'reason' IS DISTINCT FROM 'email-discovery'
        AND extract(epoch FROM l.linked_at)::text=$6
        AND (SELECT cr.assistant_id FROM channel_routes cr WHERE cr.provider=l.provider AND cr.provider_id=l.provider_id FOR SHARE)
          IS NOT DISTINCT FROM $7::uuid
        AND ci.id=$4 AND ci.channel_type=l.provider AND ci.status='active'
        AND c.workspace_id=$5 AND c.channel_type=l.provider AND c.status='active' FOR UPDATE OF c FOR SHARE OF l,ci`,
    [principal.accountLinkId, principal.providerUserId, userId, principal.integrationId, workspaceId,
      principal.linkedAtGeneration, principal.linkedAssistantId, channelType])).rows[0]?.channelId
    // BYON uses the installation's default route, not a per-JID override.
    if (channelType === 'whatsapp') surface = null
  }
  if (!channel) throw new ContextNotAvailableError('workspace', 'not_a_member')
  const resolveRoute = channelType === 'telegram' ? resolveTelegramRoutingForSurface : resolveRoutingForSurface
  const routing = await resolveRoute(channel, surface, client)
  if (routing?.assistantId !== assistantId) throw new ContextNotAvailableError('workspace', 'not_found')
}

/** Choose the linked member's existing Home Department for a fresh DM. The
 * caller writes the personal session in this same transaction. */
export async function admitLinkedChannelSession<T extends Input>(client: PoolClient, params: T, principal: LinkedChannelPrincipal): Promise<T> {
  const { workspaceId, userId, assistantId } = params
  if (!workspaceId) throw new ContextNotAvailableError('workspace', 'not_found')
  const workspace = (await client.query<{ departmentReadV2: boolean }>(
    'SELECT department_read_v2 AS "departmentReadV2" FROM workspaces WHERE id=$1 FOR SHARE', [workspaceId])).rows[0]
  const assistant = (await client.query<TurnScopeAssistant>(`SELECT id,workspace_id AS "workspaceId",kind,clearance,compartments,
    default_compartments AS "defaultCompartments",team_scope_mode AS "teamScopeMode",project_scope_mode AS "projectScopeMode",
    default_project_id AS "defaultProjectId" FROM assistants WHERE id=$1 AND workspace_id=$2 FOR SHARE`, [assistantId, workspaceId])).rows[0]
  if (!workspace || !assistant) throw new ContextNotAvailableError('workspace', 'not_found')
  await verifyDmRoute(client, { ...params, workspaceId }, principal)
  // Feishu requires directory visibility even on resume. Other routed bots
  // can serve a member below the bot's tier, but never past a block or placement.
  const member = (await client.query<{ homeDepartmentId: string | null }>(
    `SELECT m.home_department_id AS "homeDepartmentId" FROM workspace_members m
     JOIN assistants a ON a.workspace_id=m.workspace_id AND a.id=$3
     WHERE m.workspace_id=$1 AND m.user_id=$2 AND CASE WHEN $4='feishu'
       THEN public.assistant_visible_to_member(m.user_id,a.id)
       ELSE NOT (m.user_id=ANY(a.blocked_user_ids)) AND public.assistant_placement_visible(m.user_id,a.id)
     END FOR SHARE OF m`, [workspaceId, userId, assistantId, params.channelType])).rows[0]
  if (!member) throw new ContextNotAvailableError('workspace', 'not_a_member')
  const existing = (await client.query(`SELECT workspace_id AS "workspaceId",effective_clearance AS "effectiveClearance",
    context_group_id AS "contextGroupId",context_project_id AS "contextProjectId",context_compartments AS "contextCompartments"
    FROM sessions s WHERE assistant_id=$1 AND user_id=$2 AND channel_type=$5 AND channel_id=$3 AND app_id=$4
      AND ${sessionKindSql.privateEnvelope('s')} FOR UPDATE`,
  [assistantId, userId, params.channelId, params.appId ?? 'Use Brian', params.channelType])).rows[0]
  if (existing) {
    if (existing.workspaceId && existing.workspaceId !== workspaceId) throw new ContextNotAvailableError('workspace', 'not_found')
    return { ...params, ...existing, workspaceId }
  }
  if (!workspace.departmentReadV2 || !member.homeDepartmentId) return params
  const binding = { contextGroupId: member.homeDepartmentId, contextProjectId: assistant.defaultProjectId ?? null }
  const execute: typeof query = (sql, values) => client.query(sql, values)
  const scope = await resolveTurnScopeSystem({ userId, workspaceId, assistant, memberMode: 'member', session: binding }, {
    store: createDbContextScopeStore(client),
    resolveReadCeilings: (uid, wid, clearance, compartments) => resolveOperationCeilingsSystem(uid, wid, clearance, compartments, true, execute),
  })
  if (!scope.activeTeam || !scope.access.departmentRead?.departments[member.homeDepartmentId]) throw new ContextNotAvailableError('team', 'outside_grant')
  const selectedProject = scope.activeProjectId
  // The receiving record includes readable labels. Live mutation authority
  // still comes from the turn resolver, whose write labels exclude oversight.
  const contextCompartments = selectedProject && scope.access.departmentRead?.projects?.[selectedProject] === 'oversight'
    ? [...scope.writeCompartments, `project:${selectedProject}`].sort()
    : scope.writeCompartments
  // Admission selects the binding only. The session INSERT applies the same
  // member, assistant and department limits as for every other connector DM.
  return { ...params, ...binding, contextCompartments }
}

/** Personal web roots are private, not ordinary shared work. No mode or
 * assistant defaults, and no ambient/attributed user is authentication proof. */
export async function admitPersonalWebSession(client: PoolClient, params: Input, principal: PersonalWebSessionPrincipal) {
  if (principal.actorUserId !== params.userId || !isPersonalChatRoot(params) || !params.workspaceId) {
    throw new PersonalChatAccessError()
  }
  await client.query('SELECT id FROM workspaces WHERE id=$1 FOR UPDATE', [params.workspaceId])
  const auth = await client.query(`SELECT s.id FROM auth_sessions s JOIN users u ON u.id=s.user_id
    WHERE s.id=$1 AND s.user_id=$2 AND s.auth_version=$3 AND u.auth_version=s.auth_version
    AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() FOR SHARE OF s,u`,
  [principal.authSessionId, principal.actorUserId, principal.authVersion])
  if (!auth.rows.length) throw new WorkspaceAccessError('authenticated_session_required', 401)
  const member = await client.query('SELECT user_id FROM workspace_members WHERE workspace_id=$1 AND user_id=$2 FOR SHARE', [params.workspaceId, params.userId])
  if (!member.rows.length) throw new PersonalChatAccessError()
  const assistant = (await client.query<TurnScopeAssistant>(`SELECT id,workspace_id AS "workspaceId",kind,clearance,compartments,
    default_compartments AS "defaultCompartments",team_scope_mode AS "teamScopeMode",project_scope_mode AS "projectScopeMode"
    FROM assistants WHERE id=$1 AND workspace_id=$2 FOR SHARE`, [params.assistantId, params.workspaceId])).rows[0]
  if (!assistant) throw new PersonalChatAccessError()
  const existing = (await client.query(`SELECT visibility,mode,workspace_id,channel_type AS "channelType",anchor_kind AS "anchorKind" FROM sessions
    WHERE assistant_id=$1 AND user_id=$2 AND channel_type='web' AND channel_id=$3 AND app_id=$4 FOR SHARE`,
  [params.assistantId, params.userId, params.channelId, params.appId ?? 'Use Brian'])).rows[0]
  if (existing) {
    const kind = classifySession(existing)
    if (kind.audience !== 'personal' || kind.anchor.kind !== 'none' || existing.workspace_id !== params.workspaceId) throw new PersonalChatAccessError()
    return params // Store UPDATE-first returns the actual binding, including null.
  }
  const policy = await readAdmissionPolicy(client, params.workspaceId)
  if (params.expectedPolicyRevision !== undefined && params.expectedPolicyRevision !== policy?.revision) throw new WorkspaceAccessError('access_policy_conflict', 409)
  const binding = { contextGroupId: params.contextGroupId ?? null, contextProjectId: params.contextProjectId ?? null }
  const scope = await resolveChatScope(client, params.userId, params.workspaceId, assistant, binding)
  const admitted = { ...params, ...binding, effectiveClearance: null,
    contextCompartments: scope.activeProject?.departmentId ? scope.writeCompartments
      : scope.activeTeam ? [scope.activeTeam.compartmentKey] : [] }
  // Reuse the terminal database authority predicate, not just receipt equality.
  // It independently enforces current member + assistant creation floors.
  const authority = await client.query<{ allowed: boolean }>(
    'SELECT personal_web_session_scope_allows($1,$2,$3,$4,$5,$6) AS allowed',
    [params.workspaceId, params.userId, params.assistantId, binding.contextGroupId, binding.contextProjectId, admitted.contextCompartments],
  )
  if (authority.rows[0]?.allowed !== true) throw new PersonalChatAccessError()
  await client.query("SELECT set_config('app.session_creation_admission',$1,true)", [JSON.stringify({
    protocol: '1', provenance: 'authenticated_personal_web', ...principal,
    workspaceId: params.workspaceId, policyRevision: policy?.revision,
    assistantId: params.assistantId, userId: params.userId, channelId: params.channelId,
    appId: params.appId ?? 'Use Brian', ...binding, compartments: admitted.contextCompartments,
  })])
  return admitted
}

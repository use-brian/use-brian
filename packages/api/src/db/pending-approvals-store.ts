/**
 * Pending approvals store — workflow `tool_call` ask-policy gate.
 *
 * Detached pattern (Phase C, Q4 §12): a row lives until approve / reject /
 * explicit expiry. No 5-minute channel-bound timeout. Web UI is always a
 * valid response surface in addition to the chosen delivery channel.
 *
 * See migration 117 + docs/architecture/features/workflow.md.
 *
 * [COMP:api/pending-approvals-store]
 */

import type { PROACTIVE_DELIVERY_TRANSPORTS } from '../session-kind.js'
import type { PoolClient } from 'pg'
import { createBrowserProfileStore, withBrowserProfileOwnerMutation } from './browser-profile-store.js'
import { createBrowserSkillGrantInTransaction } from './browser-skill-grant-store.js'
import { getAppPool, getPool, query, queryWithRLS, rlsGucSettings, rollbackAndRelease } from './client.js'
import { notifyWorkspaceChange } from '../brain-stream/notify.js'
import { appendDecisionEvent } from './decision-event-store.js'
import type { ApprovalResolutionOrigin } from '@use-brian/core/approval-review/contracts.js'
import { askQuestionPayload, type AssistantQuestion } from '@use-brian/agent-runtime/tools/base/ask-question.js'
import type { ExecutorDeps } from '@use-brian/core/workflow/executor.js'
import type { DerivedWriteEvidence } from '@use-brian/agent-runtime/security/derived-scope.js'
import { readSessionById } from './sessions.js'
import { gateSessionRead } from '../session-read-authority.js'
import { captureHumanDecisionSupport } from '../approval-review/patterns.js'

import { MEMBER_SKILL_SCOPE } from './member-skill-scope.js'

/** Approval projections retain the current authority of every persisted parent. */
async function canReadApprovalSource(userId: string, approval: PendingApproval): Promise<boolean> {
  if (approval.kind === 'staged_skill_update') {
    const target = approval.approvalPayload.targetSkillId
    if (typeof target !== 'string' || approval.arguments.targetSkillId !== target) return false
    const current = await queryWithRLS(userId,
      `SELECT 1 FROM workspace_skills WHERE workspace_id=$1 AND id::text=$2
         AND valid_to IS NULL AND ${MEMBER_SKILL_SCOPE}`, [approval.workspaceId, target])
    if (!current.rowCount) return false
  }
  if (approval.kind === 'external_action') {
    const { canReadExternalApproval } = await import('../external-approvals/sql-store.js')
    return canReadExternalApproval(userId, approval.id)
  }
  if ((approval.approvalPayload.workspaceMcpOperation === true || typeof approval.approvalPayload.workspaceMcpRunId === 'string') && approval.approverUserId !== userId) return false
  if (approval.workflowRunId) {
    if (!approval.workflowStepRunId) return false
    const parent = await queryWithRLS(userId,
      `SELECT r.id FROM workflow_runs r
       JOIN workflow_step_runs s ON s.run_id = r.id
       WHERE r.id = $1 AND r.workspace_id = $2 AND s.id = $3`,
      [approval.workflowRunId, approval.workspaceId, approval.workflowStepRunId])
    if (!parent.rows.length) return false
  } else if (approval.kind === 'workflow_step') return false
  if (!approval.blockingSessionId) {
    // These producers require a source; ON DELETE SET NULL must not publish it.
    if (approval.sourceSessionRequired || approval.kind === 'tool_invocation' || approval.kind === 'question') return false
    // A sessionless card (staged write, skill proposal, workflow refinement, sender setup) carries no
    // department evidence of its own, so only its designated approver may read it; it is never
    // published to the workspace queue. Workflow-step cards were checked against their run above.
    return Boolean(approval.workflowRunId) || approval.approverUserId === userId
  }
  return canReadApprovalSession(userId, approval.workspaceId, approval.blockingSessionId)
}

/** Hold ordinary session and department support through a browser write, then recheck expiry. */
export async function lockBrowserApprovalSource(client: PoolClient, userId: string, approval: PendingApproval): Promise<() => Promise<void>> {
  const denied = () => Object.assign(new Error('Approval source unavailable'), { code: 'profile_authority_denied' })
  let expiresAt: Date | null = null
  if (approval.blockingSessionId) {
    const session = (await client.query<{ assistant_id: string; context_compartments: string[] }>(
      'SELECT assistant_id, context_compartments FROM sessions WHERE id=$1 AND workspace_id=$2 FOR SHARE',
      [approval.blockingSessionId, approval.workspaceId])).rows[0]
    if (!session) throw denied()
    const assistant = (await client.query<{ placement_department_id: string | null }>(
      'SELECT placement_department_id FROM assistants WHERE id=$1 AND workspace_id=$2 FOR SHARE',
      [session.assistant_id, approval.workspaceId])).rows[0]
    if (!assistant) throw denied()
    const departments = [...new Set([
      ...(session.context_compartments ?? []).filter(key => key.startsWith('team:')).map(key => key.slice(5)),
      ...(assistant.placement_department_id ? [assistant.placement_department_id] : []),
    ])].sort()
    await client.query('SELECT id FROM workspace_groups WHERE workspace_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR SHARE', [approval.workspaceId, departments])
    const edges = await client.query<{ expires_at: Date | null }>(
      'SELECT expires_at FROM department_edges WHERE workspace_id=$1 AND user_id=$2 AND department_id=ANY($3::uuid[]) ORDER BY id FOR SHARE',
      [approval.workspaceId,userId,departments])
    const deadlines = edges.rows.flatMap(row => row.expires_at ? [row.expires_at.getTime()] : []).filter(time => time > Date.now())
    if (deadlines.length) expiresAt = new Date(Math.min(...deadlines))
  }
  const assertFresh = async () => {
    if (expiresAt && !(await client.query('SELECT clock_timestamp() < $1::timestamptz AS fresh',[expiresAt])).rows[0]?.fresh) throw denied()
    if (!await canReadApprovalSource(userId, approval)) throw denied()
  }
  await assertFresh()
  return assertFresh
}

/** Shared current-source check for reviewed reads and standing-grant execution. */
async function canReadApprovalSession(userId: string, workspaceId: string, sessionId: string): Promise<boolean> {
  const session = await readSessionById(sessionId)
  if (!session) return false
  const source = await query('SELECT 1 FROM sessions WHERE id = $1 AND workspace_id = $2', [sessionId, workspaceId])
  if (!source.rows.length) return false
  return await gateSessionRead(userId, session) === null
}

async function readableApprovalRows(userId: string, rows: Record<string, unknown>[]): Promise<PendingApproval[]> {
  const admitted: PendingApproval[] = []
  for (const row of rows) {
    const approval = rowToApproval(row)
    if (await canReadApprovalSource(userId, approval)) admitted.push(approval)
  }
  return admitted
}

export type PendingApprovalStatus =
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'expired'
  | 'superseded'
  /**
   * R2-2 audit rows (mig 319): a browser-skill grant auto-approved the send.
   * Never a *pending* state — rows are born `auto_approved` with
   * `responded_at` stamped, so the queue UI shows them as history, not work.
   */
  | 'auto_approved'

export type ApprovalDecisionResolution =
  | 'allow'
  | 'deny'
  | 'always_allow'
  | 'always_deny'

/** `web` (the in-app queue) or a transport with a proactive push (migration 740). */
export type ApprovalDeliveryChannel = 'web' | (typeof PROACTIVE_DELIVERY_TRANSPORTS)[number]

/**
 * Application-enforced taxonomy for the `kind` column (mig 137).
 * The DB intentionally has no CHECK constraint — future kinds are additive
 * without a migration. This union is the canonical source.
 */
export type ApprovalKind =
  | 'external_action'
  | 'department_access'
  | 'workflow_step'
  | 'tool_invocation'
  | 'staged_write'
  | 'distribution_draft'
  | 'staged_skill_creation'
  | 'staged_skill_update'
  | 'workflow_refinement'
  | 'question'
  | 'browser_skill_send'
  | 'email_sender'

/**
 * Note on nullability of `workflowRunId`, `workflowStepRunId`, `toolName`,
 * `arguments`, `deliveryChannelType`: mig 137 relaxed these to nullable at
 * the DB level so non-workflow kinds (`tool_invocation`, `staged_write`, ...)
 * can omit them. They remain typed as non-null here because every existing
 * reader queries workflow-shaped rows where they're invariably set. When a
 * future reader pulls non-workflow kinds, narrow at the call site.
 */
type PendingApprovalFields = {
  id: string
  workspaceId: string
  workflowRunId: string
  workflowStepRunId: string
  toolName: string
  arguments: Record<string, unknown>
  deliveryChannelType: ApprovalDeliveryChannel
  deliveryChannelId: string | null
  status: PendingApprovalStatus
  expiresAt: Date | null
  respondedAt: Date | null
  respondedBy: string | null
  rejectReason: string | null
  createdAt: Date
  /** Set when a chat-session is suspended awaiting this row (kind='tool_invocation'). Powers Path B resume (WU-6.4). */
  blockingSessionId: string | null
  /** Internal monotonic provenance; optional only for legacy in-memory adapters. */
  sourceSessionRequired?: boolean
  /** Per-kind payload (description/displayLines for tool_invocation; richer shapes for other kinds). */
  approvalPayload: Record<string, unknown>
  /** Originating assistant for cross-assistant per-workspace queue filtering. */
  originatingAssistantId: string | null
  /** User's free-text answer for kind='question' rows. NULL until the user submits via POST /answer.
   *  Length-capped to 8000 chars at the DB. See docs/architecture/engine/askquestion-suspend-resume.md. */
  answerText: string | null
  /**
   * Who actually decided (migration 757). `delegated_assistant` rows carry an
   * `approval_delegated_resolutions` receipt and a NULL `respondedBy`; NULL on
   * pending and legacy rows. See docs/architecture/features/approval-review.md.
   */
  resolutionOrigin?: ApprovalResolutionOrigin | null
}

/** Only external conversation requests may be unassigned. */
export type PendingApproval = PendingApprovalFields & (
  | { kind: 'external_action'; approverUserId: string | null }
  | { kind: Exclude<ApprovalKind, 'external_action'>; approverUserId: string }
)

export type CreateApprovalParams = {
  workspaceId: string
  workflowRunId: string
  workflowStepRunId: string
  /** Assistant whose scoped registry must execute the frozen tool on resume. */
  originatingAssistantId: string
  toolName: string
  arguments: Record<string, unknown>
  /** Server-resolved confirmation details displayed by the approvals queue. */
  approvalPayload?: {
    displayLines?: string[]
    /** Frozen notification and interpolation inputs reviewed with this operation. */
    toolNotification?: Parameters<NonNullable<ExecutorDeps['requestApproval']>>[0]['toolNotification']
    /** Exact learned-rule application frozen before this approval existed. */
    decisionApplicationId?: string
  }
  approverUserId: string
  deliveryChannelType: ApprovalDeliveryChannel
  deliveryChannelId?: string | null
  expiresAt?: Date | null
}

/**
 * Q10 unification — params for inserting a `kind='tool_invocation'` row when
 * a `requiresConfirmation` tool pauses (WU-6.3). The row coexists with the
 * in-memory ConfirmationResolver promise: the resolver wakes the executor on
 * fast-path resolve; the row enables the unified queue UI, audit, and
 * (under WU-6.4) restart-recovery via `blockingSessionId`.
 *
 * See docs/plans/company-brain/approvals.md → "Chat resume (Path A)".
 */
export type CreateToolInvocationParams = {
  workspaceId: string
  /** session.id — the suspended chat session. */
  blockingSessionId: string
  /** assistant.id — the assistant whose turn proposed the tool call. */
  originatingAssistantId: string
  approverUserId: string
  toolName: string
  arguments: Record<string, unknown>
  /** Description, displayLines, allowPersistentApproval — what the queue UI renders. */
  approvalPayload: {
    /** Routes to the parent-bound workspace executor, never legacy chat replay. */
    workspaceMcpOperation?: boolean
    description?: string
    displayLines?: string[]
    allowPersistentApproval?: boolean
    /** Private current-turn correlation. Never serialize to clients. */
    turnLeaseToken?: string
    /** Exact learned-rule application for this frozen tool invocation. */
    decisionApplicationId?: string
  }
  deliveryChannelType: ApprovalDeliveryChannel
  deliveryChannelId?: string | null
  expiresAt?: Date | null
}

/** Computer-use R2 (R2-5): a queued logic-block terminal send. */
export type CreateBrowserSkillSendParams = {
  workspaceId: string
  approverUserId: string
  /** The chat session the block run belongs to (context, not suspension). */
  sessionId?: string | null
  /** BlockSendApprovalPayload from core — skill/profile/site/ref/label/ceiling/drift. */
  payload: Record<string, unknown>
  expiresAt?: Date | null
}

/** Computer-use R2 (R2-2): the auto-approved audit row for a granted send. */
export type CreateBrowserSkillAuditParams = {
  workspaceId: string
  approverUserId: string
  sessionId?: string | null
  grantId: string
  payload: Record<string, unknown>
}

/**
 * Email channel (agentmail.md, D4) — the stranger-sender needs-you card.
 * `payload.channelIntegrationId` is what the approve action mutates (the
 * sender joins that integration's `config.allowedUserIds`).
 */
export type CreateEmailSenderCardParams = {
  workspaceId: string
  approverUserId: string
  originatingAssistantId: string | null
  payload: {
    /** The assistant inbox the stranger wrote to. */
    inboxAddress: string
    /** channel_integrations.id — the allowlist the approve action edits. */
    channelIntegrationId: string
    /** Lowercased sender address. */
    sender: string
    senderName: string | null
    subject: string | null
    /** Short body preview (truncated route-side). */
    preview: string | null
  }
}

const COLS = `
  id,
  workspace_id              AS "workspaceId",
  workflow_run_id           AS "workflowRunId",
  workflow_step_run_id      AS "workflowStepRunId",
  tool_name                 AS "toolName",
  arguments,
  approver_user_id          AS "approverUserId",
  delivery_channel_type     AS "deliveryChannelType",
  delivery_channel_id       AS "deliveryChannelId",
  status,
  expires_at                AS "expiresAt",
  responded_at              AS "respondedAt",
  responded_by              AS "respondedBy",
  reject_reason             AS "rejectReason",
  created_at                AS "createdAt",
  kind,
  blocking_session_id       AS "blockingSessionId",
  source_session_required   AS "sourceSessionRequired",
  approval_payload          AS "approvalPayload",
  originating_assistant_id  AS "originatingAssistantId",
  answer_text               AS "answerText",
  resolution_origin         AS "resolutionOrigin"
`

const memberOriginColumns = COLS + `, public.assistant_visible_to_member(
  nullif(current_setting('app.current_user_id',true),'')::uuid, originating_assistant_id) AS "originVisible"`

/** An assigned approval retains its source authority independently of the assistant directory. */
function memberApprovalDisplay(row: Record<string, unknown>): Record<string, unknown> {
  const payload = (row.approvalPayload ?? {}) as Record<string, unknown>
  if (row.originVisible === true && (!payload.originatingAssistantId || payload.originatingAssistantId === row.originatingAssistantId)) return row
  if (!row.originatingAssistantId && !payload.originatingAssistantId) return row
  const { originatingAssistantId: _origin, originLabel: _label, ...approvalPayload } = payload
  return { ...row, originatingAssistantId: null, approvalPayload }
}

/**
 * V2 skill auto-generation — `kind='staged_skill_update'`. Inserted by the
 * background-review worker's `skill_manage` tool when the target skill is
 * user-authored / community-authored and a curator patch needs the
 * workspace owner's approval before it lands.
 *
 * The payload carries the proposed mutation as JSON; the
 * `/api/skills/approvals/:id/approve` endpoint applies the patch in a
 * single DB transaction. See `docs/architecture/engine/skill-system.md`
 * → "Approval routing — by skill authorship".
 */
export type CreateStagedSkillUpdateParams = {
  workspaceId: string
  /** workspace_skills.id of the target skill (UUID). */
  targetSkillId: string
  /** Proposed mutation. Exactly one of newContent / diff / addedFiles is
   *  meaningful per call but the shape is permissive so a single approval
   *  can carry a patch + an added file when the curator bundles them. */
  proposedPatch: {
    newContent?: string
    diff?: string
    addedFiles?: Array<{
      kind: 'reference' | 'template' | 'script'
      name: string
      content: string
      description?: string
    }>
  }
  /** Approver — defaults to the originating assistant's owner workspace
   *  primary admin; the route resolves this. The store accepts whatever
   *  the caller passes so tests can inject explicit IDs. */
  approverUserId: string
  /** Originating assistant from the worker context. */
  originatingAssistantId: string | null
  derivation?: DerivedWriteEvidence
}

/**
 * V2 skill auto-generation — `kind='staged_skill_creation'`. Used when the
 * curator drafts a brand-new umbrella; the `workspace_skills` row is only
 * created at approve time so a rejected proposal doesn't leave a half-built
 * row behind.
 */
export type CreateStagedSkillCreationParams = {
  workspaceId: string
  proposedUmbrella: {
    slug: string
    name: string
    description: string
    /** The skill's trigger condition. Required by `skill_manage`'s own input
     *  schema (an assistant may not propose a skill it cannot say when to
     *  use), optional here so approvals staged before the field existed
     *  still materialise at approve time. */
    whenToUse?: string
    content: string
    supportFiles?: Array<{
      kind: 'reference' | 'template' | 'script'
      name: string
      content: string
      description?: string
    }>
  }
  approverUserId: string
  originatingAssistantId: string | null
  /**
   * Producer provenance (mig 308 workflow lifecycle). The session curator
   * omits both on interactive sessions; the workflow-digest pass stamps
   * `origin: 'workflow-digest'` plus the retiring workflows the candidate
   * was distilled from, and the origin-aware session curator stamps
   * `origin: 'workflow-session'` plus the live source workflow. Rides
   * `approval_payload` — additive.
   */
  origin?: string
  sourceWorkflowIds?: string[]
  /**
   * Origin-aware induction attach offer: when the candidate was induced
   * from a workflow-origin session, the approval card offers wiring the new
   * skill into the source step's `skills` allow-list. `stepId` is present
   * when the session resolved to a specific step (persistent-session key);
   * absent, the card lets the approver pick a step. Rides `approval_payload`.
   */
  attachTo?: { workflowId: string; stepId?: string }
  derivation?: DerivedWriteEvidence
}

/**
 * Origin-aware induction — `kind='workflow_refinement'`. The session curator
 * reviewing a WORKFLOW-ORIGIN session proposes a patch to the source
 * workflow's step (today: the step prompt) instead of minting a mirror
 * skill. Applied at approve time through the validated workflow-update path
 * (`docs/architecture/features/workflow.md` → "Unified approvals").
 */
export type CreateWorkflowRefinementParams = {
  workspaceId: string
  workflowId: string
  stepId: string
  proposedPatch: { prompt: string }
  /** Why the curator believes the step should change — rendered on the card. */
  rationale: string
  approverUserId: string
  originatingAssistantId: string | null
  /** The reviewed session the deviation was observed in (evidence pointer). */
  sourceSessionId?: string | null
}

/**
 * Agent-surface staged write — `kind='staged_write'` (the kind reserved as
 * plumbing by migration 137, now live). An Approve-band control-plane tool
 * call from an agent surface (brain MCP / assistant MCP / public-api chat)
 * lands here instead of executing; a human approves in the web Approvals
 * inbox and only then does the tool run. See
 * docs/architecture/integrations/agent-capability-surface.md §6.1 and
 * `packages/api/src/agent-surface/banding.ts`.
 */
export type CreateStagedWriteParams = {
  workspaceId: string
  /** The agent-toolset tool to execute on approval. */
  toolName: string
  /** Frozen tool input, re-validated against the tool schema at apply time. */
  toolInput: Record<string, unknown>
  approverUserId: string
  originatingAssistantId: string | null
  /** Which agent surface staged this write — rendered in the Approvals inbox. */
  surface: 'brain_mcp' | 'assistant_mcp' | 'public_api'
  /** The authenticating credential id (brain key / api key / oauth grant). */
  credentialId: string
  /** Human-readable origin, e.g. the key name — the §7.3.2 provenance stamp. */
  originLabel?: string
}

/**
 * askQuestion suspend-resume — params for inserting a `kind='question'` row
 * when the coordinator calls askQuestion as the sole tool and the chat
 * route has opted into suspend behavior. Workflow columns are NULL;
 * `tool_name='askQuestion'` carries the tool ident; `arguments` carries
 * the `{ question }` input the model proposed (same semantics as
 * tool_invocation — frozen at suspend time); `approval_payload` mirrors
 * the question into a stable shape the resume worker reads without
 * re-parsing the JSONB arguments.
 *
 * See docs/architecture/engine/askquestion-suspend-resume.md.
 */
export type CreateQuestionParams = {
  /** Host-only link for an ordinary question in a parent-bound MCP run. */
  workspaceMcpRunId?: string
  workspaceId: string
  blockingSessionId: string
  originatingAssistantId: string
  approverUserId: string
  /** The model's question text — surfaced verbatim to the user. */
  question: string
  /** The `toolUseId` of the suspended askQuestion call. The resume worker
   *  synthesizes a tool_result keyed by this id so the queryLoop pairing
   *  invariant holds when it re-enters at `session_resume_points.loop_step_index`. */
  toolUseId: string
  actionId?: string
  version?: string | number
  context?: string
  allowCustom?: boolean
  options?: string[]
  deliveryChannelType: ApprovalDeliveryChannel
  deliveryChannelId?: string | null
  /** Optional. Default policy: now + 24h (chat-route-side). NULL = never expire. */
  expiresAt?: Date | null
  /** Internal native Task question. Never supplied by askQuestion model input. */
  executionQuestion?: { executionId: string; controlRevision: number; sourceTaskId: string }
}

/** The askQuestion input fields of a question row, in schema order. */
function questionInputFrom(params: CreateQuestionParams): AssistantQuestion {
  return {
    question: params.question,
    ...(params.allowCustom !== undefined ? { allowCustom: params.allowCustom } : {}),
    ...(params.actionId !== undefined ? { actionId: params.actionId } : {}),
    ...(params.version !== undefined ? { version: params.version } : {}),
    ...(params.context !== undefined ? { context: params.context } : {}),
    ...(params.options !== undefined ? { options: params.options } : {}),
  }
}

/**
 * Read projection of a stored question for `GET /api/sessions/:id/pending`:
 * every askQuestion schema field present in `approval_payload`, each validated
 * on its own (a malformed stored field is omitted, never served). Returns
 * `question: null` when the stored text is unusable, as the route always has.
 * See askquestion-suspend-resume.md → "Question payload contract".
 */
export function pendingQuestionPayload(
  approvalPayload: Record<string, unknown>,
): Omit<AssistantQuestion, 'question'> & { question: string | null } {
  const projected = askQuestionPayload(approvalPayload)
  if (projected) return projected
  return { question: null }
}

export type PendingApprovalsStore = {
  /** System-level write — caller is the workflow executor on pause. */
  create(params: CreateApprovalParams): Promise<PendingApproval>

  /**
   * System-level write — Q10 unification (WU-6.3). Inserts a
   * `kind='tool_invocation'` row when a `requiresConfirmation` tool pauses
   * in chat. Workflow columns are NULL; `approval_payload` carries the
   * queue-UI render data; `blocking_session_id` powers Path B resume.
   */
  createToolInvocation(params: CreateToolInvocationParams): Promise<PendingApproval>

  /**
   * V2 skill auto-generation — stage a curator patch against a user- or
   * community-authored skill. Returns the new row's id; the row's status
   * starts as `pending`.
   */
  createStagedSkillUpdate(params: CreateStagedSkillUpdateParams): Promise<PendingApproval>

  /**
   * V2 skill auto-generation — stage a curator-drafted new umbrella. The
   * `workspace_skills` row is NOT created here; it's inserted at approve
   * time by the route handler. Returns the new approval row.
   */
  createStagedSkillCreation(params: CreateStagedSkillCreationParams): Promise<PendingApproval>

  /**
   * Origin-aware induction — stage a curator-proposed patch to a workflow
   * step (`kind='workflow_refinement'`). Nothing mutates here; the skill-
   * approvals route applies the patch through the validated workflow-update
   * path at approve time.
   */
  createWorkflowRefinement(params: CreateWorkflowRefinementParams): Promise<PendingApproval>

  /**
   * System read — newest pending `workflow_refinement` for a (workflow,
   * step) pair. Same dedupe gate as the staged-skill reads: while one
   * refinement for a step sits unresolved, the curator must not stack
   * another every review tick.
   */
  findPendingWorkflowRefinement(
    workspaceId: string,
    workflowId: string,
    stepId: string,
  ): Promise<PendingApproval | null>

  /**
   * Agent surface — stage an Approve-band control-plane write
   * (`kind='staged_write'`). The tool does NOT execute here; the unified
   * approvals route applies it on approve via the agent-surface staged-write
   * executor. System-level write (the caller is API-key authed).
   */
  createStagedWrite(params: CreateStagedWriteParams): Promise<PendingApproval>

  /**
   * askQuestion suspend-resume — System-level write. Inserts a
   * `kind='question'` row when the engine suspends a chat session awaiting
   * a user-typed answer. Workflow columns NULL; `tool_name='askQuestion'`;
   * `arguments = { question }`; `approval_payload = { question, toolUseId }`.
   *
   * The resume worker reads `tool_use_id` from the payload to synthesize a
   * matching tool_result on resume. See
   * docs/architecture/engine/askquestion-suspend-resume.md.
   */
  createQuestion(params: CreateQuestionParams): Promise<PendingApproval>

  /**
   * Computer-use R2 — queue a logic-block's terminal send
   * (`kind='browser_skill_send'`, R2-5). The block's host-side gate polls
   * this row (`getByIdSystem`) while the sandbox waits; the approvals route
   * offers Deny / Allow once / Allow always for this block+profile.
   */
  createBrowserSkillSend(params: CreateBrowserSkillSendParams): Promise<PendingApproval>

  /**
   * Computer-use R2 — the R2-2 AUDIT row for a grant auto-approval: born
   * `status='auto_approved'` with `responded_at` stamped. Auto-approve is
   * never invisible.
   */
  createBrowserSkillAudit(params: CreateBrowserSkillAuditParams): Promise<PendingApproval>

  /**
   * Email channel (agentmail.md, D4) — the "stranger mailed the assistant"
   * needs-you card (`kind='email_sender'`). Created by the webhook route when
   * a non-allowlisted sender's mail arrives (the mail itself files through
   * ingest; the card carries the "allowlist this sender" action). Deduped:
   * an existing pending card for the same inbox + sender is returned instead
   * of inserting a duplicate. System-level write (webhook is pre-auth).
   */
  createEmailSenderCard(params: CreateEmailSenderCardParams): Promise<PendingApproval>

  /**
   * Expire ONE pending row (the block runner's send-wait deadline). The
   * periodic `expireDue()` sweep also catches it; this makes the state flip
   * immediate so the queue never shows a send the sandbox stopped waiting on.
   */
  expireById(id: string): Promise<void>

  /**
   * Atomic answer — flips a `kind='question'` row from 'pending' to
   * 'approved', writes `answer_text`, stamps `responded_at` + `responded_by`.
   * Returns the updated row, or `null` if already non-pending (idempotency).
   * Caller (the /answer route) enqueues the session-resume job after a
   * successful flip.
   */
  recordAnswer(
    id: string,
    answerText: string,
    responderUserId: string,
  ): Promise<PendingApproval | null>
  /** Ordinary machine answer, never human approval or connector authorization
   *  (a `connector_authorization:*` question is refused; other action ids are inert). */
  recordExternalQuestionAnswer(id: string, answerText: string, runId: string, actorId: string): Promise<PendingApproval | null>

  /** RLS-gated — pending skill approvals (both kinds) for a workspace. */
  listSkillApprovals(userId: string, workspaceId: string): Promise<PendingApproval[]>

  /**
   * System read — newest pending `staged_skill_update` targeting a skill.
   * The dedupe gate for the curator: while a proposal for a skill sits
   * unresolved, a busy session would otherwise re-stage a near-identical
   * one every review tick until a human acts. See
   * `docs/architecture/engine/skill-system.md` → "Approval routing".
   */
  findPendingStagedSkillUpdate(
    workspaceId: string,
    targetSkillId: string,
  ): Promise<PendingApproval | null>

  /**
   * System read — newest pending `staged_skill_creation` proposing a slug.
   * Same dedupe gate as `findPendingStagedSkillUpdate`, keyed on the
   * proposed umbrella's slug.
   */
  findPendingStagedSkillCreation(
    workspaceId: string,
    slug: string,
  ): Promise<PendingApproval | null>

  /** RLS-gated — workspace members only. Used by the approval queue. */
  listPendingForWorkspace(userId: string, workspaceId: string): Promise<PendingApproval[]>

  /** Newest readable pending question for the session being resumed. */
  findBlockingQuestion(userId: string, workspaceId: string, sessionId: string): Promise<PendingApproval | null>

  /** RLS-gated — used by the workspace-pending-count badge. */
  countPendingForUser(userId: string): Promise<number>

  /** RLS-gated single-row lookup for the approve/reject route. */
  getById(userId: string, id: string): Promise<PendingApproval | null>

  /** System-level read for the executor's resume path. */
  getByIdSystem(id: string): Promise<PendingApproval | null>

  /**
   * Body-only revision for a pending workflow IMAP email. Atomically
   * supersedes the approval the user saw and creates its immutable
   * replacement while preserving the envelope, thread, workflow cursor,
   * mailbox authority, approver, and expiry. Returns null when the source
   * row lost an approve/edit race, is not an IMAP workflow approval, belongs
   * to another approver, or the body is unchanged.
   */
  reviseWorkflowEmailBody(
    id: string,
    body: string,
    responderUserId: string,
  ): Promise<PendingApproval | null>

  /**
   * Atomic respond — flips a pending row to approved/rejected and stamps
   * the responder. Returns the updated row, or `null` if the row was
   * already non-pending (idempotency: double-click on Approve/Reject is a
   * no-op the second time).
   */
  /** Atomic browser standing grant, approval status and decision event. */
  respondBrowserSkill?(id: string, responderUserId: string, decision: 'approved' | 'rejected', options?: { grantAlways?: boolean; reason?: string }): Promise<{ approval: PendingApproval; grantId: string | null } | null>

  respond(
    id: string,
    decision: 'approved' | 'rejected',
    responderUserId: string,
    rejectReason?: string,
    resolution?: ApprovalDecisionResolution,
  ): Promise<PendingApproval | null>

  /**
   * Sweep: mark every row whose expires_at has elapsed as 'expired'.
   * Called periodically by the scheduling poll worker. Returns the rows
   * that flipped, so the caller can resume the parent runs into 'failed'.
   */
  expireDue(): Promise<PendingApproval[]>

  /**
   * askQuestion suspend-resume (Phase 5) — sweep ONLY `kind='question'`
   * rows past their TTL. Kept distinct from the catch-all `expireDue()`
   * because the post-expire actions differ: workflow rows fail their
   * parent step+run; question rows trigger a chat-resume so the user
   * gets a final "the question expired" synthesis turn. The two sweeps
   * race-safely because they target different kinds. See
   * docs/architecture/engine/askquestion-suspend-resume.md.
   */
  expireDueQuestions(): Promise<PendingApproval[]>

  // ── Wave 3 admin methods (ADM-A — Surface #2 cross-tenant approvals) ──
  // All four bypass RLS; the route layer is gated by `requireAdminKey`.
  // None of these returns `arguments` or the full `approval_payload` —
  // the detail view returns a `payloadSummary` shape with only safe keys
  // (description / displayLineCount / allowPersistentApproval). See
  // docs/plans/company-brain/admin-ui-revamp.md → "No reading message
  // bodies cross-tenant".

  /**
   * Admin cross-tenant list — bypasses RLS. Metadata-only (no message
   * bodies, no arguments — see `listForAdmin`'s row shape).
   *
   * Pagination is opaque-cursor on (createdAt, id) — the response carries
   * the next cursor if there are more rows.
   */
  listForAdmin(params: AdminListApprovalsParams): Promise<AdminListApprovalsResult>

  /**
   * Workspace ranking — cross-tenant queue depth + oldest pending.
   * Powers the top-of-page "which workspaces are stuck?" view.
   * One row per workspace with at least one pending approval, ordered by
   * pendingCount DESC, oldestPendingAt ASC.
   */
  rankWorkspacesForAdmin(opts?: { limit?: number; kind?: ApprovalKind }): Promise<AdminWorkspaceRankRow[]>

  /**
   * Admin single-row fetch — bypasses RLS, returns metadata only.
   * Used by the per-approval drill-in page. Argument values are NOT
   * returned (cross-tenant privacy boundary).
   */
  getByIdForAdmin(id: string): Promise<AdminApprovalDetail | null>

  /**
   * Force-expire a pending approval. Bypasses RLS. Returns the row that
   * flipped, or `null` if the approval was already non-pending. The route
   * is responsible for writing the audit `analytics_events` row on top of
   * this — the store stays pure.
   */
  forceExpireForAdmin(id: string): Promise<PendingApproval | null>
}

// ── Admin types ──────────────────────────────────────────────────

/** Cross-tenant list params. */
export type AdminListApprovalsParams = {
  workspaceId?: string
  kind?: ApprovalKind
  status?: PendingApprovalStatus
  /** Opaque cursor returned by the previous page. Decoded as `${createdAtIso}_${id}`. */
  cursor?: string
  limit?: number
}

/** A row in the admin list — metadata only (no arguments, no payload bodies). */
export type AdminApprovalRow = {
  id: string
  workspaceId: string
  kind: ApprovalKind
  status: PendingApprovalStatus
  toolName: string | null
  workflowRunId: string | null
  workflowStepRunId: string | null
  blockingSessionId: string | null
  originatingAssistantId: string | null
  approverUserId: string | null
  deliveryChannelType: ApprovalDeliveryChannel | null
  expiresAt: Date | null
  respondedAt: Date | null
  createdAt: Date
  /** Seconds between createdAt and now() (or respondedAt, if responded). */
  ageSeconds: number
}

export type AdminListApprovalsResult = {
  rows: AdminApprovalRow[]
  /** Next-page cursor; null when no more rows. */
  nextCursor: string | null
}

/** One row per workspace in the ranking card. */
export type AdminWorkspaceRankRow = {
  workspaceId: string
  pendingCount: number
  oldestPendingAt: Date
}

/** Detail view — same as AdminApprovalRow plus the per-kind payload metadata. */
export type AdminApprovalDetail = AdminApprovalRow & {
  /** Per-kind shallow payload — only safe keys (description / displayLines headers / allowPersistentApproval). */
  payloadSummary: {
    description: string | null
    displayLineCount: number
    allowPersistentApproval: boolean | null
  }
}

function rowToApproval(row: Record<string, unknown>): PendingApproval {
  return {
    id: row.id as string,
    workspaceId: row.workspaceId as string,
    workflowRunId: row.workflowRunId as string,
    workflowStepRunId: row.workflowStepRunId as string,
    toolName: row.toolName as string,
    arguments: (row.arguments as Record<string, unknown>) ?? {},
    ...(row.kind === 'external_action'
      ? { kind: 'external_action' as const, approverUserId: row.approverUserId as string | null }
      : { kind: (row.kind as Exclude<ApprovalKind, 'external_action'>) ?? 'workflow_step', approverUserId: row.approverUserId as string }),
    deliveryChannelType: row.deliveryChannelType as ApprovalDeliveryChannel,
    deliveryChannelId: (row.deliveryChannelId as string | null) ?? null,
    status: row.status as PendingApprovalStatus,
    expiresAt: (row.expiresAt as Date | null) ?? null,
    respondedAt: (row.respondedAt as Date | null) ?? null,
    respondedBy: (row.respondedBy as string | null) ?? null,
    rejectReason: (row.rejectReason as string | null) ?? null,
    createdAt: row.createdAt as Date,
    blockingSessionId: (row.blockingSessionId as string | null) ?? null,
    sourceSessionRequired: row.sourceSessionRequired === true,
    approvalPayload: (row.approvalPayload as Record<string, unknown>) ?? {},
    originatingAssistantId: (row.originatingAssistantId as string | null) ?? null,
    answerText: (row.answerText as string | null) ?? null,
    resolutionOrigin: (row.resolutionOrigin as ApprovalResolutionOrigin | null) ?? null,
  }
}

/** The browser runner renews the assigned human's source authority at each poll. */
export async function readBrowserSendApprovalStatus(
  store: Pick<PendingApprovalsStore, 'getByIdSystem' | 'getById'>,
  id: string,
): Promise<PendingApprovalStatus | 'unavailable' | null> {
  const binding = await store.getByIdSystem(id)
  if (!binding) return null
  if (binding.kind !== 'browser_skill_send') return 'unavailable'
  const current = await store.getById(binding.approverUserId, id)
  if (!current || current.kind !== 'browser_skill_send' || current.approverUserId !== binding.approverUserId) return 'unavailable'
  // A delegated approval is approved only while its receipt still validates
  // (docs/architecture/features/approval-review.md -> "Consumption").
  if (current.status === 'approved' && current.resolutionOrigin === 'delegated_assistant') {
    const { consumeDelegatedReceipt } = await import('../approval-review/consumption.js')
    if (!(await consumeDelegatedReceipt(current)).ok) return 'unavailable'
  }
  return current.status
}

function canonicalApprovalToolName(toolName: string): string {
  return toolName.split('__', 1)[0]
}

function isReviewedEmailApproval(approval: PendingApproval): boolean {
  return approval.kind === 'workflow_step'
    && canonicalApprovalToolName(approval.toolName) === 'imapSendMessage'
}

function emailRevision(approval: PendingApproval): number {
  const raw = approval.approvalPayload.emailDraftRevision
  return typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? raw : 1
}

function approvalAccountKey(approval: PendingApproval): string | null {
  const candidates = [
    approval.approvalPayload.accountKey,
    approval.approvalPayload.mailboxAccountKey,
    approval.arguments.account,
  ]
  const key = candidates.find((value) => typeof value === 'string' && value.trim().length > 0)
  return typeof key === 'string' ? key.trim().slice(0, 256) : null
}

function approvalSensitivity(
  approval: PendingApproval,
): 'public' | 'internal' | 'confidential' | 'restricted' {
  const value = approval.approvalPayload.sensitivity
  return value === 'public' || value === 'internal' || value === 'confidential' || value === 'restricted'
    ? value
    : 'internal'
}

function decisionApplicationId(approval: PendingApproval): string | null {
  const value = approval.approvalPayload.decisionApplicationId
  return typeof value === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
    ? value
    : null
}

function approvalScope(
  approval: PendingApproval,
): 'instance' | 'account' | 'tool' {
  if (isReviewedEmailApproval(approval) || approval.kind === 'email_sender') return 'account'
  return approval.toolName ? 'tool' : 'instance'
}

export function createPendingApprovalsStore(): PendingApprovalsStore {
  return {
    async create(params) {
      const result = await query(
        `INSERT INTO pending_approvals (
           workspace_id, workflow_run_id, workflow_step_run_id, tool_name,
           arguments, approval_payload, approver_user_id, delivery_channel_type,
           delivery_channel_id, expires_at, originating_assistant_id
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         RETURNING ${COLS}`,
        [
          params.workspaceId,
          params.workflowRunId,
          params.workflowStepRunId,
          params.toolName,
          JSON.stringify(params.arguments),
          JSON.stringify(params.approvalPayload ?? {}),
          params.approverUserId,
          params.deliveryChannelType,
          params.deliveryChannelId ?? null,
          params.expiresAt ?? null,
          params.originatingAssistantId,
        ],
      )
      const approval = rowToApproval(result.rows[0] as Record<string, unknown>)
      notifyWorkspaceChange(approval.workspaceId, 'approval', 'create', approval.id)
      return approval
    },

    async createStagedSkillUpdate(params) {
      // `arguments` is the canonical place for the proposed mutation so the
      // unified-queue UI can render the diff without a special-case path
      // through `approval_payload`. Workflow columns are NULL; the
      // application enforces the kind taxonomy.
      const result = await query(
        `INSERT INTO pending_approvals (
           workspace_id, kind, approver_user_id, tool_name, arguments,
           approval_payload, delivery_channel_type, delivery_channel_id,
           originating_assistant_id, workflow_run_id, workflow_step_run_id,
           blocking_session_id, expires_at
         )
         VALUES ($1, 'staged_skill_update', $2, 'skill_manage', $3, $4,
                 'web', NULL, $5, NULL, NULL, NULL, NULL)
         RETURNING ${COLS}`,
        [
          params.workspaceId,
          params.approverUserId,
          JSON.stringify({
            targetSkillId: params.targetSkillId,
            patch: params.proposedPatch,
            derivation: params.derivation,
          }),
          JSON.stringify({
            kind: 'staged_skill_update',
            targetSkillId: params.targetSkillId,
            originatingAssistantId: params.originatingAssistantId,
          }),
          params.originatingAssistantId ?? null,
        ],
      )
      const approval = rowToApproval(result.rows[0] as Record<string, unknown>)
      notifyWorkspaceChange(approval.workspaceId, 'approval', 'create', approval.id)
      return approval
    },

    async createStagedSkillCreation(params) {
      const result = await query(
        `INSERT INTO pending_approvals (
           workspace_id, kind, approver_user_id, tool_name, arguments,
           approval_payload, delivery_channel_type, delivery_channel_id,
           originating_assistant_id, workflow_run_id, workflow_step_run_id,
           blocking_session_id, expires_at
         )
         VALUES ($1, 'staged_skill_creation', $2, 'skill_manage', $3, $4,
                 'web', NULL, $5, NULL, NULL, NULL, NULL)
         RETURNING ${COLS}`,
        [
          params.workspaceId,
          params.approverUserId,
          JSON.stringify({ umbrella: params.proposedUmbrella, derivation: params.derivation }),
          JSON.stringify({
            kind: 'staged_skill_creation',
            originatingAssistantId: params.originatingAssistantId,
            ...(params.origin ? { origin: params.origin } : {}),
            ...(params.sourceWorkflowIds?.length
              ? { sourceWorkflowIds: params.sourceWorkflowIds }
              : {}),
            ...(params.attachTo ? { attachTo: params.attachTo } : {}),
          }),
          params.originatingAssistantId ?? null,
        ],
      )
      const approval = rowToApproval(result.rows[0] as Record<string, unknown>)
      notifyWorkspaceChange(approval.workspaceId, 'approval', 'create', approval.id)
      return approval
    },

    async createWorkflowRefinement(params) {
      // `arguments` carries the full proposal (what the apply path reads);
      // `approval_payload` mirrors the routing keys for the dedupe read +
      // card rendering, matching the staged_skill_* convention. Workflow
      // run columns stay NULL — this row targets a workflow DEFINITION, not
      // a paused run.
      const result = await query(
        `INSERT INTO pending_approvals (
           workspace_id, kind, approver_user_id, tool_name, arguments,
           approval_payload, delivery_channel_type, delivery_channel_id,
           originating_assistant_id, workflow_run_id, workflow_step_run_id,
           blocking_session_id, expires_at
         )
         VALUES ($1, 'workflow_refinement', $2, 'workflow_refine', $3, $4,
                 'web', NULL, $5, NULL, NULL, NULL, NULL)
         RETURNING ${COLS}`,
        [
          params.workspaceId,
          params.approverUserId,
          JSON.stringify({
            workflowId: params.workflowId,
            stepId: params.stepId,
            patch: params.proposedPatch,
            rationale: params.rationale,
          }),
          JSON.stringify({
            kind: 'workflow_refinement',
            workflowId: params.workflowId,
            stepId: params.stepId,
            originatingAssistantId: params.originatingAssistantId,
            ...(params.sourceSessionId ? { sourceSessionId: params.sourceSessionId } : {}),
          }),
          params.originatingAssistantId ?? null,
        ],
      )
      const approval = rowToApproval(result.rows[0] as Record<string, unknown>)
      notifyWorkspaceChange(approval.workspaceId, 'approval', 'create', approval.id)
      return approval
    },

    async findPendingWorkflowRefinement(workspaceId, workflowId, stepId) {
      const result = await query(
        `SELECT ${COLS} FROM pending_approvals
         WHERE workspace_id = $1
           AND kind = 'workflow_refinement'
           AND status = 'pending'
           AND approval_payload->>'workflowId' = $2
           AND approval_payload->>'stepId' = $3
         ORDER BY created_at DESC
         LIMIT 1`,
        [workspaceId, workflowId, stepId],
      )
      const row = result.rows[0]
      return row ? rowToApproval(row as Record<string, unknown>) : null
    },

    async createStagedWrite(params) {
      const result = await query(
        `INSERT INTO pending_approvals (
           workspace_id, kind, approver_user_id, tool_name, arguments,
           approval_payload, delivery_channel_type, delivery_channel_id,
           originating_assistant_id, workflow_run_id, workflow_step_run_id,
           blocking_session_id, expires_at
         )
         VALUES ($1, 'staged_write', $2, $3, $4, $5,
                 'web', NULL, $6, NULL, NULL, NULL, NULL)
         RETURNING ${COLS}`,
        [
          params.workspaceId,
          params.approverUserId,
          params.toolName,
          JSON.stringify(params.toolInput),
          JSON.stringify({
            kind: 'staged_write',
            surface: params.surface,
            credentialId: params.credentialId,
            originLabel: params.originLabel ?? null,
            originatingAssistantId: params.originatingAssistantId,
          }),
          params.originatingAssistantId ?? null,
        ],
      )
      const approval = rowToApproval(result.rows[0] as Record<string, unknown>)
      notifyWorkspaceChange(approval.workspaceId, 'approval', 'create', approval.id)
      return approval
    },

    async createEmailSenderCard(params) {
      // Dedupe: one pending card per (workspace, inbox, sender). Repeat mail
      // from the same stranger returns the existing card instead of stacking.
      const existing = await query(
        `SELECT ${COLS} FROM pending_approvals
         WHERE workspace_id = $1
           AND kind = 'email_sender'
           AND status = 'pending'
           AND approval_payload->>'sender' = $2
           AND approval_payload->>'inboxAddress' = $3
         LIMIT 1`,
        [params.workspaceId, params.payload.sender, params.payload.inboxAddress],
      )
      if (existing.rows[0]) {
        return rowToApproval(existing.rows[0] as Record<string, unknown>)
      }
      const result = await query(
        `INSERT INTO pending_approvals (
           workspace_id, kind, approver_user_id, tool_name, arguments,
           approval_payload, delivery_channel_type, delivery_channel_id,
           originating_assistant_id, workflow_run_id, workflow_step_run_id,
           blocking_session_id, expires_at
         )
         VALUES ($1, 'email_sender', $2, 'emailSenderReview', $3, $4,
                 'web', NULL, $5, NULL, NULL, NULL, NULL)
         RETURNING ${COLS}`,
        [
          params.workspaceId,
          params.approverUserId,
          JSON.stringify({ sender: params.payload.sender }),
          JSON.stringify({ kind: 'email_sender', ...params.payload }),
          params.originatingAssistantId ?? null,
        ],
      )
      const approval = rowToApproval(result.rows[0] as Record<string, unknown>)
      notifyWorkspaceChange(approval.workspaceId, 'approval', 'create', approval.id)
      return approval
    },

    async listSkillApprovals(userId, workspaceId) {
      // `workflow_refinement` rides the same curator queue: it is the third
      // output of the background review worker, resolved on the same web
      // surface as the staged_skill_* kinds.
      const result = await queryWithRLS(
        userId,
        `SELECT ${memberOriginColumns} FROM pending_approvals
         WHERE workspace_id = $1
           AND kind IN ('staged_skill_update', 'staged_skill_creation', 'workflow_refinement')
           AND status = 'pending'
         ORDER BY created_at DESC`,
        [workspaceId],
      )
      return readableApprovalRows(userId, result.rows.map(memberApprovalDisplay))
    },

    async findPendingStagedSkillUpdate(workspaceId, targetSkillId) {
      const result = await query(
        `SELECT ${COLS} FROM pending_approvals
         WHERE workspace_id = $1
           AND kind = 'staged_skill_update'
           AND status = 'pending'
           AND approval_payload->>'targetSkillId' = $2
         ORDER BY created_at DESC
         LIMIT 1`,
        [workspaceId, targetSkillId],
      )
      const row = result.rows[0]
      return row ? rowToApproval(row as Record<string, unknown>) : null
    },

    async findPendingStagedSkillCreation(workspaceId, slug) {
      const result = await query(
        `SELECT ${COLS} FROM pending_approvals
         WHERE workspace_id = $1
           AND kind = 'staged_skill_creation'
           AND status = 'pending'
           AND arguments->'umbrella'->>'slug' = $2
         ORDER BY created_at DESC
         LIMIT 1`,
        [workspaceId, slug],
      )
      const row = result.rows[0]
      return row ? rowToApproval(row as Record<string, unknown>) : null
    },

    async createToolInvocation(params) {
      // Strip undefined keys so JSONB queries stay symmetric — `{}` vs
      // `{description: undefined}` are different at the wire layer.
      const payload: Record<string, unknown> = {}
      if (params.approvalPayload.workspaceMcpOperation === true) payload.workspaceMcpOperation = true
      if (params.approvalPayload.description !== undefined) {
        payload.description = params.approvalPayload.description
      }
      if (params.approvalPayload.displayLines !== undefined) {
        payload.displayLines = params.approvalPayload.displayLines
      }
      if (params.approvalPayload.allowPersistentApproval !== undefined) {
        payload.allowPersistentApproval = params.approvalPayload.allowPersistentApproval
      }
      if (params.approvalPayload.turnLeaseToken !== undefined) {
        payload.turnLeaseToken = params.approvalPayload.turnLeaseToken
      }
      if (params.approvalPayload.decisionApplicationId !== undefined) {
        payload.decisionApplicationId = params.approvalPayload.decisionApplicationId
      }

      const result = await query(
        `INSERT INTO pending_approvals (
           workspace_id, kind, blocking_session_id, originating_assistant_id,
           approver_user_id, tool_name, arguments, approval_payload,
           delivery_channel_type, delivery_channel_id, expires_at,
           workflow_run_id, workflow_step_run_id
         )
         VALUES ($1, 'tool_invocation', $2, $3, $4, $5, $6, $7, $8, $9, $10, NULL, NULL)
         RETURNING ${COLS}`,
        [
          params.workspaceId,
          params.blockingSessionId,
          params.originatingAssistantId,
          params.approverUserId,
          params.toolName,
          JSON.stringify(params.arguments),
          JSON.stringify(payload),
          params.deliveryChannelType,
          params.deliveryChannelId ?? null,
          params.expiresAt ?? null,
        ],
      )
      const approval = rowToApproval(result.rows[0] as Record<string, unknown>)
      notifyWorkspaceChange(approval.workspaceId, 'approval', 'create', approval.id)
      return approval
    },

    async createBrowserSkillSend(params) {
      const result = await query(
        `INSERT INTO pending_approvals (
           workspace_id, kind, blocking_session_id, approver_user_id,
           tool_name, arguments, approval_payload,
           delivery_channel_type, expires_at,
           workflow_run_id, workflow_step_run_id
         )
         VALUES ($1, 'browser_skill_send', $2, $3, 'runBrowserSkill', $4, $4, 'web', $5, NULL, NULL)
         RETURNING ${COLS}`,
        [
          params.workspaceId,
          params.sessionId ?? null,
          params.approverUserId,
          JSON.stringify(params.payload),
          params.expiresAt ?? null,
        ],
      )
      const approval = rowToApproval(result.rows[0] as Record<string, unknown>)
      notifyWorkspaceChange(approval.workspaceId, 'approval', 'create', approval.id)
      return approval
    },

    async createBrowserSkillAudit(params) {
      if (params.sessionId && !await canReadApprovalSession(params.approverUserId, params.workspaceId, params.sessionId)) {
        throw new Error('Browser approval source unavailable')
      }
      // Born auto_approved (R2-2): history, never work. responded_by is the
      // grant's beneficiary — the human whose standing grant fired.
      const result = await query(
        `INSERT INTO pending_approvals (
           workspace_id, kind, blocking_session_id, approver_user_id,
           tool_name, arguments, approval_payload,
           delivery_channel_type, status, responded_at, responded_by,
           workflow_run_id, workflow_step_run_id, resolution_origin
         )
         VALUES ($1, 'browser_skill_send', $2, $3, 'runBrowserSkill', $4, $5, 'web', 'auto_approved', now(), $3, NULL, NULL, 'standing_grant')
         RETURNING ${COLS}`,
        [
          params.workspaceId,
          params.sessionId ?? null,
          params.approverUserId,
          JSON.stringify(params.payload),
          JSON.stringify({ ...params.payload, grantId: params.grantId }),
        ],
      )
      const approval = rowToApproval(result.rows[0] as Record<string, unknown>)
      notifyWorkspaceChange(approval.workspaceId, 'approval', 'create', approval.id)
      return approval
    },

    async expireById(id) {
      const result = await query(
        `UPDATE pending_approvals SET status = 'expired', responded_at = now()
          WHERE id = $1 AND status = 'pending'
          RETURNING workspace_id AS "workspaceId"`,
        [id],
      )
      const row = result.rows[0] as { workspaceId: string } | undefined
      if (row) notifyWorkspaceChange(row.workspaceId, 'approval', 'update', id)
    },

    async createQuestion(params) {
      // Store the full question payload (askquestion-suspend-resume.md →
      // "Question payload contract") in BOTH `arguments` (so the resume
      // worker's synthesized tool_use carries the original input) and
      // `approval_payload` (so the queue UI + answer route can read it
      // without parsing arguments). `toolUseId` and the server-owned links
      // live in payload only — engine idents, not user-visible arguments.
      const question = questionInputFrom(params)
      const payload = {
        ...question,
        toolUseId: params.toolUseId,
        ...(params.workspaceMcpRunId ? { workspaceMcpRunId: params.workspaceMcpRunId } : {}),
        ...(params.executionQuestion ? { operation: 'routine_input', ...params.executionQuestion } : {}),
      }
      const result = await query(
        `INSERT INTO pending_approvals (
           workspace_id, kind, blocking_session_id, originating_assistant_id,
           approver_user_id, tool_name, arguments, approval_payload,
           delivery_channel_type, delivery_channel_id, expires_at,
           workflow_run_id, workflow_step_run_id
         )
         VALUES ($1, 'question', $2, $3, $4, 'askQuestion', $5, $6, $7, $8, $9, NULL, NULL)
         ${params.executionQuestion ? `ON CONFLICT ((approval_payload->>'executionId'), (approval_payload->>'controlRevision'))
           WHERE kind='question' AND approval_payload->>'operation'='routine_input' DO NOTHING` : ''}
         RETURNING ${COLS}`,
        [
          params.workspaceId,
          params.blockingSessionId,
          params.originatingAssistantId,
          params.approverUserId,
          JSON.stringify(question),
          JSON.stringify(payload),
          params.deliveryChannelType,
          params.deliveryChannelId ?? null,
          params.expiresAt ?? null,
        ],
      )
      if (!result.rows[0] && params.executionQuestion) {
        const existing = await query(`SELECT ${COLS} FROM pending_approvals WHERE kind='question'
          AND approval_payload->>'operation'='routine_input' AND approval_payload->>'executionId'=$1
          AND approval_payload->>'controlRevision'=$2`, [params.executionQuestion.executionId, String(params.executionQuestion.controlRevision)])
        return rowToApproval(existing.rows[0] as Record<string, unknown>)
      }
      const approval = rowToApproval(result.rows[0] as Record<string, unknown>)
      notifyWorkspaceChange(approval.workspaceId, 'approval', 'create', approval.id)
      return approval
    },

    async recordExternalQuestionAnswer(id, answerText, runId, actorId) {
      const result = await queryWithRLS(actorId, `UPDATE pending_approvals p SET status='approved',responded_at=now(),responded_by=NULL,
        answer_text=$2,resolution_origin='system'
        WHERE p.id=$1 AND p.kind='question' AND p.status='pending' AND (p.expires_at IS NULL OR p.expires_at>now())
        AND p.approval_payload->>'workspaceMcpRunId'=$3
        AND NOT starts_with(coalesce(p.approval_payload->>'actionId',''),'connector_authorization:')
        AND EXISTS(SELECT 1 FROM workspace_mcp_runs r JOIN workspace_mcp_contexts c ON c.id=r.context_id
          WHERE r.id=$3::uuid AND r.session_id=p.blocking_session_id AND c.workspace_id=p.workspace_id
          AND c.user_id=p.approver_user_id AND NOT c.invalidated AND r.status='waiting_input' AND NOT r.cancel_requested)
        RETURNING ${COLS}`, [id, answerText, runId])
      const approval = result.rows[0] ? rowToApproval(result.rows[0] as Record<string, unknown>) : null
      if (approval) notifyWorkspaceChange(approval.workspaceId, 'approval', 'update', approval.id)
      return approval
    },
    async recordAnswer(id, answerText, responderUserId) {
      // Atomic: only flip if pending AND kind='question'. The second guard
      // is paranoia — the route already checks kind, but a transient
      // double-submit on a stale UI shouldn't be able to mutate the wrong
      // approval row. Returns null on re-submit or non-pending.
      const result = await query(
        `UPDATE pending_approvals
         SET status = 'approved',
             responded_at = now(),
             responded_by = $3,
             answer_text = $2
         WHERE id = $1 AND status = 'pending' AND kind = 'question'
         RETURNING ${COLS}`,
        [id, answerText, responderUserId],
      )
      return result.rows[0] ? rowToApproval(result.rows[0] as Record<string, unknown>) : null
    },

    async listPendingForWorkspace(userId, workspaceId) {
      const result = await queryWithRLS(
        userId,
        `SELECT ${memberOriginColumns} FROM pending_approvals
         WHERE workspace_id = $1 AND status = 'pending'
         ORDER BY created_at DESC`,
        [workspaceId],
      )
      return readableApprovalRows(userId, result.rows.map(memberApprovalDisplay))
    },

    async findBlockingQuestion(userId, workspaceId, sessionId) {
      const settings = rlsGucSettings(userId)
      // The materialized settings yield the only workspace key for the RLS
      // scan. OFFSET keeps that scan inside the correlated lateral boundary.
      // These settings last only for the implicit statement transaction.
      const client = await getAppPool().connect()
      let rows: Record<string, unknown>[]
      try {
        rows = (await client.query(`
          WITH actor_context AS MATERIALIZED (
            SELECT CASE WHEN count(set_config(setting.name, setting.value, true)) = cardinality($1::text[])
              THEN $3::uuid END AS workspace_id
            FROM unnest($1::text[], $2::text[]) AS setting(name, value)
          )
          SELECT question.* FROM actor_context actor
          CROSS JOIN LATERAL (
            SELECT ${COLS} FROM pending_approvals
            WHERE workspace_id = actor.workspace_id AND blocking_session_id = $4
              AND status = 'pending' AND kind = 'question'
            OFFSET 0
          ) question ORDER BY question."createdAt" DESC`,
          [settings.map(([name]) => name), settings.map(([, value]) => value), workspaceId, sessionId])).rows
      } finally { await rollbackAndRelease(client) }
      for (const row of rows) {
        const question = rowToApproval(row)
        if (await canReadApprovalSource(userId, question)) return question
      }
      return null
    },

    async countPendingForUser(userId) {
      const result = await queryWithRLS(
        userId,
        `SELECT ${COLS} FROM pending_approvals
         WHERE (approver_user_id = $1 OR kind = 'external_action') AND status = 'pending'`,
        [userId],
      )
      return (await readableApprovalRows(userId, result.rows)).length
    },

    async getById(userId, id) {
      const result = await queryWithRLS(
        userId,
        `SELECT ${COLS} FROM pending_approvals WHERE id = $1`,
        [id],
      )
      return (await readableApprovalRows(userId, result.rows))[0] ?? null
    },

    async getByIdSystem(id) {
      const result = await query(
        `SELECT ${COLS} FROM pending_approvals WHERE id = $1`,
        [id],
      )
      return result.rows[0] ? rowToApproval(result.rows[0] as Record<string, unknown>) : null
    },

    async reviseWorkflowEmailBody(id, body, responderUserId) {
      // One statement is the concurrency boundary: either this UPDATE owns
      // the still-pending row and its replacement is inserted, or an approve,
      // reject, expiry, or competing edit won first and no replacement exists.
      // Only `arguments.body` changes. Every authority-bearing field is copied
      // from the frozen source row, never accepted from the HTTP request.
      const client = await getPool().connect()
      try {
        await client.query('BEGIN')
        const result = await client.query(
          `WITH superseded AS (
           UPDATE pending_approvals
           SET status = 'superseded',
               responded_at = now(),
               responded_by = $3,
               reject_reason = 'Draft revised'
           WHERE id = $1
             AND status = 'pending'
             AND kind = 'workflow_step'
             AND split_part(tool_name, '__', 1) = 'imapSendMessage'
             AND approver_user_id = $3
             AND arguments->>'body' IS DISTINCT FROM $2
           RETURNING *
         ), replacement AS (
           INSERT INTO pending_approvals (
             workspace_id, workflow_run_id, workflow_step_run_id, tool_name,
             arguments, approver_user_id, delivery_channel_type,
             delivery_channel_id, expires_at, kind, blocking_session_id,
             approval_payload, originating_assistant_id
           )
           SELECT
             workspace_id, workflow_run_id, workflow_step_run_id, tool_name,
             jsonb_set(arguments, '{body}', to_jsonb($2::text), true),
             approver_user_id, delivery_channel_type, delivery_channel_id,
             expires_at, kind, blocking_session_id,
             approval_payload || jsonb_build_object(
               'emailDraftRevision',
                 COALESCE((approval_payload->>'emailDraftRevision')::integer, 1) + 1,
               'supersedesApprovalId', id,
               'editedByUserId', $3
             ),
             originating_assistant_id
           FROM superseded
           RETURNING ${COLS}, public.assistant_visible_to_member($3,originating_assistant_id) AS "originVisible"
         )
           SELECT * FROM replacement`,
          [id, body, responderUserId],
        )
        if (!result.rows[0]) {
          await client.query('COMMIT')
          return null
        }
        const replacement = rowToApproval(result.rows[0] as Record<string, unknown>)
        const revision = emailRevision(replacement)
        await appendDecisionEvent({
          idempotencyKey: `email-revision:${replacement.id}`,
          workspaceId: replacement.workspaceId,
          actorUserId: responderUserId,
          assistantId: replacement.originatingAssistantId,
          sessionId: replacement.blockingSessionId,
          eventKind: 'email.draft_revised',
          schemaVersion: 1,
          sourceKind: 'pending_approval',
          sourceId: replacement.id,
          declaredScope: 'account',
          visibility: 'owner',
          sensitivity: approvalSensitivity(replacement),
          causedByApplicationId: decisionApplicationId(replacement),
          payload: {
            previousApprovalId: id,
            replacementApprovalId: replacement.id,
            previousRevision: Math.max(1, revision - 1),
            newRevision: revision,
            accountKey: approvalAccountKey(replacement),
          },
        }, client)
        await client.query('COMMIT')
        notifyWorkspaceChange(replacement.workspaceId, 'approval', 'update', id)
        notifyWorkspaceChange(replacement.workspaceId, 'approval', 'create', replacement.id)
        return rowToApproval(memberApprovalDisplay(result.rows[0]))
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {})
        throw err
      } finally {
        client.release()
      }
    },

    async respondBrowserSkill(id, responderUserId, decision, options = {}) {
      const grantAlways = decision === 'approved' && options.grantAlways === true
      const resolution = decision === 'rejected' ? 'deny' : grantAlways ? 'always_allow' : 'allow'
      const denied = () => Object.assign(new Error('Approval authority unavailable'), { code: 'profile_authority_denied' })
      const initial = await this.getById(responderUserId, id)
      if (!initial || initial.kind !== 'browser_skill_send' || initial.approverUserId !== responderUserId) throw denied()
      if (initial.status !== 'pending') return null
      const payload = initial.approvalPayload
      if (typeof payload.profileId !== 'string' || typeof payload.skillId !== 'string') throw denied()
      if (decision === 'approved' && (!Number.isSafeInteger(payload.skillVersion) || Number(payload.skillVersion) < 1)) throw denied()
      if (grantAlways && payload.ceiling) throw denied()
      const profile = await createBrowserProfileStore().get(payload.profileId)
      if (!profile || profile.workspaceId !== initial.workspaceId || profile.ownerUserId !== responderUserId) throw denied()
      const result = await withBrowserProfileOwnerMutation(profile.id, profile, async client => {
        const locked = await client.query(`SELECT ${COLS} FROM pending_approvals WHERE id=$1 FOR UPDATE`, [id])
        if (!locked.rows[0]) throw denied()
        const current = rowToApproval(locked.rows[0])
        if (current.kind !== 'browser_skill_send' || current.approverUserId !== responderUserId
          || current.workspaceId !== profile.workspaceId || current.approvalPayload.profileId !== profile.id
          || current.approvalPayload.skillId !== payload.skillId || current.approvalPayload.skillVersion !== payload.skillVersion || (grantAlways && current.approvalPayload.ceiling)
          || !await canReadApprovalSource(responderUserId, current)) throw denied()
        if (current.status !== 'pending') return null
        const assertSourceFresh = await lockBrowserApprovalSource(client, responderUserId, current)
        if (decision === 'approved') {
          const skill = await client.query("SELECT version FROM browser_skills WHERE id=$1 AND workspace_id=$2 AND status='active' FOR SHARE", [payload.skillId, profile.workspaceId])
          if (!skill.rows[0] || skill.rows[0].version !== payload.skillVersion) throw denied()
        }
        const grant = grantAlways ? await createBrowserSkillGrantInTransaction(client, {
          workspaceId: profile.workspaceId, profileId: profile.id,
          skillId: payload.skillId as string, skillVersion: payload.skillVersion as number, grantedBy: responderUserId,
        }, id) : null
        const changed = await client.query(`UPDATE pending_approvals SET status=$3,
          responded_at=clock_timestamp(), responded_by=$2, reject_reason=$4, resolution_origin='human'
          WHERE id=$1 AND status='pending' AND (expires_at IS NULL OR expires_at>clock_timestamp()) RETURNING ${COLS}`,
          [id, responderUserId, decision, decision === 'rejected' ? options.reason ?? null : null])
        if (!changed.rows[0]) throw denied()
        const approval = rowToApproval(changed.rows[0])
        await appendDecisionEvent({
          idempotencyKey: `approval:${id}:${resolution}`, workspaceId: approval.workspaceId,
          actorUserId: responderUserId, assistantId: approval.originatingAssistantId,
          sessionId: approval.blockingSessionId, eventKind: 'approval.decided', schemaVersion: 1,
          sourceKind: 'pending_approval', sourceId: id, declaredScope: approvalScope(approval),
          visibility: 'owner', sensitivity: approvalSensitivity(approval), reason: decision === 'rejected' ? options.reason ?? null : null,
          causedByApplicationId: decisionApplicationId(approval),
          payload: { approvalId: id, approvalKind: approval.kind, toolName: 'runBrowserSkill', resolution },
        }, client)
        // Human evidence for explicitly delegated review (approval-review.md -> "Evidence").
        await captureHumanDecisionSupport(client, approval, decision, responderUserId)
        await assertSourceFresh()
        return { approval, grantId: grant?.id ?? null }
      })
      if (result) notifyWorkspaceChange(result.approval.workspaceId, 'approval', 'update', id)
      return result
    },

    async respond(id, decision, responderUserId, rejectReason, resolution) {
      // Atomic: only flip if currently pending. Returns null on second
      // call (idempotent under double-click) or expired/superseded rows.
      const client = await getPool().connect()
      try {
        await client.query('BEGIN')
        const result = await client.query(
          `UPDATE pending_approvals
           SET status = $2,
               responded_at = now(),
               responded_by = $3,
               reject_reason = $4,
               resolution_origin = 'human'
           WHERE id = $1 AND status = 'pending' AND kind NOT IN ('department_access', 'browser_skill_send', 'external_action')
           RETURNING ${COLS}`,
          [id, decision, responderUserId, rejectReason ?? null],
        )
        if (!result.rows[0]) {
          await client.query('COMMIT')
          return null
        }
        const responded = rowToApproval(result.rows[0] as Record<string, unknown>)
        const fourWay = resolution ?? (decision === 'approved' ? 'allow' : 'deny')
        if (
          (decision === 'approved' && (fourWay === 'deny' || fourWay === 'always_deny'))
          || (decision === 'rejected' && (fourWay === 'allow' || fourWay === 'always_allow'))
        ) {
          throw new Error(`Approval resolution ${fourWay} contradicts status ${decision}`)
        }
        await appendDecisionEvent({
          idempotencyKey: `approval:${responded.id}:${fourWay}`,
          workspaceId: responded.workspaceId,
          actorUserId: responderUserId,
          assistantId: responded.originatingAssistantId,
          sessionId: responded.blockingSessionId,
          eventKind: 'approval.decided',
          schemaVersion: 1,
          sourceKind: 'pending_approval',
          sourceId: responded.id,
          declaredScope: approvalScope(responded),
          visibility: 'owner',
          sensitivity: approvalSensitivity(responded),
          reason: decision === 'rejected' ? rejectReason ?? null : null,
          causedByApplicationId: decisionApplicationId(responded),
          payload: {
            approvalId: responded.id,
            approvalKind: responded.kind,
            toolName: responded.toolName ? canonicalApprovalToolName(responded.toolName) : null,
            resolution: fourWay,
            revision: isReviewedEmailApproval(responded) ? emailRevision(responded) : undefined,
            accountKey: approvalAccountKey(responded),
          },
        }, client)
        // Human evidence for explicitly delegated review (approval-review.md -> "Evidence").
        await captureHumanDecisionSupport(client, responded, decision, responderUserId)
        await client.query('COMMIT')
        notifyWorkspaceChange(responded.workspaceId, 'approval', 'update', responded.id)
        return responded
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {})
        throw err
      } finally {
        client.release()
      }
    },

    async expireDue() {
      const result = await query(
        `UPDATE pending_approvals
         SET status = 'expired', responded_at = now()
         WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at <= now()
         RETURNING ${COLS}`,
      )
      const expired = result.rows.map((r) => rowToApproval(r as Record<string, unknown>))
      // One signal per touched row; the coalescer folds same-workspace bursts.
      for (const row of expired) notifyWorkspaceChange(row.workspaceId, 'approval', 'update', row.id)
      return expired
    },

    async expireDueQuestions() {
      const result = await query(
        `UPDATE pending_approvals
         SET status = 'expired', responded_at = now()
         WHERE status = 'pending'
           AND kind = 'question'
           AND expires_at IS NOT NULL
           AND expires_at <= now()
         RETURNING ${COLS}`,
      )
      const expired = result.rows.map((r) => rowToApproval(r as Record<string, unknown>))
      for (const row of expired) notifyWorkspaceChange(row.workspaceId, 'approval', 'update', row.id)
      return expired
    },

    // ── Wave 3 admin methods (ADM-A) ────────────────────────────────────
    // All four bypass RLS (the route layer is gated by `requireAdminKey`).
    // The detail view returns a `payloadSummary` shape with only safe keys.

    async listForAdmin(params) {
      const limit = Math.min(Math.max(params.limit ?? 50, 1), 200)

      // Build the WHERE clause with positional params.
      const where: string[] = []
      const values: unknown[] = []
      let idx = 1
      if (params.workspaceId) {
        where.push(`workspace_id = $${idx++}`)
        values.push(params.workspaceId)
      }
      if (params.kind) {
        where.push(`kind = $${idx++}`)
        values.push(params.kind)
      }
      if (params.status) {
        where.push(`status = $${idx++}`)
        values.push(params.status)
      }
      // Default to pending if no status filter — the operator-cares-most slice.
      if (!params.status) {
        where.push(`status = 'pending'`)
      }

      // Opaque cursor: `${createdAtIso}_${id}` — strict-less keyset for
      // stable DESC ordering. Same shape we hand back as `nextCursor`.
      if (params.cursor) {
        const decoded = decodeCursor(params.cursor)
        if (decoded) {
          where.push(`(created_at, id) < ($${idx++}, $${idx++})`)
          values.push(decoded.createdAt, decoded.id)
        }
      }

      // Fetch limit+1 so we can detect "more pages" without a count query.
      values.push(limit + 1)
      const result = await query(
        `SELECT
           id,
           workspace_id              AS "workspaceId",
           kind,
           status,
           tool_name                 AS "toolName",
           workflow_run_id           AS "workflowRunId",
           workflow_step_run_id      AS "workflowStepRunId",
           blocking_session_id       AS "blockingSessionId",
  source_session_required   AS "sourceSessionRequired",
           originating_assistant_id  AS "originatingAssistantId",
           approver_user_id          AS "approverUserId",
           delivery_channel_type     AS "deliveryChannelType",
           expires_at                AS "expiresAt",
           responded_at              AS "respondedAt",
           created_at                AS "createdAt"
         FROM pending_approvals
         ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
         ORDER BY created_at DESC, id DESC
         LIMIT $${idx}`,
        values,
      )

      const rows = result.rows.slice(0, limit).map((r) => rowToAdminRow(r as Record<string, unknown>))
      const hasMore = result.rows.length > limit
      const last = rows.length > 0 ? rows[rows.length - 1] : null
      const nextCursor = hasMore && last
        ? encodeCursor({ createdAt: last.createdAt, id: last.id })
        : null

      return { rows, nextCursor }
    },

    async rankWorkspacesForAdmin(opts) {
      const limit = Math.min(Math.max(opts?.limit ?? 50, 1), 200)
      const values: unknown[] = []
      let where = `status = 'pending'`
      if (opts?.kind) {
        values.push(opts.kind)
        where += ` AND kind = $${values.length}`
      }
      values.push(limit)
      const result = await query<{
        workspaceId: string
        pendingCount: string
        oldestPendingAt: Date
      }>(
        `SELECT
           workspace_id        AS "workspaceId",
           COUNT(*)::text      AS "pendingCount",
           MIN(created_at)     AS "oldestPendingAt"
         FROM pending_approvals
         WHERE ${where}
         GROUP BY workspace_id
         ORDER BY COUNT(*) DESC, MIN(created_at) ASC
         LIMIT $${values.length}`,
        values,
      )
      return result.rows.map((r) => ({
        workspaceId: r.workspaceId,
        pendingCount: parseInt(r.pendingCount, 10),
        oldestPendingAt: r.oldestPendingAt,
      }))
    },

    async getByIdForAdmin(id) {
      const result = await query(
        `SELECT
           id,
           workspace_id              AS "workspaceId",
           kind,
           status,
           tool_name                 AS "toolName",
           workflow_run_id           AS "workflowRunId",
           workflow_step_run_id      AS "workflowStepRunId",
           blocking_session_id       AS "blockingSessionId",
  source_session_required   AS "sourceSessionRequired",
           originating_assistant_id  AS "originatingAssistantId",
           approver_user_id          AS "approverUserId",
           delivery_channel_type     AS "deliveryChannelType",
           expires_at                AS "expiresAt",
           responded_at              AS "respondedAt",
           created_at                AS "createdAt",
           approval_payload          AS "approvalPayload"
         FROM pending_approvals WHERE id = $1`,
        [id],
      )
      if (!result.rows[0]) return null
      const row = result.rows[0] as Record<string, unknown>
      const base = rowToAdminRow(row)
      // Per-kind shallow payload extraction. Whole-payload is never
      // returned cross-tenant; the detail page only renders the safe
      // fields below.
      const payload = (row.approvalPayload as Record<string, unknown> | null) ?? {}
      const displayLines = Array.isArray(payload.displayLines) ? payload.displayLines : null
      return {
        ...base,
        payloadSummary: {
          description: typeof payload.description === 'string' ? payload.description : null,
          displayLineCount: displayLines ? displayLines.length : 0,
          allowPersistentApproval:
            typeof payload.allowPersistentApproval === 'boolean'
              ? payload.allowPersistentApproval
              : null,
        },
      }
    },

    async forceExpireForAdmin(id) {
      // Same atomic guard as `respond` — flips pending → expired exactly
      // once. A double-click returns null. The caller is responsible for
      // emitting the audit analytics event after a successful flip.
      const result = await query(
        `UPDATE pending_approvals
         SET status = 'expired',
             responded_at = now()
         WHERE id = $1 AND status = 'pending'
         RETURNING ${COLS}`,
        [id],
      )
      return result.rows[0] ? rowToApproval(result.rows[0] as Record<string, unknown>) : null
    },
  }
}

// ── Admin row mapping + cursor helpers (Wave 3 / ADM-A) ──────────────

function rowToAdminRow(row: Record<string, unknown>): AdminApprovalRow {
  const createdAt = row.createdAt as Date
  const respondedAt = (row.respondedAt as Date | null) ?? null
  const endTimeMs = respondedAt ? respondedAt.getTime() : Date.now()
  const ageSeconds = Math.max(0, Math.floor((endTimeMs - createdAt.getTime()) / 1000))
  return {
    id: row.id as string,
    workspaceId: row.workspaceId as string,
    kind: (row.kind as ApprovalKind) ?? 'workflow_step',
    status: row.status as PendingApprovalStatus,
    toolName: (row.toolName as string | null) ?? null,
    workflowRunId: (row.workflowRunId as string | null) ?? null,
    workflowStepRunId: (row.workflowStepRunId as string | null) ?? null,
    blockingSessionId: (row.blockingSessionId as string | null) ?? null,
    originatingAssistantId: (row.originatingAssistantId as string | null) ?? null,
    approverUserId: (row.approverUserId as string | null) ?? null,
    deliveryChannelType: (row.deliveryChannelType as ApprovalDeliveryChannel | null) ?? null,
    expiresAt: (row.expiresAt as Date | null) ?? null,
    respondedAt,
    createdAt,
    ageSeconds,
  }
}

/**
 * Encode the (createdAt, id) keyset cursor as URL-safe base64. Opaque to
 * callers — the API only round-trips it.
 */
export function encodeCursor(c: { createdAt: Date; id: string }): string {
  const raw = `${c.createdAt.toISOString()}_${c.id}`
  return Buffer.from(raw, 'utf8').toString('base64url')
}

/** Decode an opaque cursor; returns null on any parse failure. */
export function decodeCursor(cursor: string): { createdAt: Date; id: string } | null {
  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf8')
    const idx = raw.lastIndexOf('_')
    if (idx <= 0) return null
    const createdAtIso = raw.slice(0, idx)
    const id = raw.slice(idx + 1)
    const createdAt = new Date(createdAtIso)
    if (Number.isNaN(createdAt.getTime()) || id.length === 0) return null
    return { createdAt, id }
  } catch {
    return null
  }
}

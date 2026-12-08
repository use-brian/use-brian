/**
 * Workflow approval bridge — Phase C (Q4 §12).
 *
 * Glues the executor's `requestApproval` callback to the
 * `pending_approvals` store, the audit log, and the channel-delivery
 * dispatcher. Also implements the resume path: on approve, run the gated
 * tool with the frozen arguments and continue advancing the workflow run;
 * on reject, mark the run failed.
 *
 * Designed for one process. Horizontal scale-out is fine because the
 * `pending_approvals.respond()` SQL is atomic — only one path will see
 * status='pending' on a given row.
 *
 * [COMP:workflow/approval]
 */

import type { ApprovalDeliveryChannel } from '../db/pending-approvals-store.js'
import { assertCurrentAuthority } from '../context-scope/authority-lease.js'
import { query } from '../db/client.js'
import type { JobStore } from '@use-brian/core/scheduling/types.js'
import type { ExecutorDeps, WorkflowToolDeliveryAuthority } from '@use-brian/core/workflow/executor.js'
import type {
  WorkflowRecord,
  WorkflowRunRecord,
  WorkflowRunStore,
  WorkflowStepRunRecord,
  WorkflowStore,
} from '@use-brian/core/workflow/types.js'
import type { Tool, ToolContext } from '@use-brian/agent-runtime/tools/types.js'
import { crmOperationsSha256 } from '@use-brian/core/crm/operations-types.js'
import {
  advanceWorkflowRun,
  resolveExternalClientWorkflowPrincipal,
  WORKFLOW_SCOPE_EVIDENCE_VAR,
} from '@use-brian/core/workflow/executor.js'
import { stepSuccessors } from '@use-brian/core/workflow/graph.js'
import { deliverToolCallNotification } from '@use-brian/core/workflow/tool-delivery.js'
import { ContextScopeAccumulator } from '@use-brian/agent-runtime/security/context-scope.js'
import { executionToolContext } from '@use-brian/agent-runtime/security/execution-context.js'
import { workspaceCredentialDelegation } from '@use-brian/agent-runtime/security/workspace-delegation.js'
import type { WorkspaceAuditStore } from '../db/workspace-audit-store.js'
import type { PendingApprovalsStore, PendingApproval } from '../db/pending-approvals-store.js'
import type { RecentApprovalResolver, RecentApprovalTarget } from './recent-approval-channel.js'
import type { SessionResumeStore } from '../db/session-resume-store.js'

export type ApprovalDeliveryDispatcher = (params: {
  approvalId: string
  workspaceId: string
  workflowName: string
  stepId: string
  toolName: string
  arguments: Record<string, unknown>
  deliveryChannelType: ApprovalDeliveryChannel
  deliveryChannelId: string | null
  recentTarget?: RecentApprovalTarget
  assistantId?: string
  /** Frozen display snapshot for channel cards (title + optional details). */
  prompt?: { title: string; details?: string; method?: 'question'; options?: string[]; allowCustom?: boolean }
} & (
  | { externalAction?: false; approverUserId: string; deliveryUserId?: never }
  | { externalAction: true; approverUserId: string | null; deliveryUserId?: string }
)) => Promise<void>

export type ApprovalBridgeDeps = {
  resolveRecentChannel?: RecentApprovalResolver
  approvalsStore: PendingApprovalsStore
  auditStore: WorkspaceAuditStore
  workflowStore: WorkflowStore
  runStore: WorkflowRunStore
  /** Per-run merged tool registry builder — same shape as the executor uses. */
  buildToolRegistry: ExecutorDeps['buildToolRegistry']
  /** Resolve the workspace's primary assistant (for tool execution context). */
  resolvePrimary: ExecutorDeps['resolvePrimary']
  /** Send the approval prompt over the chosen channel + register the deep link. */
  deliveries: ApprovalDeliveryDispatcher
  /**
   * The full executor deps — handed to `advanceWorkflowRun` after the
   * gated tool runs (so the rest of the workflow continues with all
   * downstream pause hooks intact).
   */
  executorDeps: ExecutorDeps
}

/**
 * Implementation of `ExecutorDeps.requestApproval`. Pause-side: writes the
 * pending row, dispatches the channel notification, emits the audit event.
 * The executor flips the run state to `awaiting_input` after this returns.
 */
export function makeRequestApproval(deps: ApprovalBridgeDeps): NonNullable<ExecutorDeps['requestApproval']> {
  return async ({
    runId,
    stepRunId,
    workspaceId,
    approverUserId,
    assistantId,
    toolName,
    arguments: args,
    displayLines,
    deliveryChannel,
    expiresAt,
    decisionApplicationId,
    toolNotification,
  }) => {
    // Look up the workflow name for the audit + delivery message.
    const run = await deps.runStore.getRunSystem(runId)
    const workflowName = run
      ? (await deps.workflowStore.getById(approverUserId, run.workflowId))?.name ?? '<workflow>'
      : '<workflow>'
    const stepRow = await getStepRunSystem(deps, stepRunId)

    const recentTarget = deliveryChannel === 'recent'
      ? await deps.resolveRecentChannel?.({ workspaceId, assistantId, approverUserId }) ?? null
      : null
    const deliveryChannelType = deliveryChannel === 'recent' ? recentTarget?.channelType ?? 'web' : deliveryChannel
    const deliveryChannelId = recentTarget?.channelId ?? null

    const approval = await deps.approvalsStore.create({
      workspaceId,
      workflowRunId: runId,
      workflowStepRunId: stepRunId,
      originatingAssistantId: assistantId,
      toolName,
      arguments: args,
      approvalPayload: {
        ...(recentTarget ? { deliveryTarget: recentTarget } : {}),
        ...(displayLines ? { displayLines } : {}),
        ...(decisionApplicationId ? { decisionApplicationId } : {}),
        ...(toolNotification ? { toolNotification: structuredClone(toolNotification) } : {}),
      },
      approverUserId,
      deliveryChannelType,
      deliveryChannelId,
      expiresAt,
    })

    // Audit (fire-and-forget — don't block the executor).
    deps.auditStore.append({
      workspaceId,
      actorUserId: null,
      eventType: 'workflow.approval_requested',
      subjectId: approval.id,
      details: {
        runId,
        workflowName,
        toolName,
        stepId: stepRow?.stepId ?? null,
        deliveryChannel,
        deliveryChannelType,
        deliveryChannelId,
      },
    }).catch(() => { /* fire-and-forget */ })

    // Dispatch the prompt over the chosen channel. Best-effort — the row
    // is durable in the DB even if delivery fails, and the user can always
    // approve via the web UI.
    try {
      await assertCurrentAuthority()
      await deps.deliveries({
        approvalId: approval.id,
        workspaceId,
        workflowName,
        stepId: stepRow?.stepId ?? '<step>',
        toolName,
        arguments: args,
        approverUserId,
        deliveryChannelType,
        deliveryChannelId,
        assistantId,
        ...(recentTarget ? { recentTarget } : {}),
      })
    } catch (err) {
      console.error(`[workflow-approval] delivery failed for ${approval.id}:`, err)
    }
  }
}

/**
 * Resume path — called by the route handler after the user clicks
 * Approve. Runs the gated tool with the frozen arguments, then re-enters
 * `advanceWorkflowRun` to continue the workflow.
 *
 * Returns the new run status string (for the route's response body).
 * Idempotent: a second Approve click finds status != 'pending' and no-ops.
 */
export async function resumeFromApproval(
  deps: ApprovalBridgeDeps,
  approvalId: string,
  decision: 'approved' | 'rejected',
  responderUserId: string,
  rejectReason?: string,
  abortSignal?: AbortSignal,
): Promise<{ status: string; runId: string | null }> {
  // Only this pre-claim outcome means no decision was submitted.
  if (abortSignal?.aborted) return { status: 'cancelled', runId: null }
  // Stop can race a downstream requestApproval delivery. Its row may remain
  // pending after the executor has failed the run; a later click (without the
  // old in-memory signal) must never restart that cancelled continuation.
  const readAvailable = async () => {
    const row = await deps.approvalsStore.getById(responderUserId, approvalId)
    return row?.kind === 'workflow_step' && row.approverUserId === responderUserId ? row : null
  }
  const unavailable = { status: 'unavailable', runId: null }
  const pending = await readAvailable()
  if (!pending) return unavailable
  if (pending?.workflowRunId) {
    const priorRun = await deps.runStore.getRunSystem(pending.workflowRunId)
    if (priorRun && isCancelledRun(priorRun)) {
      if (pending.status === 'pending') await deps.approvalsStore.expireById(approvalId)
      return { status: 'workflow_cancelled', runId: priorRun.id }
    }
  }
  if (abortSignal?.aborted) return { status: 'cancelled', runId: null }
  // Parent lookup is asynchronous: renew caller authority before claiming.
  if (!await readAvailable()) return unavailable
  const updated = await deps.approvalsStore.respond(
    approvalId,
    decision,
    responderUserId,
    rejectReason,
  )
  if (!updated) {
    // Already responded by another path (idempotent double-click) or expired.
    const existing = await deps.approvalsStore.getByIdSystem(approvalId)
    return { status: existing?.status ?? 'unknown', runId: existing?.workflowRunId ?? null }
  }
  return continueAfterDecision(deps, updated, decision, responderUserId, rejectReason, abortSignal)
}

/**
 * Continue a workflow run whose approval an explicitly assigned reviewer
 * resolved (docs/architecture/features/approval-review.md -> "Consumption").
 * Runs with the request's ORIGINAL executor and the run's own user; never
 * falls back to the workspace primary assistant, and revalidates the
 * delegated receipt immediately before the gated tool executes.
 */
export async function continueDelegatedWorkflowApproval(
  deps: ApprovalBridgeDeps,
  approval: PendingApproval,
  delegatorUserId: string,
  revalidate: () => Promise<{ ok: boolean; reason?: string }>,
  abortSignal?: AbortSignal,
): Promise<{ status: string; runId: string | null }> {
  if (approval.kind !== 'workflow_step' || approval.status !== 'approved' || approval.resolutionOrigin !== 'delegated_assistant') {
    return { status: 'unavailable', runId: approval.workflowRunId ?? null }
  }
  return continueAfterDecision(deps, approval, 'approved', delegatorUserId, undefined, abortSignal, { revalidate })
}

async function continueAfterDecision(
  deps: ApprovalBridgeDeps,
  updated: PendingApproval,
  decision: 'approved' | 'rejected',
  responderUserId: string,
  rejectReason: string | undefined,
  abortSignal: AbortSignal | undefined,
  delegated?: { revalidate: () => Promise<{ ok: boolean; reason?: string }> },
): Promise<{ status: string; runId: string | null }> {
  const run = await deps.runStore.getRunSystem(updated.workflowRunId)
  if (!run) {
    return { status: 'orphaned', runId: updated.workflowRunId }
  }
  // Recheck after the atomic decision claim, which itself may have raced Stop.
  if (isCancelledRun(run)) return { status: 'workflow_cancelled', runId: run.id }
  // A pending approval can outlive a failed/revoked run. Restoring permissions
  // must not turn that old card into a new invocation of its frozen operation.
  if (run.status === 'completed' || run.status === 'failed' || run.status === 'timeout') {
    return { status: run.status, runId: run.id }
  }

  // Audit the decision.
  deps.auditStore.append({
    workspaceId: updated.workspaceId,
    // A delegated decision is never attributed to a human actor.
    actorUserId: delegated ? null : responderUserId,
    eventType: decision === 'approved' ? 'workflow.approval_approved' : 'workflow.approval_rejected',
    subjectId: updated.id,
    details: {
      runId: run.id,
      toolName: updated.toolName,
      ...(delegated ? { origin: 'delegated_assistant' } : {}),
      ...(decision === 'rejected' && rejectReason ? { reason: rejectReason } : {}),
    },
  }).catch(() => { /* fire-and-forget */ })

  if (decision === 'rejected') {
    // Mark the run failed. The step run row stays at 'running' (the
    // approval preempted execution); we mark it 'failed' here for the
    // step trail.
    await deps.runStore.updateStepRun(updated.workflowStepRunId, {
      status: 'failed',
      error: { message: 'rejected by approver', reason: 'approval_rejected', detail: rejectReason ?? null },
      finishedAt: new Date(),
    })
    await deps.runStore.updateRun(run.id, {
      status: 'failed',
      currentStepId: run.currentStepId,
      error: { message: 'approval rejected', reason: 'approval_rejected' },
      finishedAt: new Date(),
    })
    return { status: 'failed', runId: run.id }
  }

  // A claimed decision is never rolled back. Cancellation terminates the
  // workflow (there is no cancelled run/step enum), with an explicit reason.
  // Completed tool effects cannot be undone; preserve their output/status.
  let toolCompleted = false
  const cancelResume = async () => {
    const error = { reason: 'approval_resume_cancelled', message: 'Approval submitted; workflow continuation stopped. Tool effects already started may have occurred.' }
    if (!toolCompleted) {
      await deps.runStore.updateStepRun(updated.workflowStepRunId, {
        status: 'failed', error, finishedAt: new Date(),
      })
    }
    await deps.runStore.updateRun(run.id, { status: 'failed', error, finishedAt: new Date() })
    return { status: 'approval_submitted_workflow_cancelled', runId: run.id }
  }
  if (abortSignal?.aborted) return cancelResume()

  // Approved → run the tool with the frozen arguments, then continue.
  const workflow = await deps.workflowStore.getById(responderUserId, run.workflowId)
  if (abortSignal?.aborted) return cancelResume()
  if (!workflow) {
    return { status: 'orphaned_workflow', runId: run.id }
  }

  // The delegated lane uses the original executor only (no primary fallback).
  if (delegated && !updated.originatingAssistantId) {
    await failStep(deps, run, workflow, updated, 'delegated_executor_missing', 'The delegated approval has no original executor.')
    return { status: 'failed', runId: run.id }
  }
  const primaryAssistantId = delegated ? updated.originatingAssistantId : await deps.resolvePrimary(run.workspaceId)
  if (abortSignal?.aborted) return cancelResume()
  if (!primaryAssistantId) {
    await deps.runStore.updateRun(run.id, {
      status: 'failed',
      error: { message: 'workspace lost its primary assistant', reason: 'no_primary_assistant' },
      finishedAt: new Date(),
    })
    return { status: 'failed', runId: run.id }
  }
  const toolAssistantId = updated.originatingAssistantId
    ?? workflow.definition.principal?.assistantId
    ?? primaryAssistantId

  let runtimeScope: Awaited<ReturnType<NonNullable<ExecutorDeps['resolveRunScope']>>> | undefined
  if (deps.executorDeps.resolveRunScope) {
    try {
      runtimeScope = await deps.executorDeps.resolveRunScope({
        userId: run.triggeredBy ?? workflow.createdBy,
        assistantId: toolAssistantId,
        workspaceId: run.workspaceId,
        run,
        externalClientPrincipal: await resolveExternalClientWorkflowPrincipal(
          workflow.definition, run, deps.executorDeps.resolveVerifiedClientEmail,
        ),
      })
    } catch (err) {
      if (abortSignal?.aborted) return cancelResume()
      await failStep(
        deps,
        run,
        workflow,
        updated,
        'context_not_available_after_resume',
        err instanceof Error ? err.message : String(err),
      )
      return { status: 'failed', runId: run.id }
    }
  }

  if (abortSignal?.aborted) return cancelResume()
  const scopeAccumulator = new ContextScopeAccumulator(runtimeScope
    ? {
        compartments: runtimeScope.turnScope.writeCompartments,
        projectIds: runtimeScope.turnScope.writeProjectIds,
      }
    : undefined)
  const persistedScopeEvidence = run.vars[WORKFLOW_SCOPE_EVIDENCE_VAR]
  scopeAccumulator.note({
    compartments: run.contextCompartments ?? [],
    projectIds: run.contextProjectIds ?? (run.contextProjectId ? [run.contextProjectId] : []),
  })
  scopeAccumulator.note(runtimeScope?.inputScopeEvidence)
  if (persistedScopeEvidence && typeof persistedScopeEvidence === 'object') {
    scopeAccumulator.note(persistedScopeEvidence)
  }
  const notification = updated.approvalPayload.toolNotification as
    Parameters<NonNullable<ExecutorDeps['requestApproval']>>[0]['toolNotification']
  scopeAccumulator.note(notification?.scopeEvidence)
  if (notification && (workflow.definition.principal || run.vars.__externalClientPrincipal)) {
    await failStep(deps, run, workflow, updated, 'client_principal_delivery_forbidden', 'External-client workflows cannot deliver tool notifications.')
    return { status: 'failed', runId: run.id }
  }
  if (notification && deps.executorDeps.prepareToolDelivery
    && (typeof notification.destinationBinding !== 'string' || !notification.destinationBinding)) {
    await failStep(deps, run, workflow, updated, 'delivery_audience_unverified',
      'This approval lacks a verified delivery destination. Start a new workflow run to review the current destination.')
    return { status: 'failed', runId: run.id }
  }

  let registry: Awaited<ReturnType<ApprovalBridgeDeps['buildToolRegistry']>>
  let bound: WorkflowToolDeliveryAuthority | undefined
  try {
    if (notification && deps.executorDeps.prepareToolDelivery) {
      bound = await deps.executorDeps.prepareToolDelivery({
        run, userId: run.triggeredBy ?? workflow.createdBy, assistantId: toolAssistantId,
        stepId: notification.stepId, deliver: notification.deliver, destinationBinding: notification.destinationBinding,
        turnScope: runtimeScope?.turnScope, executionContext: runtimeScope?.executionContext,
        abortSignal, scopeEvidence: scopeAccumulator.evidence,
      })
    }
    const discover = () => deps.buildToolRegistry({
      workspaceId: run.workspaceId,
      assistantId: toolAssistantId,
      userId: run.triggeredBy ?? workflow.createdBy,
      turnScope: bound?.turnScope ?? runtimeScope?.turnScope,
      ...(bound && { executionContext: bound.executionContext, scopeAccumulator,
        workspaceDelegation: workspaceCredentialDelegation(bound.executionContext) }),
    })
    registry = await (bound ? bound.executeWithAuthority(discover) : discover())
  } catch (err) {
    if (abortSignal?.aborted) return cancelResume()
    await failStep(
      deps,
      run,
      workflow,
      updated,
      typeof (err as { reason?: unknown } | null)?.reason === 'string'
        ? (err as { reason: string }).reason : 'tool_registry_unavailable_after_resume',
      err instanceof Error ? err.message : String(err),
    )
    return { status: 'failed', runId: run.id }
  }

  if (abortSignal?.aborted) return cancelResume()
  const tool = registry.get(updated.toolName)
  if (!tool) {
    await failStep(deps, run, workflow, updated, 'tool_no_longer_available', 'Tool no longer available in registry')
    return { status: 'failed', runId: run.id }
  }

  // Validate arguments (defense-in-depth — frozen at pause but the tool
  // schema may have shifted with a deploy; better to surface the error
  // than to call with invalid input).
  let validatedInput: unknown
  try {
    validatedInput = tool.inputSchema.parse(updated.arguments)
  } catch (err) {
    await failStep(deps, run, workflow, updated, 'tool_input_invalid_after_resume', err instanceof Error ? err.message : String(err))
    return { status: 'failed', runId: run.id }
  }

  // The delegated lane never borrows primary-assistant standing: use the executor's own kind.
  const delegatedExecutorKind = delegated
    ? ((await query<{ kind: 'primary' | 'standard' | 'app' }>('SELECT kind FROM assistants WHERE id = $1', [toolAssistantId])).rows[0]?.kind ?? 'standard')
    : undefined
  const execution = runtimeScope?.executionContext
  const resumedExecution = bound?.executionContext ?? (execution && abortSignal
    ? { ...execution, lifecycle: { ...execution.lifecycle,
        abortSignal: AbortSignal.any([execution.lifecycle.abortSignal, abortSignal]) } }
    : execution)
  const toolContext: ToolContext = {
    userId: run.triggeredBy ?? workflow.createdBy,
    assistantId: toolAssistantId,
    sessionId: run.id,
    // The run id is not a sessions row.
    sessionPersisted: false,
    appId: 'Use Brian',
    channelType: 'workflow',
    channelId: run.id,
    workspaceId: run.workspaceId,
    assistantKind: delegated ? delegatedExecutorKind : workflow.definition.principal ? 'standard' : 'primary',
    visibilityAssistantIds: runtimeScope?.turnScope.access.visibilityAssistantIds,
    clearance: runtimeScope?.turnScope.access.clearance,
    compartments: runtimeScope?.turnScope.effectiveCompartments,
    projectIds: runtimeScope?.turnScope.effectiveProjectIds,
    activeGroupId: runtimeScope?.turnScope.activeGroupId,
    activeProjectId: runtimeScope?.turnScope.activeProjectId,
    assistantClearance: runtimeScope?.assistantClearance,
    assistantCompartments: runtimeScope?.turnScope.effectiveCompartments,
    assistantDefaultCompartments: runtimeScope?.turnScope.writeCompartments,
    assistantProjectIds: runtimeScope?.turnScope.effectiveProjectIds,
    assistantDefaultProjectIds: runtimeScope?.turnScope.writeProjectIds,
    scopeAccumulator,
    abortSignal: abortSignal ?? new AbortController().signal,
    ...(resumedExecution ? executionToolContext(resumedExecution, { appId: 'Use Brian' }) : {}),
    confirmedToolName: updated.toolName,
  }

  let result
  if (abortSignal?.aborted) return cancelResume()
  if (delegated) {
    // Current delegated authority, not just status='approved', gates the effect.
    const check = await delegated.revalidate()
    if (!check.ok) {
      await failStep(deps, run, workflow, updated, 'delegated_authority_lost', `Delegated approval no longer valid: ${check.reason ?? 'unknown'}. The request needs a person.`)
      return { status: 'failed', runId: run.id }
    }
  }
  try {
    const execute = () => {
      // Live authority renewal awaits I/O; Stop may arrive after the outer check.
      toolContext.abortSignal.throwIfAborted()
      return tool.execute(validatedInput, toolContext)
    }
    const executeWithAuthority = bound?.executeWithAuthority ?? runtimeScope?.executeWithAuthority
    result = await (executeWithAuthority ? executeWithAuthority(execute) : execute())
    if (bound) {
      scopeAccumulator.note(result.scopeEvidence)
      await bound.assertEvidence(scopeAccumulator.evidence)
    }
  } catch (err) {
    if (abortSignal?.aborted) return cancelResume()
    const reason = (err as { reason?: unknown } | null)?.reason
    await failStep(deps, run, workflow, updated, typeof reason === 'string' ? reason : 'tool_threw_after_resume', err instanceof Error ? err.message : String(err))
    return { status: 'failed', runId: run.id }
  }

  if (result.isError) {
    if (abortSignal?.aborted) return cancelResume()
    await failStep(deps, run, workflow, updated, 'tool_returned_error_after_resume', String(result.data))
    return { status: 'failed', runId: run.id }
  }
  if (!bound) scopeAccumulator.note(result.scopeEvidence)

  // Mark the gated step completed and advance the run past it.
  await deps.runStore.updateStepRun(updated.workflowStepRunId, {
    status: 'completed',
    output: wrapOutput(result.data),
    finishedAt: new Date(),
  })

  toolCompleted = true
  if (abortSignal?.aborted) return cancelResume()

  // The approved effect is already durable. Its notification is a separate,
  // best-effort publication and can never cause the tool to be retried.
  let notificationDeliveryVars: Record<string, unknown> = {}
  if (notification) {
    const evidence = scopeAccumulator.evidence
    await deps.runStore.updateRun(run.id, {
      vars: { ...run.vars, [WORKFLOW_SCOPE_EVIDENCE_VAR]: evidence },
    })
    // The durable authority source follows this pass's own persisted high-water
    // update, as in the ordinary executor; it never replaces the saved ceiling.
    const authority = runtimeScope?.executionContext?.security.authority
    const source = authority?.snapshotSource?.()
    if (authority && source?.kind === 'workflow') {
      authority.snapshotSource = () => ({ ...source, persistedFingerprint: crmOperationsSha256(evidence) })
    }
    const deliver = deps.executorDeps.deliverToChannel
    const delivery = await deliverToolCallNotification({
      step: { id: notification.stepId, deliver: bound ? { ...notification.deliver, channelId: bound.channelId } : notification.deliver,
        deliveryText: notification.deliveryText },
      output: result.data,
      scope: notification.scope,
      run,
      workflow,
      assistantId: toolAssistantId,
      scopeEvidence: evidence,
      deps: {
        abortSignal: toolContext.abortSignal,
        deliverToChannel: deliver && (params => {
          const send = async () => {
            toolContext.abortSignal.throwIfAborted()
            await bound?.assertEvidence(evidence)
            return deliver(params)
          }
          return runtimeScope?.executeWithAuthority ? runtimeScope.executeWithAuthority(send) : send()
        }),
      },
    })
    if (delivery?.status === 'delivered' && delivery.messageId) {
      notificationDeliveryVars = { [`__deliveryMsg_${notification.stepId}`]: delivery.messageId }
    }
    if (delivery) {
      await deps.runStore.updateStepRun(updated.workflowStepRunId, {
        output: { ...wrapOutput(result.data), __delivery: delivery },
      })
      deps.auditStore.append({
        workspaceId: run.workspaceId,
        actorUserId: run.triggeredBy,
        eventType: 'workflow.step_delivered',
        subjectId: run.id,
        details: { workflowId: workflow.id, stepId: notification.stepId, delivery },
      }).catch(() => { /* fire-and-forget */ })
    }
    if (abortSignal?.aborted) return cancelResume()
  }

  // Resolve the steps that follow the gated step — possibly several, when
  // the approved step fans out (`nextStepId` array).
  const stepDef = workflow.definition.steps.find((s) => s.id === run.currentStepId)
  const nextIds = stepDef
    ? stepSuccessors(stepDef, workflow.definition.steps.map((s) => s.id))
    : []

  // Optionally store the tool output under storeOutputAs.
  let nextVars = {
    ...run.vars,
    ...notificationDeliveryVars,
    [WORKFLOW_SCOPE_EVIDENCE_VAR]: scopeAccumulator.evidence,
  }
  if (stepDef?.storeOutputAs && stepDef.type === 'tool_call') {
    nextVars = { ...nextVars, [stepDef.storeOutputAs]: result.data }
  }

  // If this was the terminal step, mark the run completed directly. Calling
  // `advanceWorkflowRun` with an empty frontier and no explicit `startAt`
  // would re-enter the run from `definition.startStepId` and re-trigger the
  // same approval — wrong.
  if (nextIds.length === 0) {
    const finishedAt = new Date()
    await deps.runStore.updateRun(run.id, {
      status: 'completed',
      currentStepId: null,
      vars: nextVars,
      finishedAt,
    })
    deps.auditStore.append({
      workspaceId: run.workspaceId,
      actorUserId: run.triggeredBy,
      eventType: 'workflow.run_completed',
      subjectId: run.id,
      details: {
        workflowId: workflow.id,
        name: workflow.name,
        stepCount: 1, // approximate — the resume only knows about the gated step
        durationMs: finishedAt.getTime() - run.startedAt.getTime(),
      },
    }).catch(() => { /* fire-and-forget */ })
    return { status: 'completed', runId: run.id }
  }

  await deps.runStore.updateRun(run.id, {
    status: 'running',
    // The cursor stays on the gated step; the explicit `startAt` frontier
    // below drives where execution resumes (fan-out safe — the executor
    // stamps `currentStepId` as each successor starts).
    vars: nextVars,
  })

  // Continue with the same cancellation authority, including async executor loads.
  if (abortSignal?.aborted) return cancelResume()
  const outcome = await advanceWorkflowRun({ ...deps.executorDeps, ...(abortSignal ? { abortSignal } : {}) }, run.id, { startAt: nextIds })
  if (outcome.kind === 'failed' && abortSignal?.aborted) {
    return { status: 'approval_submitted_workflow_cancelled', runId: run.id }
  }
  return { status: outcome.kind === 'paused' ? `paused_${outcome.reason}` : outcome.kind, runId: run.id }
}

// ─────────────────────────────────────────────────────────────────────
// WU-6.4 — Path B durable resume, enqueue side (tool_invocation kind).
//
// `resumeFromApproval` above is workflow-only. A `tool_invocation`
// approval suspends a *chat session*, not a workflow run — its resume
// path is the Path B checkpoint in `session_resume_points` + the poll
// worker's `resumeHandler` dispatch. This function is the enqueue side:
// when such an approval resolves, it either lets the live in-memory
// confirmation resolver pick it up (fast path, no restart) or — when no
// live resolver answers (the chat process restarted) — enqueues a
// `session_resume` scheduled job so the resume worker rehydrates the
// turn.
//
// See docs/plans/company-brain/approvals.md → "Chat resume — Path B".
// ─────────────────────────────────────────────────────────────────────

export type ToolInvocationResumeDeps = {
  approvalsStore: PendingApprovalsStore
  sessionResumeStore: SessionResumeStore
  jobStore: JobStore
  /**
   * Fast-path hook into the chat route's in-memory confirmation
   * resolvers. Returns `true` when a live resolver for the suspended
   * session was found and notified (no restart — Path A continues).
   * Returns `false` when no live resolver exists (the chat process
   * restarted), which is the signal to enqueue the resume job.
   */
  tryResolveLive: (params: {
    sessionId: string
    approvalId: string
    decision: 'approved' | 'rejected'
    /** Reject note from the approvals panel, forwarded to the live resolver
     *  so a deny-with-comment reaches the model. */
    reason?: string
  }) => boolean
}

export type ToolInvocationResumeOutcome =
  /** A live in-memory resolver handled it — Path A fast path. */
  | { kind: 'resumed_live' }
  /** No live resolver; a `session_resume` job was enqueued for the worker. */
  | { kind: 'enqueued'; jobId: string }
  /** No resume checkpoint exists — nothing to resume (e.g. the turn
   *  already completed, or Path B was never wired when the row was minted). */
  | { kind: 'no_checkpoint' }

/**
 * Resolve a `tool_invocation` approval's downstream resume. The
 * `pending_approvals` row MUST already be flipped (approved/rejected) by
 * the caller — this only drives the chat-turn continuation.
 *
 * [COMP:brain/session-resume-worker]
 */
export async function enqueueToolInvocationResume(
  deps: ToolInvocationResumeDeps,
  params: {
    approval: PendingApproval
    decision: 'approved' | 'rejected'
    /** Reject note (deny-with-comment). Only forwarded to the live-resolver
     *  fast path; the restart resume worker does not yet replay it. */
    reason?: string
  },
): Promise<ToolInvocationResumeOutcome> {
  const { approval, decision, reason } = params
  // External decisions must never enter native live-tool or restart continuations.
  if (approval.kind === 'external_action') return { kind: 'no_checkpoint' }
  // These continuations have a durable credential parent. Replaying them as
  // an ordinary chat session would discard that ceiling and its revocation.
  if (approval.approvalPayload.workspaceMcpOperation === true || typeof approval.approvalPayload.workspaceMcpRunId === 'string') return { kind: 'no_checkpoint' }
  const sessionId = approval.blockingSessionId

  // No suspended session recorded → nothing to resume.
  if (!sessionId) return { kind: 'no_checkpoint' }

  // Fast path: a live resolver in this process handled the suspension.
  if (deps.tryResolveLive({ sessionId, approvalId: approval.id, decision, reason })) {
    return { kind: 'resumed_live' }
  }

  // Restart path: the chat process that suspended the turn is gone. A
  // resume checkpoint must exist for the worker to rehydrate from.
  const point = await deps.sessionResumeStore.getByApprovalId(approval.id)
  if (!point) {
    // No checkpoint — Path B wasn't wired when the row was minted, or
    // the turn already finished. Nothing the worker can replay.
    return { kind: 'no_checkpoint' }
  }

  // `tool_invocation` rows always carry an originating assistant
  // (`createToolInvocation` requires it). Defensive: without one we
  // cannot satisfy `scheduled_jobs.assistant_id`'s FK — skip rather
  // than crash.
  if (!approval.originatingAssistantId) {
    return { kind: 'no_checkpoint' }
  }

  // Enqueue a one-time `session_resume` job. The poll worker dispatches
  // it to `resumeHandler` (NOT the standard executor) on its next tick.
  // assistant/user come off the approval row; instructions/channel are
  // placeholders the resume handler ignores.
  const now = new Date()
  const job = await deps.jobStore.create({
    assistantId: approval.originatingAssistantId,
    userId: approval.approverUserId,
    schedule: { type: 'once', datetime: now.toISOString() },
    timezone: 'UTC',
    instructions: `session_resume:${approval.id}`,
    channelType: 'session_resume',
    channelId: sessionId,
    nextRunAt: now,
    silentUntilFire: true,
  })
  await deps.jobStore.setState(job.id, {
    triggerKind: 'session_resume',
    resume: { sessionId, approvalId: approval.id },
  })
  return { kind: 'enqueued', jobId: job.id }
}

/**
 * askQuestion suspend-resume (Phase 5) — periodic TTL sweep for
 * `kind='question'` rows. Distinct from `sweepExpiredApprovals` because
 * the post-expire action is "resume the chat with an `expired` outcome
 * note" rather than "fail the workflow run". Flips expired rows then
 * enqueues a `session_resume` job per row so the chat eventually
 * produces a final synthesis turn that acknowledges no answer arrived.
 * Each row was already minted with `originatingAssistantId` (the
 * createPendingQuestion port asserts it), so the enqueue won't drop on
 * the missing-assistant defense in `enqueueToolInvocationResume`.
 *
 * See docs/architecture/engine/askquestion-suspend-resume.md.
 *
 * [COMP:api/question-ttl-sweeper]
 */
export async function sweepExpiredQuestions(deps: {
  approvalsStore: PendingApprovalsStore
  jobStore: JobStore
  sessionResumeStore: SessionResumeStore
}): Promise<number> {
  const expired = await deps.approvalsStore.expireDueQuestions()
  let enqueued = 0
  for (const row of expired) {
    if (!row.blockingSessionId || !row.originatingAssistantId) continue
    // Use the same resume-enqueue helper as the user-answered path. The
    // replay reads `approvalStatus='expired'` + `approvalKind='question'`
    // and emits the kind-aware "no answer came in" outcome note.
    try {
      // Pass-through with a tryResolveLive stub that always returns false
      // — no fast path here; we always want the durable job.
      const result = await enqueueToolInvocationResume(
        {
          approvalsStore: deps.approvalsStore,
          sessionResumeStore: deps.sessionResumeStore,
          jobStore: deps.jobStore,
          tryResolveLive: () => false,
        },
        { approval: row, decision: 'rejected' },
      )
      if (result.kind === 'enqueued') enqueued++
    } catch (err) {
      console.warn(
        `[approvals] question-expiry resume enqueue failed for ${row.id}:`,
        err,
      )
    }
  }
  return enqueued
}

/**
 * Sweep helper — call from a periodic worker. Marks every overdue pending
 * row as `expired`, marks the parent run+step failed, and emits the
 * `workflow.approval_expired` audit event.
 */
export async function sweepExpiredApprovals(deps: ApprovalBridgeDeps): Promise<number> {
  const expired = await deps.approvalsStore.expireDue()
  for (const row of expired) {
    // Only workflow-step rows go through the workflow-run-failure path.
    // Question / tool_invocation / staged_* rows have no workflow refs;
    // their post-expire treatment lives in their own kind-specific
    // sweeper (e.g. sweepExpiredQuestions for kind='question'). Without
    // this kind gate, expireDue would flip a question row here and
    // then crash on updateStepRun(null).
    if (row.kind !== 'workflow_step') continue
    deps.auditStore.append({
      workspaceId: row.workspaceId,
      actorUserId: null,
      eventType: 'workflow.approval_expired',
      subjectId: row.id,
      details: { runId: row.workflowRunId, toolName: row.toolName },
    }).catch(() => {})
    await deps.runStore.updateStepRun(row.workflowStepRunId, {
      status: 'failed',
      error: { message: 'approval expired', reason: 'approval_expired' },
      finishedAt: new Date(),
    })
    await deps.runStore.updateRun(row.workflowRunId, {
      status: 'failed',
      error: { message: 'approval expired', reason: 'approval_expired' },
      finishedAt: new Date(),
    })
  }
  return expired.length
}

// ── Internal helpers ────────────────────────────────────────────────────

function isCancelledRun(run: WorkflowRunRecord | null): boolean {
  return run?.status === 'failed'
    && (run.error?.reason === 'workflow_cancelled' || run.error?.reason === 'approval_resume_cancelled')
}

async function failStep(
  deps: ApprovalBridgeDeps,
  run: WorkflowRunRecord,
  _workflow: WorkflowRecord,
  approval: PendingApproval,
  reason: string,
  message: string,
): Promise<void> {
  await deps.runStore.updateStepRun(approval.workflowStepRunId, {
    status: 'failed',
    error: { message, reason },
    finishedAt: new Date(),
  })
  await deps.runStore.updateRun(run.id, {
    status: 'failed',
    error: { message, reason },
    finishedAt: new Date(),
  })
}

function wrapOutput(output: unknown): Record<string, unknown> {
  if (output === null || output === undefined) return { value: null }
  if (typeof output === 'object' && !Array.isArray(output)) return output as Record<string, unknown>
  return { value: output }
}

async function getStepRunSystem(
  deps: ApprovalBridgeDeps,
  stepRunId: string,
): Promise<WorkflowStepRunRecord | null> {
  // The runStore exposes RLS-gated `listStepRuns` only — system reads of a
  // single step row need a small ad-hoc query. We use a sentinel userId
  // (the system bypass) by going through the same store with the workflow
  // creator id as a stand-in. Acceptable here since this is read-only,
  // pre-approval, and only used to enrich the audit event.
  // Practical note: we don't strictly NEED the stepId — fall back to
  // returning null on lookup failure; the audit event tolerates a missing
  // stepId.
  try {
    const all = await deps.runStore.listStepRuns(
      '00000000-0000-0000-0000-000000000000',
      // We'd need run id, not step run id, to use this path. Skip for V1
      // — null is acceptable (audit tolerates).
      stepRunId,
    )
    return all.find((s) => s.id === stepRunId) ?? null
  } catch {
    return null
  }
}

// `Tool` import keeps tsc happy when this file is read in isolation.
type _Tool = Tool

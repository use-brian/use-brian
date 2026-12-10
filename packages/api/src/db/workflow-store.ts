import { consumeRecordedWorkflowProposal } from '../workflow/recorded-proposals.js'
import { resolveRetainedGoalWorkflowRuntime,retainedGoalWorkflowFrame } from '../workspace-access/goal-source-admission.js'
import { persistSourceServiceWorkflowOutput } from '../workflow/source-service.js'
import { prepareScheduleEdit, applyScheduleEdit, scheduleEditRow } from '../workspace-access/workflow-schedule-edit.js'
import { insertWorkflowScheduleJob } from './job-store.js'
import { isDeepStrictEqual } from 'node:util'
import { captureScheduledWorkflowRunAuthoritySystem, captureAuthoringAuthoritySystem, resolveWorkflowAuthoringScope } from '../context-scope/workflow-authority.js'
import { pinToolAuthoringAuthority } from '@use-brian/core/security/tool-authority.js'
import { taskLifecycleToDispatchEvent, type TaskLifecycleEvent } from '@use-brian/core/workflow/task-event-trigger.js'
import { parseAuthoringAuthority, pinAccessCeiling } from '@use-brian/agent-runtime/security/access-ceiling.js'
import { executionToolContext } from '@use-brian/agent-runtime/security/execution-context.js'
import { parseWorkflowCopyEvidence } from '../context-scope/workflow-input-evidence.js'
import { validateCallerScopeEvidence } from '../context-scope/caller-evidence.js'
import type { PoolClient } from 'pg'
import { WorkspaceAccessError } from '../workspace-access/policy.js'
import { admitOperationalAuthoring, lockOperationalPolicy, readWorkflowScheduleAuthority, type OperationalHumanAuthor } from '../workspace-access/operational-admission.js'
import { admitGoalMaterializationSource } from '../goals/materialization-source.js'
/**
 * Workflow store + run store, backed by PostgreSQL.
 *
 * Two interfaces, two factories:
 *   - createDbWorkflowStore(): WorkflowStore — definitions (RLS-gated reads).
 *   - createDbWorkflowRunStore(): WorkflowRunStore — runs + step runs. Reads
 *     are split: the route-side `getRunById` and `listStepRuns` go through
 *     RLS; the executor's `getRunSystem` / writes use the bare `query`
 *     helper (the executor authorizes via the originating route or the
 *     poll worker, then mutates without per-row RLS).
 *
 * Mirrors the tasks-store / job-store split: the application owns the
 * authorization boundary; DB stores are thin SQL adapters.
 *
 * [COMP:api/workflow-store]
 */

import type { EventTriggeredWorkflow } from '@use-brian/core/workflow/event-trigger.js'
import type { ScheduledJob } from '@use-brian/core/scheduling/types.js'
import { staticPageAnchorId } from '@use-brian/core/workflow/scheduled-trigger.js'
import type { ClaimedRun, RunQueueStore } from '@use-brian/core/workflow/run-queue.js'
import type {
  EventSubscription,
  PageWorkflowRunSummary,
  WorkflowDefinition,
  WorkflowLifecycleState,
  WorkflowModelAlias,
  WorkflowRecord,
  WorkflowRunOutcome,
  WorkflowRunRecord,
  WorkflowRunStatus,
  WorkflowRunStore,
  WorkflowStepRunRecord,
  WorkflowStepRunStatus,
  WorkflowStepType,
  WorkflowStore,
  WorkflowTrigger,
  WorkflowTriggerKind,
} from '@use-brian/core/workflow/types.js'
import { getPool, getAppPool, applyRLSGucs, rollbackAndRelease, query, queryWithRLS } from './client.js'
import { notifyWorkspaceChange } from '../brain-stream/notify.js'

// ── workflows ───────────────────────────────────────────────────────────

const WORKFLOW_SELECT = `
  id,
  workspace_id        AS "workspaceId",
  created_by          AS "createdBy",
  name,
  description,
  definition,
  enabled,
  paused_reason       AS "pausedReason",
  trigger,
  webhook_slug        AS "webhookSlug",
  webhook_secret      AS "webhookSecret",
  model_alias         AS "modelAlias",
  max_turns           AS "maxTurns",
  research_mode       AS "researchMode",
  name_manually_set   AS "nameManuallySet",
  lifecycle_state     AS "lifecycleState",
  lifecycle_transitioned_at AS "lifecycleTransitionedAt",
  lifecycle_reason    AS "lifecycleReason",
  pinned,
  managed_by          AS "managedBy",
  context_group_id    AS "contextGroupId",
  context_project_id  AS "contextProjectId",
  authoring_authority AS "authoringAuthority",
  to_jsonb(workflows)->>'task_intake_applied_by' AS "taskIntakeAppliedBy",
  coalesce((to_jsonb(workflows)->>'task_intake_revision')::integer,0) AS "taskIntakeRevision",
  created_at          AS "createdAt",
  updated_at          AS "updatedAt"
`

type WorkflowRow = {
  id: string
  workspaceId: string
  createdBy: string
  name: string
  description: string | null
  definition: WorkflowDefinition
  enabled: boolean
  pausedReason: string | null
  trigger: WorkflowTrigger | null
  webhookSlug: string | null
  webhookSecret: string | null
  modelAlias: WorkflowModelAlias
  maxTurns: number | null
  researchMode: boolean
  nameManuallySet: boolean
  lifecycleState: WorkflowLifecycleState
  lifecycleTransitionedAt: Date | null
  lifecycleReason: string | null
  pinned: boolean
  managedBy: string | null
  contextGroupId: string | null
  contextProjectId: string | null
  authoringAuthority: WorkflowRecord['authoringAuthority']
  taskIntakeRevision?: number
  taskIntakeAppliedBy?: string | null
  createdAt: Date
  updatedAt: Date
}

/**
 * Backfill per-step run settings (`modelAlias`, `researchMode`, `maxTurns`)
 * from the workflow row's legacy columns onto any `assistant_call` step
 * that doesn't yet carry its own values. Lets pre-per-step workflows keep
 * the executor's "step-level always wins" contract without a data
 * migration — the row's columns are still the source of truth for
 * legacy authored workflows; the executor never reads them directly.
 *
 * Produces a new definition object — never mutates `def`.
 */
function backfillStepRunSettings(
  def: WorkflowDefinition,
  row: WorkflowRow,
): WorkflowDefinition {
  return {
    ...def,
    steps: def.steps.map((s) => {
      if (s.type !== 'assistant_call') return s
      return {
        ...s,
        modelAlias: s.modelAlias ?? row.modelAlias,
        researchMode: s.researchMode ?? row.researchMode,
        maxTurns: s.maxTurns ?? row.maxTurns,
      }
    }),
  }
}

function rowToWorkflow(row: WorkflowRow): WorkflowRecord {
  return {
    taskIntakeRevision:row.taskIntakeRevision ?? 0,
    id: row.id,
    workspaceId: row.workspaceId,
    createdBy: row.createdBy,
    name: row.name,
    description: row.description,
    definition: backfillStepRunSettings(row.definition, row),
    enabled: row.enabled,
    pausedReason: row.pausedReason,
    trigger: row.trigger ?? { kind: 'manual' },
    webhookSlug: row.webhookSlug,
    webhookSecret: row.webhookSecret,
    modelAlias: row.modelAlias,
    maxTurns: row.maxTurns,
    researchMode: row.researchMode,
    nameManuallySet: row.nameManuallySet,
    lifecycleState: row.lifecycleState,
    lifecycleTransitionedAt: row.lifecycleTransitionedAt,
    lifecycleReason: row.lifecycleReason,
    pinned: row.pinned,
    managedBy: row.managedBy,
    contextGroupId: row.contextGroupId,
    contextProjectId: row.contextProjectId,
    authoringAuthority: row.authoringAuthority,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

async function withWorkflowWrite<T>(userId: string, id: string,
  operation: (client: PoolClient, policy: Awaited<ReturnType<typeof lockOperationalPolicy>>) => Promise<T>): Promise<T | null> {
  // Every lane, the reviewed schedule edit included, runs on the RLS-enforced
  // app connection. Audit 2026-10-02: the reviewed lane once switched to the
  // owner pool only to reach the receipt table, which has no app policy; that
  // bypassed RLS on every other table it touched. Receipts are now reached
  // through the actor-bound SECURITY DEFINER functions of migration 647.
  const client = await getAppPool().connect()
  try {
    await client.query('BEGIN')
    await applyRLSGucs(client,userId)
    const pointer = (await client.query<{ workspaceId: string }>('SELECT workspace_id AS "workspaceId" FROM workflows WHERE id=$1', [id])).rows[0]
    if (!pointer) { await client.query('COMMIT'); return null }
    const policy = await lockOperationalPolicy(client,pointer.workspaceId)
    const current = (await client.query<{ workspaceId: string }>('SELECT workspace_id AS "workspaceId" FROM workflows WHERE id=$1 FOR UPDATE', [id])).rows[0]
    if (!current) { await client.query('COMMIT'); return null }
    if (current.workspaceId !== pointer.workspaceId) throw new WorkspaceAccessError('access_policy_conflict',409)
    const result = await operation(client,policy)
    await client.query('COMMIT')
    return result
  } finally { await rollbackAndRelease(client) }
}

export type WorkflowStoreHooks = {
  /** Canonical workspace-primary lookup, using the insertion transaction. */
  resolveAuthoringPrimary?: (workspaceId: string, client: PoolClient) => Promise<string | null>
  onChanged?: (userId: string, workspaceId: string) => void
}

const creationTransactions = new WeakMap<object, { client: PoolClient; id: string }>()
/** Canonical compound writer. The command owns commit, release and notification. */
export async function createWorkflowInTransaction(client: PoolClient, id: string,
  params: Parameters<WorkflowStore['create']>[0], options?: Parameters<WorkflowStore['create']>[1]) {
  const transaction = Object.freeze({})
  creationTransactions.set(transaction, { client, id })
  try { return await createDbWorkflowStore().create(params, { ...options, transaction }) }
  finally { creationTransactions.delete(transaction) }
}

// Provenance is per call, never an identity attached to the shared store.
export function createDbWorkflowStore(hooks?: WorkflowStoreHooks): WorkflowStore {
  const fireChanged = (userId: string, workspaceId: string): void => {
    try {
      hooks?.onChanged?.(userId, workspaceId)
    } catch (err) {
      console.error(`[workflow-store] onChanged hook failed (workspace=${workspaceId}):`, err)
    }
  }
  return {
    async create(params, options) {
      let {
      userId,
      workspaceId,
      name,
      description,
      definition,
      trigger,
      webhookSlug,
      webhookSecret,
      modelAlias,
      maxTurns,
      researchMode,
      managedBy,
      contextGroupId,
      contextProjectId,
      authoringAuthority,
      } = params
      const joined = options?.transaction ? creationTransactions.get(options.transaction) : undefined
      if (options?.transaction && !joined) throw new WorkspaceAccessError('operational_authoring_proof_required', 409)
      const client = joined?.client ?? await getAppPool().connect()
      let publishedJob: ScheduledJob | undefined
      const result = await (async () => {
        try {
          if (!joined) await client.query('BEGIN')
          await applyRLSGucs(client, userId)
          const policy = await lockOperationalPolicy(client, workspaceId)
          const provenance = options?.authoring
          if (provenance?.kind === 'authenticated-workflow-rest' && provenance.expectedPolicyRevision !== undefined
            && provenance.expectedPolicyRevision !== policy?.revision) {
            throw new WorkspaceAccessError('access_policy_conflict', 409)
          }
          let humanAuthor: OperationalHumanAuthor | undefined
          if (policy?.departmentReadV2) {
            if (provenance?.kind==='authenticated-workflow-rest') {
              if (!provenance.authSessionId || provenance.userId!==userId || managedBy) throw new WorkspaceAccessError('operational_authoring_proof_required',409)
              const session=await client.query(`SELECT s.id FROM auth_sessions s JOIN users u ON u.id=s.user_id
                WHERE s.id=$1 AND s.user_id=$2 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
                  AND s.auth_version=u.auth_version FOR SHARE OF s,u`,[provenance.authSessionId,userId])
              if (!session.rows.length) throw new WorkspaceAccessError('operational_authoring_proof_required',409)
              const assistantId=await hooks?.resolveAuthoringPrimary?.(workspaceId,client)
              if (!assistantId) throw new WorkspaceAccessError('workflow_authoring_primary_unavailable',409)
              humanAuthor={userId,assistantId,expectedPolicyRevision:provenance.expectedPolicyRevision}
            } else if (provenance?.kind==='internal-human') humanAuthor=provenance
          } else if (policy && policy.setupState !== 'legacy') {
            if (policy.setupState !== 'ready') throw new WorkspaceAccessError('access_mode_setup_required', 409)
            if (provenance?.kind === 'authenticated-workflow-rest') {
              if (!provenance.authSessionId || provenance.userId !== userId || managedBy) {
                throw new WorkspaceAccessError('operational_authoring_proof_required', 409)
              }
              // No atomic schedule adapter or canonical event/webhook lineage
              // proof yet. Refuse before publishing a definition or firing row.
              if ((trigger && trigger.kind !== 'manual' && trigger.kind !== 'schedule') || definition.principal) throw new WorkspaceAccessError('workflow_source_authoring_not_ready', 409)
              const assistantId = await hooks?.resolveAuthoringPrimary?.(workspaceId, client)
              if (!assistantId) throw new WorkspaceAccessError('workflow_authoring_primary_unavailable', 409)
              humanAuthor = { userId, assistantId, expectedPolicyRevision: provenance.expectedPolicyRevision }
            } else if (provenance?.kind === 'internal-human') {
              humanAuthor = provenance
            }
          } else if (!authoringAuthority && provenance?.kind === 'authenticated-workflow-rest') {
            // The historical route captured General (explicit nulls) before
            // creation. Keep that behavior, and never renew supplied consent.
            authoringAuthority = await provenance.captureLegacyAuthority(async () => {
              const assistantId = await hooks?.resolveAuthoringPrimary?.(workspaceId, client)
              if (!assistantId) throw new WorkspaceAccessError('workflow_authoring_primary_unavailable', 409)
              return captureAuthoringAuthoritySystem({
                userId, workspaceId, assistantId,
                contextGroupId: contextGroupId ?? null,
                contextProjectId: contextProjectId ?? null,
              }, client)
            })
          }
          const inheritedGoal = options?.sourceGoal ? await admitGoalMaterializationSource(client, options.sourceGoal, 'completion_workflow', params) : null
          const admitted = inheritedGoal ? { contextGroupId: inheritedGoal.contextGroupId,
            contextProjectId: inheritedGoal.contextProjectId, authoringAuthority: inheritedGoal.authority } : await admitOperationalAuthoring(client, {
            userId, workspaceId, contextGroupId, contextProjectId, authoringAuthority,
          }, managedBy ? undefined : humanAuthor)
          contextGroupId = admitted.contextGroupId
          contextProjectId = admitted.contextProjectId
          authoringAuthority = admitted.authoringAuthority ?? undefined
          if (!authoringAuthority) {
            throw Object.assign(new Error('Workflow authoring permissions are missing. Review the workflow from a current workspace turn.'), { reason:'workflow_authority_unavailable' })
          }
          await consumeRecordedWorkflowProposal(client, userId, workspaceId, 'create')
          const inserted = await client.query<WorkflowRow>(
            `INSERT INTO workflows (
               workspace_id, created_by, name, description, definition, trigger,
               webhook_slug, webhook_secret,
               model_alias, max_turns, research_mode, managed_by,
               context_group_id, context_project_id, authoring_authority, id
             )
             VALUES (
               $1, $2, $3, $4, $5, COALESCE($6::jsonb, '{"kind":"manual"}'::jsonb),
               $7, $8,
               COALESCE($9, 'pro'), $10, COALESCE($11, false), $12, $13, $14, $15::jsonb, COALESCE($16::uuid,gen_random_uuid())
             )
             RETURNING ${WORKFLOW_SELECT}`,
            [
              workspaceId,
              userId,
              name,
              description ?? null,
              JSON.stringify(definition),
              trigger ? JSON.stringify(trigger) : null,
              webhookSlug ?? null,
              webhookSecret ?? null,
              modelAlias ?? null,
              maxTurns ?? null,
              researchMode ?? null,
              managedBy ?? null,
              contextGroupId ?? null,
              contextProjectId ?? null,
              JSON.stringify(authoringAuthority),
              joined?.id ?? null,
            ],
          )
          if (policy?.setupState === 'ready' && trigger?.kind === 'schedule') {
            if (provenance?.kind !== 'authenticated-workflow-rest' && !policy.departmentReadV2) throw new WorkspaceAccessError('operational_authoring_proof_required', 409)
            publishedJob = await insertWorkflowScheduleJob(client, workspaceId, inserted.rows[0].id, { viewId: options?.scheduleViewId })
          }
          if (!joined) await client.query('COMMIT')
          return inserted
        } finally {
          if (!joined) await rollbackAndRelease(client)
        }
      })()
      const record = rowToWorkflow(result.rows[0])
      if (joined) return record
      if (publishedJob) options?.onSchedulePublished?.(publishedJob)
      notifyWorkspaceChange(record.workspaceId, 'workflow', 'create', record.id)
      fireChanged(userId, record.workspaceId)
      return record
    },
    async getById(userId, id) {
      const result = await queryWithRLS<WorkflowRow>(
        userId,
        `SELECT ${WORKFLOW_SELECT} FROM workflows WHERE id = $1`,
        [id],
      )
      return result.rows[0] ? rowToWorkflow(result.rows[0]) : null
    },
    async list(userId, workspaceId, opts) {
      // Archived workflows are hidden from every default listing (mig 308);
      // surfaces that render the archived section opt in explicitly.
      const archivedFilter = opts?.includeArchived ? '' : `AND lifecycle_state <> 'archived'`
      const result = await queryWithRLS<WorkflowRow>(
        userId,
        `SELECT ${WORKFLOW_SELECT} FROM workflows
         WHERE workspace_id = $1 ${archivedFilter}
         ORDER BY updated_at DESC`,
        [workspaceId],
      )
      return result.rows.map(rowToWorkflow)
    },
    async prepareScheduleEdit(userId,id,fields,proof) {
      return withWorkflowWrite(userId,id,(client,policy) => prepareScheduleEdit(client,userId,id,fields,proof,policy,hooks?.resolveAuthoringPrimary))
    },
    async update(userId, id, fields, proof) {
      const result = await withWorkflowWrite(userId,id,async (client,policy) => {
        const current = await scheduleEditRow(client,id)
        const reviewed = !!proof?.reviewId
        if (reviewed) {
          const applied = await applyScheduleEdit(client,userId,id,fields,proof!,policy)
          if (applied.replayRow) {
            const saved = applied.replayRow as WorkflowRow
            saved.createdAt = new Date(saved.createdAt)
            saved.updatedAt = new Date(saved.updatedAt)
            if (saved.lifecycleTransitionedAt) saved.lifecycleTransitionedAt = new Date(saved.lifecycleTransitionedAt)
            return { rows: [saved] }
          }
          fields = applied.fields
        }
        else if ((policy?.setupState !== 'legacy' || current.schedule_authoring_pinned) &&
          (current.trigger.kind === 'schedule' || fields.trigger?.kind === 'schedule' || current.schedule_authoring_pinned) &&
          (fields.definition !== undefined || fields.trigger !== undefined || fields.enabled === true || fields.authoringAuthority !== undefined ||
            fields.modelAlias !== undefined || fields.maxTurns !== undefined || fields.researchMode !== undefined ||
            fields.contextGroupId !== undefined || fields.contextProjectId !== undefined)) {
          throw new WorkspaceAccessError(current.schedule_authoring_pinned ? 'workflow_schedule_reapproval_required' : 'workflow_schedule_review_required',409)
        }
      const sets: string[] = []
      const values: unknown[] = []
      let idx = 1

      if (fields.name !== undefined) { sets.push(`name = $${idx}`); values.push(fields.name); idx++ }
      if (fields.description !== undefined) { sets.push(`description = $${idx}`); values.push(fields.description); idx++ }
      if (fields.definition !== undefined) { sets.push(`definition = $${idx}`); values.push(JSON.stringify(fields.definition)); idx++ }
      if (fields.enabled !== undefined) { sets.push(`enabled = $${idx}`); values.push(fields.enabled); idx++ }
      // Re-enabling clears a storm-guard pause — the reason described why the
      // workflow was disabled; once a member turns it back on it's stale.
      if (fields.enabled === true) { sets.push('paused_reason = NULL') }
      if (fields.trigger !== undefined) { sets.push(`trigger = $${idx}::jsonb`); values.push(JSON.stringify(fields.trigger)); idx++ }
      if (fields.webhookSlug !== undefined) { sets.push(`webhook_slug = $${idx}`); values.push(fields.webhookSlug); idx++ }
      if (fields.webhookSecret !== undefined) { sets.push(`webhook_secret = $${idx}`); values.push(fields.webhookSecret); idx++ }
      if (fields.modelAlias !== undefined) { sets.push(`model_alias = $${idx}`); values.push(fields.modelAlias); idx++ }
      if (fields.maxTurns !== undefined) { sets.push(`max_turns = $${idx}`); values.push(fields.maxTurns); idx++ }
      if (fields.researchMode !== undefined) { sets.push(`research_mode = $${idx}`); values.push(fields.researchMode); idx++ }
      if (fields.nameManuallySet !== undefined) { sets.push(`name_manually_set = $${idx}`); values.push(fields.nameManuallySet); idx++ }
      if (fields.pinned !== undefined) { sets.push(`pinned = $${idx}`); values.push(fields.pinned); idx++ }
      if (fields.contextGroupId !== undefined) { sets.push(`context_group_id = $${idx}`); values.push(fields.contextGroupId); idx++ }
      if (fields.contextProjectId !== undefined) { sets.push(`context_project_id = $${idx}`); values.push(fields.contextProjectId); idx++ }
      if (fields.authoringAuthority !== undefined) { sets.push(`authoring_authority = $${idx}::jsonb`); values.push(JSON.stringify(fields.authoringAuthority)); idx++ }
      if (fields.lifecycleState !== undefined) {
        // The user-facing restore path (mig 308). Stamps the transition and
        // clears the sweep's reason so the row reads clean again.
        sets.push(`lifecycle_state = $${idx}`); values.push(fields.lifecycleState); idx++
        sets.push('lifecycle_transitioned_at = now()')
        sets.push('lifecycle_reason = NULL')
      }

      if (sets.length === 0) {
        // Nothing to patch — read back current state.
        const cur = await client.query<WorkflowRow>(
          `SELECT ${WORKFLOW_SELECT} FROM workflows WHERE id = $1`,
          [id],
        )
        return cur
      }

      if (fields.lifecycleState === undefined) {
        // Any real user edit is activity: un-stale the row immediately
        // instead of waiting for the next sweep tick (mig 308). Archived
        // rows stay archived until an explicit restore. Appended only when
        // a real patch runs, so an empty-fields update stays a pure read.
        sets.push(`lifecycle_state = CASE WHEN lifecycle_state = 'stale' THEN 'active' ELSE lifecycle_state END`)
      }


      if (reviewed) { sets.push(`schedule_authoring_user_id = $${idx}`); values.push(userId); idx++ }
      values.push(id)
      await consumeRecordedWorkflowProposal(client, userId, current.workspace_id, 'update')
      // The review trigger retires old firing rows during UPDATE. Carry the page
      // association through a cadence edit and recheck it for the editing actor.
      const priorPage = reviewed ? (await client.query<{ viewId: string }>(`SELECT view_id AS "viewId" FROM scheduled_jobs
        WHERE workflow_id=$1 AND workflow_step_run_id IS NULL AND view_id IS NOT NULL`, [id])).rows[0]?.viewId : undefined
      const updated = await client.query<WorkflowRow>(`UPDATE workflows SET ${sets.join(', ')} WHERE id = $${idx} RETURNING ${WORKFLOW_SELECT}`,values)
      if (reviewed) {
        // The reviewed workflow update retires every prior firing row in the
        // same transaction, including rows outside this actor's job policy.
        if (updated.rows[0]?.enabled && updated.rows[0]?.trigger?.kind === 'schedule') {
          await insertWorkflowScheduleJob(client,current.workspace_id,id,{ viewId: priorPage ?? staticPageAnchorId(updated.rows[0].definition) })
        }
      } else if (fields.enabled === false) {
        await client.query(`UPDATE scheduled_jobs SET enabled=false,schedule_claim_id=NULL,schedule_claim_expires_at=NULL
          WHERE workflow_id=$1 AND workflow_step_run_id IS NULL`, [id])
      }
      if (reviewed) {
        // Save the exact committed response; retries never replace the row again.
        await client.query('SELECT workflow_schedule_review_save_result($1,$2::jsonb)', [proof!.reviewId,JSON.stringify(updated.rows[0])])
      }
      return updated
      })
      if (!result?.rows[0]) return null
      const record = rowToWorkflow(result.rows[0])
      notifyWorkspaceChange(record.workspaceId, 'workflow', 'update', record.id)
      fireChanged(userId, record.workspaceId)
      return record
    },
    async updateAutoName(userId, id, name) {
      // Auto-titler write — mirrors `sessions.updateSessionTitle`. Only
      // writes when name_manually_set = false so a user rename sticks. Note
      // we do NOT bump updated_at here (no trigger fires for this column-
      // only update because the WHERE filter still touches `name` via the
      // SET; the global `trigger_set_updated_at` is on UPDATE — we let it
      // run and accept the bump, since the row is mutating).
      const result = await queryWithRLS<{ workspaceId: string }>(
        userId,
        `UPDATE workflows
            SET name = $2
          WHERE id = $1 AND name_manually_set = false
          RETURNING workspace_id AS "workspaceId"`,
        [id, name],
      )
      if (result.rows[0]) {
        notifyWorkspaceChange(result.rows[0].workspaceId, 'workflow', 'update', id)
        fireChanged(userId, result.rows[0].workspaceId)
      }
      return (result.rowCount ?? 0) > 0
    },
    async delete(userId, id) {
      const result = await withWorkflowWrite(userId,id,client => client.query<{ workspaceId: string }>(
        `DELETE FROM workflows WHERE id = $1 RETURNING workspace_id AS "workspaceId"`,[id]))
      if (result?.rows[0]) {
        notifyWorkspaceChange(result.rows[0].workspaceId, 'workflow', 'delete', id)
        fireChanged(userId, result.rows[0].workspaceId)
      }
      return (result?.rowCount ?? 0) > 0
    },
    async findByWebhookSlugSystem(slug) {
      // System lookup — bypasses RLS so the public webhook receiver can
      // resolve the workflow before any user identity is available. The
      // route handler then validates the HMAC and uses workflow.createdBy
      // as the authorization fallback.
      const result = await query<WorkflowRow>(
        `SELECT ${WORKFLOW_SELECT} FROM workflows
         WHERE webhook_slug = $1 AND enabled = true
         LIMIT 1`,
        [slug],
      )
      return result.rows[0] ? rowToWorkflow(result.rows[0]) : null
    },
    async findByIdSystem(workflowId) {
      // System lookup — bypasses RLS so the workflow executor can advance
      // scheduled-trigger runs (`workflow_runs.triggered_by` is null by
      // spec, leaving the RLS-gated `getById` with no per-user context).
      // Membership was enforced upstream when the trigger row was
      // provisioned; the run's workspace_id carries the boundary
      // downstream. Mirrors `findByWebhookSlugSystem` for the scheduled
      // and wait-wakeup paths.
      const result = await query<WorkflowRow>(
        `SELECT ${WORKFLOW_SELECT} FROM workflows WHERE id = $1 LIMIT 1`,
        [workflowId],
      )
      return result.rows[0] ? rowToWorkflow(result.rows[0]) : null
    },
  }
}

// ── workflow_runs + workflow_step_runs ──────────────────────────────────

const RUN_SELECT = `
  id,
  workflow_id     AS "workflowId",
  workspace_id    AS "workspaceId",
  triggered_by    AS "triggeredBy",
  trigger_kind    AS "triggerKind",
  status,
  input,
  vars,
  current_step_id AS "currentStepId",
  error,
  outcome,
  context_group_id AS "contextGroupId",
  context_project_id AS "contextProjectId",
  context_compartments AS "contextCompartments",
  context_project_ids AS "contextProjectIds",
  started_at      AS "startedAt",
  finished_at     AS "finishedAt",
  last_active_at  AS "lastActiveAt"
`

type RunRow = {
  id: string
  workflowId: string
  workspaceId: string
  triggeredBy: string | null
  triggerKind: WorkflowTriggerKind
  status: WorkflowRunStatus
  input: Record<string, unknown>
  vars: Record<string, unknown>
  currentStepId: string | null
  error: Record<string, unknown> | null
  outcome: WorkflowRunOutcome | null
  contextGroupId: string | null
  contextProjectId: string | null
  contextCompartments: string[]
  contextProjectIds: string[]
  startedAt: Date
  finishedAt: Date | null
  lastActiveAt: Date
}

function rowToRun(row: RunRow): WorkflowRunRecord {
  return {
    id: row.id,
    workflowId: row.workflowId,
    workspaceId: row.workspaceId,
    triggeredBy: row.triggeredBy,
    triggerKind: row.triggerKind,
    status: row.status,
    input: row.input ?? {},
    vars: row.vars ?? {},
    currentStepId: row.currentStepId,
    error: row.error,
    outcome: row.outcome ?? null,
    contextGroupId: row.contextGroupId,
    contextProjectId: row.contextProjectId,
    contextCompartments: row.contextCompartments ?? [],
    contextProjectIds: row.contextProjectIds ?? [],
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    lastActiveAt: row.lastActiveAt,
  }
}

const STEP_RUN_SELECT = `
  id,
  run_id        AS "runId",
  step_id       AS "stepId",
  step_type     AS "stepType",
  status,
  input,
  output,
  error,
  started_at    AS "startedAt",
  finished_at   AS "finishedAt"
`

type StepRunRow = {
  id: string
  runId: string
  stepId: string
  stepType: WorkflowStepType
  status: WorkflowStepRunStatus
  input: Record<string, unknown>
  output: Record<string, unknown> | null
  error: Record<string, unknown> | null
  startedAt: Date
  finishedAt: Date | null
}

function rowToStepRun(row: StepRunRow): WorkflowStepRunRecord {
  return {
    id: row.id,
    runId: row.runId,
    stepId: row.stepId,
    stepType: row.stepType,
    status: row.status,
    input: row.input ?? {},
    output: row.output,
    error: row.error,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
  }
}

/**
 * The doc page that CHANGED and fired a `page`-event-triggered run, read from
 * the run input the dispatcher built (`event-trigger.ts buildInput`):
 * `input.trigger.sourceType === 'page'` and the changed page at
 * `input.event.pageId` (the watched page is `input.trigger.pageId` — not this).
 * Returns null for every other source / a malformed input — the column is
 * nullable and this is best-effort, never throwing on a surprising shape.
 */
export function extractTriggerPageId(
  input: Record<string, unknown> | undefined,
): string | null {
  const trigger = input?.trigger
  if (!trigger || typeof trigger !== 'object') return null
  if ((trigger as { sourceType?: unknown }).sourceType !== 'page') return null
  const event = input?.event
  if (!event || typeof event !== 'object') return null
  const pageId = (event as { pageId?: unknown }).pageId
  return typeof pageId === 'string' && pageId.length > 0 ? pageId : null
}

/** Workspace-first, one-client dispatch. A queue object is not authority:
 * claim identity, parent version, actor, binding and live consent are checked
 * again immediately before run insertion and frozen there. */
async function createScheduledRun(params: Parameters<WorkflowRunStore['createRun']>[0]): Promise<WorkflowRunRecord> {
  const client = await getPool().connect()
  let run: WorkflowRunRecord
  try {
    await client.query('BEGIN')
    if (!params.scheduledJob) {
      const policy = await lockOperationalPolicy(client, params.workspaceId)
      const pinned = (await client.query(`SELECT 1 FROM workflows WHERE id=$1 AND schedule_authoring_pinned
        UNION ALL SELECT 1 FROM scheduled_jobs WHERE workflow_id=$1 AND workflow_authoring_snapshot IS NOT NULL
        UNION ALL SELECT 1 FROM workflow_runs WHERE workflow_id=$1 AND scheduled_job_snapshot IS NOT NULL LIMIT 1`, [params.workflowId])).rows.length > 0
      if (pinned || (policy && policy.setupState !== 'legacy')) throw new WorkspaceAccessError('workflow_schedule_claim_required', 409)
      // Unchanged legacy schedule semantics; even this read/insert uses the
      // already checked-out connection (embedded max:1 must not re-enter).
      const result = await client.query<RunRow>(`INSERT INTO workflow_runs(workflow_id,workspace_id,triggered_by,trigger_kind,input,
        context_group_id,context_project_id,context_compartments,context_project_ids)
        SELECT w.id,w.workspace_id,$3,'schedule',$4::jsonb,w.context_group_id,w.context_project_id,
          CASE WHEN g.compartment_key IS NULL THEN ARRAY[]::text[] ELSE ARRAY[g.compartment_key] END,
          CASE WHEN w.context_project_id IS NULL THEN ARRAY[]::uuid[] ELSE ARRAY[w.context_project_id] END
        FROM workflows w LEFT JOIN workspace_groups g ON g.id=w.context_group_id WHERE w.id=$1 AND w.workspace_id=$2
        RETURNING ${RUN_SELECT}`, [params.workflowId,params.workspaceId,params.triggeredBy,JSON.stringify(params.input ?? {})])
      if (!result.rows[0]) throw new WorkspaceAccessError('workflow_schedule_authority_unavailable', 409)
      run = rowToRun(result.rows[0])
    } else {
      const source = await readWorkflowScheduleAuthority(client, params.workspaceId, params.workflowId)
      const job = (await client.query<{ snapshot: unknown; actor: string; assistant: string }>(`SELECT workflow_authoring_snapshot AS snapshot,
        user_id AS actor,assistant_id AS assistant FROM scheduled_jobs WHERE id=$1 AND workflow_id=$2
        AND workflow_authoring_snapshot IS NOT NULL AND schedule_claim_id=$3 AND NOT schedule_claim_consumed
        AND enabled AND schedule_claim_expires_at>clock_timestamp() FOR UPDATE`, [params.scheduledJob.id,params.workflowId,params.scheduledJob.claimId])).rows[0]
      if (!job) throw new WorkspaceAccessError('workflow_schedule_claim_unavailable', 409)
      if (!isDeepStrictEqual(job.snapshot,source.snapshot) || job.actor !== source.userId || job.assistant !== source.assistantId
        || (params.triggeredBy != null && params.triggeredBy !== source.userId)
        || !isDeepStrictEqual(params.input ?? {}, {})) throw new WorkspaceAccessError('workflow_schedule_binding_conflict', 409)
      const authority = await captureScheduledWorkflowRunAuthoritySystem({ userId: source.userId,workspaceId: params.workspaceId,
        assistantId: source.assistantId,authoringAuthority: source.authority,
        contextGroupId: source.contextGroupId,contextProjectId: source.contextProjectId }, client)
      const result = await client.query<RunRow>(`INSERT INTO workflow_runs(workflow_id,workspace_id,triggered_by,trigger_kind,input,
        context_group_id,context_project_id,context_compartments,context_project_ids,execution_authority,
        scheduled_job_id,scheduled_job_claim_id,scheduled_job_snapshot)
        VALUES($1,$2,$3,'schedule','{}'::jsonb,$4,$5,$6,$7,$8::jsonb,$9,$10,$11::jsonb) RETURNING ${RUN_SELECT}`,
      [params.workflowId,params.workspaceId,source.userId,source.contextGroupId,source.contextProjectId,source.compartments,source.projectIds,
        JSON.stringify(authority),params.scheduledJob.id,params.scheduledJob.claimId,JSON.stringify(source.snapshot)])
      await client.query('UPDATE scheduled_jobs SET schedule_claim_consumed=true WHERE id=$1', [params.scheduledJob.id])
      run = rowToRun(result.rows[0])
    }
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally { client.release() }
  notifyWorkspaceChange(params.workspaceId,'workflow_run','create',run.id)
  return run
}

/** Canonical row mapping on a caller-owned authority transaction. */
export async function readWorkflowRunInTransaction(client: PoolClient, workspaceId: string, runId: string): Promise<WorkflowRunRecord | null> {
  const result = await client.query<RunRow>(`SELECT ${RUN_SELECT} FROM workflow_runs WHERE workspace_id=$1 AND id=$2 FOR SHARE`, [workspaceId,runId])
  return result.rows[0] ? rowToRun(result.rows[0]) : null
}

/** Validate only against write-time metadata, never today's relabeled row. */
export function validatePrimitiveEventMetadata(input: Record<string, unknown> | undefined, sourceType: unknown, metadata: unknown, workspaceId: string): void {
  const fail = () => new WorkspaceAccessError('primitive_event_metadata_conflict', 409)
  if (!input || Object.keys(input).some(key => !['trigger','event'].includes(key))
    || !metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw fail()
  const event = input.event as Record<string, unknown>, trigger = input.trigger as Record<string, unknown>
  if (!event || typeof event !== 'object' || Array.isArray(event) || !trigger || typeof trigger !== 'object' || Array.isArray(trigger)) throw fail()
  const saved = metadata as Record<string, unknown>
  let canonical: Record<string, unknown>
  if (sourceType === 'task') {
    type State = Pick<TaskLifecycleEvent,'taskId'|'title'|'status'|'tags'|'assigneeId'|'parentId'|'actorId'> & {due:string|null;externalRefDigest:string;attributesDigest:string}
    const current = saved.current as State, previous = saved.previous as State | null
    if (!current || !Array.isArray(current.tags)) throw fail()
    canonical = taskLifecycleToDispatchEvent({ ...current,workspaceId,kind:previous?'updated':'created',
      due:current.due ? new Date(current.due) : null,previousStatus:previous?.status ?? null,
      previousTags:previous?.tags ?? null,previousAssigneeId:previous?.assigneeId ?? null,changedFields:[] }).payload
    canonical.changedFields = previous ? [
      ...(['title','status','assigneeId','due'] as const).filter(key => !isDeepStrictEqual(current[key],previous[key])),
      ...(current.tags.length !== previous.tags.length || current.tags.some(tag => !previous.tags.includes(tag)) ? ['tags'] : []),
      ...(!isDeepStrictEqual(current.parentId,previous.parentId) ? ['parentId'] : []),
      ...(current.externalRefDigest !== previous.externalRefDigest ? ['externalRef'] : []),
      ...(current.attributesDigest !== previous.attributesDigest ? ['attributes'] : []),
    ] : []
  } else if (sourceType === 'knowledge') {
    const observations = saved.observations as Array<{action:string;actorId:string|null}>
    if (!Array.isArray(observations)) throw fail()
    const observed = observations.find(row => (event.action === undefined || event.action === row.action)
      && (event.actorId === undefined || event.actorId === null || event.actorId === row.actorId))
    if (!observed) throw fail()
    const { observations: _observations, ...content } = saved
    canonical = {...content,action:observed.action,actorId:event.actorId === null ? null : observed.actorId}
  } else if (sourceType === 'page') {
    canonical = Object.fromEntries(['pageId','title','parentId','action','actorId','sourceVersion'].map(key=>[key,saved[key]]))
  } else throw fail()
  for (const [key,value] of Object.entries(event)) {
    // Older stored task events lack this additive facet. Keep their receipts
    // valid when rechecking the run; no other action may be omitted or forged.
    if (sourceType === 'task' && key === 'actions' && Array.isArray(canonical.actions)
      && isDeepStrictEqual(value, canonical.actions.filter(action => action !== 'status_changed'))) continue
    if (!Object.hasOwn(canonical,key) || !isDeepStrictEqual(value,canonical[key])) throw fail()
  }
  const expectedTrigger: Record<string, unknown> = {sourceType,provider:sourceType,channelId:canonical.action,actorId:canonical.actorId}
  if (sourceType === 'page') expectedTrigger.pageId = canonical.action === 'updated' ? canonical.pageId : canonical.parentId ?? 'root'
  for (const [key,value] of Object.entries(trigger)) {
    if (!Object.hasOwn(expectedTrigger,key) || !isDeepStrictEqual(value,expectedTrigger[key])) throw fail()
  }
}

/** Primitive event metadata is protected input: admit every persistent dispatch effect. */
async function withPrimitiveEventAdmission<T>(params: Parameters<WorkflowRunStore['createRun']>[0], operation: (client: PoolClient, boundary: Date | null) => Promise<T>): Promise<T> {
  const client = await getPool().connect()
  let result: T
  try {
    await client.query('BEGIN')
    await lockOperationalPolicy(client, params.workspaceId)
    const row = (await client.query<WorkflowRow>(`SELECT ${WORKFLOW_SELECT} FROM workflows
      WHERE id=$1 AND workspace_id=$2 FOR SHARE`, [params.workflowId,params.workspaceId])).rows[0]
    const authority = parseAuthoringAuthority(row?.authoringAuthority)
    const authorUserId = row?.definition.taskIntake ? row.taskIntakeAppliedBy : row?.createdBy
    if (!row || !authority || !authorUserId || params.triggeredBy !== authorUserId || authority.ceiling.userId !== authorUserId) {
      throw new WorkspaceAccessError('workflow_authority_unavailable', 409)
    }
    // This owner transaction represents the verified saved workflow author.
    // Admitted metadata facades require that actor even on the system pool;
    // the resolved saved/executing ceiling is independently checked below.
    await client.query("SELECT set_config('app.current_user_id',$1,true)",[authorUserId])
    const boundary = (await client.query<{ until: Date | null }>('SELECT lock_task_workflow_dispatch_inputs($1,$2,$3) AS until',
      [params.workspaceId,authorUserId,authority.assistantId])).rows[0].until
    const event = params.input?.event as { taskId?: unknown; entryId?: unknown; pageId?: unknown; sourceVersion?: unknown } | undefined
    const sourceType = (params.input?.trigger as { sourceType?: unknown } | undefined)?.sourceType
    let sources: unknown
    let metadata: unknown
    if (sourceType === 'task' && typeof event?.taskId === 'string') {
      const receipt = (await client.query<{ sources: unknown; metadata: unknown }>(`SELECT sources,metadata FROM workflow_task_event_receipts
        WHERE workspace_id=$1 AND task_id=$2 FOR SHARE`, [params.workspaceId,event.taskId])).rows[0]
      sources = receipt?.sources; metadata = receipt?.metadata
    } else if (sourceType === 'knowledge' && typeof event?.entryId === 'string' && typeof event.sourceVersion === 'string') {
      const receipt = (await client.query<{ sources: unknown; metadata: unknown }>(`SELECT jsonb_build_array(source) AS sources,metadata FROM workflow_knowledge_event_receipts
        WHERE workspace_id=$1 AND entry_id=$2 AND source_version=$3 AND NOT held FOR SHARE`,
      [params.workspaceId,event.entryId,event.sourceVersion])).rows[0]
      sources = receipt?.sources; metadata = receipt?.metadata
    }
    if (sourceType === 'page' && typeof event?.pageId === 'string' && typeof event.sourceVersion === 'string') {
      const receipt = (await client.query<{ evidence: {sources:unknown} | null; metadata: unknown }>(
        `SELECT page_event_input_evidence($1,$2,$3,$4) AS evidence,
           metadata||jsonb_build_object('sourceVersion',revision::text) AS metadata
         FROM workflow_page_event_receipts WHERE workspace_id=$1 AND revision=$2 AND page_id=$3 FOR SHARE`,
        [params.workspaceId,event.sourceVersion,event.pageId,authorUserId])).rows[0]
      sources = receipt?.evidence?.sources; metadata = receipt?.metadata
    }
    const evidence = parseWorkflowCopyEvidence({ sensitivity:'public',compartments:[],projectIds:[],sources })
    if (!evidence?.sources?.length) throw new WorkspaceAccessError(sourceType === 'page' ? 'page_event_evidence_missing' : sourceType === 'knowledge' ? 'knowledge_event_evidence_missing' : 'task_event_evidence_missing', 409)
    const admit = async () => {
      const scope = await resolveWorkflowAuthoringScope({ userId:authorUserId, workspaceId:params.workspaceId,
        assistantId:authority.assistantId,authoringAuthority:authority,
        contextGroupId:row.contextGroupId,contextProjectId:row.contextProjectId },client)
      await validateCallerScopeEvidence(evidence,pinAccessCeiling(scope.access),client)
    }
    await admit()
    validatePrimitiveEventMetadata(params.input,sourceType,metadata,params.workspaceId)
    result = await operation(client, boundary)
    await admit()
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally { client.release() }
  return result
}

async function createPrimitiveEventRun(params: Parameters<WorkflowRunStore['createRun']>[0]): Promise<WorkflowRunRecord> {
  const run = await withPrimitiveEventAdmission(params, async (client, boundary) => {
    const result = await client.query<RunRow>(`INSERT INTO workflow_runs(workflow_id,workspace_id,triggered_by,trigger_kind,input,
      context_group_id,context_project_id,context_compartments,context_project_ids,task_event_valid_until,primitive_event_metadata_verified,trigger_page_id)
      SELECT w.id,w.workspace_id,$3,$4,$5::jsonb,w.context_group_id,w.context_project_id,
        CASE WHEN g.compartment_key IS NULL THEN ARRAY[]::text[] ELSE ARRAY[g.compartment_key] END,
        CASE WHEN w.context_project_id IS NULL THEN ARRAY[]::uuid[] ELSE ARRAY[w.context_project_id] END,$6,true,$7::uuid
      FROM workflows w LEFT JOIN workspace_groups g ON g.id=w.context_group_id WHERE w.id=$1 AND w.workspace_id=$2
      RETURNING ${RUN_SELECT}`, [params.workflowId,params.workspaceId,params.triggeredBy,params.triggerKind,JSON.stringify(params.input),boundary,extractTriggerPageId(params.input)])
    return rowToRun(result.rows[0])
  })
  notifyWorkspaceChange(params.workspaceId,'workflow_run','create',run.id)
  return run
}

/** Storm protection is a persistent source-triggered effect, not an authority bypass. */
export async function pauseWorkflowForPrimitiveEventSystem(params: Parameters<WorkflowRunStore['createRun']>[0], reason: string): Promise<void> {
  await withPrimitiveEventAdmission({ ...params, input: structuredClone(params.input) }, async (client, boundary) => {
    await client.query('INSERT INTO workflow_task_pause_admissions(workflow_id,valid_until) VALUES($1,$2)', [params.workflowId,boundary])
    await client.query('UPDATE workflows SET enabled=false,paused_reason=$2,updated_at=now() WHERE id=$1', [params.workflowId,reason])
  })
  notifyWorkspaceChange(params.workspaceId,'workflow','update',params.workflowId)
}

/** Metadata selects the retained path before any owner payload projection. */
async function runSourceQuery<T extends import('pg').QueryResultRow>(runId:string,retaining:boolean,sql:string,values:unknown[]){
 const protectedResult=await retainedGoalWorkflowFrame(runId,retaining,client=>client.query<T>(sql,values))
 return{result:protectedResult?.value??await query<T>(sql,values),protected:!!protectedResult}
}

export function createDbWorkflowRunStore(): WorkflowRunStore {
  return {
    async createRun({ workflowId, workspaceId, triggeredBy, triggerKind, input, scheduledJob, executionContext }) {
      if (executionContext && (triggerKind !== 'manual' || executionContext.security.access.userId !== triggeredBy
        || executionContext.security.access.workspaceId !== workspaceId)) throw new Error('workflow_invocation_authority_invalid')
      if (executionContext) await executionContext.security.authority.assertCurrent()
      const invocationAuthority = executionContext ? pinToolAuthoringAuthority(executionToolContext(executionContext,{ appId: executionContext.assistant.id })) : null
      if (triggerKind === 'schedule') return createScheduledRun({ workflowId, workspaceId, triggeredBy, triggerKind, input, scheduledJob })
      if (scheduledJob) throw new WorkspaceAccessError('workflow_schedule_binding_conflict', 409)
      if (input && typeof input.trigger === 'object' && input.trigger !== null
        && ['task','knowledge','page'].includes(String((input.trigger as { sourceType?: unknown }).sourceType))) {
        return createPrimitiveEventRun({ workflowId, workspaceId, triggeredBy, triggerKind, input: structuredClone(input) })
      }
      // System-level write: the route handler authorized the run by
      // resolving the workflow via the user's RLS view; the run record
      // itself is system-owned.
      //
      // When a `page` event source started the run, stamp the CHANGED page
      // (`input.event.pageId`) onto trigger_page_id so that page can later
      // surface the runs it triggered. The watched page is `input.trigger.
      // pageId` — deliberately NOT what we key on. Other sources leave it null.
      const triggerPageId = extractTriggerPageId(input)
      const result = await query<RunRow>(
        `INSERT INTO workflow_runs (
           workflow_id, workspace_id, triggered_by, trigger_kind, input,
           trigger_page_id, context_group_id, context_project_id,
           context_compartments, context_project_ids, invocation_authority
         )
         SELECT $1, $2, $3, $4, $5, $6,
                w.context_group_id, w.context_project_id,
                CASE WHEN g.compartment_key IS NULL THEN ARRAY[]::text[]
                     ELSE ARRAY[g.compartment_key]::text[] END,
                CASE WHEN w.context_project_id IS NULL THEN ARRAY[]::uuid[]
                     ELSE ARRAY[w.context_project_id]::uuid[] END, $7::jsonb
           FROM workflows w
           LEFT JOIN workspace_groups g ON g.id = w.context_group_id
          WHERE w.id = $1 AND w.workspace_id = $2
         RETURNING ${RUN_SELECT}`,
        [
          workflowId,
          workspaceId,
          triggeredBy,
          triggerKind,
          JSON.stringify(input ?? {}),
          triggerPageId,
          invocationAuthority ? JSON.stringify(invocationAuthority) : null,
        ],
      )
      const run = rowToRun(result.rows[0])
      notifyWorkspaceChange(workspaceId, 'workflow_run', 'create', run.id)
      return run
    },
    async createWebhookRun({
      workflowId,
      workspaceId,
      triggeredBy,
      triggerKind,
      input,
      idempotencyKey,
      bodySha256,
    }) {
      if (input && typeof input.trigger === 'object' && input.trigger !== null
        && ['task','knowledge','page'].includes(String((input.trigger as {sourceType?:unknown}).sourceType))) {
        throw new WorkspaceAccessError('primitive_event_webhook_binding_conflict', 409)
      }
      const triggerPageId = extractTriggerPageId(input)
      const inserted = await query<RunRow>(
        `INSERT INTO workflow_runs (
           workflow_id, workspace_id, triggered_by, trigger_kind, input,
           trigger_page_id, webhook_idempotency_key, webhook_body_sha256,
           context_group_id, context_project_id, context_compartments,
           context_project_ids
         )
         SELECT $1, $2, $3, $4, $5, $6, $7, $8,
                w.context_group_id, w.context_project_id,
                CASE WHEN g.compartment_key IS NULL THEN ARRAY[]::text[]
                     ELSE ARRAY[g.compartment_key]::text[] END,
                CASE WHEN w.context_project_id IS NULL THEN ARRAY[]::uuid[]
                     ELSE ARRAY[w.context_project_id]::uuid[] END
           FROM workflows w
           LEFT JOIN workspace_groups g ON g.id = w.context_group_id
          WHERE w.id = $1 AND w.workspace_id = $2
         ON CONFLICT (workflow_id, webhook_idempotency_key)
           WHERE webhook_idempotency_key IS NOT NULL
         DO NOTHING
         RETURNING ${RUN_SELECT}`,
        [
          workflowId,
          workspaceId,
          triggeredBy,
          triggerKind,
          JSON.stringify(input ?? {}),
          triggerPageId,
          idempotencyKey,
          bodySha256,
        ],
      )

      if (inserted.rows[0]) {
        const run = rowToRun(inserted.rows[0])
        notifyWorkspaceChange(workspaceId, 'workflow_run', 'create', run.id)
        return { kind: 'created', run }
      }

      // A concurrent insert with the same unique key completes before the
      // ON CONFLICT statement returns, so this read resolves its final row.
      const existing = await query<RunRow & { webhookBodySha256: string }>(
        `SELECT ${RUN_SELECT}, webhook_body_sha256 AS "webhookBodySha256"
           FROM workflow_runs
          WHERE workflow_id = $1 AND webhook_idempotency_key = $2`,
        [workflowId, idempotencyKey],
      )
      const row = existing.rows[0]
      if (!row) {
        throw new Error('Webhook idempotency conflict row was not found')
      }
      if (row.webhookBodySha256 !== bodySha256) return { kind: 'conflict' }
      return { kind: 'duplicate', run: rowToRun(row) }
    },
    async getRunById(userId, id) {
      const result = await queryWithRLS<RunRow>(
        userId,
        `SELECT ${RUN_SELECT} FROM workflow_runs WHERE id = $1`,
        [id],
      )
      return result.rows[0] ? rowToRun(result.rows[0]) : null
    },
    async getRunSystem(id) {
      const {result} = await runSourceQuery<RunRow>(id,false,
        `SELECT ${RUN_SELECT} FROM workflow_runs WHERE id = $1`,[id])
      return result.rows[0] ? rowToRun(result.rows[0]) : null
    },
    async updateRun(id, fields) {
      const sets: string[] = ['last_active_at = now()']
      const values: unknown[] = []
      let idx = 1

      if (fields.status !== undefined) { sets.push(`status = $${idx}`); values.push(fields.status); idx++ }
      if (fields.currentStepId !== undefined) { sets.push(`current_step_id = $${idx}`); values.push(fields.currentStepId); idx++ }
      if (fields.vars !== undefined) { sets.push(`vars = $${idx}`); values.push(JSON.stringify(fields.vars)); idx++ }
      if (fields.error !== undefined) { sets.push(`error = $${idx}`); values.push(fields.error === null ? null : JSON.stringify(fields.error)); idx++ }
      if (fields.finishedAt !== undefined) { sets.push(`finished_at = $${idx}`); values.push(fields.finishedAt); idx++ }
      if (fields.outcome !== undefined) { sets.push(`outcome = $${idx}`); values.push(fields.outcome === null ? null : JSON.stringify(fields.outcome)); idx++ }

      if (sets.length === 1) {
        // Only last_active_at would be updated — skip the round-trip and
        // return the current row instead.
        const {result:cur} = await runSourceQuery<RunRow>(id,false,`SELECT ${RUN_SELECT} FROM workflow_runs WHERE id = $1`,[id])
        return cur.rows[0] ? rowToRun(cur.rows[0]) : null
      }

      values.push(id)
      const {result,protected:isProtected} = await runSourceQuery<RunRow>(id,true,
        `UPDATE workflow_runs SET ${sets.join(', ')} WHERE id = $${idx} RETURNING ${RUN_SELECT}`,values)
      if (!result.rows[0]) return null
      const run = rowToRun(result.rows[0])
      // Run lifecycle transitions (status / step advance / outcome) are the
      // live-activity signal; the coalescer absorbs many-step bursts.
      if(!isProtected)notifyWorkspaceChange(run.workspaceId, 'workflow_run', 'update', run.id)
      return run
    },
    async createStepRun({ runId, stepId, stepType, input }) {
      const {result,protected:isProtected} = await runSourceQuery<StepRunRow & { workspaceId: string | null }>(runId,true,
        `INSERT INTO workflow_step_runs (run_id, step_id, step_type, status, input)
         VALUES ($1, $2, $3, 'running', $4)
         RETURNING ${STEP_RUN_SELECT},
           (SELECT workspace_id FROM workflow_runs WHERE id = run_id) AS "workspaceId"`,
        [runId, stepId, stepType, JSON.stringify(input ?? {})],
      )
      if(!isProtected)notifyWorkspaceChange(result.rows[0]?.workspaceId, 'workflow_run', 'update', runId)
      return rowToStepRun(result.rows[0])
    },
    async updateStepRun(id, fields) {
      const sourcePointer=(await getPool().query<{runId:string}>('SELECT run_id AS "runId" FROM workflow_step_runs WHERE id=$1',[id])).rows[0]

      const retainedRuntime=sourcePointer?await resolveRetainedGoalWorkflowRuntime(sourcePointer.runId):undefined
      if(fields.output&&!retainedRuntime&&await persistSourceServiceWorkflowOutput(id,fields.output)){
        const persisted=await query<StepRunRow>(`SELECT ${STEP_RUN_SELECT} FROM workflow_step_runs WHERE id=$1`,[id]);return persisted.rows[0]?rowToStepRun(persisted.rows[0]):null
      }
      const sets: string[] = []
      const values: unknown[] = []
      let idx = 1

      if (fields.status !== undefined) { sets.push(`status = $${idx}`); values.push(fields.status); idx++ }
      if (fields.output !== undefined) { sets.push(`output = $${idx}`); values.push(fields.output === null ? null : JSON.stringify(fields.output)); idx++ }
      if (fields.error !== undefined) { sets.push(`error = $${idx}`); values.push(fields.error === null ? null : JSON.stringify(fields.error)); idx++ }
      if (fields.finishedAt !== undefined) { sets.push(`finished_at = $${idx}`); values.push(fields.finishedAt); idx++ }

      if (sets.length === 0) {
        const {result:cur} = sourcePointer?await runSourceQuery<StepRunRow>(sourcePointer.runId,false,`SELECT ${STEP_RUN_SELECT} FROM workflow_step_runs WHERE id = $1`,[id]):{result:await query<StepRunRow>(`SELECT ${STEP_RUN_SELECT} FROM workflow_step_runs WHERE id = $1`,[id])}
        return cur.rows[0] ? rowToStepRun(cur.rows[0]) : null
      }

      values.push(id)
      const stepQuery=sourcePointer?(sql:string,values:unknown[])=>runSourceQuery<StepRunRow & { workspaceId: string | null }>(sourcePointer.runId,true,sql,values):async(sql:string,values:unknown[])=>({result:await query<StepRunRow & { workspaceId: string | null }>(sql,values),protected:false})
      const {result,protected:isProtected} = await stepQuery(
        `UPDATE workflow_step_runs SET ${sets.join(', ')} WHERE id = $${idx}
         RETURNING ${STEP_RUN_SELECT},
           (SELECT workspace_id FROM workflow_runs WHERE id = run_id) AS "workspaceId"`,
        values,
      )
      if (!result.rows[0]) return null
      if(!isProtected)notifyWorkspaceChange(result.rows[0].workspaceId, 'workflow_run', 'update', result.rows[0].runId)
      return rowToStepRun(result.rows[0])
    },
    async listStepRuns(userId, runId) {
      const result = await queryWithRLS<StepRunRow>(
        userId,
        `SELECT ${STEP_RUN_SELECT} FROM workflow_step_runs
         WHERE run_id = $1 ORDER BY started_at`,
        [runId],
      )
      return result.rows.map(rowToStepRun)
    },
    async listRunsForWorkflow(userId, workflowId, opts) {
      const limit = Math.min(opts?.limit ?? 50, 200)
      const values: unknown[] = [workflowId]
      let statusClause = ''
      if (opts?.status && opts.status.length > 0) {
        values.push(opts.status)
        statusClause = ` AND status = ANY($${values.length}::text[])`
      }
      values.push(limit)
      const result = await queryWithRLS<RunRow>(
        userId,
        `SELECT ${RUN_SELECT} FROM workflow_runs
         WHERE workflow_id = $1${statusClause}
         ORDER BY started_at DESC
         LIMIT $${values.length}`,
        values,
      )
      return result.rows.map(rowToRun)
    },
    async resolveRunsByIdPrefix(userId, idPrefix, opts) {
      // Small candidate set — enough to detect + describe ambiguity, never
      // to page. RLS-scoped (not the system `query` path): this is a read
      // on behalf of the calling user, same boundary as getRunById.
      // Anchored, parameterised prefix match — `id::text LIKE $1 || '%'`,
      // never a substring and never string-concatenated into the SQL.
      const limit = Math.min(opts?.limit ?? 5, 20)
      const result = await queryWithRLS<RunRow>(
        userId,
        `SELECT ${RUN_SELECT} FROM workflow_runs
         WHERE id::text LIKE $1 || '%'
         ORDER BY started_at DESC
         LIMIT $2`,
        [idPrefix, limit],
      )
      return result.rows.map(rowToRun)
    },
    async getLatestOutcomeForWorkflowSystem(workflowId, excludeRunId) {
      const { readWorkflowOutcomeWithLineage } = await import('../crm-operations/workflow-copy-store.js')
      return readWorkflowOutcomeWithLineage(workflowId,excludeRunId)
    },
    async listRunsForPage(userId, pageId, opts) {
      const limit = Math.min(opts?.limit ?? 20, 100)
      // RLS-gated on both tables (workspace_member policies). The JOIN to
      // workflows yields the display name; `outcome.summary` is the distilled
      // result the chip shows once a run terminates. Newest first.
      const result = await queryWithRLS<{
        runId: string
        workflowId: string
        workflowName: string
        status: WorkflowRunStatus
        startedAt: Date
        finishedAt: Date | null
        outcome: WorkflowRunOutcome | null
      }>(
        userId,
        `SELECT r.id            AS "runId",
                r.workflow_id   AS "workflowId",
                w.name          AS "workflowName",
                r.status        AS "status",
                r.started_at    AS "startedAt",
                r.finished_at   AS "finishedAt",
                r.outcome       AS "outcome"
           FROM workflow_runs r
           JOIN workflows w ON w.id = r.workflow_id
          WHERE r.trigger_page_id = $1
          ORDER BY r.started_at DESC
          LIMIT $2`,
        [pageId, limit],
      )
      return result.rows.map(
        (row): PageWorkflowRunSummary => ({
          runId: row.runId,
          workflowId: row.workflowId,
          workflowName: row.workflowName,
          status: row.status,
          startedAt: row.startedAt,
          finishedAt: row.finishedAt,
          outcomeSummary: row.outcome?.summary ?? null,
        }),
      )
    },
  }
}

// ── Phase B helpers ────────────────────────────────────────────────────

/**
 * Look up the run id that owns a paused step run. Used by the scheduling
 * executor's wait wake-up path to resolve `scheduled_jobs.workflow_step_run_id`
 * back to the run that should resume.
 */
export async function getRunIdForStepRun(stepRunId: string): Promise<string | null> {
  const result = await query<{ runId: string }>(
    `SELECT run_id AS "runId" FROM workflow_step_runs WHERE id = $1`,
    [stepRunId],
  )
  return result.rows[0]?.runId ?? null
}

// ── Event-trigger helpers (workflow event dispatcher) ───────────────────

/**
 * Every event-triggered workflow in a workspace. The shared workflow event
 * dispatcher (`createWorkflowEventDispatcher`) calls this once per
 * dispatched event, then does the source + `match` filtering in-process —
 * a connector instance and a channel integration are both expressible as
 * `trigger.event.sources[]`, so the lookup is workspace-scoped, not
 * source-scoped. System read — bypasses RLS because producers (poll
 * workers, channel webhooks) run with no user identity (mirrors
 * `findByWebhookSlugSystem`). Returns only `enabled` workflows whose
 * `trigger.kind='event'`.
 */
export async function findEventTriggeredWorkflowsSystem(
  workspaceId: string,
): Promise<EventTriggeredWorkflow[]> {
  const result = await query<{
    workflowId: string
    workspaceId: string
    sources: EventSubscription[] | null
  }>(
    `SELECT id AS "workflowId", workspace_id AS "workspaceId",
            trigger->'event'->'sources' AS "sources"
       FROM workflows
      WHERE workspace_id = $1
        AND enabled = true
        AND trigger->>'kind' = 'event'`,
    [workspaceId],
  )
  return result.rows.map((r) => ({
    workflowId: r.workflowId,
    workspaceId: r.workspaceId,
    sources: Array.isArray(r.sources) ? r.sources : [],
  }))
}

/**
 * The user who created a workflow. The workflow event dispatcher uses it
 * as the run's `triggered_by` for billing attribution — an event-fired
 * run has no initiating user, so it falls back to the creator (the same
 * choice the webhook receiver makes).
 */
export async function getWorkflowCreatorSystem(
  workflowId: string,
): Promise<string | null> {
  const result = await query<{ createdBy: string }>(
    `SELECT CASE WHEN definition ? 'taskIntake' THEN (to_jsonb(workflows)->>'task_intake_applied_by')::uuid
      ELSE created_by END AS "createdBy" FROM workflows WHERE id = $1`,
    [workflowId],
  )
  return result.rows[0]?.createdBy ?? null
}

// ── Admin (cross-tenant) reads — Wave 3 / ADM-A ──────────────────────
//
// These bypass RLS by design — the admin route layer is gated by
// `requireAdminKey`. Reads only; admin does not author or mutate runs
// (the executor + the user-side route + the poll worker own writes).
// See docs/plans/company-brain/admin-ui-revamp.md → Surface #3.

/** Filter / pagination params for the cross-tenant runs list. */
export type AdminWorkflowRunListParams = {
  workspaceId?: string
  status?: WorkflowRunStatus | WorkflowRunStatus[]
  /** Opaque cursor returned by the previous page. `${startedAtIso}_${id}`. */
  cursor?: string
  limit?: number
}

/** One row in the cross-tenant runs table — flattened metadata only. */
export type AdminWorkflowRunRow = {
  id: string
  workflowId: string
  workflowName: string
  workspaceId: string
  triggeredBy: string | null
  triggerKind: WorkflowTriggerKind
  status: WorkflowRunStatus
  currentStepId: string | null
  startedAt: Date
  finishedAt: Date | null
  lastActiveAt: Date
  /** Total step runs attached to this run. Powers the "8 / 12 steps" cell. */
  stepCount: number
  /** Duration in seconds; null while still running. */
  durationSeconds: number | null
}

export type AdminWorkflowRunListResult = {
  rows: AdminWorkflowRunRow[]
  /** Next-page cursor; null when no more rows. */
  nextCursor: string | null
}

/**
 * Detail row — admin-side `getRun` joins the workflow name and step runs.
 * Step run errors are returned as-is. Output is NOT returned cross-tenant.
 */
export type AdminWorkflowRunDetail = {
  run: AdminWorkflowRunRow
  workflow: {
    id: string
    name: string
    description: string | null
    enabled: boolean
  }
  stepRuns: Array<{
    id: string
    stepId: string
    stepType: WorkflowStepType
    status: WorkflowStepRunStatus
    startedAt: Date
    finishedAt: Date | null
    durationSeconds: number | null
    error: Record<string, unknown> | null
  }>
}

/**
 * Cross-tenant runs list. Bypasses RLS. Aggregates step counts in the
 * same query.
 */
export async function listRunsForAdmin(
  params: AdminWorkflowRunListParams,
): Promise<AdminWorkflowRunListResult> {
  const limit = Math.min(Math.max(params.limit ?? 50, 1), 200)
  const where: string[] = []
  const values: unknown[] = []
  let idx = 1

  if (params.workspaceId) {
    where.push(`r.workspace_id = $${idx++}`)
    values.push(params.workspaceId)
  }
  if (params.status) {
    const statuses = Array.isArray(params.status) ? params.status : [params.status]
    where.push(`r.status = ANY($${idx++}::text[])`)
    values.push(statuses)
  }
  if (params.cursor) {
    const decoded = decodeRunCursor(params.cursor)
    if (decoded) {
      where.push(`(r.started_at, r.id) < ($${idx++}, $${idx++})`)
      values.push(decoded.startedAt, decoded.id)
    }
  }

  // Fetch limit+1 to detect more pages.
  values.push(limit + 1)
  const result = await query<{
    id: string
    workflowId: string
    workflowName: string
    workspaceId: string
    triggeredBy: string | null
    triggerKind: WorkflowTriggerKind
    status: WorkflowRunStatus
    currentStepId: string | null
    startedAt: Date
    finishedAt: Date | null
    lastActiveAt: Date
    stepCount: string
  }>(
    `SELECT
       r.id,
       r.workflow_id        AS "workflowId",
       w.name               AS "workflowName",
       r.workspace_id       AS "workspaceId",
       r.triggered_by       AS "triggeredBy",
       r.trigger_kind       AS "triggerKind",
       r.status,
       r.current_step_id    AS "currentStepId",
       r.started_at         AS "startedAt",
       r.finished_at        AS "finishedAt",
       r.last_active_at     AS "lastActiveAt",
       COALESCE(s.cnt, 0)::text AS "stepCount"
     FROM workflow_runs r
     JOIN workflows w ON w.id = r.workflow_id
     LEFT JOIN LATERAL (
       SELECT COUNT(*)::int AS cnt
         FROM workflow_step_runs sr
        WHERE sr.run_id = r.id
     ) s ON true
     ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
     ORDER BY r.started_at DESC, r.id DESC
     LIMIT $${idx}`,
    values,
  )

  const rows = result.rows.slice(0, limit).map((r) => ({
    id: r.id,
    workflowId: r.workflowId,
    workflowName: r.workflowName,
    workspaceId: r.workspaceId,
    triggeredBy: r.triggeredBy,
    triggerKind: r.triggerKind,
    status: r.status,
    currentStepId: r.currentStepId,
    startedAt: r.startedAt,
    finishedAt: r.finishedAt,
    lastActiveAt: r.lastActiveAt,
    stepCount: parseInt(r.stepCount, 10),
    durationSeconds: r.finishedAt
      ? Math.max(0, Math.floor((r.finishedAt.getTime() - r.startedAt.getTime()) / 1000))
      : null,
  }))
  const hasMore = result.rows.length > limit
  const last = rows.length > 0 ? rows[rows.length - 1] : null
  const nextCursor = hasMore && last
    ? encodeRunCursor({ startedAt: last.startedAt, id: last.id })
    : null
  return { rows, nextCursor }
}

/**
 * Cross-tenant run detail — joins workflow + step runs. Step run output
 * is NOT returned (privacy boundary).
 */
export async function getRunByIdForAdmin(
  id: string,
): Promise<AdminWorkflowRunDetail | null> {
  const runResult = await query<{
    id: string
    workflowId: string
    workflowName: string
    workflowDescription: string | null
    workflowEnabled: boolean
    workspaceId: string
    triggeredBy: string | null
    triggerKind: WorkflowTriggerKind
    status: WorkflowRunStatus
    currentStepId: string | null
    startedAt: Date
    finishedAt: Date | null
    lastActiveAt: Date
  }>(
    `SELECT
       r.id,
       r.workflow_id        AS "workflowId",
       w.name               AS "workflowName",
       w.description        AS "workflowDescription",
       w.enabled            AS "workflowEnabled",
       r.workspace_id       AS "workspaceId",
       r.triggered_by       AS "triggeredBy",
       r.trigger_kind       AS "triggerKind",
       r.status,
       r.current_step_id    AS "currentStepId",
       r.started_at         AS "startedAt",
       r.finished_at        AS "finishedAt",
       r.last_active_at     AS "lastActiveAt"
     FROM workflow_runs r
     JOIN workflows w ON w.id = r.workflow_id
     WHERE r.id = $1`,
    [id],
  )
  if (!runResult.rows[0]) return null
  const r = runResult.rows[0]

  const stepsResult = await query<{
    id: string
    stepId: string
    stepType: WorkflowStepType
    status: WorkflowStepRunStatus
    startedAt: Date
    finishedAt: Date | null
    error: Record<string, unknown> | null
  }>(
    `SELECT
       id,
       step_id      AS "stepId",
       step_type    AS "stepType",
       status,
       started_at   AS "startedAt",
       finished_at  AS "finishedAt",
       error
     FROM workflow_step_runs
     WHERE run_id = $1
     ORDER BY started_at ASC, id ASC`,
    [id],
  )

  const durationSeconds = r.finishedAt
    ? Math.max(0, Math.floor((r.finishedAt.getTime() - r.startedAt.getTime()) / 1000))
    : null

  return {
    run: {
      id: r.id,
      workflowId: r.workflowId,
      workflowName: r.workflowName,
      workspaceId: r.workspaceId,
      triggeredBy: r.triggeredBy,
      triggerKind: r.triggerKind,
      status: r.status,
      currentStepId: r.currentStepId,
      startedAt: r.startedAt,
      finishedAt: r.finishedAt,
      lastActiveAt: r.lastActiveAt,
      stepCount: stepsResult.rows.length,
      durationSeconds,
    },
    workflow: {
      id: r.workflowId,
      name: r.workflowName,
      description: r.workflowDescription,
      enabled: r.workflowEnabled,
    },
    stepRuns: stepsResult.rows.map((s) => ({
      id: s.id,
      stepId: s.stepId,
      stepType: s.stepType,
      status: s.status,
      startedAt: s.startedAt,
      finishedAt: s.finishedAt,
      durationSeconds: s.finishedAt
        ? Math.max(0, Math.floor((s.finishedAt.getTime() - s.startedAt.getTime()) / 1000))
        : null,
      error: s.error,
    })),
  }
}

/**
 * Workflow-runs summary card — failure rate + retry indicator over a
 * window.
 */
export type AdminWorkflowRunsSummary = {
  generatedAt: string
  windowDays: number
  totalRuns: number
  failedRuns: number
  completedRuns: number
  awaitingInputRuns: number
  failureRate: number
  topFailingWorkflows: Array<{
    workflowId: string
    workflowName: string
    failureCount: number
    totalCount: number
  }>
}

export async function getRunsSummaryForAdmin(opts?: {
  windowDays?: number
}): Promise<AdminWorkflowRunsSummary> {
  const windowDays = Math.min(Math.max(opts?.windowDays ?? 7, 1), 90)
  const since = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000)

  const totalsResult = await query<{
    status: WorkflowRunStatus
    count: string
  }>(
    `SELECT status, COUNT(*)::text AS count
       FROM workflow_runs
      WHERE started_at >= $1
      GROUP BY status`,
    [since],
  )

  let totalRuns = 0
  let failedRuns = 0
  let completedRuns = 0
  let awaitingInputRuns = 0
  for (const r of totalsResult.rows) {
    const n = parseInt(r.count, 10)
    totalRuns += n
    if (r.status === 'failed' || r.status === 'timeout') failedRuns += n
    if (r.status === 'completed') completedRuns += n
    if (r.status === 'awaiting_input' || r.status === 'awaiting_wait') awaitingInputRuns += n
  }
  const failureRate = totalRuns > 0 ? failedRuns / totalRuns : 0

  const topResult = await query<{
    workflowId: string
    workflowName: string
    failureCount: string
    totalCount: string
  }>(
    `SELECT
       r.workflow_id        AS "workflowId",
       w.name               AS "workflowName",
       SUM(CASE WHEN r.status IN ('failed', 'timeout') THEN 1 ELSE 0 END)::text AS "failureCount",
       COUNT(*)::text       AS "totalCount"
     FROM workflow_runs r
     JOIN workflows w ON w.id = r.workflow_id
     WHERE r.started_at >= $1
     GROUP BY r.workflow_id, w.name
     HAVING SUM(CASE WHEN r.status IN ('failed', 'timeout') THEN 1 ELSE 0 END) > 0
     ORDER BY SUM(CASE WHEN r.status IN ('failed', 'timeout') THEN 1 ELSE 0 END) DESC,
              COUNT(*) DESC
     LIMIT 10`,
    [since],
  )

  return {
    generatedAt: new Date().toISOString(),
    windowDays,
    totalRuns,
    failedRuns,
    completedRuns,
    awaitingInputRuns,
    failureRate,
    topFailingWorkflows: topResult.rows.map((r) => ({
      workflowId: r.workflowId,
      workflowName: r.workflowName,
      failureCount: parseInt(r.failureCount, 10),
      totalCount: parseInt(r.totalCount, 10),
    })),
  }
}

/**
 * Encode the (startedAt, id) keyset cursor. Mirrors the approvals cursor
 * helper but uses startedAt as the time component (workflow runs sort
 * by startedAt DESC, not createdAt).
 */
export function encodeRunCursor(c: { startedAt: Date; id: string }): string {
  const raw = `${c.startedAt.toISOString()}_${c.id}`
  return Buffer.from(raw, 'utf8').toString('base64url')
}

export function decodeRunCursor(cursor: string): { startedAt: Date; id: string } | null {
  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf8')
    const idx = raw.lastIndexOf('_')
    if (idx <= 0) return null
    const startedAtIso = raw.slice(0, idx)
    const id = raw.slice(idx + 1)
    const startedAt = new Date(startedAtIso)
    if (Number.isNaN(startedAt.getTime()) || id.length === 0) return null
    return { startedAt, id }
  } catch {
    return null
  }
}

// ── Event run queue (mig 302) ───────────────────────────────────────────
//
// Event dispatch enqueues `pending` runs; the run-queue worker
// (`@use-brian/core` → workflow/run-queue.ts) drains them through these
// system-level methods. Spec: docs/architecture/features/workflow.md →
// "Event run queue — enqueue, drain, storm guard".
// [COMP:workflow/run-queue]

/**
 * The queue's persistence port. Claiming is one row at a time — claims are
 * cheap next to the multi-step LLM run they admit, and per-claim selection
 * keeps the fairness rules (per-workflow serialization, per-workspace cap)
 * exact within a replica's own claims: a run this call just claimed (fresh
 * `claimed_at`, still `pending`) already counts against its workflow and
 * workspace in the next call's eligibility.
 */
export function createWorkflowRunQueueStore(): RunQueueStore {
  return {
    async claimNextPendingRunSystem({ leaseSeconds, maxClaimAttempts, workspaceCap }) {
      const result = await query<{ id: string; workflowId: string; workspaceId: string }>(
        `UPDATE workflow_runs
            SET claimed_at = now(), claim_attempts = claim_attempts + 1
          WHERE id = (
            SELECT r.id FROM workflow_runs r
             WHERE r.status = 'pending'
               -- Queue-owned runs ONLY. Event dispatch is the sole producer
               -- that enqueues (status='pending') without inline-advancing, and
               -- stamps trigger_kind='event' precisely so its runs are
               -- distinguishable here. Every OTHER path (schedule, manual/
               -- "Run now", webhook, goal tick, wait-wakeup) creates its run
               -- status='pending' too — the column default — then advances it
               -- INLINE; a crash can orphan one in 'pending' forever. Claiming
               -- those re-runs their delivery side-effects: the 2026-07-06
               -- storm was ~70 stale trigger_kind='schedule' runs orphaned
               -- since 2026-05 being drained oldest-first, re-firing a user's
               -- reminder. The trigger_kind='event' gate — mirrored on the two
               -- reapers below — is the invariant that keeps the queue's reach
               -- to the runs it owns, across the pending→running transition.
               -- See docs → "Event run queue".
               AND r.trigger_kind = 'event'
               AND (r.claimed_at IS NULL OR r.claimed_at < now() - make_interval(secs => $1))
               AND r.claim_attempts < $2
               -- Per-workflow serialization: no sibling running or freshly claimed.
               AND NOT EXISTS (
                 SELECT 1 FROM workflow_runs s
                  WHERE s.workflow_id = r.workflow_id
                    AND s.id <> r.id
                    AND (s.status = 'running'
                         OR (s.status = 'pending'
                             AND s.claimed_at IS NOT NULL
                             AND s.claimed_at >= now() - make_interval(secs => $1)))
               )
               -- Per-workspace in-flight cap (running + freshly claimed).
               AND (
                 SELECT count(*) FROM workflow_runs w
                  WHERE w.workspace_id = r.workspace_id
                    AND w.id <> r.id
                    AND (w.status = 'running'
                         OR (w.status = 'pending'
                             AND w.claimed_at IS NOT NULL
                             AND w.claimed_at >= now() - make_interval(secs => $1)))
               ) < $3
             ORDER BY r.started_at
             LIMIT 1
             FOR UPDATE OF r SKIP LOCKED
          )
          RETURNING id, workflow_id AS "workflowId", workspace_id AS "workspaceId"`,
        [leaseSeconds, maxClaimAttempts, workspaceCap],
      )
      const row = result.rows[0]
      if (!row) return null
      const claimed: ClaimedRun = {
        runId: row.id,
        workflowId: row.workflowId,
        workspaceId: row.workspaceId,
      }
      return claimed
    },

    async failExhaustedPendingRunsSystem({ leaseSeconds, maxClaimAttempts }) {
      const result = await query(
        `UPDATE workflow_runs
            SET status = 'failed', finished_at = now(),
                error = jsonb_build_object(
                  'message', 'Run queue gave up after repeated claim attempts.',
                  'reason', 'run_queue_exhausted')
          WHERE status = 'pending'
            -- Queue-owned runs only (see claimNextPendingRunSystem) — never
            -- fail an inline-path run the queue does not own.
            AND trigger_kind = 'event'
            AND claim_attempts >= $2
            AND claimed_at IS NOT NULL
            AND claimed_at < now() - make_interval(secs => $1)`,
        [leaseSeconds, maxClaimAttempts],
      )
      return result.rowCount ?? 0
    },

    async requeueStaleRunningRunsSystem({ staleSeconds, maxClaimAttempts }) {
      // Attempts remaining → back to pending for a fresh claim
      // (advanceWorkflowRun is re-entrant over persisted step state).
      const requeued = await query(
        `UPDATE workflow_runs
            SET status = 'pending', claimed_at = NULL
          WHERE status = 'running'
            -- Queue-owned runs only (see claimNextPendingRunSystem). This is
            -- why the marker is trigger_kind, not status: once a run is
            -- 'running' its origin is otherwise indistinguishable, and an
            -- inline schedule/manual run re-queued to 'pending' would be
            -- re-claimed and re-delivered. A stale reminder must stay dead,
            -- never be resurrected hours late.
            AND trigger_kind = 'event'
            AND last_active_at < now() - make_interval(secs => $1)
            AND claim_attempts < $2`,
        [staleSeconds, maxClaimAttempts],
      )
      // Exhausted → fail visibly instead of poison-looping.
      const failed = await query(
        `UPDATE workflow_runs
            SET status = 'failed', finished_at = now(),
                error = jsonb_build_object(
                  'message', 'Run stalled and exceeded retry attempts.',
                  'reason', 'run_queue_stale')
          WHERE status = 'running'
            -- Queue-owned runs only (see claimNextPendingRunSystem).
            AND trigger_kind = 'event'
            AND last_active_at < now() - make_interval(secs => $1)
            AND claim_attempts >= $2`,
        [staleSeconds, maxClaimAttempts],
      )
      return (requeued.rowCount ?? 0) + (failed.rowCount ?? 0)
    },

    async failAbandonedInlineRunsSystem({ abandonedSeconds }) {
      const result = await query(
        `UPDATE workflow_runs
            SET status = 'failed', finished_at = now(),
                error = jsonb_build_object(
                  'message', 'Run was abandoned — the process advancing it stopped without recording an outcome.',
                  'reason', 'run_abandoned')
          WHERE status IN ('pending', 'running')
            -- The INVERSE gate of every method above: these are the inline-path
            -- runs the queue does not own. It may only mark them dead, never
            -- claim or re-queue them (re-running re-fires delivery — the
            -- 2026-07-06 reminder storm). Failing fires nothing.
            AND trigger_kind <> 'event'
            -- awaiting_wait / awaiting_input are excluded by the status filter
            -- above: a run parked on a wait step or a human approval is idle on
            -- purpose and may legitimately sit for days.
            AND last_active_at < now() - make_interval(secs => $1)`,
        [abandonedSeconds],
      )
      return result.rowCount ?? 0
    },
  }
}

/**
 * Runs a workflow started inside the trailing window — the storm-guard
 * counter (`started_at` defaults to the insert time, so this counts
 * enqueues). System-level: the dispatcher has no acting user.
 */
export async function countRecentRunsForWorkflowSystem(
  workflowId: string,
  windowSeconds: number,
): Promise<number> {
  const result = await query<{ count: string }>(
    `SELECT count(*) AS count FROM workflow_runs
      WHERE workflow_id = $1 AND started_at > now() - make_interval(secs => $2)`,
    [workflowId, windowSeconds],
  )
  return parseInt(result.rows[0]?.count ?? '0', 10)
}

/**
 * Storm-guard pause: disable the workflow and record why. The
 * `enabled = true` filter in `findEventTriggeredWorkflowsSystem` then drops
 * subsequent events for free; a PATCH re-enable clears `paused_reason`
 * (see `createDbWorkflowStore().update`).
 */
export async function pauseWorkflowSystem(
  workflowId: string,
  reason: string,
): Promise<void> {
  const result = await query<{ workspaceId: string }>(
    `UPDATE workflows SET enabled = false, paused_reason = $2, updated_at = now()
      WHERE id = $1
      RETURNING workspace_id AS "workspaceId"`,
    [workflowId, reason],
  )
  if (result.rows[0]) notifyWorkspaceChange(result.rows[0].workspaceId, 'workflow', 'update', workflowId)
}

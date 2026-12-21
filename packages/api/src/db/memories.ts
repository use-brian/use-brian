import { privateMemoryCredential } from '../brain-mcp/private-memory-tools.js'
import { hasWorkspaceMcpRetainedAuthority } from './session-context-revisions.js'
import { prepareMemoryLearning, recordMemoryLearning } from './memory-learning.js'
import { memoryLearningSchema, type MemoryLearning, type MemoryLearningProposal, type MemoryObservation } from '@use-brian/core/memory/learning.js'
import {queryLegacyCanonicalCrmSql} from './crm-reader.js'
import {readExternalSourceAncestors} from '../application-platform/external-source-ancestry.js'
import {readApplicationFieldAncestors} from '../application-platform/field-evidence.js'
import {z} from 'zod'
import {readRetainedContextFrame,readRetainedQueryFrame} from './session-context-revisions.js'
import {assertPreparedConversationCohortEvidence,scopeEvidenceFailureOf,validateCallerScopeEvidence} from '../context-scope/caller-evidence.js'
import { ContextVerificationUnavailableError, contextVerificationUnavailable, type DeliveryVerificationPhase } from '../context-scope/delivery-failure.js'
import {decodeConversationPreparationCohort,readConversationPreparation,type PreparationCohortEvidence} from '../application-platform/conversation-evidence.js'
import {captureSessionAuthority,readTurnContext} from '../context-scope/authority-lease.js'
import {sessionAuthorityFactsParameters} from '../context-scope/session-authority-facts.js'
import {currentApplicationReadTransaction,getApplicationExecutionBinding} from '../application-platform/execution-context.js'
import { sessionKindSql } from '../session-kind.js'
import { admitMemorySuccessor } from '../workspace-access/memory-successor-admission.js'
import { WorkspaceAccessError } from '../workspace-access/policy.js'
import { beginBrainAdmission, admitBrainCreate } from '../workspace-access/brain-create-admission.js'
import { captureMemoryVersions, type CaptureOpts } from './brain-row-versions.js'
import type { EntityLinksStore } from '@use-brian/core/entities/types.js'
import type { SessionContextAuthority } from '@use-brian/core/memory/session-state-types.js'
import type { PromptMemoryIndexOutcome } from '@use-brian/core/memory/types.js'
import { intersectAccessCeilings, pinAccessCeiling } from '@use-brian/agent-runtime/security/access-ceiling.js'
import type { AccessContext } from '@use-brian/agent-runtime/security/access-context.js'
import { DerivedScopeError, deriveResourceScope, deriveWriteScope, type ResourceScope, type DerivedWriteEvidence, type ScopeSource } from '@use-brian/agent-runtime/security/derived-scope.js'
import type { Sensitivity } from '@use-brian/agent-runtime/security/sensitivity.js'
import { bindScopeSources, boundScopeSources } from '@use-brian/agent-runtime/security/source-evidence.js'
import type pg from 'pg'
import { assertExecutionResourceScope, buildAccessPredicate } from './access-predicate.js'
import { currentAgentAccess,runWithAgentAccess } from './agent-access-context.js'
import { buildMemoryAccessPredicate } from './memory-access-predicate.js'
import { assertAuthorshipPresent } from './authorship-guard.js'
import { applyRLSGucs, commitTransaction, getAppPool, getPool, query, queryGated, rlsGucSettings, rollbackAndRelease, withRLSTransaction } from './client.js'
import { conversationReadersActive, promptMemorySectionsActive, promptMemorySectionsV2Active, retainedConversationOutputFilter } from './conversation-visibility.js'
import { usesPrivateResponderTranscript } from './private-transcript.js'
import { emitMentionedEdges } from './edge-hooks.js'
import { excludeExternalPrincipalsSql } from './external-principal.js'
import { backgroundWorkspaceFilter } from '../background-inference-policy.js'
import { validateDerivedMemoryInputs, validateDerivedWriteInputs, recordDerivedResource } from './derived-scope-store.js'

export type { AccessContext }

// Commitment-memory tag conventions (SV 2026-05-14). See
// docs/historical/decisions-log.md → "SV — Commitment-memory
// convention" and corrections.md → "Commitment-memory lifecycle".
//
// `commitment:open` marks an unresolved brain-held commitment; the row is
// open while `valid_to IS NULL`. Resolution = D.7 supersession (the
// commitment-lifecycle worker calls updateMemory() to swap `commitment:open`
// for `commitment:resolved`, which tombstones the old row).
export const COMMITMENT_OPEN_TAG = 'commitment:open'
export const COMMITMENT_RESOLVED_TAG = 'commitment:resolved'
export function commitmentKindTag(kind: string): string {
  return `commitment:${kind}`
}

export type Memory = {
  learning?: MemoryLearning | null
  id: string
  assistantId: string
  userId: string
  appId: string | null
  workspaceId: string | null
  // Post-Phase-4 (mig 177): `type` and `category` columns dropped. The
  // single semantic axis is `tags`; identity facts moved to entity
  // attributes (see updateSelfProfile + getOrCreateSelfEntity).
  scope: string
  tags: string[]
  summary: string
  detail: string | null
  confidence: number
  sensitivity: Sensitivity
  compartments: string[]
  projectIds: string[]
  scopeVersion: string
  scopeHeld: boolean
  source: string
  sourceSessionId: string | null
  recallCount: number
  lastRecalledAt: Date | null
  createdAt: Date
  updatedAt: Date
  // Universal column set (mig 128 / WU-2.1). See data-model.md §Universal
  // visibility shape. WU-2.2 reads/writes these; downstream WUs (4.5
  // authorship-NOT-NULL, 6.8 retraction tool, 5.x retrieval) extend usage.
  createdByUserId: string | null
  createdByAssistantId: string | null
  sourceEpisodeId: string | null
  verifiedByUserId: string | null
  verifiedAt: Date | null
  validFrom: Date
  validTo: Date | null
  supersededBy: string | null
  retractedAt: Date | null
  retractedReason: string | null
  retractedBy: string | null
  // Staged-memory snapshot (mig 165). Set on INSERT only when the
  // writer is a model — never updated. Downstream consumers
  // (workspace-prompt-evolution worker, review UI delta display) read
  // these to compute "what did the user change about the model's
  // original save". NULL on rows older than mig 165 and on
  // user/manual-authored rows.
  originalScope: string | null
  originalSensitivity: string | null
  originalSummary: string | null
}

const MEMORY_SELECT = `
  id, assistant_id as "assistantId", user_id as "userId", app_id as "appId",
  workspace_id as "workspaceId",
  scope, tags, summary, detail, confidence, sensitivity, compartments, learning,
  project_ids as "projectIds", scope_version::text as "scopeVersion", scope_held as "scopeHeld", source,
  source_session_id as "sourceSessionId",
  recall_count as "recallCount", useful_recall_count as "usefulRecallCount",
  last_recalled_at as "lastRecalledAt",
  created_at as "createdAt", updated_at as "updatedAt",
  created_by_user_id as "createdByUserId",
  created_by_assistant_id as "createdByAssistantId",
  source_episode_id as "sourceEpisodeId",
  verified_by_user_id as "verifiedByUserId",
  verified_at as "verifiedAt",
  valid_from as "validFrom",
  valid_to as "validTo",
  superseded_by as "supersededBy",
  retracted_at as "retractedAt",
  retracted_reason as "retractedReason",
  retracted_by as "retractedBy",
  original_scope as "originalScope",
  original_sensitivity as "originalSensitivity",
  original_summary as "originalSummary"
`

// WU-4.2b: user-facing reads now compose `buildAccessPredicate(ctx, opts)`
// (workspace + visibility-double + optional clearance) instead of the
// legacy `clearanceClause()` snippet. System-only reads
// (`listMemoriesWithMetrics`, worker enumerations, `consolidation_logs`
// queries) keep their per-(assistant, user|workspace) signatures —
// they intentionally bypass per-viewer projection per
// `permissions.md` § Privileged-service exception.

/**
 * Create a new memory. Authorship (`createdByUserId`, `createdByAssistantId`,
 * `sourceEpisodeId`) is stamped from caller context per the universal column
 * set (mig 128 / WU-2.1). WU-4.5 enforces `createdByUserId` NOT NULL at the
 * store layer via `assertAuthorshipPresent` — the DB column itself stays
 * nullable (mig 128 header note) so legacy rows remain valid.
 *
 * `validFrom` defaults to `now()` via the column default; `validTo`,
 * `supersededBy`, and the retraction trio remain NULL on create.
 *
 * WU-1.7 edge hook: when `params.linkedEntityIds` is non-empty AND an
 * `entityLinks` store is passed, a `memory → entity` `mentioned` edge is
 * emitted per id, fire-and-forget, after the memory row is written. Edge
 * failures never affect the memory save (see `edge-hooks.ts`). Both
 * arguments are optional so existing call sites keep compiling unchanged.
 */
export async function createMemory(
  params: {
    learning?: MemoryLearning | null
    learningProposal?: MemoryLearningProposal
    observation?: MemoryObservation
    assistantId: string
    userId: string | null
    appId?: string
    scope?: string
    tags?: string[]
    summary: string
    detail?: string
    confidence?: number
    source?: string
    sourceSessionId?: string
    workspaceId?: string
    sensitivity: Sensitivity
    /** Compartment set (MLS category axis) to stamp on the row. Default '{}'. */
    compartments?: string[]
    projectIds?: string[]
    derivation?: DerivedWriteEvidence
    derivationTarget?: { userId: string | null; assistantId: string | null }
    createdByUserId: string
    createdByAssistantId?: string
    sourceEpisodeId?: string
    /**
     * Retroactive-rebuild shadow write (rebuild §6): target the
     * `memories_shadow` namespace instead of the live table, stamped with
     * the run + pipeline version. Shadow writes skip the `mentioned`
     * edge hook (edges are live-graph rows; shadow derivation diffs
     * memory content only - entities/knowledge trail per the plan's
     * deferred-coverage note).
     */
    shadow?: { rebuildRunId: string; pipelineVersion: number }
    /** Entity ids this memory mentions — each gets a `mentioned` edge
     *  (WU-1.7). Optional; empty/absent means no edge emission. */
    linkedEntityIds?: readonly string[]
  },
  entityLinks?: EntityLinksStore,
  transactionClient?: pg.PoolClient,
): Promise<Memory> {
  assertAuthorshipPresent('createMemory', params.createdByUserId)
  if (params.derivationTarget && !params.derivation) throw new Error('scope_evidence_missing')
  if (!transactionClient) {
    const client = await getPool().connect()
    try {
      await client.query('BEGIN')
      if (params.createdByUserId && params.derivation?.sources.some(source => source.resourceKind === 'conversation_record')) {
        await applyRLSGucs(client, params.createdByUserId)
      }
      const memory = await createMemory(params, undefined, client)
      await client.query('COMMIT')
      emitCreatedMemoryEdges(memory, params, entityLinks)
      return memory
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {})
      throw error
    } finally { client.release() }
  }
  // Workspace precedes source locks. The initial assistant lookup is unlocked;
  // recheck after serialization so a concurrent transfer cannot change scope.
  let assistant = (await transactionClient!.query<{ workspaceId: string; kind: string }>(
    'SELECT workspace_id AS "workspaceId",kind FROM assistants WHERE id=$1', [params.assistantId],
  )).rows[0]
  const workspaceId = params.workspaceId ?? assistant?.workspaceId
  if (!workspaceId || params.derivation?.sources.some(source => source.workspaceId !== workspaceId)) throw new Error('scope_workspace_mismatch')
  const admissionReady = await beginBrainAdmission(transactionClient!, workspaceId)
  if (admissionReady) {
    assistant = (await transactionClient!.query<{ workspaceId: string; kind: string }>('SELECT workspace_id AS "workspaceId",kind FROM assistants WHERE id=$1 FOR SHARE', [params.assistantId])).rows[0]
    if (!assistant || assistant.workspaceId !== workspaceId) throw new Error('scope_workspace_mismatch')
    // A source identifier alone is provenance, not a validated lineage envelope.
    if ((params.sourceEpisodeId || params.sourceSessionId || params.shadow) && !params.derivation) throw new Error('scope_evidence_missing')
  }
  // A model-driven save names its own target (`derivationTarget`: a team
  // save is user-less, a primary's save is assistant-less). It keeps that
  // visibility and carries the label floor of everything read (decision D3).
  // Without a target (extraction, consolidation) a derived write preserves
  // the sources' single envelope, as before.
  const floor = params.derivation
    ? params.derivationTarget
      ? await validateDerivedWriteInputs(transactionClient!, params.derivation)
      : await validateDerivedMemoryInputs(transactionClient!, params.derivation)
    : null
  const requestedLabels = {
    sensitivity: params.sensitivity,
    compartments: params.compartments ?? [],
    projectIds: params.projectIds ?? [],
  }
  const derived = floor && params.derivation
    ? params.derivationTarget
      ? deriveWriteScope(params.derivation, {
          workspaceId: floor.workspaceId, ...params.derivationTarget, ...requestedLabels,
        }, params.createdByUserId)
      : deriveResourceScope(params.derivation, { ...(floor as ResourceScope), ...requestedLabels })
    : null
  if (admissionReady) {
    const admitted = await admitBrainCreate(transactionClient!, workspaceId, params.createdByUserId, {
      userId: derived ? derived.userId : params.userId,
      assistantId: derived ? derived.assistantId : params.userId !== null && assistant.kind === 'primary' ? null : params.assistantId,
      sensitivity: derived?.sensitivity ?? params.sensitivity,
      compartments: params.compartments, projectIds: params.projectIds,
    }, floor && derived ? { ...derived, ...floor } : undefined, !!derived, 'memory')
    params = { ...params, ...admitted }
  }
  const executing=currentAgentAccess();
  if(executing){
    if(!executing.workspaceId||!executing.userId||params.createdByUserId!==executing.userId)throw Object.assign(new Error('The operation requires the executing author.'),{code:'scope_operation_denied'});
    let candidate=derived;
    if(!candidate){
      const lookup=transactionClient?transactionClient.query.bind(transactionClient):query;
      const authoringAssistant=(await lookup<{kind:string;workspaceId:string}>('SELECT kind,workspace_id AS "workspaceId" FROM assistants WHERE id=$1',[params.assistantId])).rows[0];
      if(!authoringAssistant||authoringAssistant.workspaceId!==executing.workspaceId)throw Object.assign(new Error('The operation is outside the current workspace.'),{code:'scope_operation_denied'});
      candidate={workspaceId:params.workspaceId??authoringAssistant.workspaceId,userId:params.userId,
        assistantId:params.userId!==null&&authoringAssistant.kind==='primary'?null:params.assistantId,
        sensitivity:params.sensitivity,compartments:params.compartments??[],projectIds:params.projectIds??[]};
    }
    assertExecutionResourceScope(candidate,derived?'read':'mutation');
  }
  if (derived && params.shadow) throw new Error('scope_evidence_missing')
  if (derived && workspaceId !== derived.workspaceId) throw new Error('scope_workspace_mismatch')
  // `workspace_id` falls back to the row's assistant's workspace when
  // the caller omits it: every memory must be workspace-partitioned
  // (company-brain hard-isolation; migration 146 makes the column NOT
  // NULL). A bare NULL would orphan the row from the workspace-scoped
  // Brain and the retrieval access predicate.
  //
  // Staged-memory snapshot (mig 165): when the writer is a model
  // (source='model', the default), capture scope/sensitivity/summary
  // into original_* so the review UI + workspace-prompt-evolution
  // worker can compute user-correction deltas later. User/manual
  // writes leave the originals NULL — there's nothing to compare
  // against because the user is the source of truth on first write.
  //
  // Post-Phase-4 (mig 177): `type` and `category` columns are gone.
  // Voice rules ride on `tags: [..., 'voice']` (voice-extractor);
  // identity facts go through `updateSelfProfile` (entity attribute
  // write), not here.
  const effectiveSource = params.source ?? 'model'
  const effectiveScope = params.scope ?? 'shared'
  const isModelWrite = effectiveSource === 'model'
  // Primary widens on WRITE → `workspace_shared` (visibility-double
  // resolution; sensitivity.md § "saveMemory resolution" + "Primary
  // widens"). The primary assistant is the workspace reflector — its
  // memories ARE the shared workspace brain, not one siloed assistant's
  // private inferences, so they must be readable by every other
  // assistant in the workspace (doc, app, standard), bounded only by
  // each reader's clearance. We persist `assistant_id = NULL` for a
  // primary writer (keeping `user_id`, so the row is `workspace_shared`:
  // cross-assistant, still per-user) instead of `assistant_id = self`
  // (`personal`, which only the primary + that one assistant can read).
  // (`memories.assistant_id` was relaxed to NULLABLE in migration 240.)
  //
  // Enforced HERE, at the single INSERT chokepoint, rather than
  // per-writer: every memory writer (chat saveMemory, Pipeline B
  // extraction, consolidation) funnels through this helper, so a primary
  // memory can never be written siloed regardless of caller. `kind` is
  // derived from the `assistant_id` FK (always resolvable at write time).
  // Standard/app assistants keep `assistant_id = self` — their per-user
  // behavioural inferences SHOULD stay siloed. Provenance is untouched:
  // `created_by_assistant_id` still records the authoring primary, and
  // the consolidation/soul system-worker reads treat a primary's
  // null-assistant rows as OWNED by that primary (see
  // `getMemoryIndexSystem` et al. + `listMemoryUsers`).
  //
  // Guard: only null `assistant_id` when `user_id` is set — otherwise the
  // row would be (NULL, NULL), which `memories_visibility_check` blocks.
  const learned = await prepareMemoryLearning(transactionClient!, { ...params,
    userId: derived ? derived.userId : params.userId, sensitivity: derived?.sensitivity ?? params.sensitivity,
    compartments: derived?.compartments ?? params.compartments, projectIds: derived?.projectIds ?? params.projectIds }, workspaceId)
  if (learned.replayId) {
    const replay = (await transactionClient!.query<Memory>(`SELECT ${MEMORY_SELECT} FROM memories WHERE id=$1 AND workspace_id=$2 AND created_by_user_id=$3 AND NOT scope_held`, [learned.replayId, workspaceId, params.createdByUserId])).rows[0]
    if (!replay) throw new Error('memory_source_mismatch')
    assertExecutionResourceScope({...replay,workspaceId},'read')
    return replay
  }
  const shadow = params.shadow
  const execute = transactionClient ? transactionClient.query.bind(transactionClient) : query
  const result = await execute<Memory>(
    `INSERT INTO ${shadow ? 'memories_shadow' : 'memories'} (
       assistant_id, user_id, app_id, workspace_id,
       scope, tags, summary, detail,
       confidence, sensitivity, source, source_session_id,
       created_by_user_id, created_by_assistant_id, source_episode_id,
       original_scope, original_sensitivity, original_summary,
       compartments, project_ids, learning${shadow ? ', rebuild_run_id, pipeline_version' : ''}
     )
     VALUES (
             ${derived ? '$1::uuid' : `CASE
               WHEN $2::uuid IS NOT NULL
                AND (SELECT kind FROM assistants WHERE id = $1::uuid) = 'primary'
               THEN NULL
               ELSE $1::uuid
             END`},
             $2, $3, COALESCE($4, (SELECT workspace_id FROM assistants WHERE id = $1)),
             $5, $6, $7, $8,
             $9, $10, $11, $12,
             $13, $14, $15,
             $16, $17, $18, $19, $20, $21${shadow ? ', $22, $23' : ''})
     RETURNING ${MEMORY_SELECT}`,
    [
      derived ? derived.assistantId : params.assistantId, derived ? derived.userId : params.userId,
      params.appId ?? null, derived?.workspaceId ?? params.workspaceId ?? null,
      effectiveScope, params.tags ?? [],
      params.summary, params.detail ?? null,
      params.confidence ?? 0.8, derived?.sensitivity ?? params.sensitivity, effectiveSource,
      params.sourceSessionId ?? null,
      params.createdByUserId,
      params.createdByAssistantId ?? null,
      params.sourceEpisodeId ?? null,
      isModelWrite ? effectiveScope : null,
      isModelWrite ? params.sensitivity : null,
      isModelWrite ? params.summary : null,
      derived?.compartments ?? params.compartments ?? [],
      derived?.projectIds ?? params.projectIds ?? [],
      learned.learning,
      ...(shadow ? [shadow.rebuildRunId, shadow.pipelineVersion] : []),
    ],
  )
  const memory = result.rows[0]
  if (!shadow) await recordMemoryLearning(transactionClient!, memory.id, learned.eventId, learned.learning?.evidenceGroups.flat())
  if (params.derivation) {
    await recordDerivedResource(transactionClient!, params.derivation, {
      ...memory, workspaceId: memory.workspaceId!, resourceKind: 'memory', resourceId: memory.id, version: memory.scopeVersion,
    }, params.createdByUserId)
  }

  emitCreatedMemoryEdges(memory, params, entityLinks)
  return memory
}

export function emitCreatedMemoryEdges(memory: Memory, params: Parameters<typeof createMemory>[0], entityLinks?: EntityLinksStore): void {
  // The legacy graph port cannot retain the original operation or immutable lineage.
  if(params.derivation?.sources.some(source=>source.resourceKind==='external_source'||source.resourceKind==='application_field'))return
  // Fire-and-forget `mentioned` edges. Only fires when the graph store
  // is wired AND the memory carries a workspace (edges are
  // workspace-partitioned) AND at least one entity id is supplied.
  // `void` — never awaited on the caller's path, never able to throw
  // into the memory save.
  if (!params.shadow && entityLinks && memory.workspaceId && params.linkedEntityIds && params.linkedEntityIds.length > 0) {
    // Edge trust source mirrors the memory's: a user-authored memory
    // yields a `'user'` edge, everything else falls back to `'model'`
    // (memory `source` is a free `string`, so it is normalized here to
    // the `EntitySource` union the edge row requires).
    const edgeSource = params.source === 'user' ? 'user' : 'model'
    void emitMentionedEdges(entityLinks, params.createdByUserId, {
      sourceKind: 'memory',
      sourceId: memory.id,
      entityIds: params.linkedEntityIds,
      workspaceId: memory.workspaceId,
      source: edgeSource,
      userId: params.userId,
      assistantId: params.assistantId,
      sourceEpisodeId: params.sourceEpisodeId ?? null,
      compartments: memory.compartments,
      projectIds: memory.projectIds,
    })
  }
}

/**
 * Update an existing memory via **supersession-on-write** (company-brain
 * WU-2.2 / D.7). The semantically-replaced row is tombstoned
 * (`valid_to=now()`, `superseded_by=<new_id>`) and a new row carrying the
 * merged fields is inserted with `valid_from=now()` and a fresh UUID.
 *
 * The new row inherits the old row's authorship, visibility (including its
 * non-declassifying compartment/category wall), source, and audit columns;
 * only the fields explicitly passed in `updates` change.
 * Operational counters (recall_count, useful_recall_count, last_recalled_at,
 * query_hashes, recall_days) reset on the new row — they track usage of
 * this version of the assertion, not the underlying fact. Consolidation
 * scoring fields (consolidation_score, promoted_at) also reset.
 *
 * Returns the **new** Memory row (with its fresh UUID) or `null` when no
 * active row matches `id` (already tombstoned, or never existed). The
 * transaction rolls back on any failure mid-flight.
 *
 * `sensitivity` is included for operator declassify/reclassify flows — see
 * docs/architecture/platform/sensitivity.md. `scope` + `workspaceId` cover
 * promote-to-workspace / demote-to-personal flows driven from the Memory
 * tab — see docs/architecture/context-engine/memory-system.md
 * ("Promote to workspace").
 */
export type MemoryUpdateFields = {
  learning?: MemoryLearning | null
  summary?: string
  detail?: string
  confidence?: number
  tags?: string[]
  sensitivity?: Sensitivity
  scope?: 'shared' | 'workspace'
  workspaceId?: string | null
  compartments?: string[]
  projectIds?: string[]
  derivation?: DerivedWriteEvidence
}

export async function updateMemory(
  id: string,
  updates: MemoryUpdateFields,
  access?: AccessContext,
  transactionClient?: pg.PoolClient,
  transition?: {expectedVersion:string;writeFields:readonly string[];assistantId:string;sessionId:string;contextFingerprint:string},
): Promise<Memory | null> {
  const ownedClient = transactionClient ? null : await getPool().connect()
  const client = transactionClient ?? ownedClient!
  try {
    if (ownedClient) await client.query('BEGIN')
    try {
      // Discover without locking, then serialize the workspace before touching
      // the predecessor or any derivation source. Recheck locality in the lock.
      const located = (await client.query<{ workspaceId: string }>(
        'SELECT workspace_id AS "workspaceId" FROM memories WHERE id=$1', [id],
      )).rows[0]
      if (!located) {
        if (ownedClient) await client.query('ROLLBACK')
        return null
      }
      const ready = await beginBrainAdmission(client, located.workspaceId)
      if (ready) {
        const actor = access?.userId ?? currentAgentAccess()?.userId
        if (!actor) throw new WorkspaceAccessError('context_not_available', 404)
        access ??= { userId: actor, workspaceId: located.workspaceId, assistantId: '', assistantKind: 'primary' }
        if (access.workspaceId !== located.workspaceId) throw new WorkspaceAccessError('context_not_available', 404)
        if (updates.workspaceId && updates.workspaceId !== located.workspaceId) throw new WorkspaceAccessError('access_mode_destination_conflict', 409)
        if (updates.compartments === null || updates.projectIds === null) throw new WorkspaceAccessError('access_mode_destination_conflict', 409)
      }
      if (updates.derivation?.sources.some(source => source.workspaceId !== located.workspaceId)) throw new Error('scope_workspace_mismatch')
      if (access && (ready || !access.clientSelfMemory)) await applyRLSGucs(client, access.userId)
      // Lock the active version. If none matches (already tombstoned, or
      // id doesn't exist), nothing to supersede — bail before the INSERT.
      //
      // Access scoping: this store runs on the owner pool (getPool), which
      // BYPASSES RLS, so when a viewer context is supplied the lock SELECT
      // carries `buildAccessPredicate` — a full-UUID update can't supersede a
      // memory the caller can't read (the write sibling of getMemoryById's
      // projection). Omitting `access` keeps the system-wide path for trusted
      // background workers. WS3 memory read/write-asymmetry fix, 2026-07-07.
      const ap = access ? buildMemoryAccessPredicate(access, { startIdx: 3, operation:'mutation' }) : null
      const lockResult = await client.query<Memory>(
        `SELECT ${MEMORY_SELECT} FROM memories
         WHERE id = $1 AND workspace_id = $2 AND valid_to IS NULL${ready ? ' AND NOT scope_held AND retracted_at IS NULL' : ''}${ap ? ` AND ${ap.sql}` : ''}
           ${access && (ready || !access.clientSelfMemory) ? 'AND member_operation_scope_allows(workspace_id,sensitivity,compartments,true)' : ''}
         FOR UPDATE`,
        [id, located.workspaceId, ...(ap ? ap.params : [])],
      )
      const old = lockResult.rows[0]
      if (!old) {
        if (ownedClient) await client.query('ROLLBACK')
        return null
      }

      if (transition) {
        if (!transactionClient || !access || old.scopeVersion !== transition.expectedVersion) throw new DerivedScopeError('scope_source_changed')
        await client.query('SELECT prepare_native_memory_successor($1,$2,$3,$4)',
          [old.workspaceId,old.id,transition.expectedVersion,transition.writeFields])
      }

      assertExecutionResourceScope({...old,workspaceId:old.workspaceId!},'read',access)
      assertExecutionResourceScope({...old,workspaceId:old.workspaceId!},'mutation',access)

      const derivation = updates.derivation ? {
        ...updates.derivation,
        sources: [...updates.derivation.sources, ...(updates.derivation.sources.some(source=>source.resourceKind==='memory'&&source.resourceId===old.id) ? [] : [{
          ...old, workspaceId: old.workspaceId!, resourceKind: 'memory' as const, resourceId: old.id, version: old.scopeVersion,
        }])],
      } : null
      const floor = derivation ? await validateDerivedWriteInputs(client, derivation) : null

      // Merge updates over the old row. Untouched fields carry through.
      const next = {
        learning: updates.learning === undefined ? old.learning ?? null : updates.learning === null ? null : memoryLearningSchema.parse(updates.learning),
        userId: old.userId as string | null,
        assistantId: old.assistantId as string | null,
        summary: updates.summary ?? old.summary,
        detail: updates.detail !== undefined ? updates.detail : old.detail,
        confidence: updates.confidence ?? old.confidence,
        tags: updates.tags ?? old.tags,
        sensitivity: updates.sensitivity ?? old.sensitivity,
        scope: updates.scope ?? old.scope,
        workspaceId: updates.workspaceId ?? old.workspaceId,
        compartments: updates.compartments ?? old.compartments,
        projectIds: updates.projectIds ?? old.projectIds,
      }
      if (old.learning && updates.learning === null) throw new Error("memory_learning_cannot_clear")
      if (floor && derivation) {
        // The superseding row keeps the memory's own visibility and carries
        // every label its new inputs had (decision D3). New inputs private to
        // someone other than the memory's user or the editor still refuse.
        const resolved = deriveWriteScope(derivation, {
          workspaceId: next.workspaceId!, userId: next.userId, assistantId: next.assistantId,
          sensitivity: next.sensitivity, compartments: next.compartments, projectIds: next.projectIds,
        }, access?.userId ?? null)
        next.sensitivity = resolved.sensitivity
        next.compartments = resolved.compartments
        next.projectIds = resolved.projectIds
      }

      assertExecutionResourceScope({...next,workspaceId:next.workspaceId!},ready && derivation ? 'read' : 'mutation',access)
      if (ready && floor) assertExecutionResourceScope({ ...next, workspaceId: next.workspaceId!,
        compartments: next.compartments.filter(key => !floor.compartments.includes(key)),
      }, 'mutation', access)
      if (access && (ready || !access.clientSelfMemory)) {
        const allowed = await client.query<{allowed:boolean}>(
          'SELECT member_operation_scope_allows($1,$2,$3,$4) AS allowed',
          [next.workspaceId,next.sensitivity,next.compartments,!(ready && derivation)],
        )
        if (!allowed.rows[0]?.allowed) {
          if (ownedClient) await client.query('ROLLBACK')
          return null
        }
      }

      // Supersession leaves the historical source row intact. Invalidate its
      // existing descendants before inserting the replacement (which may
      // legitimately cite that prior version under the new combined floor).
      const changed = JSON.stringify(next.learning) !== JSON.stringify(old.learning ?? null) || next.scope !== old.scope || next.summary !== old.summary || next.detail !== old.detail
        || next.sensitivity !== old.sensitivity || next.workspaceId !== old.workspaceId
        || next.userId !== old.userId || next.assistantId !== old.assistantId
        || JSON.stringify(next.tags) !== JSON.stringify(old.tags)
        || JSON.stringify(next.compartments) !== JSON.stringify(old.compartments)
        || JSON.stringify(next.projectIds) !== JSON.stringify(old.projectIds)
      if (changed && !transition) {
        if (ready) {
          await client.query('SELECT hold_memory_successor_descendants($1,$2,$3)', [old.workspaceId, old.id, old.scopeVersion])
        } else {
          // Preserve the existing trusted-worker contract for legacy workspaces.
          await client.query(`SELECT hold_scope_descendants($1,'memory',$2)`, [old.workspaceId, old.id])
        }
        if (derivation) await validateDerivedWriteInputs(client, derivation)
      }

      // Insert the new version. Authorship + audit columns carry the old
      // row's values forward (original author is preserved through edits —
      // per-version authorship is a D.8 follow-up). Operational counters
      // and consolidation fields reset to baseline. `workspace_id` falls
      // back to the assistant's workspace (COALESCE) as a NOT-NULL safety
      // net — migration 146 — so supersession can never orphan a row.
      // Carry original_* forward verbatim through the supersession chain —
      // these are immutable snapshots of the model's first save (mig 165),
      // so every superseded version of the row still points at the same
      // "what did the model originally claim" signal.
      if (ready) await admitMemorySuccessor(client, access!.userId,
        { ...old, workspaceId: old.workspaceId! }, { ...next, workspaceId: next.workspaceId! }, floor ?? undefined)

      const insertResult = await client.query<Memory>(
        `INSERT INTO memories (
           assistant_id, user_id, app_id, workspace_id,
           scope, tags, summary, detail, confidence,
           sensitivity, source, source_session_id,
           created_by_user_id, created_by_assistant_id, source_episode_id,
           verified_by_user_id, verified_at,
           original_scope, original_sensitivity, original_summary,
           compartments, learning, project_ids, valid_from
         )
         VALUES ($1, $2, $3, COALESCE($4, (SELECT workspace_id FROM assistants WHERE id = $1)), $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $23, $22, now())
         RETURNING ${MEMORY_SELECT}`,
        [
          next.assistantId, next.userId, old.appId, next.workspaceId,
          next.scope, next.tags, next.summary, next.detail, next.confidence,
          next.sensitivity, old.source, old.sourceSessionId,
          old.createdByUserId, old.createdByAssistantId, old.sourceEpisodeId,
          old.verifiedByUserId, old.verifiedAt,
          old.originalScope, old.originalSensitivity, old.originalSummary,
          next.compartments,
          next.projectIds,
          next.learning,
        ],
      )
      const newRow = insertResult.rows[0]
      if (old.learning) await client.query(`INSERT INTO decision_derivations(decision_event_id,workspace_id,artifact_kind,artifact_id,relation)
        SELECT decision_event_id,workspace_id,artifact_kind,$2,relation FROM decision_derivations
        WHERE artifact_kind='memory' AND artifact_id=$1 ON CONFLICT DO NOTHING`,[old.id,newRow.id])

      if (derivation && !transition) await recordDerivedResource(client, derivation, {
        ...newRow, workspaceId: newRow.workspaceId!, resourceKind: 'memory', resourceId: newRow.id, version: newRow.scopeVersion,
      }, access?.userId ?? null)

      // The protected transition pins immutable history before its retirement.
      if (transition) await client.query('SELECT retire_native_memory_successor($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
        [old.workspaceId,old.id,transition.expectedVersion,newRow.id,transition.writeFields,
          transition.assistantId,transition.sessionId,transition.contextFingerprint,derivation?.producer,JSON.stringify(derivation?.sources)])
      else await client.query(
        `UPDATE memories
           SET valid_to = now(),
               superseded_by = $2,
               updated_at = now()
         WHERE id = $1`,
        [id, newRow.id],
      )

      if (ownedClient) await client.query('COMMIT')
      return newRow
    } catch (err) {
      if (ownedClient) await client.query('ROLLBACK').catch(() => {})
      throw err
    }
  } finally {
    ownedClient?.release()
  }
}

/**
 * Insert the replacement of a HELD memory for scope-review `release`
 * (workspace-access/hold-recovery.ts; docs/plans/scope-hold-recovery.md §3).
 * A verbatim copy of the held row's content, authorship and envelope with a
 * fresh id: it never mints a different `user_id` (in particular never NULL
 * from a private row), and it refuses a row with no author. The caller holds
 * the row lock, records lineage, and retires the held row.
 */
export async function insertHeldMemoryReplacement(
  client: Pick<pg.PoolClient, 'query'>,
  workspaceId: string,
  heldId: string,
): Promise<{ id: string; version: string }> {
  const held = (await client.query<{ userId: string | null; author: string | null; assistantAuthor: string | null; held: boolean }>(
    `SELECT user_id AS "userId", created_by_user_id AS author, created_by_assistant_id AS "assistantAuthor", scope_held AS held
       FROM memories WHERE workspace_id=$1 AND id=$2`, [workspaceId, heldId],
  )).rows[0]
  if (!held || !held.held) throw new Error('memory_not_held')
  if (!held.author && !held.assistantAuthor) throw new Error('memory_author_missing')
  const inserted = (await client.query<{ id: string; version: string; userId: string | null }>(
    `INSERT INTO memories (
       assistant_id, user_id, app_id, workspace_id, scope, tags, summary, detail, confidence,
       sensitivity, source, source_session_id, created_by_user_id, created_by_assistant_id, source_episode_id,
       verified_by_user_id, verified_at, original_scope, original_sensitivity, original_summary,
       compartments, learning, project_ids, valid_from)
     SELECT assistant_id, user_id, app_id, workspace_id, scope, tags, summary, detail, confidence,
       sensitivity, source, source_session_id, created_by_user_id, created_by_assistant_id, source_episode_id,
       verified_by_user_id, verified_at, original_scope, original_sensitivity, original_summary,
       compartments, learning, project_ids, now()
       FROM memories WHERE workspace_id=$1 AND id=$2
     RETURNING id, scope_version::text AS version, user_id AS "userId"`,
    [workspaceId, heldId],
  )).rows[0]
  if (!inserted || inserted.userId !== held.userId) throw new Error('memory_replacement_partition_changed')
  return { id: inserted.id, version: inserted.version }
}

/**
 * Get a memory by ID (full detail).
 */
/** Native viewer payloads and counts share the actual actor/ceiling transaction. */
function queryMemoryViewer<T extends pg.QueryResultRow>(ctx: AccessContext,sql: string,params?: unknown[]) {
  if (ctx.systemRead) {
    if (!/\bFROM\s+memories\b/i.test(sql)) return queryGated<T>(ctx,sql,params)
    const values = [...(params ?? [])]
    const source = buildMemoryAccessPredicate(ctx,{ startIdx: values.length+1 })
    const relation = `memory_viewer_rows AS MATERIALIZED (SELECT * FROM public.memories WHERE ${source.sql})`
    const payload = sql.replace(/\bFROM\s+memories\b/gi,'FROM memory_viewer_rows')
    // Legacy system/share readers have no protected-field actor. Materialize
    // their permitted rows before any payload search/ranking/count expression.
    const statement = /^\s*WITH\s/i.test(payload)
      ? payload.replace(/^(\s*WITH(?:\s+RECURSIVE)?)\s+/i,`$1 ${relation}, `)
      : `WITH ${relation} ${payload}`
    return queryGated<T>(ctx,statement,[...values,...source.params])
  }
  const canonical = sql.replace(/\bFROM\s+memories\b/gi,'FROM public.memories')
  return runWithAgentAccess(memoryViewerAccess(ctx),() => queryGated<T>(ctx,canonical,params))
}

function memoryViewerAccess(ctx: AccessContext) {
  return { workspaceId: ctx.workspaceId,userId: ctx.userId,
    clearance: ctx.clearance ?? currentAgentAccess()?.clearance ?? 'confidential',
    compartments: ctx.compartments,projectIds: ctx.projectIds,visibilityAssistantIds: ctx.visibilityAssistantIds,
    departmentRead: ctx.departmentRead,sharedAudience: ctx.sharedAudience }
}

const MEMORY_QUERY_FIELDS=["id", "assistant_id", "user_id", "app_id", "workspace_id", "scope", "tags", "summary", "detail", "confidence", "sensitivity", "compartments", "project_ids", "scope_version", "scope_held", "source", "source_session_id", "recall_count", "useful_recall_count", "last_recalled_at", "created_at", "updated_at", "created_by_user_id", "created_by_assistant_id", "source_episode_id", "verified_by_user_id", "verified_at", "valid_from", "valid_to", "superseded_by", "retracted_at", "retracted_reason", "retracted_by", "original_scope", "original_sensitivity", "original_summary", "learning"] as const
const MEMORY_INDEX_FIELDS=['id','summary','tags','app_id','scope','confidence','valid_to','scope_held','updated_at',
 'workspace_id','user_id','assistant_id','created_by_user_id','scope_version','sensitivity','compartments','project_ids','learning'] as const
const MEMORY_RANKED_FIELDS=[...MEMORY_INDEX_FIELDS,'created_at','last_recalled_at','recall_count'] as const
const memoryQuerySource=z.object({workspaceId:z.string().uuid(),userId:z.string().uuid().nullable(),assistantId:z.string().uuid().nullable(),
 sensitivity:z.enum(['public','internal','confidential']),compartments:z.array(z.string()),projectIds:z.array(z.string().uuid()),
 resourceKind:z.enum(['memory','application_field','external_source']),resourceId:z.string().uuid(),version:z.string().min(1)}).strict()
const memoryQueryCapture=z.object({row:z.record(z.unknown()).nullable(),sources:z.array(memoryQuerySource).min(1),source:memoryQuerySource.optional()}).strict()
type MemoryProjection = { rows: object[]; sources: ScopeSource[] }

function memoryReadFailureAt(phase: DeliveryVerificationPhase) {
  return (error: unknown): never => { throw contextVerificationUnavailable(error, phase) ?? error }
}

/** One current metadata cohort and retained scope frame for this exact viewer. */
async function readNativeMemoryFrame<T>(ctx: AccessContext, authority: SessionContextAuthority,
  promptIndex: boolean,
  capture: (client: pg.PoolClient, ceiling: ReturnType<typeof intersectAccessCeilings>) => Promise<{value:T;sources:ScopeSource[]}>,
): Promise<T> {
 if(ctx.systemRead||currentApplicationReadTransaction(ctx)||!ctx.userId)throw new DerivedScopeError('scope_evidence_missing')
 ctx=structuredClone(ctx)
 const e=authority.execution
  const credential = privateMemoryCredential(e, 'getMemory')
 const privateOAuthReader = credential && await credential()
 if(!(e.identity.kind==='delegated'||e.identity.kind==='attended'&&e.identity.principal.kind==='workspace_member'||hasWorkspaceMcpRetainedAuthority(e)||privateOAuthReader)||e.ownership.kind!=='workspace'||e.security.access.userId!==ctx.userId
   ||e.security.access.workspaceId!==ctx.workspaceId||e.assistant.id!==ctx.assistantId)throw new DerivedScopeError('scope_evidence_missing')
 await e.security.authority.assertCurrent().catch(memoryReadFailureAt('retained_context'))
 const discover=async(client:pg.PoolClient)=>{
  const statement='SELECT source FROM read_native_memory_query_metadata($1)'
  const {rows}=await client.query<{source:unknown}>(statement,[ctx.workspaceId]).catch(memoryReadFailureAt('prompt_memory_metadata'))
  if(rows.length>4096)throw new DerivedScopeError('scope_evidence_missing')
  return rows.map(row=>memoryQuerySource.parse(row.source))
 }
 const acquire=async()=>{
  // Classify the metadata statement, not its transaction's COMMIT.
  const roots=await runWithAgentAccess(memoryViewerAccess(ctx),()=>withRLSTransaction(ctx.userId,discover))
  return readRetainedQueryFrame(authority,roots,async client=>{
   const requested=pinAccessCeiling({...e.security.access,...Object.fromEntries(Object.entries(ctx).filter(([,v])=>v!==undefined))})
   const ceiling=intersectAccessCeilings(e.security.ceiling,requested)
   await runWithAgentAccess({...e.security.access,...ceiling},()=>applyRLSGucs(client,ctx.userId))
   if(JSON.stringify(await discover(client))!==JSON.stringify(roots))throw new DerivedScopeError('scope_source_changed')
   return capture(client,ceiling)
  }).catch(memoryReadFailureAt('retained_context'))
 }
 // This frame also serves general Memory tools. Only detached prompt reads qualify.
 return promptIndex ? readTurnContext(e,acquire) : acquire()
}

function parseMemoryProjection(raw: unknown[], workspaceId: string): MemoryProjection {
  const snapshots = raw.map(value => memoryQueryCapture.parse(value))
  if (!snapshots.length || snapshots[0].row !== null ||
    snapshots.some(row => row.sources.some(source => source.workspaceId !== workspaceId))) {
    throw new DerivedScopeError('scope_evidence_missing')
  }
  const rows = snapshots.filter(({ row }) => row !== null).map(({ row, source }) => {
    if (!row || source?.resourceKind !== 'memory') throw new DerivedScopeError('scope_evidence_missing')
    return row
  })
  return { rows, sources: snapshots.flatMap(row => row.sources) }
}

function projectedMemoryStatement(sql: string, payloadParameter: number): string {
  const relation=`memory_viewer_rows AS MATERIALIZED (SELECT r.*,to_tsvector('simple',coalesce(r.summary,'')||' '||coalesce(r.detail,'')) AS search_vector
   FROM jsonb_to_recordset($${payloadParameter}::jsonb) AS r(id uuid,assistant_id uuid,user_id uuid,app_id text,workspace_id uuid,scope text,tags text[],summary text,detail text,confidence double precision,sensitivity text,compartments text[],project_ids uuid[],scope_version bigint,scope_held boolean,source text,source_session_id uuid,recall_count integer,useful_recall_count integer,last_recalled_at timestamptz,created_at timestamptz,updated_at timestamptz,created_by_user_id uuid,created_by_assistant_id uuid,source_episode_id uuid,verified_by_user_id uuid,verified_at timestamptz,valid_from timestamptz,valid_to timestamptz,superseded_by uuid,retracted_at timestamptz,retracted_reason text,retracted_by uuid,original_scope text,original_sensitivity text,original_summary text,learning jsonb))`
  const payload=sql.replace(/\bFROM\s+(?:public\.)?memories\b/gi,'FROM memory_viewer_rows')
  return /^\s*WITH\s/i.test(payload)?payload.replace(/^(\s*WITH(?:\s+RECURSIVE)?)\s+/i,`$1 ${relation}, `):`WITH ${relation} ${payload}`
}

function bindMemoryProjection<T extends object>(rows: T[], projection: MemoryProjection): T[] {
  for (const row of rows) bindScopeSources(row, projection.sources)
  return bindScopeSources(rows, projection.sources)
}

async function projectMemoryCollection<T extends pg.QueryResultRow>(client: pg.PoolClient, sql: string,
  params: unknown[], projection: MemoryProjection, promptIndex = false,
): Promise<pg.QueryResult<T>> {
  const selection = client.query<T>(projectedMemoryStatement(sql,params.length+1),[...params,JSON.stringify(projection.rows)])
  const result = await (promptIndex ? selection.catch(memoryReadFailureAt('prompt_memory_projection')) : selection)
  bindMemoryProjection(result.rows,projection)
  return result
}

class PromptMemoryProjectionDenied extends Error {}

function isMemoryProjectionDenial(error: unknown): boolean {
  const failure = error as { code?: string; message?: string } | null
  return failure?.code === '42501' &&
    (failure.message === 'query_domain_unavailable' || failure.message === 'access_unavailable')
}

const nativeMemoryFieldCatalog = z.object({
  moduleKey: z.literal('native'),
  schemaVersion: z.string().min(1),
  policyVersion: z.string().min(1),
  readFields: z.array(z.string().min(1)).max(128),
  writeFields: z.array(z.string().min(1)).max(128),
}).strict()

/** Only a current, positively authenticated catalog can prove a missing field. */
async function readMemoryCatalogMask(client: pg.PoolClient, workspaceId: string): Promise<ReadonlySet<string> | null> {
  const { rows } = await client.query<{ mask: unknown }>(
    `SELECT public.read_native_application_field_catalog($1,'{"kind":"native","moduleKey":"native"}','memory') AS mask`,
    [workspaceId],
  )
  const parsed = nativeMemoryFieldCatalog.safeParse(rows[0]?.mask)
  if (!parsed.success) return null
  const allowed = new Set(parsed.data.readFields)
  return allowed.size === parsed.data.readFields.length ? allowed : null
}

/** A complete metadata cohort precedes current source admission and any payload computation. */
async function queryMemoryCollection<T extends pg.QueryResultRow>(ctx: AccessContext,sql: string,params: unknown[],
  authority?: SessionContextAuthority,fields: readonly string[] = MEMORY_QUERY_FIELDS,
  promptIndex = false,
): Promise<pg.QueryResult<T>> {
  if (!authority) return queryMemoryViewer<T>(ctx,sql,params)
  const values = structuredClone(params)
  const workspaceId = ctx.workspaceId
  return readNativeMemoryFrame(ctx,authority,promptIndex,async (client,ceiling) => {
    if (promptIndex) await client.query('SAVEPOINT prompt_memory_index')
    const result = await client.query<{value:unknown}>('SELECT value FROM read_native_memory_query_projection($1,$2,$3)',
      [workspaceId,[...fields],true]).catch(async error => {
      if (promptIndex && isMemoryProjectionDenial(error)) {
        await client.query('ROLLBACK TO SAVEPOINT prompt_memory_index')
        const allowed = await readMemoryCatalogMask(client,workspaceId)
        if (allowed && fields.some(field => !allowed.has(field))) throw new PromptMemoryProjectionDenied()
      }
      if (promptIndex) throw contextVerificationUnavailable(error,'prompt_memory_capture') ?? error
      throw error
    })
    if (promptIndex) await client.query('RELEASE SAVEPOINT prompt_memory_index')
    const raw = result.rows.map(row => row.value)
    const projection = parseMemoryProjection(raw,workspaceId)
    await authority.execution.security.authority.assertCurrent()
    await validateCallerScopeEvidence({sources:projection.sources},ceiling,client)
    const value = await projectMemoryCollection<T>(client,sql,values,projection,promptIndex)
    return { value,sources:projection.sources }
  })
}

export async function getMemoryById(ctx: AccessContext, id: string, transactionClient?:pg.PoolClient,expectedVersion?:string,authority?:SessionContextAuthority): Promise<Memory | null> {
  if(authority&&!transactionClient){
    const e=authority.execution
    if(ctx.systemRead||ctx.userId!==e.security.access.userId||ctx.workspaceId!==e.security.access.workspaceId||ctx.assistantId!==e.assistant.id)throw new DerivedScopeError('scope_evidence_missing')
    const root=(await query<{source:ScopeSource|null}>("SELECT read_scope_source($1,'memory',$2) AS source",[ctx.workspaceId,id])).rows[0]?.source
    if(!root)return null
    return readRetainedContextFrame(authority,[root],client=>getMemoryById(ctx,id,client,root.version,authority))
  }
  // valid_to IS NULL hides superseded versions (WU-2.2 / D.7). For
  // historical lookups use getMemoryHistory(id) instead.
  // WU-4.2b: universal projection (workspace + visibility-double +
  // optional clearance ceiling) keeps cross-workspace ID lookups
  // from leaking rows.
  const ap = buildMemoryAccessPredicate(ctx, { startIdx: 2 })
  if(transactionClient&&ctx.systemRead)throw new Error('scope_operation_denied')
  const sql=`SELECT ${MEMORY_SELECT} FROM public.memories WHERE id = $1 AND ${ap.sql} AND valid_to IS NULL`
  if(transactionClient){
    if(!authority||!expectedVersion)throw new DerivedScopeError('scope_evidence_missing')
    const requested=pinAccessCeiling({...authority.execution.security.access,...Object.fromEntries(Object.entries(ctx).filter(([,value])=>value!==undefined))})
    const ceiling=intersectAccessCeilings(authority.execution.security.ceiling,requested)
    await runWithAgentAccess({...authority.execution.security.access,...ceiling},()=>applyRLSGucs(transactionClient,ctx.userId))
    const raw=(await transactionClient.query<{value:unknown}>('SELECT read_native_memory_point_projection($1,$2,$3) AS value',[ctx.workspaceId,id,expectedVersion])).rows[0]?.value
    if(raw===null||raw===undefined)return null
    const captured=memoryQueryCapture.parse(raw)
    if(!captured.row||captured.source?.resourceKind!=='memory'||captured.source.resourceId!==id||captured.source.version!==expectedVersion
      ||captured.sources.some(source=>source.workspaceId!==ctx.workspaceId))throw new DerivedScopeError('scope_evidence_missing')
    await authority.execution.security.authority.assertCurrent()
    await validateCallerScopeEvidence({sources:captured.sources},ceiling,transactionClient)
    const values=[id,...ap.params,JSON.stringify(captured.row)]
    const result=await transactionClient.query<Memory>(sql.replace('FROM public.memories',`FROM jsonb_populate_record(NULL::public.memories,$${values.length}::jsonb)`),values)
    for(const row of result.rows)bindScopeSources(row,captured.sources)
    return result.rows[0]??null
  }
  const result=await queryMemoryViewer<Memory>(ctx,sql,[id,...ap.params])
  return result.rows[0] ?? null
}

const memorySearchFields = ['id','summary','tags','sensitivity','compartments','project_ids','valid_from','valid_to','retracted_at'] as const
const memorySearchPoint = z.object({
  values: z.object({id:z.string().uuid(),summary:z.string(),tags:z.array(z.string()),sensitivity:z.enum(['public','internal','confidential']),
    compartments:z.array(z.string()),project_ids:z.array(z.string().uuid()),valid_from:z.string(),valid_to:z.null(),retracted_at:z.null()}).strict(),
  sources:z.array(memoryQuerySource).min(1),policyVersion:z.string().min(1),
}).strict()

/** Admit the bounded, exact Memory hits through the existing native field owner. */
export async function readMemorySearchHits(ctx:AccessContext,authority:SessionContextAuthority,
  hits:readonly {id:string;version:string}[]) {
  const {execution}=authority, access=execution.security.access
  if(ctx.systemRead||ctx.userId!==access.userId||ctx.workspaceId!==access.workspaceId||ctx.assistantId!==execution.assistant.id)
    throw new DerivedScopeError('scope_evidence_missing')
  await execution.security.authority.assertCurrent()
  const ids=hits.map(hit=>hit.id), versions=hits.map(hit=>hit.version)
  // This owner-role projection discovers immutable obligations only. The
  // application-role read below admits the original version and its fields.
  const metadata=await query<{source:unknown}>(`SELECT jsonb_build_object(
    'workspaceId',m.workspace_id,'userId',m.user_id,'assistantId',m.assistant_id,'sensitivity',m.sensitivity,
    'compartments',m.compartments,'projectIds',m.project_ids,'resourceKind','memory','resourceId',m.id,'version',m.scope_version::text) AS source
   FROM unnest($2::uuid[],$3::text[]) WITH ORDINALITY hit(id,version,position)
   JOIN public.memories m ON m.workspace_id=$1 AND m.id=hit.id AND m.scope_version::text=hit.version
   WHERE m.valid_to IS NULL AND m.retracted_at IS NULL AND NOT m.scope_held ORDER BY hit.position`,[ctx.workspaceId,ids,versions])
  if(metadata.rows.length!==hits.length)throw new DerivedScopeError('scope_source_changed')
  const roots=metadata.rows.map(row=>memoryQuerySource.parse(row.source))
  const requested=pinAccessCeiling({...access,...Object.fromEntries(Object.entries(ctx).filter(([,value])=>value!==undefined))})
  const ceiling=intersectAccessCeilings(execution.security.ceiling,requested)
  return readRetainedQueryFrame(authority,roots,async client=>{
    await runWithAgentAccess({...access,...ceiling},()=>applyRLSGucs(client,ctx.userId,execution.assistant.id))
    const predicate=buildMemoryAccessPredicate(ctx,{startIdx:5,alias:'m'})
    const {rows}=await client.query<{point:unknown}>(`WITH live AS MATERIALIZED (
     SELECT hit.id,hit.version,hit.position FROM unnest($2::uuid[],$3::text[]) WITH ORDINALITY hit(id,version,position)
     JOIN public.memories m ON m.workspace_id=$1 AND m.id=hit.id AND m.scope_version::text=hit.version
     WHERE m.valid_to IS NULL AND m.retracted_at IS NULL AND ${predicate.sql}
    ) SELECT observe_application_field_projection($1,'{"kind":"native","moduleKey":"native"}'::jsonb,
       'memory',id,version,'read',NULL,$4) AS point FROM live ORDER BY position`,[ctx.workspaceId,ids,versions,[...memorySearchFields],...predicate.params])
    if(rows.length!==hits.length)throw new DerivedScopeError('scope_source_changed')
    const captured=rows.map(row=>memorySearchPoint.parse(row.point))
    for(const [index,point] of captured.entries()){
      if(point.values.id!==ids[index]||point.sources[0].resourceKind!=='application_field'
       ||point.sources.some(source=>source.workspaceId!==ctx.workspaceId))throw new DerivedScopeError('scope_source_changed')
    }
    return {value:captured.map(({values,sources},index)=>bindScopeSources(values,[roots[index],...sources])),
      sources:[...roots,...captured.flatMap(point=>point.sources)]}
  })
}

/**
 * System-level read — bypasses per-viewer projection. Used by the
 * consolidation worker's dedup/REM/Deep loops, which operate across
 * every user's memory for a given (assistant, user|workspace) tuple
 * and therefore can't fit the universal-projection model. See
 * `permissions.md` § Privileged-service exception.
 */
export async function getMemoryByIdSystem(id: string, review = false): Promise<Memory | null> {
  const result = await query<Memory>(
    `SELECT ${MEMORY_SELECT} FROM memories WHERE id = $1 AND valid_to IS NULL AND NOT scope_held ${review ? '' : 'AND memory_learning_allows(learning)'}
       AND public.application_memory_unproven_ancestry_allows(workspace_id,id,scope_version::text)
       ${retainedConversationOutputFilter('memory')}`,
    [id],
  )
  return result.rows[0] ?? null
}

/**
 * Full-text search memories. Returns matching memories ranked by relevance.
 * Uses prefix matching (`:*`) so partial words like "yy" match "yyy".
 * Falls back to ILIKE when FTS yields no results (covers CJK and very
 * short queries where tsvector tokenization may miss).
 */
export async function searchMemories(
  ctx: AccessContext,
  params: { searchQuery: string; limit?: number },
  authority?:SessionContextAuthority,
): Promise<Memory[]> {
  const limit = params.limit ?? 10
  const raw = params.searchQuery.trim()

  // Build a prefix tsquery: "hello world" → "hello:* & world:*"
  const prefixTerms = raw
    .split(/\s+/)
    .filter(Boolean)
    .map((t) => t.replace(/[^a-zA-Z0-9\u4e00-\u9fff\u3040-\u309f\u30a0-\u30ff\uac00-\ud7af]/g, ''))
    .filter(Boolean)
    .map((t) => `${t}:*`)
    .join(' & ')

  // Try FTS prefix match first
  if (prefixTerms) {
    const ap = buildMemoryAccessPredicate(ctx)
    const tsqIdx = ap.nextIdx
    const limIdx = ap.nextIdx + 1
    const result = await queryMemoryCollection<Memory>(ctx,
      `SELECT ${MEMORY_SELECT},
              ts_rank(search_vector, to_tsquery('simple', $${tsqIdx})) as rank
       FROM memories
       WHERE ${ap.sql}
         AND valid_to IS NULL
         AND search_vector @@ to_tsquery('simple', $${tsqIdx})
       ORDER BY rank DESC
       LIMIT $${limIdx}`,
      [...ap.params, prefixTerms, limit],
    authority,
    )
    if (result.rows.length > 0) return result.rows
  }

  // Fallback: ILIKE on summary + detail (handles CJK, short queries)
  const ap = buildMemoryAccessPredicate(ctx)
  const likeIdx = ap.nextIdx
  const tagIdx = ap.nextIdx + 1
  const limIdx = ap.nextIdx + 2
  const result = await queryMemoryCollection<Memory>(ctx,
    `SELECT ${MEMORY_SELECT}
     FROM memories
     WHERE ${ap.sql}
       AND valid_to IS NULL
       AND (summary ILIKE $${likeIdx} OR detail ILIKE $${likeIdx} OR $${tagIdx} = ANY(tags))
     ORDER BY updated_at DESC
     LIMIT $${limIdx}`,
    [...ap.params, `%${raw}%`, raw, limit],
    authority,
  )
  return result.rows
}

/**
 * Look up memories by ID prefix (for truncated index IDs like [id:5794afc9]).
 * Uses text prefix matching on the UUID column cast to text.
 */
export async function searchMemoriesByIdPrefix(
  ctx: AccessContext,
  params: { idPrefix: string; limit?: number },
  authority?:SessionContextAuthority,
): Promise<Memory[]> {
  const limit = params.limit ?? 1
  const ap = buildMemoryAccessPredicate(ctx)
  const pfxIdx = ap.nextIdx
  const limIdx = ap.nextIdx + 1
  const result = await queryMemoryCollection<Memory>(ctx,
    `SELECT ${MEMORY_SELECT} FROM memories
     WHERE ${ap.sql}
       AND valid_to IS NULL
       AND id::text LIKE $${pfxIdx} || '%'
     LIMIT $${limIdx}`,
    [...ap.params, params.idPrefix, limit],
    authority,
  )
  return result.rows
}

type IdentityMemory = Omit<Memory, 'userId' | 'assistantId'> & { userId: string | null; assistantId: string | null; scopeSource: ScopeSource }

/**
 * Get all identity memories for a user within an assistant (always loaded).
 *
 * ── Phase 4 (retire-memory-type plan) ──
 *
 * Identity is no longer a memory `type` — facts about the user live
 * on the user's self entity (`kind='person'`, `attributes.self=true`)
 * per Phase 2 data migration (mig 176). This function now synthesises
 * Memory-shaped rows from the self entity's attributes JSONB so
 * downstream prompt rendering (`buildMemoryContext` § `## Identity`)
 * stays unchanged. One synthesised Memory per attribute key.
 *
 * If the user has no self entity in this workspace, returns []. The
 * `## Identity` block then renders nothing — same observable result
 * as a pre-Phase-2 user with no identity memories.
 */
export function getIdentityMemories(ctx: AccessContext,authority?:SessionContextAuthority): Promise<IdentityMemory[]> {
  return readIdentityMemories(ctx,authority)
}

function identitySourceSelection(ctx: AccessContext, startIdx = 1) {
  const access = buildAccessPredicate(ctx, { alias: 'e', startIdx })
  // Discover only canonical identity metadata. The self/attribute predicates
  // run later over admitted CRM snapshots for the protected identity lines.
  return {sql:`SELECT read_scope_source($${access.nextIdx+1},'entity',u.entity_id)
    FROM users u JOIN entities e ON e.id=u.entity_id
    WHERE ${access.sql} AND u.id=$${access.nextIdx} AND e.workspace_id=$${access.nextIdx+1}
      AND e.valid_to IS NULL AND e.retracted_at IS NULL AND NOT e.scope_held`,
    params:[...access.params,ctx.userId,ctx.workspaceId]}
}

/** This carries the selector and metadata only. Each projection uses current retained CRM authority. */
export function preparePromptIdentityRead(ctx: AccessContext, authority: SessionContextAuthority, startIdx: number) {
  const viewer=structuredClone(ctx), {execution,accumulator}=authority
  return {...identitySourceSelection(viewer,startIdx),
    project:(source:ScopeSource|null)=>{
      if(authority.execution!==execution||authority.accumulator!==accumulator)throw new DerivedScopeError('scope_source_changed')
      return readIdentityMemories(viewer,authority,{source})
    }}
}

async function readIdentityMemories(ctx: AccessContext,authority?:SessionContextAuthority,
  discovered?:{source:ScopeSource|null},
):Promise<IdentityMemory[]> {
  // Resolve the self entity for this (user, workspace). Phase 2 data
  // migration (mig 176) materialised these for every user with
  // legacy identity rows; future users get one on first
  // `updateSelfProfile` call.
  const access = buildAccessPredicate(ctx, { alias: 'e' })
  const statement = `SELECT e.id AS "entityId",
            e.display_name AS "displayName",
            e.attributes,
            e.sensitivity,
            e.workspace_id AS "workspaceId", e.user_id AS "userId",
            e.assistant_id AS "assistantId", e.compartments,
            e.project_ids AS "projectIds", e.scope_version::text AS "scopeVersion",
            e.updated_at AS "updatedAt"
     FROM users u
     JOIN entities e ON e.id = u.entity_id
     WHERE ${access.sql}
       AND u.id = $${access.nextIdx}
       AND e.workspace_id = $${access.nextIdx + 1}
       AND e.valid_to IS NULL
       AND e.retracted_at IS NULL
       AND e.scope_held = false
       AND e.attributes->>'self' = 'true'
     LIMIT 1`
  const parameters = [...access.params, ctx.userId, ctx.workspaceId]
  type IdentityRow = {
    entityId: string
    displayName: string
    attributes: Record<string, unknown>
    sensitivity: Sensitivity
    workspaceId: string
    userId: string | null
    assistantId: string | null
    compartments: string[]
    projectIds: string[]
    scopeVersion: string
    updatedAt: Date
  }
  let selfRow:pg.QueryResult<IdentityRow>
  if(authority){
    const e=authority.execution
    const nativeAttended=e.identity.kind==='attended'&&e.identity.principal.kind==='workspace_member'
    const nativeDelegated=e.identity.kind==='delegated'&&e.identity.actorUserId===e.security.access.userId
      &&e.identity.parentCeiling.userId===e.security.access.userId
      &&e.identity.parentCeiling.workspaceId===e.security.access.workspaceId
      &&e.security.access.assistantId===e.assistant.id&&!e.surface.systemRead&&!e.security.access.systemRead
      &&!e.surface.clientSelfMemory&&!getApplicationExecutionBinding(e)
    if(ctx.systemRead||currentApplicationReadTransaction(ctx)||ctx.userId!==e.security.access.userId
      ||ctx.workspaceId!==e.security.access.workspaceId||ctx.assistantId!==e.assistant.id
      ||!nativeAttended&&!nativeDelegated&&!hasWorkspaceMcpRetainedAuthority(e)||e.ownership.kind!=='workspace'
      ||e.ownership.workspaceId!==e.security.access.workspaceId)throw new DerivedScopeError('scope_evidence_missing')
    let root=discovered?.source
    if(!discovered){
      await e.security.authority.assertCurrent()
      const selection=identitySourceSelection(ctx)
      root=(await query<{source:ScopeSource|null}>(`SELECT (${selection.sql}) AS source`,selection.params)).rows[0]?.source
    }
    if(!root)return []
    if(root.resourceKind!=='entity'||root.workspaceId!==ctx.workspaceId)throw new DerivedScopeError('scope_source_changed')
    selfRow=await readRetainedContextFrame(authority,[root],async client=>{
      const requested=pinAccessCeiling({...e.security.access,...Object.fromEntries(Object.entries(ctx).filter(([,v])=>v!==undefined))})
      const ceiling=intersectAccessCeilings(e.security.ceiling,requested)
      await runWithAgentAccess({...e.security.access,...ceiling},()=>applyRLSGucs(client,ctx.userId))
      const result=await queryLegacyCanonicalCrmSql<IdentityRow>(ctx,[{type:'person',fields:'all',ids:[root.resourceId]}],statement,parameters,client)
      if(result.rows.some(row=>row.entityId!==root.resourceId||row.scopeVersion!==root.version))throw new DerivedScopeError('scope_source_changed')
      await e.security.authority.assertCurrent()
      await validateCallerScopeEvidence({sources:[root,...boundScopeSources(result)]},ceiling,client)
      bindScopeSources(result.rows,[root,...boundScopeSources(result)])
      return result
    })
    // Each synthetic row carries the admitted evidence; the caller notes it
    // after parallel read frames finish, before context building or model input.
  }else selfRow=await queryMemoryViewer<IdentityRow>(ctx,statement,parameters)
  if (selfRow.rows.length === 0) return bindScopeSources([],boundScopeSources(selfRow.rows))
  const self = selfRow.rows[0]

  // Render each attribute as one Memory row. Skip `self` (the
  // discriminator) and any null/empty values. Humanise common keys;
  // fall back to "<Key>: <value>" for the rest.
  const scopeSource: ScopeSource = {
    resourceKind: 'entity', resourceId: self.entityId, version: self.scopeVersion,
    workspaceId: self.workspaceId, userId: self.userId, assistantId: self.assistantId,
    sensitivity: self.sensitivity, compartments: self.compartments, projectIds: self.projectIds,
  }
  const out: IdentityMemory[] = []
  const attrs = self.attributes ?? {}
  for (const [key, rawValue] of Object.entries(attrs)) {
    if (key === 'self') continue
    if (rawValue === null || rawValue === undefined || rawValue === '') continue
    const value = typeof rawValue === 'string' ? rawValue : JSON.stringify(rawValue)
    out.push({
      // Synthetic id encodes the source entity + attribute key. The
      // context-builder slices the first 8 chars for display
      // (`[id:xxxxxxxx]`); using the entity id prefix makes every
      // attribute line share that prefix — visually correct because
      // they're all from the same self entity. Callers that try to
      // round-trip this id back to getMemoryById will fail (no row
      // exists); identity facts are now read-only via this synthesis.
      id: `${self.entityId}:${key}`,
      scopeVersion: self.scopeVersion,
      scopeSource: structuredClone(scopeSource),
      scopeHeld: false,
      assistantId: self.assistantId,
      userId: self.userId,
      appId: null,
      workspaceId: self.workspaceId,
      scope: 'shared',
      tags: ['self-profile'],
      summary: humaniseSelfAttribute(key, value),
      detail: null,
      confidence: 1.0,
      sensitivity: self.sensitivity,
      compartments: [...self.compartments],
      projectIds: [...self.projectIds],
      source: 'user',
      sourceSessionId: null,
      recallCount: 0,
      lastRecalledAt: null,
      createdAt: self.updatedAt,
      updatedAt: self.updatedAt,
      createdByUserId: ctx.userId,
      createdByAssistantId: null,
      sourceEpisodeId: null,
      verifiedByUserId: ctx.userId,
      verifiedAt: self.updatedAt,
      validFrom: self.updatedAt,
      validTo: null,
      supersededBy: null,
      retractedAt: null,
      retractedReason: null,
      retractedBy: null,
      originalScope: null,
      originalSensitivity: null,
      originalSummary: null,
    })
  }
  for(const row of out)bindScopeSources(row,boundScopeSources(selfRow.rows))
  return bindScopeSources(out,boundScopeSources(selfRow.rows))
}

/** Render one self-entity attribute as a natural-language identity line. */
function humaniseSelfAttribute(key: string, value: string): string {
  switch (key) {
    case 'name':
      return `User's name is ${value}`
    case 'birthday':
      return `User's birthday: ${value}`
    case 'location':
      return `User lives in ${value}`
    case 'role':
      return `User's role: ${value}`
    case 'company':
      return `User works at ${value}`
    case 'role_or_company':
      return `User works at/as ${value}`
    case 'pronouns':
      return `User's pronouns: ${value}`
    default:
      return `${key.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())}: ${value}`
  }
}

/**
 * Resolve the UUID of the user's self entity (`kind='person'`,
 * `attributes.self=true`) in the assistant's workspace. Returns `null` if
 * no workspace is set or no self entity has been materialised yet.
 *
 * Used by the chat route to surface the entity UUID inside the `## Identity`
 * prompt block so the model can anchor research findings via
 * `saveMemory({ entityId })` or `updateSelfProfile` instead of falling back
 * to loose memories. See `docs/architecture/context-engine/memory-system.md`
 * → "Self entity exposure".
 */
export async function getSelfEntityId(ctx: AccessContext): Promise<string | null> {
  if (!ctx.workspaceId) return null
  const {sql,params}=selfEntitySelection(ctx)
  const result=await queryMemoryViewer<{id:string}>(ctx,sql,params)
  return result.rows[0]?.id ?? null
}

function selfEntitySelection(ctx:AccessContext) {
  const access=buildAccessPredicate(ctx,{alias:'e'})
  return {sql:`SELECT e.id
     FROM users u
     JOIN entities e ON e.id = u.entity_id
     WHERE ${access.sql}
       AND u.id = $${access.nextIdx}
       AND e.workspace_id = $${access.nextIdx + 1}
       AND e.valid_to IS NULL
       AND e.retracted_at IS NULL
       AND e.scope_held = false
       AND e.attributes->>'self' = 'true'
     LIMIT 1`,
    params:[...access.params,ctx.userId,ctx.workspaceId]}
}

/**
 * Get the memory index (summary-only) for building domain summaries.
 * Returns all memories for a user with id, summary, tags. Post-Phase-4
 * `type` is gone — the index is a flat list ordered by `updated_at`.
 * The context-builder filters/orders for prompt rendering (recency
 * with tag chips per the retire-memory-type plan Q1 lock).
 */
export async function getMemoryIndex(
  ctx: AccessContext,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  _validOnly: boolean = false, // WU-2.6 contract surface; WU-2.2 always-filters at SQL so this is a no-op
  authority?:SessionContextAuthority,
): Promise<Array<{
  id: string; summary: string; tags: string[]; appId: string | null; sensitivity: Sensitivity; workspaceId: string; userId: string | null; assistantId: string | null; compartments: string[]; projectIds: string[]; scopeVersion: string
}>> {
  const ap = buildMemoryAccessPredicate(ctx)
  const result = await queryMemoryCollection<{ id: string; summary: string; tags: string[]; appId: string | null; sensitivity: Sensitivity; workspaceId: string; userId: string | null; assistantId: string | null; compartments: string[]; projectIds: string[]; scopeVersion: string }>(ctx,
    `SELECT id, summary, tags, app_id as "appId", sensitivity, compartments,
            project_ids as "projectIds", workspace_id AS "workspaceId", user_id AS "userId", assistant_id AS "assistantId", scope_version::text AS "scopeVersion"
     FROM memories
     WHERE ${ap.sql}
       AND scope <> 'workspace'
       AND valid_to IS NULL AND NOT scope_held
       AND confidence > 0
     ORDER BY updated_at DESC`,
    [...ap.params],
    authority,MEMORY_INDEX_FIELDS,
  )
  return result.rows
}

/**
 * System-worker assistant-scope SQL that folds in a primary's
 * `workspace_shared` memories (`assistant_id IS NULL`).
 *
 * After migrations 240 (relax NOT NULL) + 241 (backfill) a primary
 * assistant's memories are stored `workspace_shared` (assistant_id =
 * NULL, user_id + workspace_id kept).
 * For consolidation / soul synthesis those rows are OWNED by the primary
 * that authored them, so a system read keyed on the primary MUST include
 * them, while a read keyed on any other assistant must NOT (sibling
 * assistants stay siloed to their own rows — only the primary's brain is
 * shared). The `kind='primary'` guard on the NULL branch enforces this:
 * it only fires when `$idx` is the workspace's primary.
 *
 * `a` / `w` are the (optionally alias-qualified) `assistant_id` /
 * `workspace_id` columns; qualify them consistently with the query. The
 * worker reaches a primary via `listMemoryUsers` /
 * `listWorkspaceMemoryGroups`, which fold a null author back to the
 * workspace's primary so `user_souls` / `consolidation_logs` (both
 * `assistant_id NOT NULL`) keep a concrete id.
 */
function systemAssistantScopeSql(a: string, w: string, idx: number): string {
  return `(${a} = $${idx}
           OR (${a} IS NULL
               AND (SELECT kind FROM assistants WHERE id = $${idx}) = 'primary'
               AND ${w} = (SELECT workspace_id FROM assistants WHERE id = $${idx})))`
}

// The external-principal exclusion below is shared with its runtime twin
// `isExternalPrincipal` (which decides whether a turn accrues a client
// contact) — both derive from one namespace list in `./external-principal.js`,
// imported at the top of this file. See `docs/plans/client-principal.md` §6.1.

/**
 * System-level memory index for the consolidation worker. Filters on
 * `(assistant_id, user_id)` only — no workspace partition, no
 * visibility-double, no clearance ceiling. See `permissions.md`
 * § Privileged-service exception. Folds in the primary's workspace_shared
 * rows via `systemAssistantScopeSql` (migrations 240-241).
 */
export async function getMemoryIndexSystem(
  assistantId: string,
  userId: string,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  _validOnly: boolean = false,
): Promise<Array<{
  id: string; summary: string; tags: string[]; appId: string | null; sensitivity: Sensitivity; workspaceId: string; userId: string | null; assistantId: string | null; compartments: string[]; projectIds: string[]; scopeVersion: string
}>> {
  const result = await query<{ id: string; summary: string; tags: string[]; appId: string | null; sensitivity: Sensitivity; workspaceId: string; userId: string | null; assistantId: string | null; compartments: string[]; projectIds: string[]; scopeVersion: string }>(
    `SELECT id, summary, tags, learning, app_id as "appId", sensitivity, workspace_id AS "workspaceId",
       user_id AS "userId", assistant_id AS "assistantId", compartments, project_ids AS "projectIds", scope_version::text AS "scopeVersion"
     FROM memories
     WHERE ${systemAssistantScopeSql('assistant_id', 'workspace_id', 1)} AND user_id = $2
       AND valid_to IS NULL AND NOT scope_held AND memory_learning_allows(learning)
       AND public.application_memory_unproven_ancestry_allows(workspace_id,id,scope_version::text)
       ${retainedConversationOutputFilter('memory')}
       AND NOT EXISTS(SELECT 1 FROM memory_summary_slots slot WHERE slot.memory_id=memories.id)
       AND confidence > 0
     ORDER BY updated_at DESC`,
    [assistantId, userId],
  )
  return result.rows
}

/**
 * Ranked, capped slice of the index for per-turn system prompt
 * injection. See MemoryStore.getIndexRanked in
 * packages/core/src/memory/types.ts for semantics.
 *
 * Returns the top-`limit` memories ordered by
 * `(last_recalled_at DESC NULLS LAST, recall_count DESC, updated_at DESC)`,
 * plus the total count (before LIMIT) via a window function so callers
 * can render a "N more" footer in a single round trip.
 *
 * Post-Phase-4 (retire-memory-type): no per-type filter. Identity is no
 * longer a memory; the `## Identity` block renders from self entity
 * attributes via `getIdentityMemories`. All remaining memory rows
 * surface in this index.
 */
type MemoryIndexRow = { id: string; summary: string; tags: string[]; sensitivity: Sensitivity; compartments: string[];
  projectIds: string[]; workspaceId: string; userId: string | null; assistantId: string | null; scopeVersion: string }
type RankedMemoryIndexRow = MemoryIndexRow & { createdAt: Date }
type RankedMemoryIndex = { rows: RankedMemoryIndexRow[]; totalCount: number }
type WorkspaceMemoryIndexRow = MemoryIndexRow & { appId: string | null }

function rankedMemoryIndexSql(ap: ReturnType<typeof buildMemoryAccessPredicate>): string {
  return `SELECT id, summary, tags, sensitivity, compartments,
            workspace_id AS "workspaceId", user_id AS "userId", assistant_id AS "assistantId", scope_version::text AS "scopeVersion",
            project_ids as "projectIds",
            created_at as "createdAt",
            COUNT(*) OVER () AS total
     FROM memories
     WHERE ${ap.sql}
       AND valid_to IS NULL AND NOT scope_held
       AND confidence > 0
     ORDER BY last_recalled_at DESC NULLS LAST, recall_count DESC, updated_at DESC
     LIMIT $${ap.nextIdx}`
}

function rankedMemoryIndex(rankedRows: Array<RankedMemoryIndexRow & { total: string | number }>): RankedMemoryIndex {
  const totalCount = Number(rankedRows[0]?.total ?? 0)
  const sources = boundScopeSources(rankedRows)
  const rows = rankedRows.map(({ total: _total, ...row }) => bindScopeSources(row,sources))
  return bindScopeSources({ rows: bindScopeSources(rows,sources), totalCount },sources)
}

export async function getMemoryIndexRanked(ctx: AccessContext,limit: number,authority?: SessionContextAuthority,
  promptIndex = false,
): Promise<RankedMemoryIndex> {
  const ap = buildMemoryAccessPredicate(ctx)
  const result = await queryMemoryCollection<RankedMemoryIndexRow & { total: string }>(
    ctx,rankedMemoryIndexSql(ap),[...ap.params,limit],authority,MEMORY_RANKED_FIELDS,promptIndex,
  )
  return rankedMemoryIndex(result.rows)
}

/**
 * Track a memory recall (fire-and-forget, non-blocking).
 */
export async function trackRecall(memoryId: string, queryHash?: string): Promise<void> {
  const today = new Date().toISOString().slice(0, 10)
  await query(
    `UPDATE memories SET
       recall_count = recall_count + 1,
       last_recalled_at = now(),
       recall_days = CASE
         WHEN $2 = ANY(recall_days) THEN recall_days
         ELSE array_append(recall_days, $2)
       END,
       query_hashes = CASE
         WHEN $3::TEXT IS NOT NULL AND NOT ($3::TEXT = ANY(query_hashes))
         THEN array_append(query_hashes, $3::TEXT)
         ELSE query_hashes
       END
     WHERE id = $1`,
    [memoryId, today, queryHash ?? null],
  )
}

/**
 * Track whether a recalled memory was actually useful (fire-and-forget).
 * Only increments on positive signal — unused recalls are implicit (recall_count - useful_recall_count).
 */
export async function trackRecallOutcome(memoryId: string, useful: boolean): Promise<void> {
  if (!useful) return
  await query(
    `UPDATE memories SET useful_recall_count = useful_recall_count + 1 WHERE id = $1`,
    [memoryId],
  )
}

/**
 * List memories with pagination and optional scope filter. Post-Phase-4
 * the `type` filter is gone — callers that want to narrow by category
 * pass `tag` (or filter client-side on tags) instead.
 */
export async function listMemories(
  ctx: AccessContext,
  params: { tag?: string; scope?: string; limit?: number; offset?: number } = {},
  authority?:SessionContextAuthority,
): Promise<{ memories: Memory[]; total: number }> {
  const limit = params.limit ?? 20
  const offset = params.offset ?? 0
  const ap = buildMemoryAccessPredicate(ctx)
  const conditions: string[] = [ap.sql, 'valid_to IS NULL']
  const values: unknown[] = [...ap.params]
  let idx = ap.nextIdx

  if (params.tag) { conditions.push(`$${idx} = ANY(tags)`); values.push(params.tag); idx++ }
  if (params.scope) { conditions.push(`scope = $${idx}`); values.push(params.scope); idx++ }

  const where = conditions.join(' AND ')

  const countResult = await queryMemoryCollection<{ count: string }>(ctx,
    `SELECT count(*)::text FROM memories WHERE ${where}`,
    values,authority,
  )
  const total = parseInt(countResult.rows[0].count, 10)

  values.push(limit, offset)
  const result = await queryMemoryCollection<Memory>(ctx,
    `SELECT ${MEMORY_SELECT} FROM memories
     WHERE ${where}
     ORDER BY updated_at DESC
     LIMIT $${idx} OFFSET $${idx + 1}`,
    values,authority,
  )
  bindScopeSources(result.rows,boundScopeSources(countResult.rows))
  return bindScopeSources({ memories:result.rows,total },[...boundScopeSources(countResult.rows),...boundScopeSources(result.rows)])
}

/**
 * Delete a single memory by ID. Destructive - the row's before-image is
 * captured into brain_row_versions first (with a ledger mutation event),
 * so "what did this memory say" stays answerable after consolidation
 * prunes, dedup merges, and tool deletes. Pass `version` to attribute the
 * mutation (defaults to the assistant lane). The operator erasure path
 * does NOT come through here (retraction-store applyHardPurge).
 */
export async function deleteMemory(
  id: string,
  version?: Partial<CaptureOpts>,
  transactionClient?: pg.PoolClient,
  access?: AccessContext,
): Promise<boolean> {
  if((access||currentAgentAccess())&&!transactionClient){
    const client=await getPool().connect();
    try{
      await client.query('BEGIN');
      const removed=await deleteMemory(id,version,client,access);
      await client.query('COMMIT');return removed;
    }catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}
  }
  if(access && !access.clientSelfMemory) await applyRLSGucs(transactionClient!,access.userId);
  if(access||currentAgentAccess()){
    const ap=access?buildMemoryAccessPredicate(access,{startIdx:2,operation:'mutation'}):null;
    const row=(await transactionClient!.query<Memory>(`SELECT ${MEMORY_SELECT} FROM memories WHERE id=$1${ap?` AND ${ap.sql}`:''}${access && !access.clientSelfMemory?' AND member_operation_scope_allows(workspace_id,sensitivity,compartments,true)':''} FOR UPDATE`,[id,...(ap?.params??[])])).rows[0];
    if(!row)return false;
    assertExecutionResourceScope({...row,workspaceId:row.workspaceId!},'read',access);
    assertExecutionResourceScope({...row,workspaceId:row.workspaceId!},'mutation',access);
  }
  const execute=transactionClient?transactionClient.query.bind(transactionClient):query;
  await captureMemoryVersions([id], {
    actor: version?.actor ?? 'assistant_turn',
    reason: version?.reason ?? 'delete',
    workspaceId: version?.workspaceId ?? null,
    mutationEventId: version?.mutationEventId ?? null,
  }, transactionClient)
  if (version?.actor === 'consolidation_run') {
    // Background pruning retains cited source versions. Human deletion still
    // takes the hard-delete path below, whose trigger holds dependent outputs.
    const archived = await execute(
      `WITH RECURSIVE ancestry(id) AS (
         SELECT id FROM memories WHERE id=$1
         UNION SELECT m.id FROM memories m JOIN ancestry a ON m.superseded_by=a.id
       ) UPDATE memories SET valid_to=COALESCE(valid_to,now()),updated_at=now()
         WHERE id=$1 AND EXISTS(SELECT 1 FROM scope_derivation_sources WHERE source_kind='memory' AND source_id IN (SELECT id FROM ancestry))
         RETURNING id`,[id],
    )
    if (archived.rows.length) return true
  }
  const result = await execute(
    `DELETE FROM memories WHERE id = $1`,
    [id],
  )
  return (result.rowCount ?? 0) > 0
}

/**
 * Walk the supersession chain for a memory and return every version in
 * chronological order (oldest first). The input id may name any version
 * in the chain — the recursive CTE walks both directions via
 * `superseded_by` so the caller doesn't need to know the head/tail.
 *
 * Provides per-primitive support for D.7's cross-primitive
 * `getRowHistory(primitive, row_id)` tool that WU-5.5 will wire up at the
 * retrieval surface. `include_retracted=true` is the D.7 default;
 * retracted versions appear in the chain. Hard-deleted versions do not
 * appear (they're gone from the table); the memory_purges audit table is
 * WU-6.8's concern.
 *
 * `currentId` is the id of the active version (`valid_to IS NULL`), or
 * `null` if every version in the chain has been tombstoned without a
 * successor — a defensive edge case that should not arise from normal
 * supersession but can if a tombstone was applied directly via SQL.
 */
export async function getMemoryHistory(id: string, access?:AccessContext, authority?:SessionContextAuthority): Promise<{
  chain: Memory[]
  currentId: string | null
}> {
  if (authority) {
    const {execution}=authority
    if (!access || access.systemRead || access.userId!==execution.security.access.userId
      || access.workspaceId!==execution.security.access.workspaceId || access.assistantId!==execution.assistant.id) throw new DerivedScopeError('scope_evidence_missing')
    const highWater=structuredClone(authority.accumulator.evidence)
    await execution.security.authority.assertCurrent()
    const metadata=(await query<{id:string;source:ScopeSource;reasons:ScopeSource[][]}>(`WITH RECURSIVE forward(id,next_id,depth) AS (
      SELECT id,superseded_by,1 FROM memories WHERE id=$1 AND workspace_id=$2
      UNION ALL SELECT m.id,m.superseded_by,f.depth+1 FROM memories m JOIN forward f ON m.id=f.next_id WHERE m.workspace_id=$2 AND f.depth<100),
      backward(id,depth) AS (
      SELECT id,1 FROM memories WHERE id=$1 AND workspace_id=$2
      UNION ALL SELECT m.id,b.depth+1 FROM memories m JOIN backward b ON m.superseded_by=b.id WHERE m.workspace_id=$2 AND b.depth<100),
      chain AS (SELECT id FROM forward UNION SELECT id FROM backward)
      SELECT id,read_scope_source($2,'memory',id) AS source,
        ARRAY(SELECT a.native_memory_transition->'reasonEvidence'->'sources'
          FROM correction_audit a WHERE a.workspace_id=$2 AND a.row_id=chain.id
            AND a.primitive='memory' AND a.action='retract') AS reasons
      FROM chain`,[id,access.workspaceId])).rows
    if (metadata.length>=100) throw new DerivedScopeError('scope_evidence_missing')
    const initial=metadata.map(row=>({...row.source,resourceKind:'memory' as const,resourceId:row.id}))
    // Immutable reason evidence is discovery metadata, never an admission proof.
    // Include its external ancestors so the normal retained frame can pin them.
    const reasons=metadata.flatMap(row=>row.reasons.filter(Boolean).flat())
    const discovery=[...initial,...reasons,...(highWater.sources??[])]
    const fields=await readApplicationFieldAncestors(access.workspaceId,discovery)
    const roots=[...discovery.filter(source=>source.resourceKind==='external_source'),
      ...await readExternalSourceAncestors(access.workspaceId,[...discovery,...fields])]
    return readRetainedQueryFrame(authority,roots,async client=>{
      await validateCallerScopeEvidence(highWater,execution.security.ceiling,client)
      const chain: Memory[] = [], sources: ScopeSource[] = []
      // An entire 99-version chain can exceed the interactive SQL deadline
      // while the history proof revisits each root's shared ancestry.
      const batchSize = 8
      for (let offset = 0; offset < initial.length; offset += batchSize) {
        const batch = initial.slice(offset, offset + batchSize)
        const { rows: projections } = await client.query<Memory & { ordinal: number; capture: unknown }>(
          `WITH projected AS MATERIALIZED (
             SELECT requested.ordinal::integer AS ordinal,
                    public.read_native_memory_history_projection($1, requested.id, requested.version) AS capture
             FROM unnest($2::uuid[], $3::text[]) WITH ORDINALITY AS requested(id, version, ordinal)
           )
           SELECT ${MEMORY_SELECT}, projected.ordinal, projected.capture
           FROM projected
           LEFT JOIN LATERAL jsonb_populate_record(NULL::public.memories,
             CASE WHEN jsonb_typeof(projected.capture->'row')='object' THEN projected.capture->'row' END
           ) AS memory ON true
           ORDER BY projected.ordinal`,
          [access.workspaceId, batch.map(root => root.resourceId), batch.map(root => root.version)],
        )
        if (projections.length !== batch.length) throw new DerivedScopeError('scope_evidence_missing')
        for (const [index, { ordinal, capture, ...row }] of projections.entries()) {
          if (!capture) throw new DerivedScopeError('scope_source_changed')
          const root = batch[index]
          const captured = memoryQueryCapture.parse(capture)
          if (ordinal !== index + 1 || !captured.row || captured.source?.resourceKind !== 'memory'
            || captured.source.workspaceId !== access.workspaceId || captured.source.resourceId !== root.resourceId
            || captured.source.version !== root.version || row.workspaceId !== access.workspaceId
            || row.id !== root.resourceId || row.scopeVersion !== root.version
            || captured.sources.some(source => source.workspaceId !== access.workspaceId)) {
            throw new DerivedScopeError('scope_evidence_missing')
          }
          bindScopeSources(row, captured.sources)
          chain.push(row)
          sources.push(...captured.sources)
        }
      }
      await validateCallerScopeEvidence({...highWater,sources:[...(highWater.sources??[]),...sources]},execution.security.ceiling,client)
      chain.sort((a,b)=>a.validFrom.getTime()-b.validFrom.getTime() || a.createdAt.getTime()-b.createdAt.getTime())
      bindScopeSources(chain,sources)
      return {value:bindScopeSources({chain,currentId:chain.find(row=>row.validTo===null)?.id??null},sources),sources}
    })
  }
  // Postgres requires UNION ALL inside recursive CTEs; the outer UNION
  // (non-recursive) dedups the seed row that appears in both walks.
  const result = await query<Memory>(
    `WITH RECURSIVE
       forward AS (
         SELECT * FROM memories WHERE id = $1
         UNION ALL
         SELECT m.* FROM memories m JOIN forward f ON m.id = f.superseded_by
       ),
       backward AS (
         SELECT * FROM memories WHERE id = $1
         UNION ALL
         SELECT m.* FROM memories m JOIN backward b ON m.superseded_by = b.id
       ),
       chain AS (
         SELECT * FROM forward UNION SELECT * FROM backward
       )
     SELECT ${MEMORY_SELECT} FROM chain
     ORDER BY valid_from ASC, created_at ASC`,
    [id],
  )
  const chain = result.rows
  const current = chain.find((row) => row.validTo === null) ?? null
  return { chain, currentId: current?.id ?? null }
}

/**
 * List open commitment-memories — rows tagged `commitment:open` whose
 * supersession chain has not yet closed (`valid_to IS NULL`). Drives the
 * commitment-lifecycle worker (see
 * `packages/core/src/memory/commitment-lifecycle-worker.ts`), which hands
 * each row to a domain resolver and supersedes when the resolution
 * condition clears.
 *
 * Filters are intentionally narrow — the worker drains in batches and
 * runtime callers (e.g. a per-workspace tick) supply scope. `assistantId`
 * + `workspaceId` are independent: pass either, both, or neither.
 *
 * See docs/architecture/brain/corrections.md → "Commitment-memory
 * lifecycle" and decisions-log.md → "SV — Commitment-memory convention".
 */
export async function listOpenCommitments(params: {
  workspaceId?: string | null
  assistantId?: string | null
  limit?: number
}): Promise<Memory[]> {
  const limit = params.limit ?? 200
  const conditions: string[] = [
    `valid_to IS NULL`,
    `tags @> ARRAY[$1]::text[]`,
  ]
  const values: unknown[] = [COMMITMENT_OPEN_TAG]
  let idx = 2
  if (params.assistantId) {
    conditions.push(`assistant_id = $${idx}`)
    values.push(params.assistantId)
    idx++
  }
  if (params.workspaceId !== undefined && params.workspaceId !== null) {
    conditions.push(`workspace_id = $${idx}`)
    values.push(params.workspaceId)
    idx++
  }
  values.push(limit)
  const result = await query<Memory>(
    `SELECT ${MEMORY_SELECT} FROM memories
     WHERE ${conditions.join(' AND ')}
     ORDER BY created_at ASC
     LIMIT $${idx}`,
    values,
  )
  return result.rows
}

/**
 * Paginated list of unverified memories within a workspace, oldest
 * first. Backs the staged-memory review queue surfaced in the
 * dashboard. "Unverified" means the row was saved by a model and no
 * user has yet acknowledged it (confirm / adjust / delete) —
 * `verified_by_user_id IS NULL`. The companion partial index
 * `idx_memories_unverified_workspace` (mig 165) makes this scan
 * narrow even on a large workspace.
 *
 * Cursor is a base64-opaque "created_at, id" pair — see callers for
 * encoding. Pass `cursor=undefined` for the first page. A NULL cursor
 * (or a malformed one) restarts from the head.
 *
 * Viewer-scoped before pagination, including held rows and department grants.
 */
export async function listUnverifiedByWorkspace(
  ctx: AccessContext,
  limit: number,
  cursor?: { createdAt: Date; id: string },
  authority?:SessionContextAuthority,
): Promise<Memory[]> {
  const values: unknown[] = [ctx.workspaceId]
  let cursorClause = ''
  if (cursor) {
    values.push(cursor.createdAt, cursor.id)
    // Strict cursor pagination — order is (created_at DESC, id DESC) so
    // ties on created_at don't yield duplicate rows across pages.
    cursorClause = `AND (created_at, id) < ($2, $3)`
  }
  values.push(limit)
  const limitIndex=values.length
  const ap=buildMemoryAccessPredicate(ctx,{startIdx:limitIndex+1})
  values.push(...ap.params)
  const result = await queryMemoryCollection<Memory>(ctx,
    `SELECT ${MEMORY_SELECT} FROM memories
     WHERE workspace_id = $1
       AND verified_by_user_id IS NULL
       AND valid_to IS NULL
       AND retracted_at IS NULL
       AND ${ap.sql}
       ${cursorClause}
     ORDER BY created_at DESC, id DESC
     LIMIT $${limitIndex}`,
    values,authority,
  )
  return result.rows
}

/**
 * Count of unverified memories within a workspace — backs the
 * memory-review pending pill in the top-bar chrome and the "X pending"
 * badge on the review page itself. Same partial-index scan as
 * `listUnverifiedByWorkspace`, just `count(*)` instead of `SELECT *`.
 *
 * The count uses the same viewer projection as the review list.
 */
export async function countUnverifiedByWorkspace(
  ctx: AccessContext,
): Promise<number> {
  const ap=buildMemoryAccessPredicate(ctx,{startIdx:2})
  const result = await queryMemoryViewer<{ count: string }>(ctx,
    `SELECT count(*)::text AS count FROM memories
     WHERE workspace_id = $1
       AND verified_by_user_id IS NULL
       AND valid_to IS NULL
       AND retracted_at IS NULL
       AND ${ap.sql}`,
    [ctx.workspaceId,...ap.params],
  )
  return Number(result.rows[0]?.count ?? '0')
}

/**
 * In-place stamp of `verified_by_user_id` + `verified_at` on the active
 * version of a memory row — no supersession, no audit envelope, just
 * the verification touch. The `confirm` path uses this directly; the
 * `adjust` path uses it after the field-by-field supersession write so
 * the new version also carries the verification stamp.
 *
 * `updateMemory` carries the existing `verified_by_user_id` /
 * `verified_at` forward when superseding (`memories.ts` line 303), so
 * calling this *before* an adjust would not survive the supersession.
 * Callers therefore stamp the post-supersession row.
 *
 * Returns the freshly-stamped row, or `null` if the id has no active
 * version (already tombstoned). System-level — caller enforces auth.
 */
export async function markVerifiedDirect(
  memoryId: string,
  verifiedByUserId: string,
  transactionClient?: pg.PoolClient,
): Promise<Memory | null> {
  const sql = `UPDATE memories
        SET verified_by_user_id = $2,
            verified_at = now(),
            learning = CASE WHEN learning IS NULL THEN NULL ELSE learning || '{"state":"established","origin":"explicit","confirmed":true,"candidateUntil":null,"evidenceGroups":[]}'::jsonb END,
            updated_at = now()
      WHERE id = $1
        AND valid_to IS NULL
      RETURNING ${MEMORY_SELECT}`
  const values = [memoryId, verifiedByUserId]
  const result = transactionClient
    ? await transactionClient.query<Memory>(sql, values)
    : await query<Memory>(sql, values)
  return result.rows[0] ?? null
}

/**
 * Operational-state prune candidates.
 *
 * Post-Phase-4 (retire-memory-type Q4 lock): the pre-filter is the
 * `operational-state` tag instead of `type='context'`. Any callsite
 * (cron executor, telegram session, etc.) that emits short-lived
 * operational state SHOULD tag it `operational-state` so this prune
 * sweeps it. Without the tag, the row stays — accepted lossiness
 * because the regex confirmation step downstream guards against
 * false positives anyway (see `CRON_OPERATIONAL_PATTERNS` in
 * `packages/core/src/consolidation/phases.ts`).
 *
 * Used by `runCronOperationalPrune` in
 * `packages/core/src/consolidation/phases.ts`.
 *
 * minAgeDays accepts fractional values (0.25 = 6 hours).
 */
export async function listCronContextCandidatesForPrune(
  assistantId: string,
  userId: string,
  minAgeDays: number,
): Promise<Array<{ id: string; summary: string; detail: string | null }>> {
  const result = await query<{ id: string; summary: string; detail: string | null }>(
    `SELECT m.id, m.summary, m.detail
       FROM memories m
      WHERE ${systemAssistantScopeSql('m.assistant_id', 'm.workspace_id', 1)}
        AND m.user_id = $2
        AND m.valid_to IS NULL
        AND 'operational-state' = ANY(m.tags)
        AND m.source = 'model' AND coalesce(m.learning->>'state','legacy') <> 'established'
        AND m.created_at < now() - make_interval(secs => $3::double precision * 86400)`,
    [assistantId, userId, minAgeDays],
  )
  return result.rows
}

/**
 * Count total memories for a user within an assistant. Used for plan-based caps.
 * See docs/architecture/platform/cost-and-pricing.md.
 */
export async function countMemories(ctx: AccessContext): Promise<number> {
  const ap = buildMemoryAccessPredicate(ctx)
  const result = await queryMemoryViewer<{ count: string }>(ctx,
    `SELECT count(*)::text FROM memories
     WHERE ${ap.sql} AND valid_to IS NULL`,
    [...ap.params],
  )
  return parseInt(result.rows[0].count, 10)
}

/**
 * Get memory stats for an assistant/user: total count + total recall count.
 *
 * Post-Phase-4: no more `byType` breakdown — the type axis is gone.
 * Callers that historically rendered per-type counts now show just
 * the total; tag-based breakdowns are a follow-up if needed.
 */
export async function getMemoryStats(ctx: AccessContext): Promise<{
  total: number
  totalRecalls: number
}> {
  const ap = buildMemoryAccessPredicate(ctx)
  const result = await queryMemoryViewer<{ count: string; recalls: string }>(ctx,
    `SELECT count(*)::text, coalesce(sum(recall_count), 0)::text as recalls
     FROM memories
     WHERE ${ap.sql} AND valid_to IS NULL`,
    [...ap.params],
  )
  const row = result.rows[0]
  return {
    total: parseInt(row?.count ?? '0', 10),
    totalRecalls: parseInt(row?.recalls ?? '0', 10),
  }
}

// ── Deep consolidation helpers ─────────────────────────────────

export type MemoryWithMetricsRow = {
  learning?: MemoryLearning | null
  workspaceId: string
  compartments: string[]
  projectIds: string[]
  scopeVersion: string
  id: string
  assistantId: string
  userId: string
  appId: string | null
  scope: string
  summary: string
  detail: string | null
  tags: string[]
  confidence: number
  sensitivity: Sensitivity
  recallCount: number
  usefulRecallCount: number
  uniqueQueries: number
  recallDays: number
  ageDays: number
  createdAt: Date
}

/** Keyset window for the metrics listings (see MemoryMetricsPage in core). */
export type MemoryMetricsPageParams = {
  limit: number
  after?: { createdAt: Date; id: string }
}

/**
 * Append the keyset-cursor predicate + stable ordering + LIMIT for a
 * metrics listing. Mutates `params` (pushes the cursor/limit values) and
 * returns the SQL tail. No `page` keeps the legacy full-scan shape but
 * still gains the deterministic ordering.
 */
function metricsPageSql(params: unknown[], page?: MemoryMetricsPageParams): string {
  let sql = ''
  if (page?.after) {
    params.push(page.after.createdAt, page.after.id)
    sql += ` AND (created_at, id) > ($${params.length - 1}::timestamptz, $${params.length}::uuid)`
  }
  sql += ' ORDER BY created_at, id'
  if (page) {
    params.push(page.limit)
    sql += ` LIMIT $${params.length}`
  }
  return sql
}

/**
 * Read memories for (assistant, user) with the scoring signals the
 * Deep consolidation phase needs. `ageDays`, `uniqueQueries`, `recallDays`
 * are computed server-side so the caller stays clock-free. `page` bounds
 * the result to one keyset batch so consolidation never materializes an
 * entire large brain in a single query result.
 */
export async function listMemoriesWithMetrics(
  assistantId: string,
  userId: string,
  page?: MemoryMetricsPageParams,
): Promise<MemoryWithMetricsRow[]> {
  const params: unknown[] = [assistantId, userId]
  const pageSql = metricsPageSql(params, page)
  const result = await query<MemoryWithMetricsRow>(
    `SELECT id,
            assistant_id as "assistantId",
            user_id as "userId",
            app_id as "appId",
            scope, summary, detail, tags, confidence, sensitivity, learning,
            workspace_id AS "workspaceId", compartments, project_ids AS "projectIds", scope_version::text AS "scopeVersion",
            recall_count as "recallCount",
            useful_recall_count as "usefulRecallCount",
            coalesce(array_length(query_hashes, 1), 0) as "uniqueQueries",
            coalesce(array_length(recall_days, 1), 0) as "recallDays",
            GREATEST(EXTRACT(EPOCH FROM (now() - created_at)) / 86400, 0)::int as "ageDays",
            created_at as "createdAt"
     FROM memories
     WHERE ${systemAssistantScopeSql('assistant_id', 'workspace_id', 1)} AND user_id = $2 AND valid_to IS NULL AND NOT scope_held AND memory_learning_allows(learning)
       AND NOT EXISTS(SELECT 1 FROM memory_summary_slots slot WHERE slot.memory_id=memories.id)${pageSql}`,
    params,
  )
  return result.rows
}

/** Persist utility without changing belief confidence. */
export async function writeConsolidationScore(id: string, score: number, _boostConfidence: boolean): Promise<void> {
  await query('UPDATE memories SET consolidation_score=$2, updated_at=now() WHERE id=$1',[id,score])
}

/**
 * Fetch SOUL synthesis inputs.
 *
 * ── Phase 4 (retire-memory-type) ──
 *
 * Identity is no longer a memory type — it lives on the user's self
 * entity (`kind='person'`, `attributes.self=true`). This function now
 * returns `(selfEntityAttributes, preferences)`:
 *   - `selfEntityAttributes`: the JSONB blob from the user's self
 *     entity in this workspace (or null if no self entity exists yet)
 *   - `preferences`: all surviving memories that aren't already
 *     captured on the self entity. We use the full memory set here
 *     (excluding self-profile-tagged rows that pre-Phase-2 might
 *     still exist) since the preference/context distinction is gone.
 *
 * The Deep consolidation SOUL prompt template consumes both inputs.
 *
 * When `appId` is null, returns shared-scope memories. When `appId`
 * is a string, returns memories attached to that specific app.
 */
export async function listForSoulSynthesis(
  assistantId: string,
  userId: string,
  appId: string | null,
): Promise<{
  selfEntityAttributes: Record<string, unknown> | null
  selfEntitySources: ScopeSource[]
  preferences: Memory[]
}> {
  // Look up the user's self entity. SOUL synthesis runs against the
  // assistant's workspace; the self entity lives in that same
  // workspace per `getOrCreateSelfEntity`'s materialisation policy.
  const selfRow = await query<ScopeSource & { attributes: Record<string, unknown> }>(
    `SELECT e.attributes,e.workspace_id AS "workspaceId",e.user_id AS "userId",e.assistant_id AS "assistantId",
       e.sensitivity,e.compartments,e.project_ids AS "projectIds",e.scope_version::text AS version,
       'entity'::text AS "resourceKind",e.id AS "resourceId"
     FROM users u
     JOIN entities e ON e.id = u.entity_id
     JOIN assistants a ON a.id = $1
     WHERE u.id = $2
       AND e.workspace_id = a.workspace_id
       AND e.valid_to IS NULL AND e.retracted_at IS NULL AND NOT e.scope_held
       AND e.attributes->>'self' = 'true'
     LIMIT 1`,
    [assistantId, userId],
  )
  const selfAttrs = selfRow.rows[0]?.attributes ?? null

  // System-worker read (Deep consolidation). `(assistant_id, user_id)`
  // filter — see `permissions.md` § Privileged-service exception.
  const scopeClause = appId === null
    ? `scope = 'shared'`
    : `app_id = $3`
  const params: unknown[] = appId === null
    ? [assistantId, userId]
    : [assistantId, userId, appId]

  const result = await query<Memory>(
    `SELECT ${MEMORY_SELECT} FROM memories
     WHERE ${systemAssistantScopeSql('assistant_id', 'workspace_id', 1)} AND user_id = $2
       AND valid_to IS NULL
       AND ${scopeClause}
       AND NOT scope_held AND memory_learning_allows(learning)
       AND NOT (tags && ARRAY['self-profile','consolidation:soul','consolidation:domain']::text[])
     ORDER BY confidence DESC, updated_at DESC`,
    params,
  )

  const selfEntitySources:ScopeSource[]=selfRow.rows.map(({attributes:_,...source})=>source)
  return { selfEntityAttributes: selfAttrs, selfEntitySources, preferences: result.rows }
}

/**
 * Upsert a SOUL row. Empty content is rejected — callers suppress that
 * case before calling so we don't accidentally nuke an existing SOUL with
 * a "no signal" result from the synthesiser.
 */
export async function upsertSoul(
  assistantId: string,
  userId: string,
  appId: string | null,
  content: string,
): Promise<void> {
  if (!content.trim()) return
  if (appId === null) {
    await query(
      `INSERT INTO user_souls (assistant_id, user_id, app_id, content)
       VALUES ($1, $2, NULL, $3)
       ON CONFLICT (assistant_id, user_id, app_id)
       DO UPDATE SET content = EXCLUDED.content, updated_at = now()`,
      [assistantId, userId, content],
    )
    return
  }
  await query(
    `INSERT INTO user_souls (assistant_id, user_id, app_id, content)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (assistant_id, user_id, app_id)
     DO UPDATE SET content = EXCLUDED.content, updated_at = now()`,
    [assistantId, userId, appId, content],
  )
}

/**
 * Append a row to `consolidation_logs`. Called by every phase that
 * performed work so the audit trail stays complete.
 */
export async function logConsolidation(params: {
  assistantId: string
  userId: string
  phase: 'light' | 'rem' | 'deep' | 'reflection'
  summary: string
  memoriesAffected: string[]
}): Promise<void> {
  await query(
    `INSERT INTO consolidation_logs (assistant_id, user_id, phase, summary, memories_affected)
     VALUES ($1, $2, $3, $4, $5)`,
    [params.assistantId, params.userId, params.phase, params.summary, params.memoriesAffected],
  )
}

/**
 * Enumerate the distinct (assistant_id, user_id) tuples with any memories.
 * Used by the consolidation worker to pick which users need a tick.
 *
 * External principals are excluded, so a company's clients get **no**
 * background personal consolidation (Light / REM / Deep / soul). This is a
 * cost gate, not an isolation one: every external client of an assistant
 * would otherwise draw recurring LLM spend on the owner's budget, forever,
 * scaling with the consumer's user base. Their live `saveMemory` /
 * `getMemory` and per-turn memory context are untouched. Default-off is a
 * product decision (`docs/plans/client-principal.md` D7); flipping it means
 * editing only this exclusion.
 */
export async function listMemoryUsers(excludedBackgroundWorkspaceIdsSql?: string): Promise<Array<{ assistantId: string; userId: string }>> {
  // A primary's memories are stored `workspace_shared` (assistant_id
  // NULL; migrations 240-241). Fold a null author back to the workspace's
  // primary so the worker processes them under that primary's real id
  // (its system reads re-include the null rows via systemAssistantScopeSql,
  // and user_souls / consolidation_logs keep a concrete assistant_id).
  // Rows whose workspace has no primary (orphaned shared memories) are
  // dropped — there is no owner to consolidate them under.
  const result = await query<{ assistantId: string; userId: string }>(
    `SELECT DISTINCT "assistantId", "userId" FROM (
       SELECT COALESCE(
                m.assistant_id,
                (SELECT a.id FROM assistants a
                  WHERE a.workspace_id = m.workspace_id AND a.kind = 'primary'
                  LIMIT 1)
              ) AS "assistantId",
              m.user_id AS "userId"
         FROM memories m
        WHERE m.valid_to IS NULL AND m.user_id IS NOT NULL
          ${excludeExternalPrincipalsSql('m.user_id')}
          ${backgroundWorkspaceFilter('m.workspace_id', excludedBackgroundWorkspaceIdsSql)}
     ) t
     WHERE "assistantId" IS NOT NULL`,
    [],
  )
  return result.rows
}

/**
 * Most recent `consolidation_logs.created_at` for (assistant, user, phase).
 * Null means "phase has never run for this user". Used for cadence gating.
 */
export async function getLastPhaseAt(
  assistantId: string,
  userId: string,
  phase: 'light' | 'rem' | 'deep' | 'reflection',
): Promise<Date | null> {
  const result = await query<{ createdAt: Date }>(
    `SELECT max(created_at) as "createdAt" FROM consolidation_logs
     WHERE assistant_id = $1 AND user_id = $2 AND phase = $3`,
    [assistantId, userId, phase],
  )
  return result.rows[0]?.createdAt ?? null
}

/**
 * Has this (assistant, user) been active lately? Active = any enabled
 * scheduled job, OR a user-role message in a human-facing channel
 * (cron / assistant-call / notification excluded) within the last 7 days.
 *
 * The consolidation worker calls this to skip REM + Deep for ghost users.
 * Light stays ungated (it's free).
 *
 * We query `session_messages.role='user'` rather than `sessions.last_active_at`
 * on purpose: the cron executor's delivery upsert bumps `last_active_at` on
 * the user-facing session every time a scheduled job fires, which would mask
 * genuine ghosts if we keyed off that column.
 */
export async function hasRecentActivity(
  assistantId: string,
  userId: string,
): Promise<boolean> {
  const result = await query<{ active: boolean }>(
    `SELECT (
       EXISTS (
         SELECT 1 FROM scheduled_jobs
         WHERE assistant_id = $1 AND user_id = $2 AND enabled = true
       )
       OR EXISTS (
         SELECT 1
         FROM session_messages sm
         JOIN sessions s ON s.id = sm.session_id
         WHERE s.assistant_id = $1 AND s.user_id = $2
           AND ${sessionKindSql.conversationLane('s')}
           AND sm.role = 'user'
           AND sm.created_at >= now() - interval '7 days'
       )
     ) AS active`,
    [assistantId, userId],
  )
  return result.rows[0]?.active ?? false
}

/** Shared legacy expression. The three parameters are assistant, user and optional app. */
export const legacySoulContentSql = `NULLIF(concat_ws(E'\\n\\n',
  NULLIF((SELECT content FROM user_souls WHERE assistant_id=$1 AND user_id=$2 AND app_id IS NULL LIMIT 1),''),
  NULLIF((SELECT content FROM user_souls WHERE assistant_id=$1 AND user_id=$2 AND app_id=$3 LIMIT 1),'')
),'')`

/** Get SOUL content for a user within an assistant. */
export async function getSoul(assistantId: string, userId: string, appId?: string): Promise<string | null> {
  const { rows } = await query<{ content: string | null }>(
    `SELECT ${legacySoulContentSql} AS content`, [assistantId,userId,appId || null],
  )
  return rows[0]?.content ?? null
}

// ── Worker lock (row-based, connection-frugal) ───────────────────

import { randomUUID } from 'node:crypto'

/**
 * Default TTL for a freshly-acquired lock. Heartbeats extend it on a
 * 1/3-TTL cadence; the consolidation tick is the longest current caller
 * (~tens of seconds), so 90s gives ~3 heartbeats per typical run and
 * survives a missed beat without releasing.
 */
const DEFAULT_LOCK_TTL_MS = 90_000

/**
 * Run `fn` under a row-based worker lock.
 *
 * Acquisition, heartbeat, and release each check out a pool connection
 * for ~10ms (one statement) and return it immediately. The connection
 * is **not** held for the duration of `fn()` — that was the old
 * `pg_advisory_lock` pattern, which tied lock-hold to connection-hold
 * and pinned a whole pool slot for every running worker tick. With
 * `db-f1-micro` capped at 25 connections, two concurrent worker ticks
 * + studio-page fan-out exhausted the pool (2026-05-25 incident).
 *
 * Mechanism:
 *   1. UPSERT a row in `worker_locks` keyed by `lockId`. The ON CONFLICT
 *      predicate `WHERE expires_at < now()` lets us reclaim a lock left
 *      behind by a crashed worker. If the predicate matches and the row
 *      ends up holding our `holder_id`, `acquired` is true.
 *   2. Spawn a heartbeat that re-`UPDATE`s `expires_at` every TTL/3 while
 *      our `holder_id` still owns the row. If we lose ownership
 *      (someone else's takeover after expiry) the UPDATE no-ops and the
 *      heartbeat stays quiet — `fn()` continues but its writes will not
 *      be coordinated with the new holder. This is acceptable for the
 *      worker scenarios here (each is idempotent on its work units).
 *   3. Run `fn()`.
 *   4. DELETE the row, gated on `holder_id` so we never wipe a row we
 *      no longer own.
 *
 * Returns true if acquired and `fn()` ran (regardless of `fn()`'s
 * success — the worker reports its own errors), false if another holder
 * still owns the unexpired lock.
 *
 * Spec: `docs/architecture/context-engine/memory-consolidation.md`
 * → "Lock pattern" + `docs/architecture/platform/database-schema.md`
 * → `worker_locks` table.
 */
export async function withWorkerLock(
  lockId: number,
  fn: () => Promise<void>,
  options?: { holderLabel?: string; ttlMs?: number },
): Promise<boolean> {
  const ttlMs = options?.ttlMs ?? DEFAULT_LOCK_TTL_MS
  const holderId = randomUUID()
  const holderLabel = options?.holderLabel ?? 'unspecified'

  // (1) Acquire. UPSERT — INSERT if no row, take over on conflict only
  // when the existing row has expired. RETURNING `holder_id = $2` lets
  // us distinguish "we acquired/took over" from "row exists, was not
  // expired, you didn't get it".
  const ack = await query<{ acquired: boolean }>(
    `INSERT INTO worker_locks (lock_id, holder_id, expires_at, acquired_at, holder_label)
     VALUES ($1, $2::uuid, now() + ($3 || ' milliseconds')::interval, now(), $4)
     ON CONFLICT (lock_id) DO UPDATE
       SET holder_id    = EXCLUDED.holder_id,
           expires_at   = EXCLUDED.expires_at,
           acquired_at  = EXCLUDED.acquired_at,
           holder_label = EXCLUDED.holder_label
       WHERE worker_locks.expires_at < now()
     RETURNING (holder_id = $2::uuid) AS acquired`,
    [lockId, holderId, String(ttlMs), holderLabel],
  )
  if (!ack.rows[0]?.acquired) return false

  // (2) Heartbeat. Extends our TTL while fn() runs. Gated on holder_id
  // so a stale heartbeat (after a peer took over) is a no-op, not a
  // hijack. Errors are swallowed: the lock will simply expire and the
  // next worker will reclaim it. Failing the worker on a heartbeat
  // glitch is the wrong trade — fn() should finish if it can.
  const heartbeatInterval = Math.max(1_000, Math.floor(ttlMs / 3))
  const heartbeat = setInterval(() => {
    void query(
      `UPDATE worker_locks
          SET expires_at = now() + ($2 || ' milliseconds')::interval
        WHERE lock_id = $1 AND holder_id = $3::uuid`,
      [lockId, String(ttlMs), holderId],
    ).catch(() => {
      /* heartbeat failures: silent. Lock will expire; peer will recover. */
    })
  }, heartbeatInterval)
  // Don't keep the event loop alive just to heartbeat; if the process
  // is otherwise idle the worker is between ticks anyway.
  heartbeat.unref?.()

  try {
    await fn()
  } finally {
    clearInterval(heartbeat)
    // (3) Release. Gated on holder_id so we never delete a row that
    // another worker has taken over (would be a correctness bug if it
    // wiped a live holder). Errors are swallowed: at worst the row
    // hangs around until its TTL expires, then the next acquire
    // reclaims it via the ON CONFLICT branch.
    await query(
      `DELETE FROM worker_locks WHERE lock_id = $1 AND holder_id = $2::uuid`,
      [lockId, holderId],
    ).catch(() => {})
  }
  return true
}


// ── Workspace memory queries ─────────────────────────────────────

const workspaceIdentityMemorySql = "(scope = 'workspace' AND tags @> ARRAY['self-profile']::text[])"

export async function getWorkspaceIdentityMemories(ctx: AccessContext): Promise<Memory[]> {
  // Workspace identity = team-wide identity facts. Post-Phase-4
  // (retire-memory-type): there's no `type='identity'` anymore;
  // identity-flavoured team rows are conventionally tagged
  // `self-profile` for the (rare) team-self case. Most teams have
  // no rows here. Per-individual identity lives on the user's self
  // entity (see `getIdentityMemories`).
  const ap = buildMemoryAccessPredicate(ctx)
  const result = await queryMemoryViewer<Memory>(ctx,
    `SELECT ${MEMORY_SELECT} FROM memories
     WHERE ${ap.sql}
       AND ${workspaceIdentityMemorySql}
       AND valid_to IS NULL
     ORDER BY confidence DESC, updated_at DESC`,
    [...ap.params],
  )
  return result.rows
}

type SelectedPromptMemory = Memory & { inIdentity: boolean | null; inTagged: boolean | null }

function workspacePromptMemorySelection(ctx: AccessContext,tag: string,startIdx=1) {
  const ap = buildMemoryAccessPredicate(ctx,{startIdx})
  const voice = tag === 'voice'
  const taggedSql = voice ? "tags @> ARRAY['voice']::text[]" : `tags @> ARRAY[$${ap.nextIdx}]::text[]`
  const sql = `SELECT ${MEMORY_SELECT}, ${workspaceIdentityMemorySql} AS "inIdentity", (${taggedSql}) AS "inTagged"
     FROM memories
     WHERE ${ap.sql}
       AND (${workspaceIdentityMemorySql} OR ${taggedSql})
       AND valid_to IS NULL
     ORDER BY confidence DESC, updated_at DESC`
  const params = voice ? ap.params : [...ap.params, tag]
  return {sql,params}
}

function splitWorkspacePromptMemories(rows: SelectedPromptMemory[]) {
  const identity: Memory[] = [], tagged: Memory[] = []
  for (const { inIdentity, inTagged, ...memory } of rows) {
    if (inIdentity) identity.push(memory)
    if (inTagged) tagged.push(memory)
  }
  return { identity, tagged }
}

export async function getWorkspacePromptMemories(ctx: AccessContext, tag: string) {
  const {sql,params}=workspacePromptMemorySelection(ctx,tag)
  return splitWorkspacePromptMemories((await queryMemoryViewer<SelectedPromptMemory>(ctx,sql,params)).rows)
}

/** The selectors share the app transaction only at the identical user-only policy context. */
async function readWorkspacePromptSection(client:pg.PoolClient,ctx:AccessContext,tag:string,
  self:ReturnType<typeof selfEntitySelection>|undefined,
) {
  const team=workspacePromptMemorySelection(ctx,tag,(self?.params.length??0)+1)
  const sql=team.sql.replace('FROM memories','FROM public.memories')
  if(!self)return {team:splitWorkspacePromptMemories((await client.query<SelectedPromptMemory>(sql,team.params)).rows)}
  const {rows}=await client.query<SelectedPromptMemory & {promptSelfEntityId:string|null}>(
    `SELECT team.*,(${self.sql}) AS "promptSelfEntityId"
     FROM (VALUES(1)) AS frame LEFT JOIN (${sql}) team ON true
     ORDER BY team.confidence DESC,team."updatedAt" DESC`,[...self.params,...team.params])
  if(!rows.length)throw new DerivedScopeError('scope_evidence_missing')
  const selected=rows.filter(row=>row.id!==null).map(({promptSelfEntityId:_,...memory})=>memory)
  return {team:splitWorkspacePromptMemories(selected),selfEntityId:rows[0].promptSelfEntityId}
}

function promptSelfSettingsMatch(team:ReturnType<typeof rlsGucSettings>,self:ReturnType<typeof rlsGucSettings>):boolean {
  // App SELECT policies treat an unset assistant like its empty reset value.
  // Deactivation never matches a populated Department selector.
  const normalize=(settings:ReturnType<typeof rlsGucSettings>)=>settings.filter(([name,value])=>name!=='app.v2_assistant_id'||value!=='')
  return JSON.stringify(normalize(team))===JSON.stringify(normalize(self))
}

function workspaceMemoryIndexSql(ap: ReturnType<typeof buildMemoryAccessPredicate>): string {
  return `SELECT id, summary, tags, app_id as "appId", sensitivity, compartments,
            project_ids as "projectIds", workspace_id AS "workspaceId", user_id AS "userId", assistant_id AS "assistantId", scope_version::text AS "scopeVersion"
     FROM memories
     WHERE ${ap.sql}
       AND scope = 'workspace'
       AND valid_to IS NULL AND NOT scope_held
       AND confidence > 0
     ORDER BY updated_at DESC`
}

export async function getWorkspaceMemoryIndex(ctx: AccessContext,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  _validOnly: boolean = false, // Historical flag. Live rows are always selected.
  authority?: SessionContextAuthority,
  promptIndex = false,
): Promise<WorkspaceMemoryIndexRow[]> {
  const ap = buildMemoryAccessPredicate(ctx)
  const result = await queryMemoryCollection<WorkspaceMemoryIndexRow>(
    ctx,workspaceMemoryIndexSql(ap),ap.params,authority,MEMORY_INDEX_FIELDS,promptIndex,
  )
  return result.rows
}

/** Run the unchanged ordered selectors over their own independently admitted fields. */
async function projectPromptIndexes(client: pg.PoolClient,ap: ReturnType<typeof buildMemoryAccessPredicate>,limit: number,
  ranked: MemoryProjection,workspace: MemoryProjection,
): Promise<{ranked:RankedMemoryIndex;workspace:WorkspaceMemoryIndexRow[]}> {
  const rankedSql=projectedMemoryStatement(rankedMemoryIndexSql(ap),ap.params.length+2)
  const workspaceSql=projectedMemoryStatement(workspaceMemoryIndexSql(ap),ap.params.length+3)
  const result=await client.query<{
    ranked:Array<Omit<RankedMemoryIndexRow,'createdAt'>&{createdAt:string;total:number}>;
    workspace:WorkspaceMemoryIndexRow[];
  }>(`SELECT ARRAY(SELECT row_to_json(selected) FROM (${rankedSql}) selected) AS ranked,
    ARRAY(SELECT row_to_json(selected) FROM (${workspaceSql}) selected) AS workspace`,
  [...ap.params,limit,JSON.stringify(ranked.rows),JSON.stringify(workspace.rows)]).catch(memoryReadFailureAt('prompt_memory_projection'))
  const row=result.rows[0]
  if(!row)throw new DerivedScopeError('scope_evidence_missing')
  const rankedRows=bindMemoryProjection(row.ranked.map(memory=>({...memory,createdAt:new Date(memory.createdAt)})),ranked)
  return {ranked:rankedMemoryIndex(rankedRows),workspace:bindMemoryProjection(row.workspace,workspace)}
}

/** Compatible prompt reads share metadata while each observes its exact fields. */
export async function getPairedPromptMemoryIndexes(ctx: AccessContext,limit: number,authority: SessionContextAuthority): Promise<{
  ranked: PromptMemoryIndexOutcome<RankedMemoryIndex>;
  workspace: PromptMemoryIndexOutcome<WorkspaceMemoryIndexRow[]>;
}> {
  const { execution } = authority
  const room = ctx.sharedAudience === true
  if (room !== (execution.security.access.sharedAudience === true) || execution.identity.kind !== 'attended' ||
    execution.identity.principal.kind !== 'workspace_member') throw new DerivedScopeError('scope_evidence_missing')
  const ap = buildMemoryAccessPredicate(ctx)
  const workspaceId = ctx.workspaceId
  const denied = { status: 'denied' as const }
  const section = <T>(outcome: PromiseSettledResult<T>): PromptMemoryIndexOutcome<T> =>
    outcome.status === 'rejected' && outcome.reason instanceof PromptMemoryProjectionDenied ? denied : outcome
  const scalar = async () => {
    const [ranked,workspace] = await Promise.allSettled([
      getMemoryIndexRanked(ctx,limit,authority,true),getWorkspaceMemoryIndex(ctx,undefined,authority,true),
    ])
    await execution.security.authority.assertCurrent().catch(memoryReadFailureAt('retained_context'))
    return { ranked:section(ranked),workspace:section(workspace) }
  }
  if (room && !conversationReadersActive()) return scalar()
  try {
    const paired = await readNativeMemoryFrame(ctx,authority,true,async (client,ceiling) => {
      const { rows } = await client.query<{ cohort: 'ranked' | 'workspace'; value: unknown }>(
        `SELECT 'ranked' AS cohort,value,ordinality FROM read_native_memory_query_projection($1,$2,true) WITH ORDINALITY
         UNION ALL
         SELECT 'workspace' AS cohort,value,ordinality FROM read_native_memory_query_projection($1,$3,true) WITH ORDINALITY
         ORDER BY cohort,ordinality`, [workspaceId,[...MEMORY_RANKED_FIELDS],[...MEMORY_INDEX_FIELDS]],
      ).catch(memoryReadFailureAt('prompt_memory_capture'))
      const rankedProjection = parseMemoryProjection(rows.filter(row => row.cohort === 'ranked').map(row => row.value),workspaceId)
      const workspaceProjection = parseMemoryProjection(rows.filter(row => row.cohort === 'workspace').map(row => row.value),workspaceId)
      let rankedAllowed = true, workspaceAllowed = true
      await execution.security.authority.assertCurrent()
      if (room) {
        const {cohorts} = await readConversationPreparation(client,workspaceId,{cohorts:[rankedProjection.sources,workspaceProjection.sources]})
        if (cohorts.includes(null)) return {value:null,sources:[]}
        rankedAllowed = roomPromptIndexAllowed(rankedProjection,ceiling,cohorts[0])
        workspaceAllowed = roomPromptIndexAllowed(workspaceProjection,ceiling,cohorts[1])
      } else await validateCallerScopeEvidence({sources:[...rankedProjection.sources,...workspaceProjection.sources]},ceiling,client)
      if(rankedAllowed&&workspaceAllowed){
        const values=await projectPromptIndexes(client,ap,limit,rankedProjection,workspaceProjection)
        return {value:{ranked:{status:'fulfilled' as const,value:values.ranked},workspace:{status:'fulfilled' as const,value:values.workspace}},
          sources:[...rankedProjection.sources,...workspaceProjection.sources]}
      }
      const ranked = rankedAllowed ? {status:'fulfilled' as const,value:rankedMemoryIndex((await projectMemoryCollection<RankedMemoryIndexRow&{total:string}>(
        client,rankedMemoryIndexSql(ap),[...ap.params,limit],rankedProjection,true)).rows)} : denied
      const workspace = workspaceAllowed ? {status:'fulfilled' as const,value:(await projectMemoryCollection<WorkspaceMemoryIndexRow>(
        client,workspaceMemoryIndexSql(ap),ap.params,workspaceProjection,true)).rows} : denied
      const sources = [...(rankedAllowed?rankedProjection.sources:[]),...(workspaceAllowed?workspaceProjection.sources:[])]
      return {value:{ranked,workspace},sources}
    })
    if (paired) return paired
  } catch (error) {
    if (!isMemoryProjectionDenial(error)) throw error
  }
  // An independent family or narrower field request keeps its original
  // scalar owner and establishes its current result afresh.
  return scalar()
}

function roomPromptIndexAllowed(projection: MemoryProjection,ceiling: ReturnType<typeof intersectAccessCeilings>,
  proof: PreparationCohortEvidence): boolean {
  if (proof?.kind === 'refused') return false
  try { assertPromptIndexProjection(projection,ceiling,proof) }
  catch (error) {
    const failure = scopeEvidenceFailureOf(error)
    if (failure && ['user_visibility','assistant_visibility','clearance','teams','projects'].includes(failure)) return false
    throw error
  }
  return true
}

function assertPromptIndexProjection(projection: MemoryProjection,ceiling: ReturnType<typeof intersectAccessCeilings>,
  proof: PreparationCohortEvidence): void {
  if (proof?.kind!=='complete' || projection.sources.some(root=>!proof.current.some(source=>
    source.resourceKind===root.resourceKind && source.resourceId===root.resourceId && source.version===root.version)))
    throw new DerivedScopeError('scope_source_changed')
  assertPreparedConversationCohortEvidence({sources:projection.sources},ceiling,proof)
}

const promptMemoryIndexSection = z.discriminatedUnion('state',[
  z.object({state:z.literal('denied')}).strict(),
  z.object({state:z.literal('admitted'),projection:z.array(z.unknown()).min(1).max(101),proof:z.unknown()}).strict(),
])
const promptMemorySections = z.discriminatedUnion('kind',[
  z.object({kind:z.literal('unsupported'),reason:z.enum(['conversation_shape','metadata_cohort_bound','external_ancestry','independent_ancestry']),
    authority:z.unknown(),destination:z.unknown()}).strict(),
  z.object({kind:z.literal('sections'),indexes:z.object({ranked:promptMemoryIndexSection,workspace:promptMemoryIndexSection}).strict(),
    authority:z.unknown(),destination:z.unknown()}).strict(),
])
// The migration builder checks the matching installed caller body on disk.
const promptMemoryBodySha = 'ecf6950e5d6cd57f244815fde0a6c29a5d9a9ef5aa5f7c00268cb145a7d54022'
const promptMemoryV2BodySha = 'd831769974085ae8b11d6ebca9ad1b35844e7eedb1e10790f6304d55cf6e6ed1'
const capturePromptMemorySql = (version: 1 | 2) => {
  const name = version === 2 ? 'capture_native_prompt_memory_sections_v2' : 'capture_native_prompt_memory_sections'
  const bodySha = version === 2 ? promptMemoryV2BodySha : promptMemoryBodySha
  return `
  SELECT CASE WHEN EXISTS(
    SELECT 1 FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_class c ON c.oid='public.sessions'::regclass
    JOIN pg_catalog.pg_roles r ON r.rolname='app_user'
    WHERE p.oid=to_regprocedure('public.${name}(uuid,uuid,uuid,uuid,uuid,integer,uuid,boolean,boolean,uuid)')
      AND p.proowner=c.relowner AND p.pronamespace='public'::regnamespace
      AND p.proacl=ARRAY[makeaclitem(c.relowner,c.relowner,'EXECUTE',false),makeaclitem(r.oid,c.relowner,'EXECUTE',false)]
      AND p.prolang=(SELECT oid FROM pg_catalog.pg_language WHERE lanname='plpgsql')
      AND p.prorettype='jsonb'::regtype AND p.prokind='f' AND p.provolatile='v'
      AND p.prosecdef AND NOT p.proretset AND NOT p.proisstrict AND NOT p.proleakproof AND p.proparallel='u'
      AND p.proconfig=ARRAY['search_path=pg_catalog, public, pg_temp'] AND p.pronargdefaults=0
      AND encode(sha256(convert_to(p.prosrc,'UTF8')),'hex')='${bodySha}'
  ) THEN public.${name}($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) END AS value
`
}
const capturePromptMemorySectionsSql = capturePromptMemorySql(1)
const capturePromptMemorySectionsV2Sql = capturePromptMemorySql(2)

/** Authority, complete Memory cohorts and the original prompt selectors share one connection. */
export async function getNativePromptMemoryContext(ctx:AccessContext,limit:number,authority:SessionContextAuthority):Promise<{
  indexes:Awaited<ReturnType<typeof getPairedPromptMemoryIndexes>>
  team:Awaited<ReturnType<typeof getWorkspacePromptMemories>>
  selfEntityId?:string|null
}|null> {
  const execution=authority.execution, access=execution.security.access
  // The packed reader requires the entire conversation envelope. An owner-only
  // responder with a narrower transcript uses the ordinary scoped Memory reads.
  if (!promptMemorySectionsActive() || !ctx.userId || !ctx.workspaceId || ctx.systemRead || currentApplicationReadTransaction(ctx)
    || ctx.sharedAudience || access.sharedAudience || usesPrivateResponderTranscript(execution) || execution.identity.kind!=='attended'
    || execution.identity.principal.kind!=='workspace_member' || execution.identity.principal.authenticationKind!=='native_session'
    || execution.lifecycle.channelType!=='web' || execution.surface.systemRead || execution.surface.clientSelfMemory
    || execution.ownership.kind!=='workspace' || getApplicationExecutionBinding(execution)
    || ctx.userId!==access.userId || ctx.workspaceId!==access.workspaceId || ctx.assistantId!==execution.assistant.id) return null
  const viewer=structuredClone(ctx), userId=ctx.userId, workspaceId=ctx.workspaceId
  execution.lifecycle.abortSignal.throwIfAborted()
  const requested=pinAccessCeiling({...access,...Object.fromEntries(Object.entries(viewer).filter(([,value])=>value!==undefined))})
  const ceiling=intersectAccessCeilings(execution.security.ceiling,requested)
  const ap=buildMemoryAccessPredicate(viewer)
  const selfSettings=runWithAgentAccess(memoryViewerAccess(viewer),()=>rlsGucSettings(userId))
  const self=selfEntitySelection(viewer)
  // Two sessions can create the same immutable Memory domain. If the other
  // insert first becomes visible mid-snapshot, PostgreSQL aborts our read.
  // Share the turn's allowance with history. Only a failed acquisition, never
  // a failed COMMIT acknowledgement, can start another snapshot.
  return readTurnContext(execution, async () => {
    execution.lifecycle.abortSignal.throwIfAborted()
    const client=await getAppPool().connect().catch(memoryReadFailureAt('pool_checkout'))
    try {
      let verificationPhase: DeliveryVerificationPhase = 'prompt_memory_capture'
      const result=await runWithAgentAccess({...access,...ceiling},async()=>{
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ')
        await applyRLSGucs(client,userId,execution.assistant.id)
        const acquired=await captureSessionAuthority(execution.security.authority,async input=>{
          if(!input.turn || !input.credential || input.workspaceId!==workspaceId || input.userId!==userId
            || input.assistantId!==execution.assistant.id || input.sessionId!==execution.lifecycle.sessionId) return null
          const sql = promptMemorySectionsV2Active() ? capturePromptMemorySectionsV2Sql : capturePromptMemorySectionsSql
          const result = await client.query<{value: unknown}>(sql,
            [...sessionAuthorityFactsParameters(input),input.turn.token])
          const raw = result.rows[0]?.value
          const value=promptMemorySections.parse(raw)
          return {authority:value.authority,value}
        })
        if (!acquired || acquired.value.kind==='unsupported') return null
        verificationPhase = 'prompt_memory_projection'
        const sections=acquired.value.indexes
        const allowed = sections.ranked.state === 'denied' || sections.workspace.state === 'denied'
          ? await readMemoryCatalogMask(client,workspaceId) : null
        const validate=(section:z.infer<typeof promptMemoryIndexSection>, fields:readonly string[]):MemoryProjection|null=>{
          if (section.state === 'denied') {
            if (allowed && fields.some(field => !allowed.has(field))) return null
            throw new DerivedScopeError('scope_evidence_missing')
          }
          const projection=parseMemoryProjection(section.projection,workspaceId)
          const proof=decodeConversationPreparationCohort(workspaceId,projection.sources,section.proof)
          assertPromptIndexProjection(projection,ceiling,proof)
          return projection
        }
        const ranked=validate(sections.ranked,MEMORY_RANKED_FIELDS), workspace=validate(sections.workspace,MEMORY_INDEX_FIELDS)
        const denied={status:'denied' as const}
        const grouped=ranked&&workspace?await projectPromptIndexes(client,ap,limit,ranked,workspace):null
        const indexes:Awaited<ReturnType<typeof getPairedPromptMemoryIndexes>> = grouped ? {
          ranked:{status:'fulfilled',value:grouped.ranked},
          workspace:{status:'fulfilled',value:grouped.workspace},
        } : {
          ranked:ranked ? {status:'fulfilled',value:rankedMemoryIndex((await projectMemoryCollection<RankedMemoryIndexRow&{total:string}>(
            client,rankedMemoryIndexSql(ap),[...ap.params,limit],ranked)).rows)} : denied,
          workspace:workspace ? {status:'fulfilled',value:(await projectMemoryCollection<WorkspaceMemoryIndexRow>(
            client,workspaceMemoryIndexSql(ap),ap.params,workspace)).rows} : denied,
        }
        const teamSettings=rlsGucSettings(userId)
        const teamAssistant=teamSettings.find(([name])=>name==='app.v2_assistant_id')?.[1]??''
        if(teamAssistant!==execution.assistant.id)
          await client.query("SELECT set_config('app.v2_assistant_id',$1,true)",[teamAssistant])
        const team=await readWorkspacePromptSection(client,viewer,'voice',
          promptSelfSettingsMatch(teamSettings,selfSettings) ? self : undefined)
        return {indexes,...team}
      }).catch(error => {
        if (error?.code === '40001') throw new ContextVerificationUnavailableError('serialization_conflict', error, verificationPhase)
        throw contextVerificationUnavailable(error, verificationPhase) ?? error
      })
      execution.lifecycle.abortSignal.throwIfAborted()
      await commitTransaction(client)
      return result
    } finally { await rollbackAndRelease(client) }
  })
}

/**
 * System-level workspace memory index for the team consolidation
 * worker. Filters on `(assistant_id, workspace_id)` only — see
 * `permissions.md` § Privileged-service exception.
 *
 * External principals are excluded: the team pass compares every pair in
 * this index and merges one row's `detail` into another's, so leaving two
 * different clients' rows in the same index is a cross-client content
 * merge. See `excludeExternalPrincipalsSql`.
 */
export async function getWorkspaceMemoryIndexSystem(
  assistantId: string,
  workspaceId: string,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  _validOnly: boolean = false,
): Promise<Array<{
  id: string; summary: string; tags: string[]; appId: string | null; sensitivity: Sensitivity; workspaceId: string; userId: string | null; assistantId: string | null; compartments: string[]; projectIds: string[]; scopeVersion: string
}>> {
  const result = await query<{ id: string; summary: string; tags: string[]; appId: string | null; sensitivity: Sensitivity; workspaceId: string; userId: string | null; assistantId: string | null; compartments: string[]; projectIds: string[]; scopeVersion: string }>(
    `SELECT id, summary, tags, learning, app_id as "appId", sensitivity, workspace_id AS "workspaceId",
       user_id AS "userId", assistant_id AS "assistantId", compartments, project_ids AS "projectIds", scope_version::text AS "scopeVersion"
     FROM memories
     WHERE ${systemAssistantScopeSql('assistant_id', 'workspace_id', 1)} AND workspace_id = $2
       AND valid_to IS NULL AND NOT scope_held AND memory_learning_allows(learning)
       AND public.application_memory_unproven_ancestry_allows(workspace_id,id,scope_version::text)
       ${retainedConversationOutputFilter('memory')}
       AND NOT EXISTS(SELECT 1 FROM memory_summary_slots slot WHERE slot.memory_id=memories.id)
       AND confidence > 0
       ${excludeExternalPrincipalsSql('memories.user_id')}
     ORDER BY updated_at DESC`,
    [assistantId, workspaceId],
  )
  return result.rows
}

/**
 * Fetch all workspace memories carrying a specific tag (e.g. 'voice').
 * Returns full records so the L1 loader can render summary + detail;
 * for indexed (summary-only) consumption use `getWorkspaceMemoryIndex`.
 * See `docs/architecture/feed/voice-learning.md` for the consumer.
 *
 * Post-Phase-4 (retire-memory-type Q3 lock): function name preserved
 * for test-stub stability; argument renamed `tag` to reflect that
 * the DB column `category` is gone and we now narrow by tag.
 */
export async function getWorkspaceMemoriesByCategory(
  ctx: AccessContext,
  tag: string,
): Promise<Memory[]> {
  const ap = buildMemoryAccessPredicate(ctx)
  const tagIdx = ap.nextIdx
  const result = await queryMemoryViewer<Memory>(ctx,
    `SELECT ${MEMORY_SELECT} FROM memories
     WHERE ${ap.sql}
       AND $${tagIdx} = ANY(tags)
       AND valid_to IS NULL
     ORDER BY confidence DESC, updated_at DESC`,
    [...ap.params, tag],
  )
  return result.rows
}

export async function searchWorkspaceMemories(
  ctx: AccessContext,
  params: { searchQuery: string; limit?: number },
  authority?:SessionContextAuthority,
): Promise<Memory[]> {
  const limit = params.limit ?? 5
  const raw = params.searchQuery.trim()
  if (!raw) return []

  const prefixTerms = raw
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.replace(/[^a-zA-Z0-9\u4e00-\u9fff]/g, ''))
    .filter((w) => w.length > 0)
    .map((w) => `${w}:*`)
    .join(' & ')

  if (prefixTerms) {
    const ap = buildMemoryAccessPredicate(ctx)
    const tsqIdx = ap.nextIdx
    const limIdx = ap.nextIdx + 1
    const result = await queryMemoryCollection<Memory>(ctx,
      `SELECT ${MEMORY_SELECT},
              ts_rank(search_vector, to_tsquery('simple', $${tsqIdx})) as rank
       FROM memories
       WHERE ${ap.sql}
         AND valid_to IS NULL
         AND search_vector @@ to_tsquery('simple', $${tsqIdx})
       ORDER BY rank DESC
       LIMIT $${limIdx}`,
      [...ap.params, prefixTerms, limit],
    authority,
    )
    if (result.rows.length > 0) return result.rows
  }

  const ap = buildMemoryAccessPredicate(ctx)
  const likeIdx = ap.nextIdx
  const tagIdx = ap.nextIdx + 1
  const limIdx = ap.nextIdx + 2
  const result = await queryMemoryCollection<Memory>(ctx,
    `SELECT ${MEMORY_SELECT}
     FROM memories
     WHERE ${ap.sql}
       AND valid_to IS NULL
       AND (summary ILIKE $${likeIdx} OR detail ILIKE $${likeIdx} OR $${tagIdx} = ANY(tags))
     ORDER BY updated_at DESC
     LIMIT $${limIdx}`,
    [...ap.params, `%${raw}%`, raw, limit],
    authority,
  )
  return result.rows
}

/**
 * System-level brain search — full-text search over a workspace's memories,
 * partitioned by `workspace_id` and capped at a sensitivity ceiling.
 *
 * Unlike `searchWorkspaceMemories`, this applies NO visibility-double
 * (user_id / assistant_id) projection: it is a privileged-service path (see
 * permissions.md § Privileged-service exception) for the workspace-scoped
 * brain MCP server, which authenticates a whole workspace rather than a
 * (user, assistant) pair. The `workspace_id` partition is the hard-isolation
 * boundary; `clearance` is the sensitivity gate.
 *
 * Backs `searchBrain` in the programmatic-access MCP surface — see
 * docs/architecture/features/programmatic-access.md.
 */
export async function searchMemoriesByWorkspaceSystem(params: {
  workspaceId: string
  searchQuery: string
  clearance: Sensitivity
  limit?: number
}): Promise<Memory[]> {
  const limit = params.limit ?? 10
  const raw = params.searchQuery.trim()
  if (!raw) return []

  const prefixTerms = raw
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.replace(/[^a-zA-Z0-9一-鿿]/g, ''))
    .filter((w) => w.length > 0)
    .map((w) => `${w}:*`)
    .join(' & ')

  if (prefixTerms) {
    const result = await query<Memory>(
      `SELECT ${MEMORY_SELECT},
              ts_rank(search_vector, to_tsquery('simple', $2)) as rank
       FROM memories
       WHERE workspace_id = $1
         AND valid_to IS NULL
         AND sensitivity_rank(sensitivity) <= sensitivity_rank($3)
         AND search_vector @@ to_tsquery('simple', $2)
         ${retainedConversationOutputFilter('memory')}
       ORDER BY rank DESC
       LIMIT $4`,
      [params.workspaceId, prefixTerms, params.clearance, limit],
    )
    if (result.rows.length > 0) return result.rows
  }

  // Fallback: ILIKE on summary/detail + tag match. Covers CJK / short
  // queries the `simple` tsquery config tokenizes poorly.
  const result = await query<Memory>(
    `SELECT ${MEMORY_SELECT}
     FROM memories
     WHERE workspace_id = $1
       AND valid_to IS NULL
       AND sensitivity_rank(sensitivity) <= sensitivity_rank($3)
       AND (summary ILIKE $2 OR detail ILIKE $2 OR $4 = ANY(tags))
       ${retainedConversationOutputFilter('memory')}
     ORDER BY updated_at DESC
     LIMIT $5`,
    [params.workspaceId, `%${raw}%`, params.clearance, raw, limit],
  )
  return result.rows
}

export async function searchWorkspaceMemoriesByIdPrefix(
  ctx: AccessContext,
  params: { idPrefix: string; limit?: number },
  authority?:SessionContextAuthority,
): Promise<Memory[]> {
  const limit = params.limit ?? 1
  const ap = buildMemoryAccessPredicate(ctx)
  const pfxIdx = ap.nextIdx
  const limIdx = ap.nextIdx + 1
  const result = await queryMemoryCollection<Memory>(ctx,
    `SELECT ${MEMORY_SELECT} FROM memories
     WHERE ${ap.sql}
       AND valid_to IS NULL
       AND id::text LIKE $${pfxIdx} || '%'
     LIMIT $${limIdx}`,
    [...ap.params, params.idPrefix, limit],
    authority,
  )
  return result.rows
}

/**
 * List workspace-scoped memories (paginated, filterable by type).
 */
export async function listWorkspaceMemories(
  ctx: AccessContext,
  params: { tag?: string; limit?: number; offset?: number } = {},
  authority?:SessionContextAuthority,
): Promise<{ memories: Memory[]; total: number }> {
  const limit = params.limit ?? 20
  const offset = params.offset ?? 0
  const ap = buildMemoryAccessPredicate(ctx)
  const conditions: string[] = [ap.sql, 'valid_to IS NULL']
  const values: unknown[] = [...ap.params]
  let idx = ap.nextIdx

  // Post-Phase-4 (retire-memory-type): narrow by tag, not by type.
  if (params.tag) { conditions.push(`$${idx} = ANY(tags)`); values.push(params.tag); idx++ }

  const where = conditions.join(' AND ')

  const countResult = await queryMemoryCollection<{ count: string }>(ctx,
    `SELECT count(*)::text FROM memories WHERE ${where}`,
    values,authority,
  )
  const total = parseInt(countResult.rows[0].count, 10)

  values.push(limit, offset)
  const result = await queryMemoryCollection<Memory>(ctx,
    `SELECT ${MEMORY_SELECT} FROM memories
     WHERE ${where}
     ORDER BY updated_at DESC
     LIMIT $${idx} OFFSET $${idx + 1}`,
    values,authority,
  )
  bindScopeSources(result.rows,boundScopeSources(countResult.rows))
  return bindScopeSources({ memories:result.rows,total },[...boundScopeSources(countResult.rows),...boundScopeSources(result.rows)])
}

const MEMORY_EXPORT_PAGE_SIZE = 64

/**
 * Enumerate workspace-wide memory in immutable UUID order. The owner pool
 * discovers only physical source metadata. All exported fields are captured
 * through the same admitted point projection and predicates as getMemoryById.
 */
export async function listWorkspaceMemoryExportPage(
  authority: SessionContextAuthority,
  after: string | null,
): Promise<{ memories: Memory[]; sources: ScopeSource[]; next: string | null }> {
  const { execution } = authority
  const ctx = { ...execution.security.access, memoryReview: true }
  if (ctx.systemRead || ctx.sharedAudience || ctx.assistantKind !== 'primary'
    || execution.identity.kind !== 'attended' || execution.identity.principal.kind !== 'workspace_member'
    || execution.identity.principal.authenticationKind !== 'native_session'
    || execution.ownership.kind !== 'workspace' || execution.ownership.workspaceId !== ctx.workspaceId) {
    throw new DerivedScopeError('scope_evidence_missing')
  }
  await execution.security.authority.assertCurrent()
  const metadataAccess = buildAccessPredicate(ctx, { startIdx: 3 })
  const { rows } = await query<ScopeSource>(
    `SELECT workspace_id AS "workspaceId", id AS "resourceId", 'memory' AS "resourceKind",
            scope_version::text AS version, user_id AS "userId", assistant_id AS "assistantId",
            sensitivity, compartments, project_ids AS "projectIds"
       FROM public.memories
      WHERE workspace_id = $1 AND ($2::uuid IS NULL OR id > $2::uuid)
        AND valid_to IS NULL AND retracted_at IS NULL AND NOT scope_held AND ${metadataAccess.sql}
      ORDER BY id LIMIT ${MEMORY_EXPORT_PAGE_SIZE}`,
    [ctx.workspaceId, after, ...metadataAccess.params],
  )
  if (rows.length === 0) return { memories: [], sources: [], next: null }

  const page = await readRetainedQueryFrame(authority, rows, async client => {
    const pointAccess = buildMemoryAccessPredicate(ctx, { startIdx: 4, alias: 'm' })
    const { rows: projected } = await client.query<{ value: unknown }>(
      `SELECT projected.value FROM unnest($2::uuid[], $3::text[]) ids(id, version)
         CROSS JOIN LATERAL (SELECT read_native_memory_point_projection($1, ids.id, ids.version) AS value) projected
         CROSS JOIN LATERAL jsonb_populate_record(NULL::public.memories, projected.value->'row') AS m
        WHERE m.id = ids.id AND m.workspace_id = $1 AND m.valid_to IS NULL
          AND m.retracted_at IS NULL AND ${pointAccess.sql}
        ORDER BY ids.id`,
      [ctx.workspaceId, rows.map(row => row.resourceId), rows.map(row => row.version), ...pointAccess.params],
    )
    const captures = projected.map(({ value }) => memoryQueryCapture.parse(value))
    const sources = captures.flatMap(capture => capture.sources)
    if (captures.some(capture => !capture.row || capture.source?.resourceKind !== 'memory')
      || sources.some(source => source.workspaceId !== ctx.workspaceId)) {
      throw new DerivedScopeError('scope_evidence_missing')
    }
    await validateCallerScopeEvidence({ sources }, execution.security.ceiling, client)
    const { rows: memories } = await projectMemoryCollection<Memory>(client,
      `SELECT ${MEMORY_SELECT} FROM memories ORDER BY id`, [],
      { rows: captures.map(capture => capture.row!), sources },
    )
    return { value: { memories, sources }, sources }
  })
  return { ...page, next: rows.length === MEMORY_EXPORT_PAGE_SIZE ? rows.at(-1)!.resourceId : null }
}

/**
 * Count workspace memories for an assistant. Used by the detach guard.
 */
export async function countWorkspaceMemories(ctx: AccessContext): Promise<number> {
  const ap = buildMemoryAccessPredicate(ctx)
  const result = await queryMemoryViewer<{ count: string }>(ctx,
    `SELECT count(*)::text FROM memories
     WHERE ${ap.sql} AND valid_to IS NULL`,
    [...ap.params],
  )
  return parseInt(result.rows[0].count, 10)
}

/**
 * Transfer workspace memories from one assistant to another within the same workspace.
 * Returns the number of memories transferred.
 */
export async function transferWorkspaceMemories(
  fromAssistantId: string,
  toAssistantId: string,
  workspaceId: string,
): Promise<number> {
  const ids = await query<{ id: string }>(
    `SELECT id FROM memories WHERE assistant_id = $1 AND workspace_id = $2`,
    [fromAssistantId, workspaceId],
  )
  await captureMemoryVersions(
    ids.rows.map((r) => r.id),
    { actor: 'human_edit', reason: 'assistant-transfer', workspaceId },
  )
  const result = await query(
    `UPDATE memories SET assistant_id = $2, updated_at = now()
     WHERE assistant_id = $1 AND workspace_id = $3`,
    [fromAssistantId, toAssistantId, workspaceId],
  )
  return result.rowCount ?? 0
}

/**
 * Bulk bi-temporal supersession of workspace memories by tag overlap
 * (WU-6.11 — the `supersedeMemory` workflow tool). Stamps `valid_to` on
 * every active, non-retracted memory in the workspace whose `tags`
 * overlap any of `tags`. Returns the row count. System-level — the
 * caller is the workflow executor (`memories` carries a `system_bypass`
 * RLS policy, migration 015).
 */
export async function supersedeMemoriesByTags(params: {
  workspaceId: string
  tags: string[]
  now: Date
}): Promise<number> {
  if (params.tags.length === 0) return 0
  const result = await query(
    `UPDATE memories
        SET valid_to = $2, updated_at = now()
      WHERE workspace_id = $1
        AND tags && $3::text[]
        AND valid_to IS NULL
        AND retracted_at IS NULL`,
    [params.workspaceId, params.now, params.tags],
  )
  return result.rowCount ?? 0
}

/**
 * Delete all workspace memories for an assistant. Used when force-detaching.
 */
export async function deleteWorkspaceMemories(assistantId: string, workspaceId: string): Promise<number> {
  const ids = await query<{ id: string }>(
    `SELECT id FROM memories WHERE assistant_id = $1 AND workspace_id = $2`,
    [assistantId, workspaceId],
  )
  await captureMemoryVersions(
    ids.rows.map((r) => r.id),
    { actor: 'human_edit', reason: 'workspace-detach', workspaceId },
  )
  const result = await query(
    `DELETE FROM memories WHERE assistant_id = $1 AND workspace_id = $2`,
    [assistantId, workspaceId],
  )
  return result.rowCount ?? 0
}

export async function listWorkspaceMemoryGroups(excludedBackgroundWorkspaceIdsSql?: string): Promise<Array<{ assistantId: string; workspaceId: string }>> {
  // See listMemoryUsers — fold a primary's null-assistant rows back to the
  // workspace's primary so team consolidation processes them under a
  // concrete id (migrations 240-241).
  const result = await query<{ assistantId: string; workspaceId: string }>(
    `SELECT DISTINCT "assistantId", "workspaceId" FROM (
       SELECT COALESCE(
                m.assistant_id,
                (SELECT a.id FROM assistants a
                  WHERE a.workspace_id = m.workspace_id AND a.kind = 'primary'
                  LIMIT 1)
              ) AS "assistantId",
              m.workspace_id AS "workspaceId"
         FROM memories m
        WHERE m.workspace_id IS NOT NULL AND m.valid_to IS NULL
          ${backgroundWorkspaceFilter('m.workspace_id', excludedBackgroundWorkspaceIdsSql)}
     ) t
     WHERE "assistantId" IS NOT NULL`,
  )
  return result.rows
}

/**
 * Team-pass metrics scan, surfaced as the store's `listTeamWithMetrics`.
 *
 * External principals are excluded for the same reason as
 * `getWorkspaceMemoryIndexSystem`, one step worse: `runTeamDeepConsolidation`
 * hard-deletes every row it scores below the prune threshold, so an
 * unfiltered scan lets one workspace's team pass delete another client's
 * memories. See `excludeExternalPrincipalsSql`.
 */
export async function listWorkspaceMemoriesWithMetrics(
  assistantId: string,
  workspaceId: string,
  page?: MemoryMetricsPageParams,
): Promise<MemoryWithMetricsRow[]> {
  const params: unknown[] = [assistantId, workspaceId]
  const pageSql = metricsPageSql(params, page)
  const result = await query<MemoryWithMetricsRow>(
    `SELECT id,
            assistant_id as "assistantId",
            user_id as "userId",
            app_id as "appId",
            scope, summary, detail, tags, confidence, sensitivity, learning,
            workspace_id AS "workspaceId", compartments, project_ids AS "projectIds", scope_version::text AS "scopeVersion",
            recall_count as "recallCount",
            useful_recall_count as "usefulRecallCount",
            coalesce(array_length(query_hashes, 1), 0) as "uniqueQueries",
            coalesce(array_length(recall_days, 1), 0) as "recallDays",
            GREATEST(EXTRACT(EPOCH FROM (now() - created_at)) / 86400, 0)::int as "ageDays",
            created_at as "createdAt"
     FROM memories
     WHERE ${systemAssistantScopeSql('assistant_id', 'workspace_id', 1)} AND workspace_id = $2 AND valid_to IS NULL AND NOT scope_held AND memory_learning_allows(learning)
       AND NOT EXISTS(SELECT 1 FROM memory_summary_slots slot WHERE slot.memory_id=memories.id)
       ${excludeExternalPrincipalsSql('memories.user_id')}${pageSql}`,
    params,
  )
  return result.rows
}

export async function getLastWorkspacePhaseAt(
  assistantId: string,
  workspaceId: string,
  phase: 'light' | 'rem' | 'deep' | 'reflection',
): Promise<Date | null> {
  const result = await query<{ created_at: Date }>(
    `SELECT created_at FROM consolidation_logs
     WHERE assistant_id = $1 AND workspace_id = $2 AND phase = $3
     ORDER BY created_at DESC LIMIT 1`,
    [assistantId, workspaceId, phase],
  )
  return result.rows[0]?.created_at ?? null
}

export async function logWorkspaceConsolidation(params: {
  assistantId: string
  workspaceId: string
  phase: 'light' | 'rem' | 'deep' | 'reflection'
  summary: string
  memoriesAffected: string[]
}): Promise<void> {
  await query(
    `INSERT INTO consolidation_logs (id, assistant_id, workspace_id, phase, summary, memories_affected, created_at)
     VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, now())`,
    [params.assistantId, params.workspaceId, params.phase, params.summary, params.memoriesAffected],
  )
}

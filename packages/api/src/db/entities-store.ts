import { buildMemoryAccessPredicate } from './memory-access-predicate.js'
import { admitEntityCreate, admitEntitySuccessor, beginEntityAdmission } from '../workspace-access/entity-create-admission.js'
import type {
  EntityCreateParams,
  EntityKind,
  EntityLinksStore,
  EntityListRow,
  EntityRecord,
  EntityRollup,
  EntityRollupEmbedded,
  EntityRollupSummary,
  EntitySource,
  EntityStore,
  EntitySupersedePatch,
  EntityUpdateFields,
  GetEntityOpts,
} from '@use-brian/core/entities/types.js'
import type { AccessContext } from '@use-brian/agent-runtime/security/access-context.js'
import { decodeCrmAmount } from '@use-brian/core/application-platform/record-values.js'
import { ENTITY_SOURCES } from '@use-brian/core/entities/types.js'
import { unionScopeRequirements } from '@use-brian/agent-runtime/security/context-scope.js'
import { maxSensitivity } from '@use-brian/agent-runtime/security/sensitivity.js'
import type { Sensitivity } from '@use-brian/agent-runtime/security/sensitivity.js'
import type pg from 'pg'
import { z } from 'zod'
import { ApplicationPlatformError, applicationJsonSchema } from '@use-brian/shared'
import { clientCompartment } from '@use-brian/agent-runtime/security/compartments.js'
import { assertExecutionResourceScope, buildAccessPredicate, buildCurrentMemberSourcePredicate } from './access-predicate.js'
import { currentAgentAccess } from './agent-access-context.js'
import { assertAuthorshipPresent } from './authorship-guard.js'
import { applyRLSGucs, getAppPool, getPool, query, queryGated, queryWithRLS, rollbackAndRelease } from './client.js'
import { getApplicationTransactionBinding } from '../application-platform/execution-context.js'

/**
 * `entities` store. Schema spec:
 *   docs/plans/company-brain/data-model.md §Entities (lines 43-104).
 *
 * Rollup contract:
 *   docs/architecture/brain/retrieval-layer.md §"Sub-resource expansion".
 *
 * WU-1.2 ships CRUD + a skeleton `getEntity` rollup (entity row + edge
 * summary/embedded). WU-1.8 wires the cross-primitive rollup
 * (memory / tasks / files counts + embedded sections). WU-5.2 extends
 * the rollup so `as_of` projects through both endpoints of every JOIN
 * (link AND primitive) and wires real `recent_episodes` / `episode_count`
 * against `episodes` (mig 129). The fan-out helpers live inline rather
 * than in each primitive's store to keep the per-WU blast radius to a
 * single file (per execution-plan brief). `kb_chunks` rollup wiring
 * stays stubbed — deferred to WU-3.7 even though the table exists
 * (mig 132). Sensitivity-clearance projection is WS-4 (WU-4.2).
 *
 * WU-1.5 (Q24 enforcement) is retired: pre-unification, `createEntity`
 * rejected direct inserts for `kind='person'|'company'|'deal'` to force
 * them through the CRM specialization tables. Mig 296 dropped those
 * tables — every kind now inserts directly here, and the CRM tools in
 * `crm.ts` are thin projections over this store.
 */

// (Removed) `CRM_SPECIALIZED_KINDS` guard. Post CRM→entity unification
// (docs/architecture/features/crm.md) there is no `contacts` /
// `companies` / `deals` specialization row to orphan — a person / company
// / deal IS just an `entities` row with its typed fields in `attributes`.
// `createEntity` accepts every kind directly; the CRM tools in `crm.ts`
// are thin projections over this store.

const FULL_SELECT = `
  id,
  kind,
  display_name AS "displayName",
  canonical_id AS "canonicalId",
  aliases,
  attributes,
  attributes->>'amount' AS "nativeAmountText",
  sensitivity,
  compartments,
  project_ids AS "projectIds",
  workspace_id AS "workspaceId",
  user_id AS "userId",
  assistant_id AS "assistantId",
  created_by_user_id AS "createdByUserId",
  created_by_assistant_id AS "createdByAssistantId",
  source_episode_id AS "sourceEpisodeId",
  source_session_id AS "sourceSessionId",
  source,
  verified_by_user_id AS "verifiedByUserId",
  verified_at AS "verifiedAt",
  valid_from AS "validFrom",
  valid_to AS "validTo",
  superseded_by AS "supersededBy",
  retracted_at AS "retractedAt",
  retracted_reason AS "retractedReason",
  retracted_by AS "retractedBy",
  centrality,
  centrality_computed_at AS "centralityComputedAt",
  created_at AS "createdAt",
  updated_at AS "updatedAt"
`

const COMPACT_SELECT = `
  id,
  kind,
  display_name AS "displayName",
  canonical_id AS "canonicalId",
  sensitivity,
  compartments,
  project_ids AS "projectIds",
  workspace_id AS "workspaceId",
  source
`

// Input validation checks shape only. Trusted derivation authority stays on the
// original objects and is still verified by the existing admission boundary.
const entityNameInput = z.string().min(1).max(8192).refine(value => value.trim().length > 0)
const entityJsonAttributes = z.record(applicationJsonSchema)
const entityScopeInput = { sensitivity:z.enum(['public','internal','confidential']).optional(),
  compartments:z.array(z.string()).optional(),projectIds:z.array(z.string()).optional() }
const entityCreateInput = z.object({kind:z.string().min(1),displayName:entityNameInput,workspaceId:z.string(),createdByUserId:z.string(),
  source:z.enum(ENTITY_SOURCES),userId:z.string().nullable().optional(),assistantId:z.string().nullable().optional(),
  canonicalId:z.string().nullable().optional(),...entityScopeInput,
  // Explicit null destinations retain the canonical mode-admission error.
  compartments:entityScopeInput.compartments.nullable(),projectIds:entityScopeInput.projectIds.nullable(),
  attributes:entityJsonAttributes.optional(),aliases:z.array(z.string()).optional(),
  createdByAssistantId:z.string().nullable().optional(),sourceEpisodeId:z.string().nullable().optional(),sourceSessionId:z.string().nullable().optional(),
  explicitGeneral:z.boolean().optional(),derivation:z.custom<object>(value => value !== null && typeof value === 'object' && !Array.isArray(value)).optional(),
}).strict()
const entityPatchInput = z.object({displayName:entityNameInput.optional(),canonicalId:z.string().nullable().optional(),
  attributes:entityJsonAttributes.optional(),sensitivity:entityScopeInput.sensitivity,
  verifiedByUserId:z.string().nullable().optional(),verifiedAt:z.date().nullable().optional(),
  inheritCompartments:z.array(z.string()).optional(),inheritProjectIds:z.array(z.string()).optional(),
}).strict()
const entitySuccessorInput = z.object({attributes:entityJsonAttributes,displayName:entityNameInput.optional(),canonicalId:z.string().nullable().optional(),
  ...entityScopeInput,sourceEpisodeId:z.string().nullable().optional(),source:z.enum(ENTITY_SOURCES).optional(),
}).strict()
function assertEntityInputFrame(schema:z.ZodTypeAny,value:unknown):void {
  let valid=false
  try {valid=schema.safeParse(value).success} catch { /* Cyclic/non-JSON values are invalid input too. */ }
  if (!valid) throw new ApplicationPlatformError('invalid_value','The canonical entity input is invalid.')
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type EntityRow = {
  id: string
  kind: string
  displayName: string
  canonicalId: string | null
  aliases: string[] | null
  attributes: Record<string, unknown> | null
  nativeAmountText?: string | null
  sensitivity: string
  compartments: string[]
  projectIds: string[]
  workspaceId: string
  userId: string | null
  assistantId: string | null
  createdByUserId: string
  createdByAssistantId: string | null
  sourceEpisodeId: string | null
  sourceSessionId: string | null
  source: string
  verifiedByUserId: string | null
  verifiedAt: Date | null
  validFrom: Date
  validTo: Date | null
  supersededBy: string | null
  retractedAt: Date | null
  retractedReason: string | null
  retractedBy: string | null
  centrality: number | string
  centralityComputedAt: Date | null
  createdAt: Date
  updatedAt: Date
}

function toEntity(row: EntityRow): EntityRecord {
  return {
    id: row.id,
    kind: row.kind,
    displayName: row.displayName,
    canonicalId: row.canonicalId,
    aliases: row.aliases ?? [],
    attributes: row.kind === 'deal' && row.attributes?.amount != null ? { ...row.attributes, amount: decodeCrmAmount(row.attributes.amount,row.nativeAmountText) } : row.attributes ?? {},
    sensitivity: row.sensitivity as Sensitivity,
    compartments: row.compartments ?? [],
    projectIds: row.projectIds ?? [],
    workspaceId: row.workspaceId,
    userId: row.userId,
    assistantId: row.assistantId,
    createdByUserId: row.createdByUserId,
    createdByAssistantId: row.createdByAssistantId,
    sourceEpisodeId: row.sourceEpisodeId,
    sourceSessionId: row.sourceSessionId,
    source: row.source as EntitySource,
    verifiedByUserId: row.verifiedByUserId,
    verifiedAt: row.verifiedAt,
    validFrom: row.validFrom,
    validTo: row.validTo,
    supersededBy: row.supersededBy,
    retractedAt: row.retractedAt,
    retractedReason: row.retractedReason,
    retractedBy: row.retractedBy,
    centrality: typeof row.centrality === 'string' ? Number(row.centrality) : row.centrality,
    centralityComputedAt: row.centralityComputedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

type EntityCompactRow = {
  id: string
  kind: string
  displayName: string
  canonicalId: string | null
  sensitivity: string
  compartments: string[]
  projectIds: string[]
  workspaceId: string
  source: string
}

function toEntityListRow(row: EntityCompactRow): EntityListRow {
  return {
    id: row.id,
    kind: row.kind,
    displayName: row.displayName,
    canonicalId: row.canonicalId,
    sensitivity: row.sensitivity as Sensitivity,
    compartments: row.compartments ?? [],
    projectIds: row.projectIds ?? [],
    workspaceId: row.workspaceId,
    source: row.source as EntitySource,
  }
}

// ── Raw SQL helpers ──────────────────────────────────────────────────

/** Preserve an executing caller even when a legacy writer only passes an actor id. */
function entityMutationAccess(actorUserId: string, access?: AccessContext): AccessContext | undefined {
  const agent = currentAgentAccess()
  if (access && (access.userId !== actorUserId || (agent?.workspaceId !== undefined && access.workspaceId !== agent.workspaceId))) {
    throw Object.assign(new Error('The operation requires the executing author.'), { code: 'scope_operation_denied' })
  }
  if (!agent) return access
  if (!agent.workspaceId || !agent.userId || actorUserId !== agent.userId) {
    throw Object.assign(new Error('The operation requires the executing author.'), { code: 'scope_operation_denied' })
  }
  return access ?? { workspaceId: agent.workspaceId, userId: actorUserId,
    assistantId: '', assistantKind: 'primary', clearance: agent.clearance,
    compartments: agent.compartments, mutationCompartments: agent.mutationCompartments,
    projectIds: agent.projectIds, visibilityAssistantIds: agent.visibilityAssistantIds }
}

function entitySourceGuard(actorUserId: string, access: AccessContext | undefined, operation: 'read' | 'mutation', startIdx: number, alias?: string) {
  const execution = access ? buildAccessPredicate(access, { alias, operation, startIdx }) : { sql: 'TRUE', params: [], nextIdx: startIdx }
  const member = buildCurrentMemberSourcePredicate(actorUserId, { alias: alias ?? 'entities', startIdx: execution.nextIdx, operation })
  return { sql: `${execution.sql} AND ${member.sql}`, params: [...execution.params, ...member.params], nextIdx: member.nextIdx }
}

/** Numeric JSON cannot recover an unsafe integer; SQL numeric input keeps its original text separately. */
function hasUnsafeNativeAmount(attributes:Record<string,unknown>|undefined):boolean {
  const amount=attributes?.amount
  return typeof amount==='number' && Number.isInteger(amount) && !Number.isSafeInteger(amount)
}

export async function createEntity(params: EntityCreateParams, transactionClient?: pg.PoolClient): Promise<EntityRecord> {
  // Fail fast, before any connection or admission read (WU-4.5).
  assertAuthorshipPresent('createEntity', params.createdByUserId)
  assertEntityInputFrame(entityCreateInput,params)
  if(params.kind==='deal' && hasUnsafeNativeAmount(params.attributes)) throw new ApplicationPlatformError('invalid_value','Use an exact decimal string for this native amount.')
  if (!transactionClient) {
    const client = await getAppPool().connect()
    try {
      await client.query('BEGIN')
      await applyRLSGucs(client, params.createdByUserId)
      const entity = await createEntity(params, client)
      await client.query('COMMIT')
      return entity
    } catch (error) { await client.query('ROLLBACK'); throw error }
    finally { client.release() }
  }
  const application = getApplicationTransactionBinding(transactionClient)
  if (application && (application.workspaceId !== params.workspaceId || application.actorUserId !== params.createdByUserId)) throw new Error('scope_operation_denied')
  if (!application) params = await admitEntityCreate(transactionClient, params)
  assertAuthorshipPresent('createEntity', params.createdByUserId)
  const access = entityMutationAccess(params.createdByUserId)
  assertExecutionResourceScope({ workspaceId: params.workspaceId, userId: params.userId ?? null,
    assistantId: params.assistantId ?? null, sensitivity: params.sensitivity ?? 'internal',
    compartments: params.compartments ?? [], projectIds: params.projectIds ?? [] }, params.derivation ? 'read' : 'mutation', access)
  if (application) {
    if (params.derivation) throw new Error('scope_output_not_integrated')
    const result = await transactionClient.query<EntityRow>(`SELECT ${FULL_SELECT} FROM application_create_canonical_crm_entity($1::jsonb)`,
      [JSON.stringify({ ...params, aliases: normalizeAliasArray(params.aliases ?? []) })])
    if (!result.rows[0]) throw new Error('scope_operation_denied')
    return toEntity(result.rows[0])
  }
  if (params.derivation) {
    const result = await transactionClient.query<EntityRow>(
      `SELECT ${FULL_SELECT} FROM create_source_derived_entity($1::jsonb,$2::jsonb)`,
      [JSON.stringify({ ...params, aliases: normalizeAliasArray(params.aliases ?? []) }), JSON.stringify(params.derivation)],
    )
    if (!result.rows[0]) throw new Error('scope_operation_denied')
    return toEntity(result.rows[0])
  }
  const sql = `INSERT INTO entities (
       kind, display_name, canonical_id, aliases, attributes, sensitivity,
       workspace_id, user_id, assistant_id,
       created_by_user_id, created_by_assistant_id, source_episode_id,
       source, compartments, project_ids, source_session_id
     )
     SELECT
       $1, $2, $3, $4::text[], $5::jsonb, $6,
       $7, $8, $9,
       $10, $11, $12,
       $13, $14::text[], $15::uuid[], $16
     WHERE EXISTS(SELECT 1 FROM workspace_members WHERE workspace_id=$7 AND user_id=$10)
       AND (effective_member_team_compartments($10,$7) IS NULL
         OR $14::text[] <@ effective_member_team_compartments($10,$7))
     RETURNING ${FULL_SELECT}`
  const values = [
      params.kind,
      params.displayName,
      params.canonicalId ?? null,
      normalizeAliasArray(params.aliases ?? []),
      JSON.stringify(params.attributes ?? {}),
      params.sensitivity ?? 'internal',
      params.workspaceId,
      params.userId ?? null,
      params.assistantId ?? null,
      params.createdByUserId,
      params.createdByAssistantId ?? null,
      params.sourceEpisodeId ?? null,
      params.source,
      params.compartments ?? [],
      params.projectIds ?? [],
      params.sourceSessionId ?? null,
    ]
  const result = transactionClient
    ? await transactionClient.query<EntityRow>(sql, values)
    : await queryWithRLS<EntityRow>(params.createdByUserId, sql, values)
  if (!result.rows[0]) throw Object.assign(new Error('The operation is outside the current access scope.'), { code: 'scope_operation_denied' })
  return toEntity(result.rows[0])
}

/**
 * Normalize aliases for storage: lowercase + trim + dedup + drop empty.
 * Mirrors the contract `noteAlias` / write-time resolver enforce so
 * persisted rows are clean regardless of caller.
 */
function normalizeAliasArray(input: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of input) {
    if (typeof raw !== 'string') continue
    const norm = raw.trim().toLowerCase()
    if (norm.length === 0 || norm.length > 200) continue
    if (seen.has(norm)) continue
    seen.add(norm)
    out.push(norm)
  }
  return out
}

/**
 * Self-entity materialisation — Identity Phase 2 groundwork.
 *
 * Returns the `kind='person'` entity row representing the user
 * themselves. Creates it lazily on first call and stamps
 * `users.entity_id` for follow-up calls to short-circuit.
 *
 * The self-entity is an ordinary `kind='person'` entities row with
 * `attributes.self=true` as the discriminator — it represents the user,
 * not a CRM contact. (Historical note: pre-unification a Q24 guard in
 * `createEntity` blocked raw `kind='person'` inserts to force contacts
 * through the CRM specialization tables; mig 296 dropped those tables
 * and the guard with them, so this insert no longer bypasses anything.)
 *
 * Workspace scoping: the self entity is created in the *passed*
 * workspace. A user with two workspaces ends up with one self entity
 * per workspace (they're different facts — the Sidan Labs you can be
 * different from the personal-account you), and `users.entity_id`
 * tracks only the most recent one. This is a deliberate punt; full
 * cross-workspace self-entity reconciliation is a follow-up if the
 * scenario arises.
 *
 * Spec: docs/architecture/brain/corrections.md.
 *
 * [COMP:brain/self-entity]
 */
export async function getOrCreateSelfEntity(params: {
  userId: string
  workspaceId: string
  displayName: string
}): Promise<EntityRecord> {
  // Fast path: users.entity_id already set + entity exists.
  const existing = await query<{ entityId: string | null }>(
    `SELECT entity_id AS "entityId" FROM users WHERE id = $1`,
    [params.userId],
  )
  const existingId = existing.rows[0]?.entityId
  if (existingId) {
    const row = await query<EntityRow>(
      `SELECT ${FULL_SELECT} FROM entities
       WHERE id = $1 AND workspace_id = $2 AND valid_to IS NULL`,
      [existingId, params.workspaceId],
    )
    if (row.rows[0]) return toEntity(row.rows[0])
    // entity_id stale (cross-workspace, deleted, or wrong workspace)
    // — fall through and create a new one for this workspace.
  }

  // Materialise. attributes.self=true is the discriminator for
  // follow-up tools that need to distinguish self entities from
  // regular contacts.
  const newEntity = await createEntity({ kind: 'person', displayName: params.displayName,
    attributes: { self: true }, sensitivity: 'internal', workspaceId: params.workspaceId,
    userId: params.userId, createdByUserId: params.userId, source: 'user' })

  // Stamp users.entity_id so subsequent calls skip the materialisation.
  await query(
    `UPDATE users SET entity_id = $1 WHERE id = $2`,
    [newEntity.id, params.userId],
  )

  return newEntity
}

/**
 * The contact entity for an **external client principal** — a consumer's own
 * customer talking to the workspace's assistant through the public API.
 *
 * A sibling of `getOrCreateSelfEntity`, not a parameterisation of it, because
 * the row shape is the opposite one. `getOrCreateSelfEntity` writes `user_id`
 * SET, which under the access predicate `(user_id IS NULL OR user_id =
 * viewer)` hides the row from **everyone except that principal** — correct for
 * a teammate's own self entity, and precisely wrong here: the deliverable is
 * that the team can see what each client taught the brain. So a client contact
 * is `user_id` NULL plus sensitivity `internal` (decision D11).
 *
 * That trade has a consequence worth stating where the row is minted: with
 * `user_id` NULL the automatic partition no longer separates one client from
 * another, so the **compartment is the wall** (decision D12). A client's
 * effective read grant is the empty set — `effectiveReadCompartments` gives a
 * non-member `[]`, and `[] ⊉ {client:x}` — so no client can read this row,
 * including the client it describes. A team member on a universe grant reads
 * it normally. Sensitivity blocks the same read independently (a client's
 * ceiling is `public`); two gates, either one sufficient, which is the point
 * of D12 — the compartment survives a write path stamping the wrong tier.
 *
 * `attributes.self` is deliberately absent: it stays the discriminator for a
 * teammate's own self entity, and a client contact must never answer to it.
 *
 * Stamps `users.entity_id` like its sibling, so the shadow user has a durable
 * anchor. Note that the assistant writes a row it cannot read back — write-only
 * accrual by design. See `docs/plans/client-principal.md` §8.1.
 *
 * [COMP:brain/client-contact-entity]
 */
export async function getOrCreateClientContactEntity(params: {
  userId: string
  workspaceId: string
  displayName: string
  externalUserId: string
  email?: string | null
}): Promise<EntityRecord> {
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    if (await beginEntityAdmission(client, params.workspaceId)) throw new Error('scope_evidence_missing')
    const run = async () => {
      // Fast path: users.entity_id already set + entity exists in this workspace.
      const existing = await client.query<{ entityId: string | null }>(
        `SELECT entity_id AS "entityId" FROM users WHERE id = $1`,
        [params.userId],
      )
      const existingId = existing.rows[0]?.entityId
      if (existingId) {
        const row = await client.query<EntityRow>(
          `SELECT ${FULL_SELECT} FROM entities
           WHERE id = $1 AND workspace_id = $2 AND valid_to IS NULL`,
          [existingId, params.workspaceId],
        )
        if (row.rows[0]) return toEntity(row.rows[0])
        // Stale (cross-workspace, deleted, or wrong workspace) — fall through.
      }

      const attributes: Record<string, unknown> = {
        client: true,
        externalUserId: params.externalUserId,
      }
      if (params.email) attributes.email = params.email

      const created = await client.query<EntityRow>(
        `INSERT INTO entities (
           kind, display_name, attributes, sensitivity,
           workspace_id, user_id, assistant_id,
           created_by_user_id, source, compartments
         )
         VALUES (
           'person', $1, $2::jsonb, 'internal',
           $3, NULL, NULL,
           $4, 'user', $5::text[]
         )
         RETURNING ${FULL_SELECT}`,
        [
          params.displayName,
          JSON.stringify(attributes),
          params.workspaceId,
          params.userId,
          [clientCompartment(params.externalUserId)],
        ],
      )
      const newEntity = toEntity(created.rows[0])

      await client.query(`UPDATE users SET entity_id = $1 WHERE id = $2`, [newEntity.id, params.userId])

      return newEntity
    }
    const result = await run()
    await client.query('COMMIT')
    return result
  } catch (error) { await client.query('ROLLBACK'); throw error }
  finally { client.release() }
}

/**
 * Transactional application handoff: ensure the exact client contact and one
 * idempotent CRM lead together. Locking `users.entity_id` serializes retries
 * for one external principal, so the consumer key cannot mint duplicate deals
 * without requiring a caller-selectable global uniqueness key.
 *
 * [COMP:brain/client-contact-entity]
 */
export async function getOrCreateClientContactAndLeadEntities(params: {
  userId: string
  workspaceId: string
  assistantId: string
  displayName: string
  externalUserId: string
  identityNamespace: string
  email?: string | null
  lead: { key: string; name?: string }
}): Promise<{ contact: EntityRecord; lead: EntityRecord }> {
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    // External principal intake has no authenticated member/source binding yet.
    if (await beginEntityAdmission(client, params.workspaceId)) throw new Error('scope_evidence_missing')

    const anchor = await client.query<{ entityId: string | null }>(
      `SELECT entity_id AS "entityId" FROM users WHERE id = $1 FOR UPDATE`,
      [params.userId],
    )

    let contactRow: EntityRow | undefined
    const anchoredId = anchor.rows[0]?.entityId
    if (anchoredId) {
      const existing = await client.query<EntityRow>(
        `SELECT ${FULL_SELECT} FROM entities
         WHERE id = $1 AND workspace_id = $2 AND kind = 'person' AND valid_to IS NULL`,
        [anchoredId, params.workspaceId],
      )
      contactRow = existing.rows[0]
    }

    if (!contactRow) {
      const attributes: Record<string, unknown> = {
        client: true,
        externalUserId: params.externalUserId,
      }
      if (params.email) attributes.email = params.email
      const created = await client.query<EntityRow>(
        `INSERT INTO entities (
           kind, display_name, attributes, sensitivity,
           workspace_id, user_id, assistant_id,
           created_by_user_id, created_by_assistant_id, source, compartments
         )
         VALUES (
           'person', $1, $2::jsonb, 'internal',
           $3, NULL, NULL,
           $4, $5, 'user', $6::text[]
         )
         RETURNING ${FULL_SELECT}`,
        [
          params.displayName,
          JSON.stringify(attributes),
          params.workspaceId,
          params.userId,
          params.assistantId,
          [clientCompartment(params.externalUserId)],
        ],
      )
      contactRow = created.rows[0]
      await client.query(`UPDATE users SET entity_id = $1 WHERE id = $2`, [contactRow.id, params.userId])
    }

    const existingLead = await client.query<EntityRow>(
      `SELECT ${FULL_SELECT} FROM entities
       WHERE workspace_id = $1
         AND kind = 'deal'
         AND valid_to IS NULL
         AND attributes->>'contact_id' = $2
         AND attributes->'external_ref'->>'provider' = $3
         AND attributes->'external_ref'->>'id' = $4
       ORDER BY created_at ASC
       LIMIT 1
       FOR UPDATE`,
      [params.workspaceId, contactRow.id, params.identityNamespace, params.lead.key],
    )

    let leadRow = existingLead.rows[0]
    if (!leadRow) {
      const leadAttributes = {
        stage: 'lead',
        contact_id: contactRow.id,
        external_ref: { provider: params.identityNamespace, id: params.lead.key },
      }
      const created = await client.query<EntityRow>(
        `INSERT INTO entities (
           kind, display_name, attributes, sensitivity,
           workspace_id, user_id, assistant_id,
           created_by_user_id, created_by_assistant_id, source, compartments
         )
         VALUES (
           'deal', $1, $2::jsonb, 'internal',
           $3, NULL, NULL,
           $4, $5, 'user', $6::text[]
         )
         RETURNING ${FULL_SELECT}`,
        [
          params.lead.name ?? `${params.displayName} - lead`,
          JSON.stringify(leadAttributes),
          params.workspaceId,
          params.userId,
          params.assistantId,
          [clientCompartment(params.externalUserId)],
        ],
      )
      leadRow = created.rows[0]
    }

    await client.query('COMMIT')
    return { contact: toEntity(contactRow), lead: toEntity(leadRow) }
  } catch (err) {
    await client.query('ROLLBACK')
    throw err
  } finally {
    client.release()
  }
}

/**
 * Update self-profile attributes on the user's self entity. Creates
 * the entity if it doesn't exist. Merges over existing attributes —
 * pass `{role: null}` to clear a key.
 *
 * Returns the updated entity.
 *
 * [COMP:brain/self-entity]
 */
export async function updateSelfEntityAttributes(params: {
  userId: string
  workspaceId: string
  displayName: string
  attributes: Record<string, unknown>
}): Promise<EntityRecord> {
  const self = await getOrCreateSelfEntity({
    userId: params.userId,
    workspaceId: params.workspaceId,
    displayName: params.displayName,
  })
  // Merge: jsonb concatenation operator (`||`) overrides keys from
  // the right operand. Self entity's existing attributes are preserved
  // unless explicitly overridden by the incoming payload.
  const merged = await query<EntityRow>(
    `UPDATE entities
        SET attributes = attributes || $2::jsonb,
            updated_at = now()
      WHERE id = $1 AND valid_to IS NULL
      RETURNING ${FULL_SELECT}`,
    [self.id, JSON.stringify(params.attributes)],
  )
  if (merged.rows.length === 0) {
    // Entity vanished between the get-or-create and the UPDATE — rare
    // but possible if a concurrent retraction landed. Return the
    // pre-update version rather than throw; the next call will
    // re-materialise.
    return self
  }
  return toEntity(merged.rows[0])
}

function entityPointReadPredicate(ctx: AccessContext) {
  const access = buildAccessPredicate(ctx, { startIdx: 3 })
  return {
    sql: `valid_from <= COALESCE($2::timestamptz, now())
      AND (valid_to IS NULL OR valid_to > COALESCE($2::timestamptz, now()))
      AND ${access.sql}`,
    params: access.params,
  }
}

export async function getEntityById(
  ctx: AccessContext,
  id: string,
  opts: { asOf?: Date } = {},
  transactionClient?: pg.PoolClient,
): Promise<EntityRecord | null> {
  // WU-4.2b: universal projection (workspace + visibility-double +
  // optional clearance) gates cross-workspace UUID lookups.
  const ap = entityPointReadPredicate(ctx)
  const sql = `SELECT ${FULL_SELECT} FROM entities
     WHERE id = $1 AND ${ap.sql}`
  const values = [id, opts.asOf ?? null, ...ap.params]
  const result = transactionClient
    ? await transactionClient.query<EntityRow>(sql, values)
    : await queryWithRLS<EntityRow>(ctx.userId, sql, values)
  if (result.rows.length === 0) return null
  return toEntity(result.rows[0])
}

async function getEntityDisplayNamesById(
  ctx: AccessContext,
  ids: readonly string[],
): Promise<Map<string, string>> {
  const distinctIds = [...new Set(ids)]
  if (distinctIds.length === 0) return new Map()

  const ap = entityPointReadPredicate(ctx)
  const result = await queryWithRLS<Pick<EntityRow, 'id' | 'displayName'>>(
    ctx.userId,
    `SELECT id, display_name AS "displayName" FROM entities
      WHERE id = ANY($1::uuid[]) AND ${ap.sql}`,
    [distinctIds, null, ...ap.params],
  )
  return new Map(result.rows.map(({ id, displayName }) => [id, displayName]))
}

/**
 * System-level read — bypasses per-viewer projection. Used by D.7
 * audit / row-history surfaces (`getEntityHistory` consumers) and the
 * ingest pipeline's entity-dedup lookups. See `permissions.md`
 * § Privileged-service exception.
 */
export async function getEntityByIdSystem(
  actorUserId: string,
  id: string,
  opts: { asOf?: Date } = {},
  transactionClient?: pg.PoolClient,
): Promise<EntityRecord | null> {
  const sql = `SELECT ${FULL_SELECT} FROM entities
     WHERE id = $1
       AND valid_from <= COALESCE($2::timestamptz, now())
       AND (valid_to IS NULL OR valid_to > COALESCE($2::timestamptz, now()))`
  const values = [id, opts.asOf ?? null]
  const result = transactionClient
    ? await transactionClient.query<EntityRow>(sql, values)
    : await queryWithRLS<EntityRow>(actorUserId, sql, values)
  if (result.rows.length === 0) return null
  return toEntity(result.rows[0])
}

export async function findEntityByName(
  ctx: AccessContext,
  displayName: string,
  opts: { kind?: EntityKind; asOf?: Date } = {},
): Promise<EntityRecord | null> {
  const ap = buildAccessPredicate(ctx)
  const nameIdx = ap.nextIdx
  const asOfIdx = ap.nextIdx + 1
  const values: unknown[] = [...ap.params, displayName, opts.asOf ?? null]
  let kindFilter = ''
  if (opts.kind) {
    values.push(opts.kind)
    kindFilter = `AND kind = $${values.length}`
  }
  // Match display_name OR any registered alias. Aliases are stored
  // lowercase; the input is lowercased for both sides of the OR.
  // `= ANY(aliases)` is GIN-indexable; the lower(display_name) leg is
  // a btree-on-expression candidate at workspace scale.
  const result = await queryWithRLS<EntityRow>(
    ctx.userId,
    `SELECT ${FULL_SELECT} FROM entities
     WHERE ${ap.sql}
       AND (lower(display_name) = lower($${nameIdx}) OR lower($${nameIdx}) = ANY(aliases))
       AND valid_from <= COALESCE($${asOfIdx}::timestamptz, now())
       AND (valid_to IS NULL OR valid_to > COALESCE($${asOfIdx}::timestamptz, now()))
       ${kindFilter}
     ORDER BY (lower(display_name) = lower($${nameIdx})) DESC,
              created_at DESC
     LIMIT 1`,
    values,
  )
  if (result.rows.length === 0) return null
  return toEntity(result.rows[0])
}

/**
 * System-level lookup — bypasses per-viewer projection so the ingest
 * pipeline's entity-dedup pass can find matches written by any author
 * in the workspace. See `permissions.md` § Privileged-service exception.
 */
export async function findEntityByNameSystem(
  actorUserId: string,
  workspaceId: string,
  displayName: string,
  opts: { kind?: EntityKind; asOf?: Date } = {},
): Promise<EntityRecord | null> {
  const values: unknown[] = [workspaceId, displayName, opts.asOf ?? null]
  let kindFilter = ''
  if (opts.kind) {
    values.push(opts.kind)
    kindFilter = `AND kind = $${values.length}`
  }
  // Match display_name OR any registered alias (see findEntityByName
  // for the rationale on indexing + ordering).
  const result = await queryWithRLS<EntityRow>(
    actorUserId,
    `SELECT ${FULL_SELECT} FROM entities
     WHERE workspace_id = $1
       AND (lower(display_name) = lower($2) OR lower($2) = ANY(aliases))
       AND valid_from <= COALESCE($3::timestamptz, now())
       AND (valid_to IS NULL OR valid_to > COALESCE($3::timestamptz, now()))
       ${kindFilter}
     ORDER BY (lower(display_name) = lower($2)) DESC,
              created_at DESC
     LIMIT 1`,
    values,
  )
  if (result.rows.length === 0) return null
  return toEntity(result.rows[0])
}

export async function findEntitiesByCanonicalId(
  ctx: AccessContext,
  canonicalId: string,
  opts: { asOf?: Date } = {},
): Promise<EntityRecord[]> {
  const ap = buildAccessPredicate(ctx)
  const cidIdx = ap.nextIdx
  const asOfIdx = ap.nextIdx + 1
  const result = await queryWithRLS<EntityRow>(
    ctx.userId,
    `SELECT ${FULL_SELECT} FROM entities
     WHERE ${ap.sql}
       AND canonical_id = $${cidIdx}
       AND valid_from <= COALESCE($${asOfIdx}::timestamptz, now())
       AND (valid_to IS NULL OR valid_to > COALESCE($${asOfIdx}::timestamptz, now()))
     ORDER BY created_at DESC`,
    [...ap.params, canonicalId, opts.asOf ?? null],
  )
  return result.rows.map(toEntity)
}

/**
 * System-level lookup — bypasses per-viewer projection so the ingest
 * pipeline's entity-dedup pass can match against canonical_id rows
 * written by any author in the workspace.
 */
export async function findEntitiesByCanonicalIdSystem(
  actorUserId: string,
  workspaceId: string,
  canonicalId: string,
  opts: { asOf?: Date } = {},
): Promise<EntityRecord[]> {
  const result = await queryWithRLS<EntityRow>(
    actorUserId,
    `SELECT ${FULL_SELECT} FROM entities
     WHERE workspace_id = $1
       AND canonical_id = $2
       AND valid_from <= COALESCE($3::timestamptz, now())
       AND (valid_to IS NULL OR valid_to > COALESCE($3::timestamptz, now()))
     ORDER BY created_at DESC`,
    [workspaceId, canonicalId, opts.asOf ?? null],
  )
  return result.rows.map(toEntity)
}

/**
 * Self-healing read — find live entity clusters that collide on
 * (workspace_id, kind, lower(display_name)). Drives the `dedupeEntities`
 * chat tool and any future background dedupe phase.
 *
 * **Visibility scoping (corrections.md §D.9 dedupe guard).** When an
 * `access` context is supplied — the chat `dedupeEntities` path always
 * passes one — the collision scan is projected through
 * `buildAccessPredicate`, so only rows the caller can actually see are
 * clustered, and the GROUP BY carries the visibility double
 * (`user_id, assistant_id`) so a cluster never spans owners. Together
 * these mean the sweep can never merge a caller-visible record into an
 * invisible survivor, nor touch another principal's private duplicate —
 * the 2026-07-05 CRM-dedupe incident class, now closed for entities too.
 * When `access` is omitted (a true background/system caller), the scan
 * falls back to the legacy workspace-wide system scope.
 *
 * **Survivor ordering.** `entity_ids[0]` is the survivor candidate,
 * ordered curated-first (`verified_at` set, then `source='user'`) then
 * oldest — so the sweep collapses onto the record the user actually
 * curates rather than the oldest shadow row.
 */
export async function findEntityDuplicateClustersSystem(
  actorUserId: string,
  workspaceId: string,
  opts: { limit?: number; kind?: EntityKind } = {},
  access?: AccessContext,
): Promise<{ kind: EntityKind; displayNameNormalized: string; entityIds: string[] }[]> {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 500)
  const values: unknown[] = []
  let whereScope: string
  let doubleGroup = ''
  if (access) {
    const ap = buildAccessPredicate(access, { startIdx: 1 })
    values.push(...ap.params)
    whereScope = ap.sql
    doubleGroup = ', user_id, assistant_id'
  } else {
    values.push(workspaceId)
    whereScope = 'workspace_id = $1'
  }
  let kindFilter = ''
  if (opts.kind) {
    values.push(opts.kind)
    kindFilter = `AND kind = $${values.length}`
  }
  values.push(limit)
  const limitIdx = values.length
  const result = await queryWithRLS<{
    kind: string
    display_name_normalized: string
    entity_ids: string[]
  }>(
    actorUserId,
    `SELECT
        kind,
        lower(display_name) AS display_name_normalized,
        array_agg(id ORDER BY (verified_at IS NOT NULL) DESC, (source = 'user') DESC, created_at ASC, id ASC) AS entity_ids
       FROM entities
      WHERE ${whereScope}
        AND valid_to IS NULL
        ${kindFilter}
      GROUP BY kind, lower(display_name)${doubleGroup}
     HAVING COUNT(*) > 1
      ORDER BY COUNT(*) DESC
      LIMIT $${limitIdx}`,
    values,
  )
  return result.rows.map((r) => ({
    kind: r.kind as EntityKind,
    displayNameNormalized: r.display_name_normalized,
    entityIds: r.entity_ids,
  }))
}

/**
 * System-level workspace listing — returns full `EntityRecord` rows
 * (including `aliases` + `attributes`) for live entities in the
 * workspace, ordered newest-first. Backs the alias clusterer pass
 * inside `runEntityDedupe`.
 *
 * **Visibility scoping (corrections.md §D.9 dedupe guard).** As with
 * `findEntityDuplicateClustersSystem`, a supplied `access` context
 * projects the list through `buildAccessPredicate` so the LLM
 * alias-clustering pass (and the confirmation preview's name resolution)
 * only ever see rows the caller can see. Omitting `access` falls back to
 * legacy system scope.
 */
export async function listLiveEntitiesForWorkspaceSystem(
  actorUserId: string,
  workspaceId: string,
  opts: { limit?: number; kind?: EntityKind } = {},
  access?: AccessContext,
): Promise<EntityRecord[]> {
  const limit = Math.min(Math.max(opts.limit ?? 200, 1), 500)
  const values: unknown[] = []
  let whereScope: string
  if (access) {
    const ap = buildAccessPredicate(access, { startIdx: 1 })
    values.push(...ap.params)
    whereScope = ap.sql
  } else {
    values.push(workspaceId)
    whereScope = 'workspace_id = $1'
  }
  let kindFilter = ''
  if (opts.kind) {
    values.push(opts.kind)
    kindFilter = `AND kind = $${values.length}`
  }
  values.push(limit)
  const limitIdx = values.length
  const result = await queryWithRLS<EntityRow>(
    actorUserId,
    `SELECT ${FULL_SELECT} FROM entities
      WHERE ${whereScope}
        AND valid_to IS NULL
        ${kindFilter}
      ORDER BY created_at DESC
      LIMIT $${limitIdx}`,
    values,
  )
  return result.rows.map(toEntity)
}

/**
 * Cross-kind dedup read — find live entities that share
 * `(workspace_id, lower(display_name))` but split across kinds. Most
 * common cause: the extraction LLM classifies the same thing as a
 * `company` on one pass and a `project` on the next, leaving two
 * entity rows that the within-kind pass cannot collapse.
 *
 * `entityIds` is co-sorted with `kinds` so the caller can apply a
 * survivor priority (CRM kinds beat structural kinds — see
 * `runEntityDedupe`). Only clusters with `count <= maxClusterSize`
 * are returned so legitimately-ambiguous broadly-shared names
 * (e.g. "Apple" the company vs "apple" the product across many
 * extractions) don't get auto-collapsed.
 */
export async function findCrossKindDuplicateClustersSystem(
  actorUserId: string,
  workspaceId: string,
  opts: { limit?: number; maxClusterSize?: number } = {},
  access?: AccessContext,
): Promise<{ displayNameNormalized: string; kinds: EntityKind[]; entityIds: string[]; createdAts: Date[] }[]> {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 500)
  const maxCluster = Math.min(Math.max(opts.maxClusterSize ?? 10, 2), 100)
  // Visibility scoping (corrections.md §D.9 dedupe guard) — mirror
  // findEntityDuplicateClustersSystem: project through the access
  // predicate and group by the visibility double when a caller context
  // is supplied. `kinds`/`entity_ids`/`created_ats` stay co-sorted by
  // created_at so the caller's kind-priority survivor pick is stable.
  const values: unknown[] = []
  let whereScope: string
  let doubleGroup = ''
  if (access) {
    const ap = buildAccessPredicate(access, { startIdx: 1 })
    values.push(...ap.params)
    whereScope = ap.sql
    doubleGroup = ', user_id, assistant_id'
  } else {
    values.push(workspaceId)
    whereScope = 'workspace_id = $1'
  }
  values.push(maxCluster)
  const maxIdx = values.length
  values.push(limit)
  const limitIdx = values.length
  const result = await queryWithRLS<{
    display_name_normalized: string
    kinds: string[]
    entity_ids: string[]
    created_ats: Date[]
  }>(
    actorUserId,
    `SELECT
        lower(display_name) AS display_name_normalized,
        array_agg(kind       ORDER BY created_at ASC, id ASC) AS kinds,
        array_agg(id         ORDER BY created_at ASC, id ASC) AS entity_ids,
        array_agg(created_at ORDER BY created_at ASC, id ASC) AS created_ats
       FROM entities
      WHERE ${whereScope}
        AND valid_to IS NULL
      GROUP BY lower(display_name)${doubleGroup}
     HAVING COUNT(DISTINCT kind) > 1
        AND COUNT(*) <= $${maxIdx}
      ORDER BY COUNT(*) DESC
      LIMIT $${limitIdx}`,
    values,
  )
  return result.rows.map((r) => ({
    displayNameNormalized: r.display_name_normalized,
    kinds: r.kinds as EntityKind[],
    entityIds: r.entity_ids,
    createdAts: r.created_ats,
  }))
}

// ── Alias mutators ────────────────────────────────────────────────────

type ExtractionEntityTarget = {
  canonicalId: string | null
  canonicalConflict: boolean
  nameMatch: boolean
  nameConflict: boolean
  userId: string | null
  assistantId: string | null
  sensitivity: string
  compartments: string[]
  projectIds: string[]
}

/** Revalidate a frozen target. Competing records are projected as booleans only. */
export async function inspectExtractionEntityTarget(
  access: AccessContext,
  actorAccess: AccessContext,
  input: { id: string; kind: EntityKind; canonicalId: string | null; normalizedName: string },
  client: pg.PoolClient,
): Promise<ExtractionEntityTarget | undefined> {
  const execution = entityMutationAccess(access.userId, access)
  const target = entitySourceGuard(access.userId, execution, 'mutation', 6, 'target')
  const replay = entitySourceGuard(actorAccess.userId, actorAccess, 'mutation', target.nextIdx, 'target')
  const contenders = entitySourceGuard(access.userId, execution, 'read', replay.nextIdx)
  const competing = `workspace_id = $2 AND kind = $3 AND id <> $1
    AND valid_from <= now() AND valid_to IS NULL AND retracted_at IS NULL AND NOT scope_held
    AND ${contenders.sql}`
  const result = await client.query<ExtractionEntityTarget>(
    `SELECT target.canonical_id AS "canonicalId", target.user_id AS "userId",
            target.assistant_id AS "assistantId", target.sensitivity, target.compartments,
            target.project_ids AS "projectIds",
            EXISTS (
               SELECT 1 FROM entities WHERE ${competing} AND canonical_id = $4
            ) AS "canonicalConflict",
            (lower(btrim(target.display_name)) = $5 OR $5 = ANY(target.aliases)) AS "nameMatch",
            EXISTS (SELECT 1 FROM entities WHERE ${competing}
                    AND (lower(btrim(display_name)) = $5 OR $5 = ANY(aliases))) AS "nameConflict"
       FROM entities target
      WHERE target.id = $1 AND target.workspace_id = $2 AND target.kind = $3
        AND target.valid_from <= now() AND target.valid_to IS NULL
        AND target.retracted_at IS NULL AND NOT target.scope_held AND ${target.sql} AND ${replay.sql}
      FOR NO KEY UPDATE OF target`,
    [input.id, access.workspaceId, input.kind, input.canonicalId, input.normalizedName,
      ...target.params, ...replay.params, ...contenders.params],
  )
  return result.rows[0]
}

/**
 * Append a lowercased alias to an entity's `aliases`. Idempotent —
 * duplicate aliases are de-duped. Returns `conflict` (with the other
 * entity's id) when the alias is already bound to a different live
 * entity in the same workspace; the caller surfaces that to the user
 * who decides whether to merge or split.
 *
 * RLS-gated (the caller must have workspace membership). Empty / >200
 * char aliases throw — caller normalizes / validates input.
 */
export async function addEntityAlias(
  actorUserId: string,
  entityId: string,
  alias: string,
  access?: AccessContext,
  transactionClient?: pg.PoolClient,
): Promise<
  | { kind: 'ok'; entity: EntityRecord }
  | { kind: 'conflict'; conflictingEntityId: string }
  | { kind: 'not_found' }
> {
  access = entityMutationAccess(actorUserId, access)
  const normalized = alias.trim().toLowerCase()
  if (normalized.length === 0 || normalized.length > 200) {
    throw new Error('alias must be 1-200 characters after trim')
  }

  const targetGuard = entitySourceGuard(actorUserId, access, 'mutation', 2)
  const run = transactionClient
    ? transactionClient.query.bind(transactionClient)
    : <T extends pg.QueryResultRow>(sql: string, values: unknown[]) => queryWithRLS<T>(actorUserId, sql, values)
  // Match the caller's projection as well as workspace membership.
  const target = await run<{ workspaceId: string; displayName: string }>(
    `SELECT workspace_id AS "workspaceId", display_name AS "displayName"
       FROM entities
      WHERE id = $1 AND valid_to IS NULL AND retracted_at IS NULL AND NOT scope_held
        AND ${targetGuard.sql}${access ? ` AND workspace_id = $${targetGuard.params.length + 2}` : ''}`,
    [entityId, ...targetGuard.params, ...(access ? [access.workspaceId] : [])],
  )
  if (target.rows.length === 0) return { kind: 'not_found' }
  const { workspaceId, displayName } = target.rows[0]

  // Self-alias check — adding an entity's own display_name as alias is
  // a no-op (lookups already match display_name). Still allowed so
  // callers don't have to special-case; just don't store the redundancy.
  if (displayName.trim().toLowerCase() === normalized) {
    const fresh = await run<EntityRow>(
      `SELECT ${FULL_SELECT} FROM entities WHERE id = $1 AND valid_to IS NULL
        AND retracted_at IS NULL AND NOT scope_held AND ${targetGuard.sql}`,
      [entityId, ...targetGuard.params],
    )
    return fresh.rows[0] ? { kind: 'ok', entity: toEntity(fresh.rows[0]) } : { kind: 'not_found' }
  }

  // Conflict check — does another live entity in this workspace already
  // claim this alias (or have it as its display_name)? GIN-indexed.
  const conflictGuard = entitySourceGuard(actorUserId, access, 'read', 4)
  const conflict = await run<{ id: string }>(
    `SELECT id FROM entities
      WHERE workspace_id = $1
        AND id <> $2
        AND valid_to IS NULL AND retracted_at IS NULL AND NOT scope_held
        AND ${conflictGuard.sql}
        AND (lower(display_name) = $3 OR $3 = ANY(aliases))
      LIMIT 1`,
    [workspaceId, entityId, normalized, ...conflictGuard.params],
  )
  if (conflict.rows.length > 0) {
    return { kind: 'conflict', conflictingEntityId: conflict.rows[0].id }
  }

  const writeGuard = entitySourceGuard(actorUserId, access, 'mutation', 3)
  // Append + dedup in a single statement so concurrent writers can't
  // race a duplicate in.
  const updated = await run<EntityRow>(
    `UPDATE entities
        SET aliases = (
              SELECT array_agg(DISTINCT a)
                FROM unnest(aliases || ARRAY[$2]::text[]) AS a
            ),
            updated_at = now()
      WHERE id = $1 AND valid_to IS NULL AND retracted_at IS NULL AND NOT scope_held
        AND ${writeGuard.sql}${access ? ` AND workspace_id = $${writeGuard.params.length + 3}` : ''}
      RETURNING ${FULL_SELECT}`,
    [entityId, normalized, ...writeGuard.params, ...(access ? [access.workspaceId] : [])],
  )
  if (updated.rows.length === 0) return { kind: 'not_found' }
  return { kind: 'ok', entity: toEntity(updated.rows[0]) }
}

export async function removeEntityAlias(
  actorUserId: string,
  entityId: string,
  alias: string,
  access?: AccessContext,
): Promise<EntityRecord | null> {
  access = entityMutationAccess(actorUserId, access)
  const normalized = alias.trim().toLowerCase()
  if (normalized.length === 0) return null
  const writeGuard = entitySourceGuard(actorUserId, access, 'mutation', 3)
  const result = await queryWithRLS<EntityRow>(
    actorUserId,
    `UPDATE entities
        SET aliases = array_remove(aliases, $2),
            updated_at = now()
      WHERE id = $1 AND valid_to IS NULL AND retracted_at IS NULL AND NOT scope_held
        AND ${writeGuard.sql}${access ? ` AND workspace_id = $${writeGuard.params.length + 3}` : ''}
      RETURNING ${FULL_SELECT}`,
    [entityId, normalized, ...writeGuard.params, ...(access ? [access.workspaceId] : [])],
  )
  if (result.rows.length === 0) return null
  return toEntity(result.rows[0])
}

export async function listEntities(
  ctx: AccessContext,
  opts: { kind?: EntityKind; limit?: number; offset?: number; asOf?: Date } = {},
): Promise<EntityListRow[]> {
  // Ceiling 5001 = the graph route's max ask (`nodeLimit + 1` at its 5000
  // cap — the +1 is the truncation sentinel). The old 200 ceiling silently
  // starved `GET /api/brain/graph` on entity-heavy workspaces: a 560-entity
  // brain rendered 200 nodes with `truncated: false` (no badge), because the
  // route never saw enough candidates to know the cap had tripped.
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 5001)
  const offset = Math.max(opts.offset ?? 0, 0)
  const ap = buildAccessPredicate(ctx)
  const asOfIdx = ap.nextIdx
  const limIdx = ap.nextIdx + 1
  const offIdx = ap.nextIdx + 2
  const values: unknown[] = [...ap.params, opts.asOf ?? null, limit, offset]
  let kindFilter = ''
  if (opts.kind) {
    values.push(opts.kind)
    kindFilter = `AND kind = $${values.length}`
  }
  // `queryGated`, not `queryWithRLS`: a non-member synthetic principal (the
  // `assistant-full` public lane) sets `ctx.systemRead` and reads system-side
  // with `ap.sql` as the whole gate. Every other caller leaves it unset and
  // keeps member RLS exactly as before. See AccessContext.systemRead.
  const result = await queryGated<EntityCompactRow>(
    ctx,
    `SELECT ${COMPACT_SELECT} FROM entities
     WHERE ${ap.sql}
       AND valid_from <= COALESCE($${asOfIdx}::timestamptz, now())
       AND (valid_to IS NULL OR valid_to > COALESCE($${asOfIdx}::timestamptz, now()))
       ${kindFilter}
     ORDER BY updated_at DESC
     LIMIT $${limIdx} OFFSET $${offIdx}`,
    values,
  )
  return result.rows.map(toEntityListRow)
}

/**
 * In-place entity update by id, matched under the caller's viewer
 * projection (read/write symmetry — the write-path half of the
 * "access-scoped" rule in `docs/architecture/features/crm.md`): a
 * caller must never patch a row that reads hide from them, or one
 * member's write mutates another principal's private record while
 * every list/get correctly hides it (the 2026-07-05 dedupe incident's
 * surviving write sibling).
 *
 * `access` present → the full universal access predicate is embedded in
 * the UPDATE's WHERE. All callers also check current member Team reach,
 * clearance and private-user visibility using the bound authenticated actor,
 * including legacy user-only callers and owner-pool composed transactions.
 */
/** Restriction-only field admission; ordinary row/scope admission remains mandatory. */
export async function assertNativeEntityFieldWrites(
  actorUserId: string, id: string, fields: EntityUpdateFields,
  transactionClient?: pg.PoolClient, fieldIntent?: readonly string[],
): Promise<void> {
  if (fields.displayName === undefined && fields.canonicalId === undefined && fields.attributes === undefined && !fieldIntent?.length) return
  const sql = 'SELECT application_native_entity_field_writes_allowed($1,$2::jsonb,$3::text[]) AS allowed'
  const values = [id, JSON.stringify(fields), fieldIntent ?? null]
  const result = transactionClient ? await transactionClient.query<{ allowed: boolean }>(sql, values)
    : await queryWithRLS<{ allowed: boolean }>(actorUserId, sql, values)
  if (result.rows[0]?.allowed !== true) throw new ApplicationPlatformError('access_unavailable', 'The current native write fields are unavailable.')
}

export async function updateEntity(
  actorUserId: string, id: string, fields: EntityUpdateFields, access?: AccessContext,
  transactionClient?: pg.PoolClient, operation?: { expectedVersion?: string; fieldIntent?: readonly string[] },
): Promise<EntityRecord | null> {
  assertEntityInputFrame(entityPatchInput,fields)
  if(hasUnsafeNativeAmount(fields.attributes) && !transactionClient) {
    const client=await getAppPool().connect()
    try {
      await client.query('BEGIN');await applyRLSGucs(client,actorUserId)
      const result=await updateEntity(actorUserId,id,fields,access,client,operation)
      await client.query('COMMIT');return result
    } catch(error) {await client.query('ROLLBACK').catch(()=>{});throw error}
    finally {client.release()}
  }
  await assertNativeEntityFieldWrites(actorUserId, id, fields, transactionClient, operation?.fieldIntent)
  if (operation?.fieldIntent === undefined) return updateEntityMutation(actorUserId, id, fields, access, transactionClient, operation)
  const client = transactionClient ?? await getAppPool().connect()
  let previous = ''
  try {
    if (!transactionClient) { await client.query('BEGIN'); await applyRLSGucs(client, actorUserId) }
    const source = (await client.query<{ workspace_id: string; kind: string }>(
      'SELECT workspace_id,kind FROM entities WHERE id=$1', [id])).rows[0]
    if (!source) { if (!transactionClient) await client.query('COMMIT'); return null }
    previous = (await client.query<{ intent: string | null }>(
      "SELECT current_setting('app.native_entity_write_intent',true) AS intent")).rows[0]?.intent ?? ''
    await client.query("SELECT set_config('app.native_entity_write_intent',$1,true)", [JSON.stringify({
      workspaceId: source.workspace_id, typeKey: source.kind, id, fields: operation.fieldIntent,
    })])
    const result = await updateEntityMutation(actorUserId, id, fields, access, client, operation)
    await client.query("SELECT set_config('app.native_entity_write_intent',$1,true)", [previous])
    if (!transactionClient) await client.query('COMMIT')
    return result
  } catch (error) {
    if (!transactionClient) await client.query('ROLLBACK').catch(() => {})
    else await client.query("SELECT set_config('app.native_entity_write_intent',$1,true)", [previous]).catch(() => {})
    throw error
  } finally { if (!transactionClient) client.release() }
}

async function updateEntityMutation(
  actorUserId: string,
  id: string,
  fields: EntityUpdateFields,
  access?: AccessContext,
  transactionClient?: pg.PoolClient,
  operation?: { expectedVersion?: string; fieldIntent?: readonly string[] },
): Promise<EntityRecord | null> {
  access = entityMutationAccess(actorUserId, access)
  if(hasUnsafeNativeAmount(fields.attributes)) {
    if(!transactionClient) throw new Error('A canonical amount check requires its source transaction.')
    const guard=entitySourceGuard(actorUserId,access,'mutation',2)
    const source=(await transactionClient.query<{kind:string}>(`SELECT kind FROM entities WHERE id=$1 AND valid_to IS NULL
      AND retracted_at IS NULL AND NOT scope_held AND ${guard.sql} FOR UPDATE`,[id,...guard.params])).rows[0]
    if(!source) return null
    if(source.kind==='deal') throw new ApplicationPlatformError('invalid_value','Use an exact decimal string for this native amount.')
  }
  if (operation?.expectedVersion !== undefined) {
    if (!/^[1-9]\d*$/.test(operation.expectedVersion)) throw new ApplicationPlatformError('record_version_conflict','A valid expected source version is required.')
    if (!transactionClient) {
      const client=await getAppPool().connect()
      try {
        await client.query('BEGIN');await applyRLSGucs(client,actorUserId)
        const updated=await updateEntity(actorUserId,id,fields,access,client,operation)
        await client.query('COMMIT');return updated
      } catch (error) { await client.query('ROLLBACK').catch(()=>{});throw error }
      finally { client.release() }
    }
    const guard=entitySourceGuard(actorUserId,access,'mutation',2)
    const current=await transactionClient.query<{ version: string }>(`SELECT scope_version::text AS version FROM entities
      WHERE id=$1 AND valid_to IS NULL AND retracted_at IS NULL AND NOT scope_held AND ${guard.sql} FOR UPDATE`,[id,...guard.params])
    if (!current.rows[0]) return null
    if (current.rows[0].version!==operation.expectedVersion) throw new ApplicationPlatformError('record_version_conflict','The canonical source version changed.')
  }
  if (access) assertExecutionResourceScope({ workspaceId: access.workspaceId,
    userId: null, assistantId: null, sensitivity: 'public',
    compartments: fields.inheritCompartments ?? [], projectIds: fields.inheritProjectIds ?? [] }, 'mutation', access)
  const sets: string[] = []
  const values: unknown[] = []
  let idx = 1
  let destinationCompartments = 'entities.compartments'

  if (fields.displayName !== undefined) {
    sets.push(`display_name = $${idx++}`)
    values.push(fields.displayName)
  }
  if (fields.canonicalId !== undefined) {
    sets.push(`canonical_id = $${idx++}`)
    values.push(fields.canonicalId)
  }
  if (fields.attributes !== undefined) {
    if (operation?.fieldIntent !== undefined) {
      sets.push(`attributes = application_merge_native_entity_attributes(entities.attributes,$${idx++}::jsonb,$${idx++}::text[])`)
      values.push(JSON.stringify(fields.attributes),operation.fieldIntent)
    } else {
      sets.push(`attributes = $${idx++}::jsonb`)
      values.push(JSON.stringify(fields.attributes))
    }
  }
  if (fields.sensitivity !== undefined) {
    sets.push(`sensitivity = CASE WHEN sensitivity_rank($${idx}) > sensitivity_rank(sensitivity) THEN $${idx} ELSE sensitivity END`)
    idx++
    values.push(fields.sensitivity)
  }
  if (fields.verifiedByUserId !== undefined) {
    sets.push(`verified_by_user_id = $${idx++}`)
    values.push(fields.verifiedByUserId)
  }
  if (fields.verifiedAt !== undefined) {
    sets.push(`verified_at = $${idx++}`)
    values.push(fields.verifiedAt)
  }
  if (fields.inheritCompartments !== undefined) {
    destinationCompartments = `(entities.compartments || $${idx}::text[])`
    sets.push(`compartments = ARRAY(SELECT DISTINCT unnest(compartments || $${idx++}::text[]) ORDER BY 1)`)
    values.push(fields.inheritCompartments)
  }
  if (fields.inheritProjectIds !== undefined) {
    sets.push(`project_ids = ARRAY(SELECT DISTINCT unnest(project_ids || $${idx++}::uuid[]) ORDER BY 1)`)
    values.push(fields.inheritProjectIds)
  }

  if (sets.length === 0) {
    const guard = entitySourceGuard(actorUserId, access, 'read', 2)
    const sql = `SELECT ${FULL_SELECT} FROM entities WHERE id=$1 AND valid_to IS NULL
      AND retracted_at IS NULL AND NOT scope_held AND ${guard.sql}`
    const result = transactionClient
      ? await transactionClient.query<EntityRow>(sql, [id, ...guard.params])
      : await queryWithRLS<EntityRow>(actorUserId, sql, [id, ...guard.params])
    return result.rows[0] ? toEntity(result.rows[0]) : null
  }

  sets.push('updated_at = now()')
  values.push(id)

  const guard = entitySourceGuard(actorUserId, access, 'mutation', idx + 1)
  values.push(...guard.params)
  const memberParam = guard.nextIdx - 1

  const sql = `UPDATE entities
        SET ${sets.join(', ')}
      WHERE id = $${idx}
        AND valid_to IS NULL AND retracted_at IS NULL AND NOT scope_held
        AND ${guard.sql}
        AND (effective_member_team_compartments($${memberParam},entities.workspace_id) IS NULL
          OR ${destinationCompartments} <@ effective_member_team_compartments($${memberParam},entities.workspace_id))
      RETURNING ${FULL_SELECT}`
  if (fields.sensitivity !== undefined) {
    const client = transactionClient ?? await getAppPool().connect()
    try {
      if (!transactionClient) { await client.query('BEGIN'); await applyRLSGucs(client,actorUserId) }
      const source = entitySourceGuard(actorUserId,access,'mutation',2)
      const current = await client.query<{sensitivity:Sensitivity}>(
        `SELECT sensitivity FROM entities WHERE id=$1 AND valid_to IS NULL AND retracted_at IS NULL
          AND NOT scope_held AND ${source.sql} FOR UPDATE`,[id,...source.params])
      if (!current.rows[0]) {
        if (!transactionClient) await client.query('COMMIT')
        return null
      }
      if (maxSensitivity(current.rows[0].sensitivity,fields.sensitivity) !== fields.sensitivity) {
        throw Object.assign(new Error('Lowering sensitivity requires an audited release.'),{code:'scope_declassification_required'})
      }
      const updated = await client.query<EntityRow>(sql,values)
      if (!transactionClient) await client.query('COMMIT')
      return updated.rows[0] ? toEntity(updated.rows[0]) : null
    } catch (error) {
      if (!transactionClient) await client.query('ROLLBACK').catch(()=>{})
      throw error
    } finally { if (!transactionClient) client.release() }
  }
  const result = transactionClient
    ? await transactionClient.query<EntityRow>(sql, values)
    : await queryWithRLS<EntityRow>(actorUserId, sql, values)
  if (result.rows.length === 0) return null
  return toEntity(result.rows[0])
}

/**
 * Bi-temporal supersession of a currently-valid entity row.
 *
 * Closes the old row (`valid_to = now()`, `superseded_by = <new id>`)
 * and inserts a fresh row with the merged attributes. Both writes run in
 * one transaction so a reader never sees zero or two live rows for the
 * identity. Mirrors the `tasks.ts` / `crm.ts` supersession pattern.
 *
 * `kind`, `display_name`, `canonical_id`, the visibility double, and the
 * trust signals carry forward from the old row unless the patch
 * overrides them. The new row's `source_episode_id` is the triggering
 * Episode (data-model.md §Provenance pattern — the new row points at the
 * Episode that changed the belief).
 *
 * Returns the new (currently-valid) row, or `null` when `id` does not
 * resolve to a live row.
 */
export async function supersedeEntity(
  actorUserId: string,
  id: string,
  patch: EntitySupersedePatch,
  transactionClient?: pg.PoolClient,
  access?: AccessContext,
): Promise<EntityRecord | null> {
  assertEntityInputFrame(entitySuccessorInput,patch)
  access = entityMutationAccess(actorUserId, access)
  const ownedClient = transactionClient ? null : await getAppPool().connect()
  const client = transactionClient ?? ownedClient!
  try {
    if (ownedClient) {
      await client.query('BEGIN')
      await applyRLSGucs(client, actorUserId)
    }
    try {
      // Discover the destination without a resource lock, then serialize policy
      // before locking the canonical predecessor (also for owner-pool callers).
      const destination = (await client.query<{ workspace_id: string }>('SELECT workspace_id FROM entities WHERE id=$1', [id])).rows[0]
      const ready = destination ? await beginEntityAdmission(client, destination.workspace_id) : false
      if (ready) await client.query('SELECT user_id FROM workspace_members WHERE workspace_id=$1 AND user_id=$2 FOR SHARE', [destination!.workspace_id, actorUserId])
      // Lock the live row so a concurrent supersede can't double-close it.
      const sourceGuard = entitySourceGuard(actorUserId, access, 'mutation', 2)
      const oldRes = await client.query<EntityRow>(
        `SELECT ${FULL_SELECT} FROM entities
          WHERE id = $1 AND valid_to IS NULL AND retracted_at IS NULL AND NOT scope_held
            AND ${sourceGuard.sql}
          FOR UPDATE`,
        [id, ...sourceGuard.params],
      )
      if (oldRes.rows.length === 0) {
        if (ownedClient) await client.query('ROLLBACK')
        return null
      }
      const old = toEntity(oldRes.rows[0])
      if(old.kind==='deal' && hasUnsafeNativeAmount(patch.attributes)) throw new ApplicationPlatformError('invalid_value','Use an exact decimal string for this native amount.')
      if (destination?.workspace_id !== old.workspaceId) throw new Error('scope_workspace_mismatch')
      const nextSensitivity = maxSensitivity(old.sensitivity, patch.sensitivity ?? old.sensitivity)
      if (patch.sensitivity !== undefined && patch.sensitivity !== nextSensitivity) {
        throw Object.assign(new Error('Lowering sensitivity requires an audited release.'),{code:'scope_declassification_required'})
      }
      if (ready) {
        if ((patch.sourceEpisodeId && patch.sourceEpisodeId !== old.sourceEpisodeId)
          || (patch.source !== undefined && patch.source !== 'user')) throw new Error('scope_evidence_missing')
        const admitted = await admitEntitySuccessor(client, actorUserId, { ...old, compartments: old.compartments ?? [], projectIds: old.projectIds ?? [] }, patch)
        patch = { ...patch, ...admitted }
      }
      const sourceScope = { ...old, compartments: old.compartments ?? [], projectIds: old.projectIds ?? [] }
      assertExecutionResourceScope(sourceScope, 'read', access)
      assertExecutionResourceScope(sourceScope, 'mutation', access)
      assertExecutionResourceScope({ ...old, sensitivity: nextSensitivity,
        compartments: unionScopeRequirements(old.compartments, patch.compartments),
        projectIds: unionScopeRequirements(old.projectIds, patch.projectIds) }, 'mutation', access)

      const insertRes = await client.query<EntityRow>(
        `INSERT INTO entities (
           kind, display_name, canonical_id, aliases, attributes, sensitivity,
           workspace_id, user_id, assistant_id,
           created_by_user_id, created_by_assistant_id, source_episode_id,
           source, verified_by_user_id, verified_at,
           compartments, project_ids,
           source_session_id,
           valid_from, valid_to, superseded_by
         )
         SELECT
           $1, $2, $3, $4::text[], $5::jsonb, $6,
           $7, $8, $9,
           $10, $11, $12,
           $13, $14, $15,
           $16::text[], $17::uuid[],
           $18,
           now(), NULL, NULL
         WHERE EXISTS(SELECT 1 FROM workspace_members WHERE workspace_id=$7 AND user_id=$19)
           AND (effective_member_team_compartments($19,$7) IS NULL
             OR $16::text[] <@ effective_member_team_compartments($19,$7))
         RETURNING ${FULL_SELECT}`,
        [
          old.kind,
          patch.displayName ?? old.displayName,
          patch.canonicalId !== undefined ? patch.canonicalId : old.canonicalId,
          // Aliases carry forward — user-curated identity data outlives
          // attribute supersession. If the new patch supplies aliases we
          // could merge here; v1 just carries the old set forward.
          old.aliases,
          JSON.stringify(patch.attributes),
          nextSensitivity,
          old.workspaceId,
          old.userId,
          old.assistantId,
          old.createdByUserId,
          old.createdByAssistantId,
          patch.sourceEpisodeId !== undefined
            ? patch.sourceEpisodeId
            : old.sourceEpisodeId,
          patch.source ?? old.source,
          old.verifiedByUserId,
          old.verifiedAt,
          unionScopeRequirements(old.compartments, patch.compartments),
          unionScopeRequirements(old.projectIds, patch.projectIds),
          // The originating conversation carries forward — supersession
          // changes the belief, not where the row came from.
          old.sourceSessionId,
          actorUserId,
        ],
      )
      const newRow = insertRes.rows[0]
      if (!newRow) throw Object.assign(new Error('The operation is outside the current access scope.'), { code: 'scope_operation_denied' })

      await client.query(
        `UPDATE entities
            SET valid_to = now(), superseded_by = $2, updated_at = now()
          WHERE id = $1 AND valid_to IS NULL`,
        [id, newRow.id],
      )

      if (ownedClient) await client.query('COMMIT')
      return toEntity(newRow)
    } catch (err) {
      if (ownedClient) await client.query('ROLLBACK')
      throw err
    }
  } finally {
    if (ownedClient) await rollbackAndRelease(client)
  }
}

/**
 * D.7 supersession audit walker — every version of an entity's chain,
 * oldest → newest by `valid_from`. Bidirectional from any id in the
 * chain (head, tail, or middle) via a recursive CTE that walks
 * `superseded_by` both directions.
 *
 * Viewer-facing variant: the anchor row is gated through
 * `buildAccessPredicate`; every row in a supersession chain shares the
 * same universal-column tuple (per D.7), so the recursive walk inherits
 * the same projection without re-checking each version. The unified
 * `getRowHistory({ primitive, row_id })` surface in `row-history-store.ts`
 * (WU-6.9) calls this from the user-facing tool.
 */
export async function getEntityHistory(ctx: AccessContext, id: string): Promise<EntityRecord[]> {
  const ap = buildAccessPredicate(ctx, { alias: 'e', startIdx: 2 })
  const result = await queryWithRLS<EntityRow>(
    ctx.userId,
    `WITH RECURSIVE chain AS (
       SELECT e.id, e.superseded_by
         FROM entities e
        WHERE e.id = $1
          AND ${ap.sql}
       UNION
       SELECT e.id, e.superseded_by
         FROM entities e, chain c
        WHERE e.id = c.superseded_by OR e.superseded_by = c.id
     )
     SELECT ${FULL_SELECT} FROM entities
      WHERE id IN (SELECT id FROM chain)
      ORDER BY valid_from ASC, created_at ASC`,
    [id, ...ap.params],
  )
  return result.rows.map(toEntity)
}

/**
 * System-level supersession audit walker — same chain semantics as
 * `getEntityHistory`, but bypasses per-viewer projection. Reserved for
 * privileged audit / D.7 surfaces (e.g. admin reconciliation).
 */
export async function getEntityHistorySystem(actorUserId: string, id: string): Promise<EntityRecord[]> {
  const result = await queryWithRLS<EntityRow>(
    actorUserId,
    `WITH RECURSIVE chain AS (
       SELECT id, superseded_by FROM entities WHERE id = $1
       UNION
       SELECT e.id, e.superseded_by
         FROM entities e, chain c
        WHERE e.id = c.superseded_by OR e.superseded_by = c.id
     )
     SELECT ${FULL_SELECT} FROM entities
      WHERE id IN (SELECT id FROM chain)
      ORDER BY valid_from ASC, created_at ASC`,
    [id],
  )
  return result.rows.map(toEntity)
}

// ── Cross-primitive rollup helpers (WU-1.8 / WU-5.2) ─────────────────
//
// Each helper walks `entity_links` to find rows of one primitive kind
// linked to the entity, then joins the primitive's table for the row
// payload. Direction-per-primitive mirrors the edge vocabulary in
// `packages/core/src/entities/edges.ts`:
//
//   memory  → entity (e.g., `mentioned`)           : INBOUND  to entity
//   task    → entity (e.g., `mentioned`)           : INBOUND  to entity
//   episode → entity (`mentioned`)                 : INBOUND  to entity
//   entity  → file   (`documented_by`)             : OUTBOUND from entity
//
// Bi-temporal predicate cascades through both endpoints of every JOIN.
// On `entity_links` it gates `retracted_at IS NULL` + `valid_from <= asOf`
// + `(valid_to IS NULL OR valid_to > asOf)`. On the primitive side,
// memories / tasks / workspace_files carry the same universal columns
// (mig 128) so they get the same predicate. Episodes are append-only
// and have no universal columns — they collapse to `ingested_at <= asOf`
// per `episodes-store.ts` ("what the system had observed by time T").
//
// `kb_chunks` count returns 0 — wiring is WU-3.7. Sensitivity ≤
// clearance projection is WS-4 (WU-4.2). RLS handles workspace
// partition today.

/** Bi-temporal predicate fragment for entity_links rows. Parameterized
 *  by the bound-parameter index so callers can compose into their
 *  own argument list. */
function linkTemporalPredicate(asOfParamIdx: number): string {
  const p = `$${asOfParamIdx}`
  return `el.retracted_at IS NULL
        AND el.valid_from <= COALESCE(${p}::timestamptz, now())
        AND (el.valid_to IS NULL OR el.valid_to > COALESCE(${p}::timestamptz, now()))`
}

/** Bi-temporal predicate fragment for a primitive row carrying the
 *  universal columns from mig 128 (`retracted_at`, `valid_from`,
 *  `valid_to`). Parameterized by SQL alias and bound-parameter index so
 *  callers compose it into their existing argument list without
 *  re-binding `asOf`. */
function primitiveTemporalPredicate(alias: string, asOfParamIdx: number): string {
  const p = `$${asOfParamIdx}`
  return `${alias}.retracted_at IS NULL
        AND ${alias}.valid_from <= COALESCE(${p}::timestamptz, now())
        AND (${alias}.valid_to IS NULL OR ${alias}.valid_to > COALESCE(${p}::timestamptz, now()))`
}

const ROLLUP_DEFAULT_LIMIT = 5

type MemoryRollupRow = {
  id: string
  summary: string
  detail: string | null
  tags: string[] | null
  sensitivity: string
  edgeType: string
  createdAt: Date
  updatedAt: Date
}

type TaskRollupRow = {
  id: string
  title: string
  status: string
  assigneeId: string | null
  due: Date | null
  tags: string[] | null
  edgeType: string
  createdAt: Date
  updatedAt: Date
}

type FileRollupRow = {
  id: string
  path: string
  name: string
  title: string | null
  mime: string
  sensitivity: string
  tags: string[] | null
  edgeType: string
  createdAt: Date
  updatedAt: Date
}

type EpisodeRollupRow = {
  id: string
  sourceKind: string
  occurredAt: Date
  ingestedAt: Date
  status: string
  summaryText: string | null
  sensitivity: string
  edgeType: string
  createdAt: Date
}

async function countMemoriesForEntity(
  ctx: AccessContext,
  entityId: string,
  opts: { asOf?: Date } = {},
): Promise<number> {
  const ap = buildMemoryAccessPredicate(ctx, { alias: 'm', startIdx: 3 })
  const result = await queryWithRLS<{ n: string }>(
    ctx.userId,
    `SELECT COUNT(*)::text AS n
       FROM entity_links el
       JOIN memories m ON m.id = el.source_id
      WHERE el.source_kind = 'memory'
        AND el.target_kind = 'entity'
        AND el.target_id = $2
        AND ${ap.sql}
        AND ${linkTemporalPredicate(1)}
        AND ${primitiveTemporalPredicate('m', 1)}`,
    [opts.asOf ?? null, entityId, ...ap.params],
  )
  return Number(result.rows[0]?.n ?? 0)
}

async function getRecentMemoriesForEntity(
  ctx: AccessContext,
  entityId: string,
  opts: { asOf?: Date; limit?: number } = {},
): Promise<MemoryRollupRow[]> {
  const limit = Math.min(Math.max(opts.limit ?? ROLLUP_DEFAULT_LIMIT, 1), 100)
  const ap = buildMemoryAccessPredicate(ctx, { alias: 'm', startIdx: 3 })
  const limIdx = ap.nextIdx
  const result = await queryWithRLS<MemoryRollupRow>(
    ctx.userId,
    `SELECT m.id,
            m.summary,
            m.detail,
            m.tags,
            m.sensitivity,
            el.edge_type AS "edgeType",
            m.created_at AS "createdAt",
            m.updated_at AS "updatedAt"
       FROM entity_links el
       JOIN memories m ON m.id = el.source_id
      WHERE el.source_kind = 'memory'
        AND el.target_kind = 'entity'
        AND el.target_id = $2
        AND ${ap.sql}
        AND ${linkTemporalPredicate(1)}
        AND ${primitiveTemporalPredicate('m', 1)}
      ORDER BY el.created_at DESC
      LIMIT $${limIdx}`,
    [opts.asOf ?? null, entityId, ...ap.params, limit],
  )
  return result.rows
}

async function countOpenTasksForEntity(
  ctx: AccessContext,
  entityId: string,
  opts: { asOf?: Date } = {},
): Promise<number> {
  const ap = buildAccessPredicate(ctx, { alias: 't', startIdx: 3 })
  const result = await queryWithRLS<{ n: string }>(
    ctx.userId,
    `SELECT COUNT(*)::text AS n
       FROM entity_links el
       JOIN tasks t ON t.id = el.source_id
      WHERE el.source_kind = 'task'
        AND el.target_kind = 'entity'
        AND el.target_id = $2
        AND ${ap.sql}
        AND t.status NOT IN ('done', 'archived')
        AND ${linkTemporalPredicate(1)}
        AND ${primitiveTemporalPredicate('t', 1)}`,
    [opts.asOf ?? null, entityId, ...ap.params],
  )
  return Number(result.rows[0]?.n ?? 0)
}

async function getOpenTasksForEntity(
  ctx: AccessContext,
  entityId: string,
  opts: { asOf?: Date; limit?: number } = {},
): Promise<TaskRollupRow[]> {
  const limit = Math.min(Math.max(opts.limit ?? ROLLUP_DEFAULT_LIMIT, 1), 100)
  const ap = buildAccessPredicate(ctx, { alias: 't', startIdx: 3 })
  const limIdx = ap.nextIdx
  const result = await queryWithRLS<TaskRollupRow>(
    ctx.userId,
    `SELECT t.id,
            t.title,
            t.status,
            t.assignee_id AS "assigneeId",
            t.due,
            t.tags,
            el.edge_type AS "edgeType",
            t.created_at AS "createdAt",
            t.updated_at AS "updatedAt"
       FROM entity_links el
       JOIN tasks t ON t.id = el.source_id
      WHERE el.source_kind = 'task'
        AND el.target_kind = 'entity'
        AND el.target_id = $2
        AND ${ap.sql}
        AND t.status NOT IN ('done', 'archived')
        AND ${linkTemporalPredicate(1)}
        AND ${primitiveTemporalPredicate('t', 1)}
      ORDER BY el.created_at DESC
      LIMIT $${limIdx}`,
    [opts.asOf ?? null, entityId, ...ap.params, limit],
  )
  return result.rows
}

async function countFilesForEntity(
  ctx: AccessContext,
  entityId: string,
  opts: { asOf?: Date } = {},
): Promise<number> {
  const ap = buildAccessPredicate(ctx, { alias: 'f', startIdx: 3 })
  const result = await queryWithRLS<{ n: string }>(
    ctx.userId,
    `SELECT COUNT(*)::text AS n
       FROM entity_links el
       JOIN workspace_files f ON f.id = el.target_id
      WHERE el.source_kind = 'entity'
        AND el.source_id = $2
        AND el.target_kind = 'file'
        AND ${ap.sql}
        AND ${linkTemporalPredicate(1)}
        AND ${primitiveTemporalPredicate('f', 1)}`,
    [opts.asOf ?? null, entityId, ...ap.params],
  )
  return Number(result.rows[0]?.n ?? 0)
}

async function getRecentFilesForEntity(
  ctx: AccessContext,
  entityId: string,
  opts: { asOf?: Date; limit?: number } = {},
): Promise<FileRollupRow[]> {
  const limit = Math.min(Math.max(opts.limit ?? ROLLUP_DEFAULT_LIMIT, 1), 100)
  const ap = buildAccessPredicate(ctx, { alias: 'f', startIdx: 3 })
  const limIdx = ap.nextIdx
  const result = await queryWithRLS<FileRollupRow>(
    ctx.userId,
    `SELECT f.id,
            f.path,
            f.name,
            f.title,
            f.mime,
            f.sensitivity,
            f.tags,
            el.edge_type AS "edgeType",
            f.created_at AS "createdAt",
            f.updated_at AS "updatedAt"
       FROM entity_links el
       JOIN workspace_files f ON f.id = el.target_id
      WHERE el.source_kind = 'entity'
        AND el.source_id = $2
        AND el.target_kind = 'file'
        AND ${ap.sql}
        AND ${linkTemporalPredicate(1)}
        AND ${primitiveTemporalPredicate('f', 1)}
      ORDER BY el.created_at DESC
      LIMIT $${limIdx}`,
    [opts.asOf ?? null, entityId, ...ap.params, limit],
  )
  return result.rows
}

// Episodes use the canonical `mentioned` edge with `source_kind='episode'`
// → INBOUND to entity (matches the memory / task pattern). Episodes are
// append-only and carry no `valid_from`/`valid_to` — the temporal
// predicate on the primitive side collapses to `e.ingested_at <= asOf`
// ("what the system had observed by time T"). Universal projection still
// applies because mig 129 gave episodes the (workspace_id, user_id,
// assistant_id, sensitivity) tuple.
async function countEpisodesForEntity(
  ctx: AccessContext,
  entityId: string,
  opts: { asOf?: Date } = {},
): Promise<number> {
  const ap = buildAccessPredicate(ctx, { alias: 'e', startIdx: 3 })
  const result = await queryWithRLS<{ n: string }>(
    ctx.userId,
    `SELECT COUNT(*)::text AS n
       FROM entity_links el
       JOIN episodes e ON e.id = el.source_id
      WHERE el.source_kind = 'episode'
        AND el.target_kind = 'entity'
        AND el.target_id = $2
        AND ${ap.sql}
        AND e.ingested_at <= COALESCE($1::timestamptz, now())
        AND ${linkTemporalPredicate(1)}`,
    [opts.asOf ?? null, entityId, ...ap.params],
  )
  return Number(result.rows[0]?.n ?? 0)
}

async function getRecentEpisodesForEntity(
  ctx: AccessContext,
  entityId: string,
  opts: { asOf?: Date; limit?: number } = {},
): Promise<EpisodeRollupRow[]> {
  const limit = Math.min(Math.max(opts.limit ?? ROLLUP_DEFAULT_LIMIT, 1), 100)
  const ap = buildAccessPredicate(ctx, { alias: 'e', startIdx: 3 })
  const limIdx = ap.nextIdx
  const result = await queryWithRLS<EpisodeRollupRow>(
    ctx.userId,
    `SELECT e.id,
            e.source_kind  AS "sourceKind",
            e.occurred_at  AS "occurredAt",
            e.ingested_at  AS "ingestedAt",
            e.status,
            e.summary_text AS "summaryText",
            e.sensitivity,
            el.edge_type   AS "edgeType",
            e.created_at   AS "createdAt"
       FROM entity_links el
       JOIN episodes e ON e.id = el.source_id
      WHERE el.source_kind = 'episode'
        AND el.target_kind = 'entity'
        AND el.target_id = $2
        AND ${ap.sql}
        AND e.ingested_at <= COALESCE($1::timestamptz, now())
        AND ${linkTemporalPredicate(1)}
      ORDER BY el.created_at DESC
      LIMIT $${limIdx}`,
    [opts.asOf ?? null, entityId, ...ap.params, limit],
  )
  return result.rows
}

// TODO(WS-3 WU-3.7): wire to `kb_chunks` for the rollup. The table
// itself ships in mig 132, but rollup wiring is explicitly part of
// WU-3.7 — keep the stub so this WU stays scoped to entities-store.
// No embedded section per the spec — `kb_chunk_count` lives in
// `summary` only.
async function countKbChunksForEntity(): Promise<number> {
  return 0
}

/**
 * UUID rollups may inspect a retired identity, but only under the current
 * viewer projection. Ordinary point/name reads keep their temporal contract.
 * Metadata is enough for each hop; fetch the final payload only after the
 * entire visible chain has been admitted.
 */
async function resolveMergedEntityIdentity(
  ctx: AccessContext,
  id: string,
  opts: GetEntityOpts,
): Promise<Pick<EntityRollup, 'entity' | 'followedSupersession'> | null> {
  const asOf = opts.asOf ?? new Date()
  const ap = buildAccessPredicate(ctx, { startIdx: 3 })
  const visibleIdentity = `id = $1 AND valid_from <= $2::timestamptz
    AND retracted_at IS NULL AND NOT scope_held AND ${ap.sql}`
  const visited = new Set<string>()
  let currentId = id
  let followedSupersession: EntityRollup['followedSupersession']

  for (let links = 0; ; links++) {
    if (visited.has(currentId)) return null
    visited.add(currentId)
    const result = await queryWithRLS<Pick<EntityRow, 'id' | 'workspaceId' | 'validTo' | 'supersededBy'> & {
      validToToken: string | null; retired: boolean
    }>(
      ctx.userId,
      `SELECT id,workspace_id AS "workspaceId",valid_to AS "validTo",superseded_by AS "supersededBy",
         valid_to::text AS "validToToken",
         (valid_to IS NOT NULL AND valid_to <= $2::timestamptz) AS retired
       FROM entities WHERE ${visibleIdentity}`,
      [currentId, asOf, ...ap.params],
    )
    const row = result.rows[0]
    if (!row || row.workspaceId !== ctx.workspaceId) return null

    // A legacy live pointer has no retirement time. Preserve its existing
    // redirect behavior; a dated merge is effective only at/after valid_to.
    const follows = !opts.strictIdentity && row.supersededBy
      && (row.validTo === null || row.retired)
    if (follows) {
      if (links >= 64) return null
      followedSupersession = { fromId: row.id, toId: row.supersededBy!, supersededAt: row.validTo }
      currentId = row.supersededBy!
      continue
    }
    // A retired terminal row is a miss, except for explicitly authorized
    // no-follow reads. A future link still represents this predecessor.
    if (!opts.strictIdentity && row.retired) return null

    // Recheck the current projection and the resolved identity at payload
    // read time. Keep PostgreSQL's microsecond precision in the identity
    // token; JS Date is retained only for the existing breadcrumb output.
    const payload = await queryWithRLS<EntityRow>(ctx.userId,
      `SELECT ${FULL_SELECT} FROM entities WHERE ${visibleIdentity}
       AND valid_to IS NOT DISTINCT FROM $${ap.nextIdx}::timestamptz
       AND superseded_by IS NOT DISTINCT FROM $${ap.nextIdx + 1}::uuid`,
      [currentId, asOf, ...ap.params, row.validToToken, row.supersededBy],
    )
    const final = payload.rows[0]
    if (!final || final.workspaceId !== ctx.workspaceId) return null
    return { entity: toEntity(final), ...(followedSupersession ? { followedSupersession } : {}) }
  }
}

async function getEntityRollup(
  deps: { entityLinks: EntityLinksStore },
  ctx: AccessContext,
  idOrName: string,
  opts: GetEntityOpts = {},
): Promise<EntityRollup | null> {
  const isUuid = UUID_RE.test(idOrName)
  const identity = isUuid ? await resolveMergedEntityIdentity(ctx, idOrName, opts) : null
  let entity: EntityRecord | null = isUuid
    ? identity?.entity ?? null
    : await findEntityByName(ctx, idOrName, { asOf: opts.asOf })

  if (!entity) return null

  // Defensive workspace guard. RLS + buildAccessPredicate are the
  // primary gates; this catches the cross-workspace UUID-lookup case
  // explicitly so the caller doesn't get a row from a foreign workspace
  // even if a future predicate change loosens the projection.
  if (entity.workspaceId !== ctx.workspaceId) return null

  let followedSupersession = identity?.followedSupersession
  if (!isUuid && !opts.strictIdentity && entity.supersededBy) {
    const target = await getEntityById(ctx, entity.supersededBy, { asOf: opts.asOf })
    if (target) {
      followedSupersession = {
        fromId: entity.id,
        toId: target.id,
        supersededAt: entity.validTo,
      }
      entity = target
    }
  }

  const edgeLimit = opts.edgeLimit ?? 10
  const targetEntityId = entity.id
  const asOf = opts.asOf

  const [
    edgeCount,
    edgesOutbound,
    edgesInbound,
    memoryCount,
    recentMemory,
    openTaskCount,
    openTasks,
    fileCount,
    files,
    episodeCount,
    recentEpisodes,
    kbChunkCount,
  ] = await Promise.all([
    deps.entityLinks.countForEntity(ctx, targetEntityId, { asOf }),
    deps.entityLinks.walkOutbound(ctx, 'entity', targetEntityId, {
      asOf,
      limit: edgeLimit,
    }),
    deps.entityLinks.walkInbound(ctx, 'entity', targetEntityId, {
      asOf,
      limit: edgeLimit,
    }),
    countMemoriesForEntity(ctx, targetEntityId, { asOf }),
    getRecentMemoriesForEntity(ctx, targetEntityId, { asOf }),
    countOpenTasksForEntity(ctx, targetEntityId, { asOf }),
    getOpenTasksForEntity(ctx, targetEntityId, { asOf }),
    countFilesForEntity(ctx, targetEntityId, { asOf }),
    getRecentFilesForEntity(ctx, targetEntityId, { asOf }),
    countEpisodesForEntity(ctx, targetEntityId, { asOf }),
    getRecentEpisodesForEntity(ctx, targetEntityId, { asOf }),
    countKbChunksForEntity(),
  ])

  // `edge_count` already includes both directions (entity-links-store's
  // `countForEntity` ORs the endpoints). Mirror that on the embedded
  // list: merge outbound + inbound, dedupe by id (self-loops would
  // otherwise double-count), sort by createdAt desc, cap to edgeLimit.
  const seenEdgeIds = new Set<string>()
  const edges = [...edgesOutbound, ...edgesInbound]
    .filter((e) => {
      if (seenEdgeIds.has(e.id)) return false
      seenEdgeIds.add(e.id)
      return true
    })
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
    .slice(0, edgeLimit)

  const summary: EntityRollupSummary = {
    edge_count: edgeCount,
    memory_count: memoryCount,
    episode_count: episodeCount,
    open_task_count: openTaskCount,
    file_count: fileCount,
    kb_chunk_count: kbChunkCount,
  }

  const embedded: EntityRollupEmbedded = {
    edges,
    recent_episodes: recentEpisodes,
    recent_memory: recentMemory,
    open_tasks: openTasks,
    files,
  }

  const rollup: EntityRollup = {
    entity,
    summary,
    embedded,
  }
  if (followedSupersession) rollup.followedSupersession = followedSupersession
  return rollup
}

// ── Kind reclassification / CRM promotion ───────────────────────────
//
// The brain-inbox detail panel exposes "change type" to users who notice
// the extractor mis-classified an entity (the canonical case: a company
// extracted as `kind='product'` because the chat phrased it like one).
// Two distinct paths, both entities-only since the CRM unification
// (mig 296 dropped the contacts/companies/deals companion tables):
//
//   1. NON-CRM kind change — direct UPDATE on entities.kind. Allowed
//      between any pair of non-CRM kinds (product, project, topic,
//      event, tenant.* namespaces). Cheap.
//
//   2. CRM PROMOTION — entity goes to kind='person'|'company'|'deal'.
//      Typed CRM fields (email/phone/domain/stage/amount/closeDate)
//      merge into `attributes`, and `canonical_id` picks up the natural
//      key (email for person, domain for company). One UPDATE inside a
//      row-locked transaction so a concurrent promote/supersede can't
//      race.
//
// Demote-from-CRM (e.g. company → product) is intentionally NOT
// supported here. Users who want to drop the CRM specialization retract
// through the corrections surface; reclassifying the entity afterwards
// then goes through path 1.

export type ReclassifyEntityKindParams = {
  /** Target kind. Must NOT be a CRM-specialized kind. */
  kind: EntityKind
}

export type ReclassifiedEntityRecord = EntityRecord & {
  /** Kind captured while the admitted source row was locked. */
  previousKind: EntityKind
  /** False for an authorized no-op; even no-ops must pass mutation authority. */
  changed: boolean
}

/**
 * Path 1 — direct kind change between non-CRM kinds. CRM targets are
 * rejected upstream (route validation) and must go through
 * `promoteEntityToCrm` instead, so typed attributes + canonical_id land.
 * Returns `null` when the entity doesn't exist / isn't live / belongs
 * to a workspace the actor can't see.
 */
export async function reclassifyEntityKind(
  actorUserId: string,
  id: string,
  params: ReclassifyEntityKindParams,
  access?: AccessContext,
  transactionClient?: pg.PoolClient,
): Promise<ReclassifiedEntityRecord | null> {
  if (params.kind === 'person' || params.kind === 'company' || params.kind === 'deal') {
    throw new Error(`Reclassifying to '${params.kind}' requires CRM promotion.`)
  }
  access = entityMutationAccess(actorUserId, access)
  const ownedClient = transactionClient ? null : await getAppPool().connect()
  const client = transactionClient ?? ownedClient!
  try {
    if (ownedClient) {
      await client.query('BEGIN')
      await applyRLSGucs(client, actorUserId)
    }
    try {
      const lockGuard = entitySourceGuard(actorUserId, access, 'mutation', 2)
      const locked = await client.query<EntityRow>(
        `SELECT ${FULL_SELECT} FROM entities
          WHERE id = $1 AND valid_to IS NULL AND retracted_at IS NULL AND NOT scope_held
            AND ${lockGuard.sql}
          FOR UPDATE`,
        [id, ...lockGuard.params],
      )
      if (!locked.rows[0]) {
        if (ownedClient) await client.query('COMMIT')
        return null
      }
      const before = toEntity(locked.rows[0])
      if (before.kind === 'person' || before.kind === 'company' || before.kind === 'deal') {
        throw new Error(`Entity is already CRM-specialized as '${before.kind}'.`)
      }
      if (before.kind === params.kind) {
        if (ownedClient) await client.query('COMMIT')
        return Object.assign(before, { previousKind: before.kind, changed: false })
      }

      const writeGuard = entitySourceGuard(actorUserId, access, 'mutation', 3)
      const updated = await client.query<EntityRow>(
        `UPDATE entities
            SET kind = $1, updated_at = now()
          WHERE id = $2 AND valid_to IS NULL AND retracted_at IS NULL AND NOT scope_held
            AND ${writeGuard.sql}
          RETURNING ${FULL_SELECT}`,
        [params.kind, id, ...writeGuard.params],
      )
      if (!updated.rows[0]) {
        if (ownedClient) await client.query('ROLLBACK')
        return null
      }
      if (ownedClient) await client.query('COMMIT')
      return Object.assign(toEntity(updated.rows[0]), { previousKind: before.kind, changed: true })
    } catch (error) {
      if (ownedClient) await client.query('ROLLBACK').catch(() => {})
      throw error
    }
  } finally {
    if (ownedClient) await rollbackAndRelease(client)
  }
}

export type PromoteEntityToCrmParams = {
  /** Target CRM kind. */
  kind: 'person' | 'company' | 'deal'
  /** Name override. Defaults to the entity's current display_name. */
  name?: string
  // Common across all kinds.
  tags?: string[]
  // Company-specific.
  domain?: string | null
  // Contact-specific (kind='person').
  email?: string | null
  phone?: string | null
  companyId?: string | null
  // Deal-specific.
  stage?: 'lead' | 'qualified' | 'proposal' | 'negotiation' | 'won' | 'lost'
  amount?: number | null
  closeDate?: Date | null
  contactId?: string | null
}

type PromotionReference = Pick<
  EntityRecord,
  'id' | 'kind' | 'userId' | 'assistantId' | 'sensitivity' | 'compartments' | 'projectIds'
>

async function lockPromotionReference(
  client: pg.PoolClient,
  actorUserId: string,
  access: AccessContext | undefined,
  id: string,
  kind: 'company' | 'person',
): Promise<PromotionReference> {
  const guard = entitySourceGuard(actorUserId, access, 'mutation', 2)
  const result = await client.query<EntityRow>(
    `SELECT ${FULL_SELECT} FROM entities
      WHERE id = $1 AND valid_to IS NULL AND retracted_at IS NULL AND NOT scope_held
        AND ${guard.sql}
      FOR SHARE`,
    [id, ...guard.params],
  )
  const reference = result.rows[0] ? toEntity(result.rows[0]) : null
  if (!reference) {
    throw Object.assign(new Error('The relationship cannot be used in the current scope.'), { code: 'scope_operation_denied' })
  }
  if (reference.kind !== kind || (kind === 'person' && reference.attributes.self)) {
    throw new Error(kind === 'person'
      ? 'contact_id must reference a non-self CRM person'
      : 'company_id must reference a CRM company')
  }
  return reference
}

/**
 * Path 2 — atomic CRM promotion. Flips `entities.kind` and merges the
 * typed CRM fields into `attributes` (plus `canonical_id` from the
 * natural key) in one row-locked transaction, with the actor scope SET
 * LOCAL on the connection so RLS still applies.
 *
 * Rejects:
 *   - missing / non-live entity (also covers cross-workspace: an entity
 *     outside the actor's RLS visibility reads as not found)
 *   - deals without a stage value
 *
 * Returns the updated entity (kind = target). `specializationId` is the
 * entity's own id — kept for route-shape compatibility with the
 * pre-unification API, where it was the companion row's id.
 */
export async function promoteEntityToCrm(
  actorUserId: string,
  id: string,
  params: PromoteEntityToCrmParams,
  access?: AccessContext,
  transactionClient?: pg.PoolClient,
): Promise<{ entity: EntityRecord; specializationId: string; previousKind: EntityKind }> {
  if (params.kind === 'deal' && !params.stage) {
    throw new Error("Promoting to 'deal' requires a stage value.")
  }
  if (params.amount != null && params.amount < 0) {
    throw new Error('deals_amount_check: amount must be greater than or equal to 0')
  }
  access = entityMutationAccess(actorUserId, access)
  // Build the attributes patch + canonical_id for the target kind. No
  // specialization row exists post-unification; typed fields and relationship
  // ids live together in `attributes`.
  const attrs: Record<string, unknown> = {}
  if (params.kind === 'company') {
    if (params.domain) attrs.domain = params.domain
    if (params.tags && params.tags.length) attrs.tags = params.tags
  } else if (params.kind === 'person') {
    if (params.email) attrs.email = params.email
    if (params.phone) attrs.phone = params.phone
    if (params.tags && params.tags.length) attrs.tags = params.tags
    if (params.companyId) attrs.company_id = params.companyId
  } else {
    attrs.stage = params.stage
    if (params.amount != null) attrs.amount = params.amount
    if (params.closeDate) attrs.close_date = params.closeDate.toISOString()
    if (params.tags && params.tags.length) attrs.tags = params.tags
    if (params.contactId) attrs.contact_id = params.contactId
    if (params.companyId) attrs.company_id = params.companyId
  }
  const canonical =
    params.kind === 'person'
      ? params.email ?? null
      : params.kind === 'company'
        ? params.domain ?? null
        : null

  const ownedClient = transactionClient ? null : await getAppPool().connect()
  const client = transactionClient ?? ownedClient!
  try {
    if (ownedClient) {
      await client.query('BEGIN')
      // Runs on the app pool (app_user, subject to RLS). SET LOCAL actor scope
      // reverts at COMMIT/ROLLBACK to the seeded sentinel, so no stale
      // current_user_id survives onto the pooled connection.
      await applyRLSGucs(client, actorUserId)
    }
    try {
      // Lock the entity row so a concurrent promote / supersede can't
      // race. The promotion target must be live, non-CRM, and visible
      // to the caller (FOR UPDATE inside the RLS context).
      const sourceGuard = entitySourceGuard(actorUserId, access, 'mutation', 2)
      const entityRes = await client.query<EntityRow>(
        `SELECT ${FULL_SELECT} FROM entities
          WHERE id = $1 AND valid_to IS NULL AND retracted_at IS NULL AND NOT scope_held
            AND ${sourceGuard.sql}
          FOR UPDATE`,
        [id, ...sourceGuard.params],
      )
      if (entityRes.rows.length === 0) {
        throw new Error('Entity not found or not live.')
      }
      const before = toEntity(entityRes.rows[0])
      if (before.kind === 'person' || before.kind === 'company' || before.kind === 'deal') {
        throw new Error(`Entity is already CRM-specialized as '${before.kind}'.`)
      }
      const effectiveName = params.name?.trim() || before.displayName

      const references: PromotionReference[] = []
      const requested = [
        ...(params.companyId ? [{ id: params.companyId, kind: 'company' as const }] : []),
        ...(params.contactId ? [{ id: params.contactId, kind: 'person' as const }] : []),
      ].sort((a, b) => a.id.localeCompare(b.id))
      for (const reference of requested) {
        references.push(await lockPromotionReference(client, actorUserId, access, reference.id, reference.kind))
      }
      let sensitivity = before.sensitivity
      let compartments = before.compartments
      let projectIds = before.projectIds
      for (const reference of references) {
        if ((reference.userId !== null && reference.userId !== before.userId)
          || (reference.assistantId !== null && reference.assistantId !== before.assistantId)) {
          throw Object.assign(new Error('The relationship cannot be published in this scope.'), { code: 'scope_operation_denied' })
        }
        sensitivity = maxSensitivity(sensitivity, reference.sensitivity)
        compartments = unionScopeRequirements(compartments, reference.compartments)
        projectIds = unionScopeRequirements(projectIds, reference.projectIds)
      }

      const writeGuard = entitySourceGuard(actorUserId, access, 'mutation', 9)
      const updRes = await client.query<EntityRow>(
        `UPDATE entities
            SET kind = $1,
                display_name = $2,
                canonical_id = $3,
                attributes = attributes || $4::jsonb,
                sensitivity = $5,
                compartments = $6::text[],
                project_ids = $7::uuid[],
                updated_at = now()
          WHERE id = $8 AND valid_to IS NULL AND retracted_at IS NULL AND NOT scope_held
            AND ${writeGuard.sql}
          RETURNING ${FULL_SELECT}`,
        [params.kind, effectiveName, canonical, JSON.stringify(attrs), sensitivity,
          compartments, projectIds, id, ...writeGuard.params],
      )
      if (updRes.rows.length === 0) {
        // Shouldn't happen given the FOR UPDATE above, but be defensive.
        throw new Error('Entity vanished between lock and update.')
      }
      if (ownedClient) await client.query('COMMIT')
      const entity = toEntity(updRes.rows[0])
      return { entity, specializationId: entity.id, previousKind: before.kind }
    } catch (err) {
      if (ownedClient) await client.query('ROLLBACK').catch(() => {})
      throw err
    }
  } finally {
    if (ownedClient) await rollbackAndRelease(client)
  }
}

// ── Factory ──────────────────────────────────────────────────────────

/**
 * Construct an `EntityStore` backed by PostgreSQL.
 *
 * @param deps.entityLinks  Required for the `getEntity` rollup
 *                          (edge summary + embedded edges).
 */
export function createDbEntitiesStore(deps: { entityLinks: EntityLinksStore }): EntityStore & {
  getDisplayNamesById: typeof getEntityDisplayNamesById
} {
  return {
    create: (params) => createEntity(params),
    getById: (ctx, id, opts) => getEntityById(ctx, id, opts ?? {}),
    getDisplayNamesById: getEntityDisplayNamesById,
    findByName: (ctx, displayName, opts) =>
      findEntityByName(ctx, displayName, opts ?? {}),
    findByNameSystem: (actorUserId, workspaceId, displayName, opts) =>
      findEntityByNameSystem(actorUserId, workspaceId, displayName, opts ?? {}),
    findByCanonicalId: (ctx, canonicalId, opts) =>
      findEntitiesByCanonicalId(ctx, canonicalId, opts ?? {}),
    findByCanonicalIdSystem: (actorUserId, workspaceId, canonicalId, opts) =>
      findEntitiesByCanonicalIdSystem(actorUserId, workspaceId, canonicalId, opts ?? {}),
    listForWorkspace: (ctx, opts) => listEntities(ctx, opts ?? {}),
    findDuplicateClustersSystem: (actorUserId, workspaceId, opts, access) =>
      findEntityDuplicateClustersSystem(actorUserId, workspaceId, opts ?? {}, access),
    findCrossKindDuplicateClustersSystem: (actorUserId, workspaceId, opts, access) =>
      findCrossKindDuplicateClustersSystem(actorUserId, workspaceId, opts ?? {}, access),
    listLiveEntitiesSystem: (actorUserId, workspaceId, opts, access) =>
      listLiveEntitiesForWorkspaceSystem(actorUserId, workspaceId, opts ?? {}, access),
    addAlias: (actorUserId, entityId, alias, access) =>
      addEntityAlias(actorUserId, entityId, alias, access),
    removeAlias: (actorUserId, entityId, alias, access) =>
      removeEntityAlias(actorUserId, entityId, alias, access),
    update: (actorUserId, id, fields) => updateEntity(actorUserId, id, fields),
    supersedeAttributes: (actorUserId, id, patch) =>
      supersedeEntity(actorUserId, id, patch),
    getEntity: (ctx, idOrName, opts) =>
      getEntityRollup(deps, ctx, idOrName, opts ?? {}),
    getOrCreateSelf: (params) => getOrCreateSelfEntity(params),
    updateSelfProfile: (params) => updateSelfEntityAttributes(params),
  }
}

/**
 * Brain inbox store — unified unverified-row list across every brain
 * primitive that carries the universal `verified_by_user_id` column
 * (mig 128 / WU-2.1).
 *
 * Generalises the per-assistant + per-workspace memory unverified
 * listing in `memories.ts` (`listUnverifiedByWorkspace` /
 * `countUnverifiedByWorkspace`) to also surface model-saved entities,
 * entity links, tasks, CRM rows, and workspace files.
 *
 * Spec: [`docs/architecture/brain/corrections.md`](../../../../docs/architecture/brain/corrections.md).
 *
 * ── V1 scope ──
 *
 * Only **chat-tool saves** appear (i.e. `source = 'model'`). Pipeline B
 * extraction (`source = 'extracted'`) is excluded — a single meeting
 * transcript that mentions 30 people would otherwise flood the inbox
 * overnight. A separate "Extraction queue" surface tuned for higher
 * signal-to-noise is the follow-up.
 *
 * ── Query shape ──
 *
 * UNION ALL across the seven primitive tables. Each branch hits its
 * mig 174 partial index (`idx_<table>_unverified_workspace`). Per-row
 * primitive-specific columns are packed into a `body JSONB` blob —
 * frontend reads them per the `primitive` discriminator. The `entity_link`
 * branch additionally resolves `body.source_label` + `body.target_label`
 * (each edge endpoint's human name, via `edgeEndpointLabelSql`) so the review
 * UI can render the relationship as a labelled source → edge → target diagram
 * rather than the raw "memory → documented_by → file" + bare endpoint UUIDs.
 *
 * DANGLING edges (an endpoint deleted out from under the edge — hard-deleted,
 * soft-deleted via `valid_to`, or retracted) carry nothing to review, so the
 * `entity_link` list + count branches EXCLUDE them (`danglingEntityLinkSql`)
 * and `pruneDanglingEntityLinks` soft-deletes them lazily from the list route
 * — auto-pruning the dead relationships instead of asking the user to confirm
 * an edge that points at nothing.
 *
 * ── COMP ──
 * Component-map tag: `brain/inbox-store`.
 */

import type pg from 'pg'
import { MEMBER_SKILL_SCOPE } from './member-skill-scope.js'

import { applyRLSGucs, getAppPool, getPool, query, queryWithRLS } from './client.js'
import { buildAccessPredicate, mutationActorAccess, type AccessContext } from './access-predicate.js'
import { appendDecisionEvent } from './decision-event-store.js'
import { recordVerification } from './memory-verifications-store.js'
import { abandonGoalsForHostTaskSystem } from './goals.js'

export type BrainInboxPrimitive =
  | 'memory'
  | 'entity'
  | 'entity_link'
  | 'task'
  | 'contact'
  | 'company'
  | 'deal'
  | 'workspace_file'

export type BrainInboxRow = {
  primitive: BrainInboxPrimitive
  id: string
  workspaceId: string
  createdAt: Date
  /** Last write to the row — verify stamps, adjusts, and status flips all
   *  bump `updated_at`; equals `createdAt` for a never-touched row. */
  updatedAt: Date
  createdByAssistantId: string | null
  /** Primitive-specific payload — TypeScript-side discriminated by `primitive`. */
  body: Record<string, unknown>
}

export type ListBrainInboxResult = {
  rows: BrainInboxRow[]
  /** Opaque base64 cursor; null when fewer than `limit` rows returned. */
  cursor: string | null
}

/** Tables we union over, in the same order as the UNION subqueries.
 *  Each table must (a) carry the universal column set (mig 128) and
 *  (b) have a partial index `idx_<table>_unverified_workspace` from
 *  mig 174 — that's what keeps each branch fast. */
const PRIMITIVE_TABLES: readonly BrainInboxPrimitive[] = [
  'memory',
  'entity',
  'entity_link',
  'task',
  'contact',
  'company',
  'deal',
  'workspace_file',
] as const

/** Resolve an `entity_link` endpoint id to a human label for the inbox row,
 *  so the frontend can render "Documented by file: roadmap.pdf" instead of
 *  the raw "memory → documented_by → file". The endpoint kind picks the
 *  table; an unresolvable kind (episode / kb_chunk) yields NULL and the
 *  frontend falls back to the humanised kind. `kindCol` / `idCol` are the
 *  qualified columns of the aliased `entity_links el` row (e.g.
 *  `el.target_kind`). Correlated subqueries — the inbox is small
 *  (`source='model'`, capped limit), so the per-row lookups are cheap.
 *
 *  `skill` + `assistant` are the `learned_from` induction-provenance
 *  endpoints (skill → learned_from → assistant): without them a review of
 *  that edge read "Skill → Learned from → Assistant" — the bare kind names,
 *  telling the reviewer nothing about WHICH skill or assistant they were
 *  confirming. Resolving `workspace_skills.name` / `assistants.name` here
 *  makes the source card name the actual skill and the target the actual
 *  assistant (the frontend then offers a preview link for the skill). */
function edgeEndpointLabelSql(kindCol: string, idCol: string): string {
  return `(CASE ${kindCol}
             WHEN 'file' THEN (SELECT COALESCE(generated_title,title,name) FROM workspace_files WHERE id = ${idCol})
             WHEN 'entity' THEN (SELECT display_name FROM entities WHERE id = ${idCol})
             WHEN 'memory' THEN (SELECT summary FROM memories WHERE id = ${idCol})
             WHEN 'task' THEN (SELECT title FROM tasks WHERE id = ${idCol})
             WHEN 'skill' THEN (SELECT name FROM workspace_skills WHERE id = ${idCol})
             WHEN 'assistant' THEN (SELECT name FROM assistants WHERE id = ${idCol})
             ELSE NULL END)`
}

/** An inbox relationship exposes both endpoint IDs and their labels. */
function memberCanReadSkillAndAssistantEndpoints(alias: string): string {
  return ['source', 'target'].map((side) => `CASE ${alias}.${side}_kind
    WHEN 'skill' THEN EXISTS (SELECT 1 FROM workspace_skills
      WHERE id=${alias}.${side}_id AND workspace_id=${alias}.workspace_id AND valid_to IS NULL AND ${MEMBER_SKILL_SCOPE})
    WHEN 'assistant' THEN EXISTS (SELECT 1 FROM assistants a
      WHERE a.id=${alias}.${side}_id AND a.workspace_id=${alias}.workspace_id)
    ELSE TRUE END`).join(' AND ')
}

/** SQL boolean: is `entity_link` row `${alias}` DANGLING — i.e. does either
 *  endpoint point at a row that is no longer LIVE? An endpoint counts as
 *  present only when its row exists AND is active (`valid_to IS NULL AND
 *  retracted_at IS NULL`) — soft delete is the platform's DEFAULT delete
 *  (corrections.md D.4, including the review UI's own delete button), so a
 *  soft-deleted or retracted endpoint must orphan the edge exactly like a
 *  hard delete. Only RESOLVABLE kinds (memory / file / task / entity) can be
 *  checked; for non-resolvable kinds (episode / kb_chunk / event) we can't
 *  tell, so they're treated as present (never dangling) — conservative, we
 *  only prune when we're SURE the endpoint is gone. A dangling edge carries
 *  nothing to review; the inbox excludes these and
 *  `pruneDanglingEntityLinks` soft-deletes them. */
function danglingEntityLinkSql(alias: string): string {
  const live = 'sub.valid_to IS NULL AND sub.retracted_at IS NULL'
  const missing = (kindCol: string, idCol: string) =>
    `(CASE ${kindCol}
        WHEN 'memory' THEN NOT EXISTS (SELECT 1 FROM memories sub WHERE sub.id = ${idCol} AND ${live})
        WHEN 'file' THEN NOT EXISTS (SELECT 1 FROM workspace_files sub WHERE sub.id = ${idCol} AND ${live})
        WHEN 'task' THEN NOT EXISTS (SELECT 1 FROM tasks sub WHERE sub.id = ${idCol} AND ${live})
        WHEN 'entity' THEN NOT EXISTS (SELECT 1 FROM entities sub WHERE sub.id = ${idCol} AND ${live})
        ELSE FALSE END)`
  return `(${missing(`${alias}.source_kind`, `${alias}.source_id`)}
        OR ${missing(`${alias}.target_kind`, `${alias}.target_id`)})`
}

/**
 * Auto-prune the review queue's dead relationships: soft-delete (`valid_to =
 * now()`) every unverified, model-saved `entity_link` whose source or target
 * endpoint has been deleted (hard-deleted, soft-deleted, or retracted). A
 * dangling edge points at nothing, so there is literally nothing for the
 * user to confirm — leaving it in the inbox is
 * noise (and the count badge over-states the real backlog). Idempotent: once
 * an edge is pruned it has `valid_to`, so re-runs touch 0 rows. Scoped to
 * `source = 'model'` (what the review surface shows) so it never sweeps the
 * large extracted-edge backlog. Called lazily from the inbox list route when
 * edges are in scope. Returns the number of rows pruned.
 *
 * System-level maintenance. The caller only schedules this workspace-bounded,
 * idempotent dangling-reference sweep from an authenticated list request.
 */
export async function pruneDanglingEntityLinks(
  workspaceId: string,
): Promise<number> {
  const result = await query(
    `UPDATE entity_links el SET valid_to = now()
     WHERE el.workspace_id = $1
       AND el.source = 'model'
       AND el.valid_to IS NULL
       AND el.verified_by_user_id IS NULL
       AND el.retracted_at IS NULL
       AND ${danglingEntityLinkSql('el')}`,
    [workspaceId],
  )
  return result.rowCount ?? 0
}

type Cursor = { createdAt: Date; id: string }

function decodeCursor(raw: string | undefined): Cursor | undefined {
  if (!raw) return undefined
  try {
    const decoded = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'))
    if (
      decoded &&
      typeof decoded.createdAt === 'string' &&
      typeof decoded.id === 'string'
    ) {
      return { createdAt: new Date(decoded.createdAt), id: decoded.id }
    }
  } catch {
    // Malformed cursor → undefined → restart from head.
  }
  return undefined
}

function encodeCursor(row: BrainInboxRow): string {
  return Buffer.from(
    JSON.stringify({ createdAt: row.createdAt.toISOString(), id: row.id }),
  ).toString('base64')
}

/**
 * Paginated unverified-row list for a workspace, oldest-newest by
 * `(created_at DESC, id DESC)`. Per-primitive filter optional —
 * `primitive=undefined` returns rows from every primitive; passing a
 * specific value restricts to that one.
 *
 * The `body` JSONB is shaped per primitive — see the per-primitive
 * SELECT clauses below for the exact keys.
 *
 * `includeExtracted` (default false) controls whether Pipeline B
 * extraction-derived rows (`source='extracted'`) surface in the
 * list. Default-off keeps the inbox tight on chat-tool saves; opt-in
 * surfaces the (much higher-volume) extraction stream — a single
 * meeting transcript can create 30+ person-entity rows. The UI
 * exposes a toggle for this; the chrome pill count uses the default
 * (off) value to stay quiet.
 *
 * Authenticated projection — the app role and explicit read predicate both
 * evaluate the current actor. A workspace-membership preflight is not the
 * content authorization boundary.
 */
export async function listBrainInbox(params: {
  workspaceId: string
  userId: string
  access?: AccessContext
  primitive?: BrainInboxPrimitive
  cursor?: string
  limit?: number
  includeExtracted?: boolean
}): Promise<ListBrainInboxResult> {
  const access = mutationActorAccess(params.userId, params.workspaceId, params.access)
  const ap = buildAccessPredicate(access, { startIdx: 3, operation: 'read' })
  const limit = Math.min(params.limit ?? 20, 100)
  const cursor = decodeCursor(params.cursor)
  const sourceFilter = params.includeExtracted
    ? ['model', 'extracted']
    : ['model']

  // Parameter layout: $1 = workspaceId, $2 = sourceFilter (TEXT[]),
  // then optional cursor pair, then limit. The per-primitive subqueries
  // template `$sourceFilter` with `$2` (the array). cursor + limit
  // positions are computed dynamically from `values.length`.
  const values: unknown[] = [params.workspaceId, sourceFilter, ...ap.params]
  const cursorFilter = cursor
    ? `WHERE (created_at, id) < ($${values.length + 1}, $${values.length + 2})`
    : ''
  if (cursor) {
    values.push(cursor.createdAt, cursor.id)
  }
  values.push(limit)
  const limitParam = `$${values.length}`

  // Per-primitive subqueries. Each:
  //   - filters workspace_id = $1
  //   - filters verified_by_user_id IS NULL (matches partial index)
  //   - filters valid_to IS NULL AND retracted_at IS NULL (active row)
  //   - filters source ∈ $2 (the sourceFilter array — by default just
  //     'model' for chat-tool saves; 'extracted' added when
  //     includeExtracted is true to surface Pipeline B output)
  //   - projects a uniform (primitive, id, workspace_id, created_at,
  //     created_by_assistant_id, body) tuple
  const branches: string[] = []

  if (!params.primitive || params.primitive === 'memory') {
    branches.push(`
      SELECT 'memory'::text AS primitive,
             id,
             workspace_id,
             created_at,
             updated_at,
             created_by_assistant_id,
             jsonb_build_object(
               'summary', summary,
               'detail', detail,
               'scope', scope,
               'sensitivity', sensitivity,
               'tags', tags,
               'source_session_id', source_session_id,
               'source_episode_id', source_episode_id,
               'assistant_id', assistant_id,
               'user_id', user_id,
               'original_scope', original_scope,
               'original_sensitivity', original_sensitivity,
               'original_summary', original_summary
             ) AS body
      FROM memories
      WHERE workspace_id = $1
        AND NOT scope_held
        AND ${ap.sql}
        AND verified_by_user_id IS NULL
        AND valid_to IS NULL
        AND retracted_at IS NULL
        AND source = ANY($2)
    `)
  }

  if (!params.primitive || params.primitive === 'entity') {
    branches.push(`
      SELECT 'entity'::text AS primitive,
             id,
             workspace_id,
             created_at,
             updated_at,
             created_by_assistant_id,
             jsonb_build_object(
               'display_name', display_name,
               'kind', kind,
               'canonical_id', canonical_id,
               'attributes', attributes,
               'sensitivity', sensitivity,
               'source_episode_id', source_episode_id
             ) AS body
      FROM entities
      WHERE workspace_id = $1
        AND NOT scope_held
        AND ${ap.sql}
        AND verified_by_user_id IS NULL
        AND valid_to IS NULL
        AND retracted_at IS NULL
        AND source = ANY($2)
        AND kind NOT IN ('person', 'company', 'deal')
    `)
    // Q24: person/company/deal entities are CRM-specialized — the CRM
    // row carries the user-facing fields. We surface those via the
    // contact/company/deal branches; the entity branch covers
    // 'project' / 'product' kinds only.
  }

  if (!params.primitive || params.primitive === 'entity_link') {
    branches.push(`
      SELECT 'entity_link'::text AS primitive,
             id,
             workspace_id,
             created_at,
             updated_at,
             NULL::uuid AS created_by_assistant_id,
             jsonb_build_object(
               'edge_type', edge_type,
               'source_kind', source_kind,
               'source_id', source_id,
               'target_kind', target_kind,
               'target_id', target_id,
               'source_label', ${edgeEndpointLabelSql('el.source_kind', 'el.source_id')},
               'target_label', ${edgeEndpointLabelSql('el.target_kind', 'el.target_id')},
               'attributes', attributes,
               'sensitivity', sensitivity,
               'source_episode_id', source_episode_id
             ) AS body
      FROM entity_links el
      WHERE workspace_id = $1
        AND NOT scope_held
        AND ${ap.sql}
        AND verified_by_user_id IS NULL
        AND valid_to IS NULL
        AND retracted_at IS NULL
        AND source = ANY($2)
        AND NOT ${danglingEntityLinkSql('el')}
        AND ${memberCanReadSkillAndAssistantEndpoints('el')}
    `)
    // entity_links lacks `created_by_assistant_id` in the shape we're
    // selecting — the column exists on the table but isn't always
    // populated. NULL-cast keeps the UNION column types aligned;
    // frontend treats null as "no author chip".
  }

  if (!params.primitive || params.primitive === 'task') {
    branches.push(`
      SELECT 'task'::text AS primitive,
             id,
             workspace_id,
             created_at,
             updated_at,
             created_by_assistant_id,
             jsonb_build_object(
               'title', title,
               'status', status,
               'assignee_id', assignee_id,
               'due_at', due,
               'tags', tags,
               'attributes', attributes,
               'sensitivity', sensitivity,
               'source_episode_id', source_episode_id
             ) AS body
      FROM tasks
      WHERE workspace_id = $1
        AND NOT scope_held
        AND ${ap.sql}
        AND verified_by_user_id IS NULL
        AND valid_to IS NULL
        AND retracted_at IS NULL
        AND source = ANY($2)
    `)
  }

  if (!params.primitive || params.primitive === 'contact') {
    branches.push(`
      SELECT 'contact'::text AS primitive,
             id,
             workspace_id,
             created_at,
             updated_at,
             created_by_assistant_id,
             jsonb_build_object(
               'entity_id', id,
               'name', display_name,
               'email', COALESCE(attributes->>'email', canonical_id),
               'phone', attributes->>'phone',
               'tags', COALESCE(attributes->'tags', '[]'::jsonb),
               'sensitivity', sensitivity,
               'source_episode_id', source_episode_id
             ) AS body
      FROM entities
      WHERE workspace_id = $1
        AND NOT scope_held
        AND ${ap.sql}
        AND kind = 'person'
        AND NOT COALESCE((attributes->>'self')::boolean, false)
        AND verified_by_user_id IS NULL
        AND valid_to IS NULL
        AND retracted_at IS NULL
        AND source = ANY($2)
    `)
  }

  if (!params.primitive || params.primitive === 'company') {
    branches.push(`
      SELECT 'company'::text AS primitive,
             id,
             workspace_id,
             created_at,
             updated_at,
             created_by_assistant_id,
             jsonb_build_object(
               'entity_id', id,
               'name', display_name,
               'domain', COALESCE(attributes->>'domain', canonical_id),
               'tags', COALESCE(attributes->'tags', '[]'::jsonb),
               'sensitivity', sensitivity,
               'source_episode_id', source_episode_id
             ) AS body
      FROM entities
      WHERE workspace_id = $1
        AND NOT scope_held
        AND ${ap.sql}
        AND kind = 'company'
        AND verified_by_user_id IS NULL
        AND valid_to IS NULL
        AND retracted_at IS NULL
        AND source = ANY($2)
    `)
  }

  if (!params.primitive || params.primitive === 'deal') {
    branches.push(`
      SELECT 'deal'::text AS primitive,
             id,
             workspace_id,
             created_at,
             updated_at,
             created_by_assistant_id,
             jsonb_build_object(
               'entity_id', id, 'name', display_name,
               'stage', attributes->>'stage',
               'amount', attributes->>'amount',
               'close_date', attributes->>'close_date',
               'sensitivity', sensitivity,
               'source_episode_id', source_episode_id
             ) AS body
      FROM entities
      WHERE workspace_id = $1
        AND NOT scope_held
        AND ${ap.sql}
        AND kind = 'deal'
        AND verified_by_user_id IS NULL
        AND valid_to IS NULL
        AND retracted_at IS NULL
        AND source = ANY($2)
    `)
  }

  if (!params.primitive || params.primitive === 'workspace_file') {
    branches.push(`
      SELECT 'workspace_file'::text AS primitive,
             id,
             workspace_id,
             created_at,
             updated_at,
             created_by_assistant_id,
             jsonb_build_object(
               'name', COALESCE(generated_title,title,name),
               -- the column is mime, not mime_type; keep the body key the frontend
               -- reads (mime_type) but source it from the real mime column so the
               -- inbox UNION doesn't throw.
               'mime_type', mime,
               'size_bytes', size_bytes,
               'tags', tags,
               'sensitivity', sensitivity,
               'source_episode_id', source_episode_id
             ) AS body
      FROM workspace_files
      WHERE workspace_id = $1
        AND NOT scope_held
        AND ${ap.sql}
        AND verified_by_user_id IS NULL
        AND valid_to IS NULL
        AND retracted_at IS NULL
        AND source = ANY($2)
    `)
  }

  if (branches.length === 0) {
    return { rows: [], cursor: null }
  }

  const sql = `
    WITH inbox AS (
      ${branches.join(' UNION ALL ')}
    )
    SELECT primitive, id, workspace_id AS "workspaceId",
           created_at AS "createdAt",
           updated_at AS "updatedAt",
           created_by_assistant_id AS "createdByAssistantId",
           body
    FROM inbox
    ${cursorFilter}
    ORDER BY "createdAt" DESC, id DESC
    LIMIT ${limitParam}
  `

  const result = await queryWithRLS<{
    primitive: BrainInboxPrimitive
    id: string
    workspaceId: string
    createdAt: Date
    updatedAt: Date
    createdByAssistantId: string | null
    body: Record<string, unknown>
  }>(params.userId, sql, values)

  const rows: BrainInboxRow[] = result.rows.map((r) => ({
    primitive: r.primitive,
    id: r.id,
    workspaceId: r.workspaceId,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    createdByAssistantId: r.createdByAssistantId,
    body: r.body,
  }))

  const nextCursor =
    rows.length === limit ? encodeCursor(rows[rows.length - 1]) : null

  return { rows, cursor: nextCursor }
}

export type BrainInboxRowDetail = BrainInboxRow & {
  /** Userid of the verifier if the row has been confirmed, else null.
   *  Lets the detail page render a "Verified" banner instead of hiding
   *  the row once the user clicks Confirm. */
  verifiedByUserId: string | null
  /** Confirmation timestamp; null when not yet verified. */
  verifiedAt: Date | null
}

/**
 * Fetch a single brain-inbox row by (primitive, id) for the per-primitive
 * detail page. Same `body` JSONB shape as `listBrainInbox`, plus the
 * verified-state fields so the page can render a "Verified" badge
 * post-confirmation without immediately disappearing on the user.
 *
 * Returns `null` when the row doesn't exist, was soft-deleted
 * (`valid_to IS NOT NULL`), was retracted (`retracted_at IS NOT NULL`),
 * or belongs to a different workspace. We deliberately INCLUDE verified
 * rows (unlike the inbox list) so the page survives the verify click
 * and bookmark/deep-link patterns work.
 *
 * Authenticated current-source read. The app role and explicit access predicate
 * both re-evaluate the actor; a membership preflight is not authorization.
 */
export async function getBrainInboxRow(params: {
  workspaceId: string
  userId: string
  primitive: BrainInboxPrimitive
  rowId: string
  access?: AccessContext
  operation?: 'read' | 'mutation'
}): Promise<BrainInboxRowDetail | null> {
  const access = mutationActorAccess(params.userId, params.workspaceId, params.access)
  const alias = params.primitive === 'entity_link' ? 'el' : undefined
  const ap = buildAccessPredicate(access, {
    ...(alias ? { alias } : {}),
    startIdx: 3,
    operation: params.operation ?? 'read',
  })
  const select = SINGLE_ROW_SELECT[params.primitive]
  const prefix = alias ? `${alias}.` : ''
  const result = await queryWithRLS<{
    primitive: BrainInboxPrimitive
    id: string
    workspaceId: string
    createdAt: Date
    updatedAt: Date
    createdByAssistantId: string | null
    verifiedByUserId: string | null
    verifiedAt: Date | null
    body: Record<string, unknown>
  }>(
    params.userId,
    `${select}
       AND ${prefix}id = $2
       AND ${prefix}valid_to IS NULL
       AND ${prefix}retracted_at IS NULL
       AND NOT ${prefix}scope_held
       AND ${ap.sql}`,
    [params.workspaceId, params.rowId, ...ap.params],
  )
  const row = result.rows[0]
  if (!row) return null
  return {
    primitive: row.primitive,
    id: row.id,
    workspaceId: row.workspaceId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    createdByAssistantId: row.createdByAssistantId,
    verifiedByUserId: row.verifiedByUserId,
    verifiedAt: row.verifiedAt,
    body: row.body,
  }
}

// Per-primitive SELECT clauses for the single-row fetch. Each must
// (a) project the same uniform tuple as the list UNION branches plus
// `verified_by_user_id` + `verified_at`, and (b) filter
// `workspace_id = $1` so the id-bind ($2) added by the caller is
// workspace-scoped. The caller appends the `AND id = $2 AND valid_to
// IS NULL AND retracted_at IS NULL` predicates.
const SINGLE_ROW_SELECT: Record<BrainInboxPrimitive, string> = {
  memory: `
    SELECT 'memory'::text AS primitive, id,
           workspace_id AS "workspaceId",
           created_at AS "createdAt",
           updated_at AS "updatedAt",
           created_by_assistant_id AS "createdByAssistantId",
           verified_by_user_id AS "verifiedByUserId",
           verified_at AS "verifiedAt",
           jsonb_build_object(
             'summary', summary, 'detail', detail, 'learning', learning,
             'scope', scope, 'sensitivity', sensitivity, 'tags', tags,
             'source_session_id', source_session_id,
             'source_episode_id', source_episode_id,
             'assistant_id', assistant_id, 'user_id', user_id
           ) AS body
    FROM memories
    WHERE workspace_id = $1`,
  entity: `
    SELECT 'entity'::text AS primitive, id,
           workspace_id AS "workspaceId",
           created_at AS "createdAt",
           updated_at AS "updatedAt",
           created_by_assistant_id AS "createdByAssistantId",
           verified_by_user_id AS "verifiedByUserId",
           verified_at AS "verifiedAt",
           jsonb_build_object(
             'display_name', display_name, 'kind', kind,
             'canonical_id', canonical_id, 'attributes', attributes,
             'sensitivity', sensitivity,
             'source_episode_id', source_episode_id
           ) AS body
    FROM entities
    WHERE workspace_id = $1`,
  entity_link: `
    SELECT 'entity_link'::text AS primitive, id,
           workspace_id AS "workspaceId",
           created_at AS "createdAt",
           updated_at AS "updatedAt",
           NULL::uuid AS "createdByAssistantId",
           verified_by_user_id AS "verifiedByUserId",
           verified_at AS "verifiedAt",
           jsonb_build_object(
             'edge_type', edge_type,
             'source_kind', source_kind, 'source_id', source_id,
             'target_kind', target_kind, 'target_id', target_id,
             'source_label', ${edgeEndpointLabelSql('el.source_kind', 'el.source_id')},
             'target_label', ${edgeEndpointLabelSql('el.target_kind', 'el.target_id')},
             'attributes', attributes, 'sensitivity', sensitivity,
             'source_episode_id', source_episode_id
           ) AS body
    FROM entity_links el
    WHERE workspace_id = $1 AND ${memberCanReadSkillAndAssistantEndpoints('el')}`,
  task: `
    SELECT 'task'::text AS primitive, id,
           workspace_id AS "workspaceId",
           created_at AS "createdAt",
           updated_at AS "updatedAt",
           created_by_assistant_id AS "createdByAssistantId",
           verified_by_user_id AS "verifiedByUserId",
           verified_at AS "verifiedAt",
           jsonb_build_object(
             'title', title, 'status', status,
             'assignee_id', assignee_id, 'due_at', due,
             'tags', tags, 'attributes', attributes,
             'sensitivity', sensitivity,
             'source_episode_id', source_episode_id
           ) AS body
    FROM tasks
    WHERE workspace_id = $1`,
  contact: `
    SELECT 'contact'::text AS primitive, id,
           workspace_id AS "workspaceId",
           created_at AS "createdAt",
           updated_at AS "updatedAt",
           created_by_assistant_id AS "createdByAssistantId",
           verified_by_user_id AS "verifiedByUserId",
           verified_at AS "verifiedAt",
           jsonb_build_object(
             'entity_id', id, 'name', display_name,
             'email', COALESCE(attributes->>'email', canonical_id),
             'phone', attributes->>'phone',
             'tags', COALESCE(attributes->'tags', '[]'::jsonb),
             'sensitivity', sensitivity,
             'source_episode_id', source_episode_id
           ) AS body
    FROM entities
    WHERE workspace_id = $1 AND kind = 'person'`,
  company: `
    SELECT 'company'::text AS primitive, id,
           workspace_id AS "workspaceId",
           created_at AS "createdAt",
           updated_at AS "updatedAt",
           created_by_assistant_id AS "createdByAssistantId",
           verified_by_user_id AS "verifiedByUserId",
           verified_at AS "verifiedAt",
           jsonb_build_object(
             'entity_id', id, 'name', display_name,
             'domain', COALESCE(attributes->>'domain', canonical_id),
             'tags', COALESCE(attributes->'tags', '[]'::jsonb),
             'sensitivity', sensitivity,
             'source_episode_id', source_episode_id
           ) AS body
    FROM entities
    WHERE workspace_id = $1 AND kind = 'company'`,
  deal: `
    SELECT 'deal'::text AS primitive, id,
           workspace_id AS "workspaceId",
           created_at AS "createdAt",
           updated_at AS "updatedAt",
           created_by_assistant_id AS "createdByAssistantId",
           verified_by_user_id AS "verifiedByUserId",
           verified_at AS "verifiedAt",
           jsonb_build_object(
             'entity_id', id, 'name', display_name,
             'stage', attributes->>'stage', 'amount', attributes->>'amount',
             'close_date', attributes->>'close_date',
             'sensitivity', sensitivity,
             'source_episode_id', source_episode_id
           ) AS body
    FROM entities
    WHERE workspace_id = $1 AND kind = 'deal'`,
  workspace_file: `
    SELECT 'workspace_file'::text AS primitive, id,
           workspace_id AS "workspaceId",
           created_at AS "createdAt",
           updated_at AS "updatedAt",
           created_by_assistant_id AS "createdByAssistantId",
           verified_by_user_id AS "verifiedByUserId",
           verified_at AS "verifiedAt",
           jsonb_build_object(
             -- column is mime, not mime_type (keep the body key the UI reads).
             'name', COALESCE(generated_title,title,name), 'mime_type', mime,
             'size_bytes', size_bytes, 'tags', tags,
             'sensitivity', sensitivity,
             'source_episode_id', source_episode_id
           ) AS body
    FROM workspace_files
    WHERE workspace_id = $1`,
}

/**
 * Per-workspace count of unverified rows across all primitives. Returns
 * both a total and a per-primitive breakdown — the chrome pill renders
 * the total; a filter dropdown can show per-primitive counts inline.
 *
 * `includeExtracted` mirrors `listBrainInbox`. The chrome pill calls
 * with default-false to stay quiet; the page calls with whatever the
 * user toggled to keep its chip badges accurate.
 *
 * Authenticated projection. Count and list use the same current-source
 * predicates so a hidden row cannot survive as a badge side channel.
 */
export async function countBrainInbox(
  params: {
    workspaceId: string
    userId: string
    access?: AccessContext
    includeExtracted?: boolean
  },
): Promise<{
  total: number
  byPrimitive: Record<BrainInboxPrimitive, number>
}> {
  const access = mutationActorAccess(params.userId, params.workspaceId, params.access)
  const ap = buildAccessPredicate(access, { startIdx: 3, operation: 'read' })
  const sourceFilter = params.includeExtracted
    ? ['model', 'extracted']
    : ['model']
  const counts: Record<BrainInboxPrimitive, number> = {
    memory: 0,
    entity: 0,
    entity_link: 0,
    task: 0,
    contact: 0,
    company: 0,
    deal: 0,
    workspace_file: 0,
  }

  const common = `workspace_id = $1 AND NOT scope_held AND ${ap.sql}
    AND verified_by_user_id IS NULL AND valid_to IS NULL
    AND retracted_at IS NULL AND source = ANY($2)`
  const result = await queryWithRLS<{ primitive: BrainInboxPrimitive; n: string }>(
    params.userId,
    `WITH visible AS (
       SELECT 'memory'::text AS primitive FROM memories WHERE ${common}
       UNION ALL SELECT 'entity'::text FROM entities
         WHERE ${common} AND kind NOT IN ('person', 'company', 'deal')
       UNION ALL SELECT 'entity_link'::text FROM entity_links
         WHERE ${common} AND NOT ${danglingEntityLinkSql('entity_links')}
           AND ${memberCanReadSkillAndAssistantEndpoints('entity_links')}
       UNION ALL SELECT 'task'::text FROM tasks WHERE ${common}
       UNION ALL SELECT 'contact'::text FROM entities
         WHERE ${common} AND kind = 'person'
           AND NOT COALESCE((attributes->>'self')::boolean, false)
       UNION ALL SELECT 'company'::text FROM entities
         WHERE ${common} AND kind = 'company'
       UNION ALL SELECT 'deal'::text FROM entities
         WHERE ${common} AND kind = 'deal'
       UNION ALL SELECT 'workspace_file'::text FROM workspace_files WHERE ${common}
     )
     SELECT primitive, count(*)::text AS n FROM visible GROUP BY primitive`,
    [params.workspaceId, sourceFilter, ...ap.params],
  )
  for (const { primitive, n } of result.rows) counts[primitive] = Number(n)
  const total = result.rows.reduce((sum, row) => sum + Number(row.n), 0)
  return { total, byPrimitive: counts }
}

/**
 * Generic verify-stamp. Sets `verified_by_user_id` + `verified_at` on
 * the active version of any primitive row carrying the universal
 * column set. Returns boolean for whether the update touched a row.
 *
 * Idempotent — re-stamping is a no-op (UPDATE returns 0 if the row
 * already has the verified_by stamp because we filter
 * `verified_by_user_id IS NULL`, but that's fine; caller treats
 * 0-rows-touched as "already verified" success).
 *
 * The `table` argument is a closed-set CHECK against the primitive
 * tables — never call this with user-supplied input. Caller resolves
 * the `primitive` discriminator to the right table name.
 *
 * System-level — caller enforces workspace + permissions.
 */
export async function markVerifiedGeneric(
  primitive: BrainInboxPrimitive,
  rowId: string,
  verifiedByUserId: string,
  transactionClient?: pg.PoolClient,
): Promise<boolean> {
  const table = primitiveToTable(primitive)
  const sql = `UPDATE ${table}
        SET verified_by_user_id = $2,
            verified_at = now(),
            updated_at = now()
      WHERE id = $1
        AND valid_to IS NULL
        AND verified_by_user_id IS NULL`
  const values = [rowId, verifiedByUserId]
  const result = transactionClient
    ? await transactionClient.query(sql, values)
    : await query(sql, values)
  return (result.rowCount ?? 0) > 0
}

/** Closed-set resolution of primitive → table name. */
export function primitiveToTable(primitive: BrainInboxPrimitive): string {
  switch (primitive) {
    case 'memory': return 'memories'
    case 'entity': return 'entities'
    case 'entity_link': return 'entity_links'
    case 'task': return 'tasks'
    // CRM primitives resolve to `entities` post-unification — the record
    // id IS the entity id, so verify/adjust/delete operate on the entity.
    case 'contact': return 'entities'
    case 'company': return 'entities'
    case 'deal': return 'entities'
    case 'workspace_file': return 'workspace_files'
  }
}

export type VerifyBrainInboxRowResult =
  | { status: 'verified'; stamped: true }
  | { status: 'already_verified'; stamped: false }
  | { status: 'not_found'; stamped: false }
  | { status: 'wrong_workspace'; stamped: false }

/**
 * Verify one inbox row and append its minimized decision evidence under the
 * same row lock and transaction. A retry sees the existing verifier stamp and
 * appends nothing, so double-clicks cannot manufacture evidence.
 */
export async function verifyBrainInboxRow(params: {
  primitive: BrainInboxPrimitive
  rowId: string
  workspaceId: string
  verifiedByUserId: string
  access?: AccessContext
}): Promise<VerifyBrainInboxRowResult> {
  const access = mutationActorAccess(params.verifiedByUserId, params.workspaceId, params.access)
  const ap = buildAccessPredicate(access, { startIdx: 2, operation: 'mutation' })
  const client = await getAppPool().connect()
  try {
    await client.query('BEGIN')
    await applyRLSGucs(client, params.verifiedByUserId)
    const table = primitiveToTable(params.primitive)
    const selected = await client.query<{
      workspaceId: string
      verifiedByUserId: string | null
    }>(
      `SELECT workspace_id AS "workspaceId",
              verified_by_user_id AS "verifiedByUserId"
         FROM ${table}
        WHERE id = $1 AND workspace_id IS NOT NULL
          AND valid_to IS NULL AND retracted_at IS NULL AND NOT scope_held
          AND ${ap.sql}
          ${table === 'entity_links' ? `AND ${memberCanReadSkillAndAssistantEndpoints(table)}` : ''}
          AND context_scope_allows_current_principal(workspace_id,sensitivity,compartments,project_ids)
        FOR UPDATE`,
      [params.rowId, ...ap.params],
    )
    const row = selected.rows[0]
    if (!row) {
      await client.query('COMMIT')
      return { status: 'not_found', stamped: false }
    }
    if (row.verifiedByUserId) {
      await client.query('COMMIT')
      return { status: 'already_verified', stamped: false }
    }

    await client.query(
      `UPDATE ${table}
          SET verified_by_user_id = $2,
              verified_at = now(),
              ${params.primitive === 'memory' ? `learning = CASE WHEN learning IS NULL THEN NULL ELSE learning || '{"state":"established","origin":"explicit","confirmed":true,"candidateUntil":null,"evidenceGroups":[]}'::jsonb END,` : ''}
              updated_at = now()
        WHERE id = $1 AND valid_to IS NULL`,
      [params.rowId, params.verifiedByUserId],
    )
    if (params.primitive === 'memory') {
      await recordVerification({
        memoryId: params.rowId,
        workspaceId: params.workspaceId,
        verifiedBy: params.verifiedByUserId,
        action: 'confirm',
      }, client)
    } else {
      const targetKind = params.primitive === 'contact'
        || params.primitive === 'company'
        || params.primitive === 'deal'
        ? 'entity'
        : params.primitive
      await appendBrainVerification({
        targetKind,
        targetId: params.rowId,
        workspaceId: params.workspaceId,
        verifiedByUserId: params.verifiedByUserId,
        action: 'confirm',
      }, client)
    }
    await client.query('COMMIT')
    return { status: 'verified', stamped: true }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

export type DeleteBrainInboxRowResult =
  | { status: 'deleted' }
  | { status: 'not_found' }
  | { status: 'wrong_workspace' }

/**
 * Whether the actor may mutate one Brain row, by the same app-role predicate
 * `deleteBrainInboxRow` locks with (current membership, department RLS, the
 * mutation access predicate and the principal's context scope). Liveness is
 * left to the caller so an already deleted row keeps its own answer.
 */
export async function authorizeBrainRowMutation(params: {
  table: 'tasks' | 'entities' | 'kb_chunks'
  rowId: string
  workspaceId: string
  userId: string
}): Promise<boolean> {
  const access = mutationActorAccess(params.userId, params.workspaceId)
  const ap = buildAccessPredicate(access, { startIdx: 3, operation: 'mutation' })
  const client = await getAppPool().connect()
  try {
    await client.query('BEGIN')
    await applyRLSGucs(client, params.userId)
    const found = await client.query(
      `SELECT 1 FROM ${params.table}
        WHERE id = $1 AND workspace_id = $2 AND NOT scope_held
          AND ${ap.sql}
          AND context_scope_allows_current_principal(workspace_id,sensitivity,compartments,project_ids)`,
      [params.rowId, params.workspaceId, ...ap.params],
    )
    await client.query('COMMIT')
    return (found.rowCount ?? 0) === 1
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

/** Atomic plain soft-delete path, including retrieval/goal cascades and evidence. */
export async function deleteBrainInboxRow(params: {
  primitive: BrainInboxPrimitive
  rowId: string
  workspaceId: string
  deletedByUserId: string
  access?: AccessContext
}): Promise<DeleteBrainInboxRowResult> {
  const access = mutationActorAccess(params.deletedByUserId, params.workspaceId, params.access)
  const ap = buildAccessPredicate(access, { startIdx: 2, operation: 'mutation' })
  const client = await getAppPool().connect()
  try {
    await client.query('BEGIN')
    await applyRLSGucs(client, params.deletedByUserId)
    const table = primitiveToTable(params.primitive)
    const selected = await client.query<{ workspaceId: string }>(
      `SELECT workspace_id AS "workspaceId"
         FROM ${table}
        WHERE id = $1 AND workspace_id IS NOT NULL
          AND valid_to IS NULL AND retracted_at IS NULL AND NOT scope_held
          AND ${ap.sql}
          ${table === 'entity_links' ? `AND ${memberCanReadSkillAndAssistantEndpoints(table)}` : ''}
          AND context_scope_allows_current_principal(workspace_id,sensitivity,compartments,project_ids)
        FOR UPDATE`,
      [params.rowId, ...ap.params],
    )
    if (!selected.rows[0]) {
      await client.query('COMMIT')
      return { status: 'not_found' }
    }

    await client.query(
      `UPDATE ${table}
          SET valid_to = now(), updated_at = now()
        WHERE id = $1 AND valid_to IS NULL`,
      [params.rowId],
    )
    if (params.primitive === 'workspace_file') {
      await client.query(
        `UPDATE file_segments SET valid_to = now()
          WHERE file_id = $1 AND valid_to IS NULL`,
        [params.rowId],
      )
    }
    if (params.primitive === 'task') {
      await abandonGoalsForHostTaskSystem(params.rowId, 'host_task_deleted', { exec: client })
    }
    if (params.primitive === 'memory') {
      await recordVerification({
        memoryId: params.rowId,
        workspaceId: params.workspaceId,
        verifiedBy: params.deletedByUserId,
        action: 'delete',
      }, client)
    } else {
      const targetKind = params.primitive === 'contact'
        || params.primitive === 'company'
        || params.primitive === 'deal'
        ? 'entity'
        : params.primitive
      await appendBrainVerification({
        targetKind,
        targetId: params.rowId,
        workspaceId: params.workspaceId,
        verifiedByUserId: params.deletedByUserId,
        action: 'delete',
      }, client)
    }
    await client.query('COMMIT')
    return { status: 'deleted' }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

/**
 * Atomic bulk task delete for the operator surface. The transaction owns the
 * task close, host-goal cascade, native Brain audit, and normalized journal
 * event for every row that was actually live in this workspace.
 */
export async function deleteBrainInboxTasks(params: {
  taskIds: readonly string[]
  workspaceId: string
  deletedByUserId: string
  access?: AccessContext
}): Promise<readonly string[]> {
  const access = mutationActorAccess(params.deletedByUserId, params.workspaceId, params.access)
  const ap = buildAccessPredicate(access, { startIdx: 3, operation: 'mutation' })
  const client = await getAppPool().connect()
  try {
    await client.query('BEGIN')
    await applyRLSGucs(client, params.deletedByUserId)
    const deleted = await client.query<{ id: string }>(
      `UPDATE tasks
          SET valid_to = now(), updated_at = now()
        WHERE id = ANY($1::uuid[])
          AND workspace_id = $2
          AND valid_to IS NULL AND retracted_at IS NULL AND NOT scope_held
          AND ${ap.sql}
          AND context_scope_allows_current_principal(workspace_id,sensitivity,compartments,project_ids)
        RETURNING id::text AS id`,
      [params.taskIds, params.workspaceId, ...ap.params],
    )
    for (const row of deleted.rows) {
      await abandonGoalsForHostTaskSystem(row.id, 'host_task_deleted', { exec: client })
      await appendBrainVerification({
        targetKind: 'task',
        targetId: row.id,
        workspaceId: params.workspaceId,
        verifiedByUserId: params.deletedByUserId,
        action: 'delete',
      }, client)
    }
    await client.query('COMMIT')
    return deleted.rows.map((row) => row.id)
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

/**
 * Append a row to `brain_verifications` (mig 174). One row per logical
 * change — caller writes N rows for an adjust that touches N
 * dimensions.
 *
 * System-level — caller enforces workspace membership + auth + has
 * already validated the row exists (no FK to target).
 */
export async function appendBrainVerification(params: {
  targetKind: BrainInboxPrimitive
  targetId: string
  workspaceId: string
  verifiedByUserId: string
  action:
    | 'confirm'
    | 'adjust_attributes'
    | 'adjust_sensitivity'
    | 'adjust_scope'
    | 'edit_summary'
    | 'edit_assignee'
    | 'edit_due'
    | 'edit_status'
    | 'delete'
    // Migration 192 — kind change actions for the brain-inbox entity
    // detail panel. `reclassify_kind` is the non-CRM-to-non-CRM rename;
    // `promote_to_crm` is the atomic UPDATE+INSERT that adds the
    // contacts/companies/deals companion row.
    | 'reclassify_kind'
    | 'promote_to_crm'
  modelValue?: unknown
  userValue?: unknown
  reason?: string
}, transactionClient?: pg.PoolClient): Promise<void> {
  const ownedClient = transactionClient ? null : await getPool().connect()
  const client = transactionClient ?? ownedClient!
  try {
    if (ownedClient) await client.query('BEGIN')
    const table = primitiveToTable(params.targetKind)
    const source = await client.query<{
      sensitivity: 'public' | 'internal' | 'confidential' | 'restricted'
      userId: string | null
      assistantId: string | null
    }>(
      `SELECT sensitivity, user_id AS "userId", assistant_id AS "assistantId"
         FROM ${table}
        WHERE id = $1 AND workspace_id = $2`,
      [params.targetId, params.workspaceId],
    )
    if (!source.rows[0]) {
      throw new Error(`${params.targetKind} ${params.targetId} not found for verification`)
    }
    const verification = await client.query<{ id: string }>(
      `INSERT INTO brain_verifications (
         target_kind, target_id, workspace_id, verified_by,
         action, model_value, user_value, reason
       ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8)
       RETURNING id`,
      [
        params.targetKind,
        params.targetId,
        params.workspaceId,
        params.verifiedByUserId,
        params.action,
        params.modelValue !== undefined ? JSON.stringify(params.modelValue) : null,
        params.userValue !== undefined ? JSON.stringify(params.userValue) : null,
        params.reason ?? null,
      ],
    )
    await appendDecisionEvent({
      idempotencyKey: `brain-verification:${verification.rows[0].id}`,
      workspaceId: params.workspaceId,
      actorUserId: params.verifiedByUserId,
      assistantId: source.rows[0].assistantId,
      eventKind: 'brain.verification_recorded',
      schemaVersion: 1,
      sourceKind: 'brain_verification',
      sourceId: verification.rows[0].id,
      declaredScope: 'instance',
      visibility: source.rows[0].userId === null ? 'workspace' : 'owner',
      sensitivity: source.rows[0].sensitivity,
      reason: params.reason,
      payload: {
        primitive: params.targetKind,
        targetId: params.targetId,
        action: params.action,
        changedFields: brainVerificationChangedFields(params.action),
      },
    }, client)
    if (ownedClient) await client.query('COMMIT')
  } catch (err) {
    if (ownedClient) await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    ownedClient?.release()
  }
}

export type BrainCorrectionVerification = Parameters<typeof appendBrainVerification>[0]

/**
 * Own the transaction that pairs a Brain correction with its verification and
 * decision-journal evidence. Domain stores receive the same client through the
 * callback; callers may compute the minimized verification payload from the
 * mutation result, but cannot accidentally commit the domain write first.
 */
export async function applyBrainCorrection<T>(params: {
  mutate: (client: pg.PoolClient) => Promise<T>
  verifications: (result: T) => readonly BrainCorrectionVerification[]
}): Promise<T> {
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    const result = await params.mutate(client)
    for (const verification of params.verifications(result)) {
      await appendBrainVerification(verification, client)
    }
    await client.query('COMMIT')
    return result
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

function brainVerificationChangedFields(action: string): string[] {
  switch (action) {
    case 'adjust_attributes': return ['attributes']
    case 'adjust_sensitivity': return ['sensitivity']
    case 'adjust_scope': return ['scope']
    case 'edit_summary': return ['summary']
    case 'edit_assignee': return ['assignee_id']
    case 'edit_due': return ['due']
    case 'edit_status': return ['status']
    case 'delete': return ['valid_to']
    case 'reclassify_kind': return ['kind']
    case 'promote_to_crm': return ['kind']
    default: return []
  }
}

import type { PoolClient } from 'pg'
import { withPagePlacement } from './page-placement-admission.js'
import { readResearchDefaultPageSource, researchSourceUnavailable } from './research-store.js'
/**
 * Saved views store, backed by PostgreSQL (migration 120 + 184).
 *
 * Workspace-scoped persisted view definitions for the Q5 Views feature.
 * Stores BindingConfig JSON; the A2UI ViewPayload is rebuilt on read by
 * the bindings catalog (`packages/core/src/views/bindings.ts`).
 *
 * Migration 184 adds the Notion-redesign columns: `page JSONB`, `state`,
 * `auto_prune_at`. The legacy `binding` column stays alongside as a
 * single-source-of-truth for pre-redesign rows; the new readers prefer
 * `page` when present.
 *
 * RLS via the `saved_views_workspace_member` policy — every workspace
 * member can read / write saved views in their workspaces. System bypass
 * available for boot-time seeding and for the prune worker.
 *
 * [COMP:api/saved-views-store]
 */

import type {
  PageTreeNeighbor,
  PageTreeNeighborhood,
} from '@use-brian/core/doc/page-tree-context.js'
import type { Page } from '@use-brian/core/views/blocks.js'
import { isDeepStrictEqual } from 'node:util'
import type {
  BindingConfig,
  CreateDraftInput,
  NameOrigin,
  PageSiblingAnchor,
  SavedView,
  SavedViewListFilters,
  SavedViewListRow,
  SavedViewStore,
  SavedViewUpdateFields,
  ViewEntity,
  ViewState,
  ViewType,
} from '@use-brian/core/views/types.js'
import type { PageLifecycleEvent } from '@use-brian/core/workflow/page-event-trigger.js'
import { PAGE_TREE_LIST_CAP } from '@use-brian/core/doc/page-tree-context.js'
import { applyRLSGucs, getAppPool, query, queryWithRLS, rollbackAndRelease } from './client.js'

// ── SQL projections ───────────────────────────────────────────────────

const FULL_SELECT = `
  id,
  page_event_revision AS "pageEventRevision",
  workspace_id   AS "workspaceId",
  created_by     AS "createdBy",
  name,
  name_origin    AS "nameOrigin",
  description,
  icon,
  entity,
  view_type      AS "viewType",
  binding,
  page,
  state,
  nest_parent_id AS "nestParentId",
  position,
  teamspace_id   AS "teamspaceId",
  project_id     AS "projectId",
  shared_project_id AS "sharedProjectId",
  full_width     AS "fullWidth",
  clearance,
  origin_prompt  AS "originPrompt",
  anchor_key     AS "anchorKey",
  linked_recording_id AS "linkedRecordingId",
  auto_prune_at  AS "autoPruneAt",
  brain_sync_enabled   AS "brainSyncEnabled",
  brain_last_ingest_hash AS "brainLastIngestHash",
  brain_last_ingest_at AS "brainLastIngestAt",
  created_event_pending AS "createdEventPending",
  created_at     AS "createdAt",
  updated_at     AS "updatedAt"
`

// SELECT-only: INSERT/UPDATE RETURNING must not query a pre-write snapshot.
const CAPABILITY_SELECT = `
  public.saved_view_effective_role(id) AS "effectiveRole",
  public.saved_view_edit_operation_scope_allows(id) AS "canEdit"
`

const LIST_SELECT = `
  id,
  workspace_id   AS "workspaceId",
  name,
  name_origin    AS "nameOrigin",
  description,
  icon,
  entity,
  view_type      AS "viewType",
  state,
  nest_parent_id AS "nestParentId",
  position,
  teamspace_id   AS "teamspaceId",
  project_id     AS "projectId",
  shared_project_id AS "sharedProjectId",
  updated_at     AS "updatedAt"
`

type FullRow = {
  effectiveRole?: SavedView['effectiveRole']
  canEdit?: boolean
  pageEventRevision: string | null
  id: string
  workspaceId: string
  createdBy: string
  name: string
  nameOrigin: NameOrigin
  description: string | null
  icon: string | null
  entity: ViewEntity
  viewType: ViewType
  binding: BindingConfig
  page: Page | null
  state: ViewState
  nestParentId: string | null
  position: number
  teamspaceId: string | null
  projectId: string | null
  sharedProjectId: string | null
  fullWidth: boolean
  clearance: 'public' | 'internal' | 'confidential'
  anchorKey: string | null
  linkedRecordingId: string | null
  originPrompt: string | null
  autoPruneAt: Date | null
  brainSyncEnabled: boolean
  brainLastIngestHash: string | null
  brainLastIngestAt: Date | null
  createdEventPending: boolean
  createdAt: Date
  updatedAt: Date
}

type ListRow = {
  effectiveRole?: SavedView['effectiveRole']
  canEdit?: boolean
  id: string
  workspaceId: string
  name: string
  nameOrigin: NameOrigin
  description: string | null
  icon: string | null
  entity: ViewEntity
  viewType: ViewType
  state: ViewState
  nestParentId: string | null
  position: number
  teamspaceId: string | null
  projectId: string | null
  sharedProjectId: string | null
  anchorKey: string | null
  updatedAt: Date
}

function rowToFull(row: FullRow): SavedView {
  return {
    ...(row.effectiveRole !== undefined ? { effectiveRole: row.effectiveRole } : {}),
    ...(row.canEdit !== undefined ? { canEdit: row.canEdit } : {}),
    id: row.id,
    workspaceId: row.workspaceId,
    createdBy: row.createdBy,
    name: row.name,
    nameOrigin: row.nameOrigin,
    description: row.description,
    icon: row.icon,
    anchorKey: row.anchorKey ?? null,
    linkedRecordingId: row.linkedRecordingId ?? null,
    entity: row.entity,
    viewType: row.viewType,
    binding: row.binding,
    page: row.page,
    state: row.state,
    nestParentId: row.nestParentId,
    position: row.position,
    teamspaceId: row.teamspaceId,
    projectId: row.projectId,
    sharedProjectId: row.sharedProjectId ?? null,
    fullWidth: row.fullWidth,
    clearance: row.clearance,
    originPrompt: row.originPrompt,
    autoPruneAt: row.autoPruneAt,
    brainSyncEnabled: row.brainSyncEnabled,
    brainLastIngestHash: row.brainLastIngestHash,
    brainLastIngestAt: row.brainLastIngestAt,
    createdEventPending: row.createdEventPending,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

function rowToList(row: ListRow): SavedViewListRow {
  return {
    ...(row.effectiveRole !== undefined ? { effectiveRole: row.effectiveRole } : {}),
    ...(row.canEdit !== undefined ? { canEdit: row.canEdit } : {}),
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    nameOrigin: row.nameOrigin,
    description: row.description,
    icon: row.icon,
    entity: row.entity,
    viewType: row.viewType,
    state: row.state,
    nestParentId: row.nestParentId,
    position: row.position,
    teamspaceId: row.teamspaceId,
    projectId: row.projectId,
    sharedProjectId: row.sharedProjectId ?? null,
    updatedAt: row.updatedAt,
  }
}

const DEFAULT_DRAFT_TTL_DAYS = 30

function addDays(d: Date, days: number): Date {
  const out = new Date(d.getTime())
  out.setUTCDate(out.getUTCDate() + days)
  return out
}

// ── Page-tree cycle guard (migration 210) ─────────────────────────────

/**
 * Pure cycle-guard for `reparent`. Returns `true` if filing `movingId`
 * under `newParentId` would create a loop in the nest-parent tree.
 *
 * A move is a cycle when:
 *   - `newParentId === movingId` (a page can't be its own parent), or
 *   - `movingId` is an ancestor of `newParentId` — i.e. walking up from
 *     `newParentId` via `parentOf` eventually reaches `movingId`. Reparenting
 *     under one of your own descendants would orphan the in-between chain.
 *
 * `parentOf` returns the `nest_parent_id` of a page (or `null` for a root /
 * `undefined` for unknown). The store builds this lookup by reading the
 * ancestor chain; tests can pass a plain map so the guard has a fast,
 * DB-free unit test.
 *
 * The walk is bounded by `maxDepth` (default 10_000) as a belt-and-braces
 * stop in case the persisted tree is already corrupt (a pre-existing cycle):
 * we treat hitting the bound as "cycle" so a corrupt tree can't hang the
 * reparent.
 */
export function reparentWouldCycle(
  movingId: string,
  newParentId: string | null,
  parentOf: (pageId: string) => string | null | undefined,
  maxDepth = 10_000,
): boolean {
  if (newParentId === null) return false // promoting to root is always safe
  if (newParentId === movingId) return true

  let cursor: string | null | undefined = newParentId
  let steps = 0
  while (cursor != null) {
    if (cursor === movingId) return true
    if (++steps > maxDepth) return true // corrupt tree — refuse the move
    cursor = parentOf(cursor)
  }
  return false
}

/** Canonical copy: the request supplies an identity/version, never content or
 * an envelope. This bounded path preserves the exact source Teamspace/Project
 * (including creator-private); relocation/read-only derivation is not admitted. */
export async function copySavedViewPage(params: {
  userId: string; workspaceId: string; sourcePageId: string; sourceVersion: number
  teamspaceId?: string | null; projectId?: string | null
}): Promise<SavedView> {
  return withPagePlacement(params.workspaceId, params.userId, {
    teamspaceId: params.teamspaceId, projectId: params.projectId,
  }, async (client, placement, source) => {
    if (!source) throw new Error('Canonical copy source was not locked')
    const result = await client.query<FullRow>(`INSERT INTO saved_views
      (workspace_id,created_by,name,name_origin,description,icon,entity,view_type,binding,page,state,
       teamspace_id,project_id,clearance,nest_parent_id,position)
      -- Only the admitted plain snapshot is copied. Do not propagate legacy
      -- live bindings, description/icon source references, or source pointers.
      SELECT workspace_id,$2,$3,'user',NULL,NULL,'tasks','table',
        '{"entity":"tasks","viewType":"table"}'::jsonb,$4::jsonb,'saved',
        $5,$6,$7,NULL,(SELECT COALESCE(MAX(position)+1,0) FROM saved_views WHERE workspace_id=$8 AND nest_parent_id IS NULL)
      FROM saved_views WHERE id=$1 AND workspace_id=$8
      RETURNING ${FULL_SELECT}`, [source.id, params.userId, source.name, JSON.stringify(source.page),
      placement.teamspaceId, placement.projectId ?? null, placement.clearance ?? 'internal', params.workspaceId])
    return rowToFull(result.rows[0])
  }, undefined, { pageId: params.sourcePageId, version: params.sourceVersion })
}

// Bounded tree transaction checks. Plain SELECT supplies intended IDs;
// UPDATE RLS must not silently shrink that set into a partial success.
const TREE_REFUSAL = 'page_tree_mutation_refused'
function requireTreeIds(expected: string[], actual: string[], locked?: Set<string>): void {
  const left = [...expected].sort(), right = [...actual].sort()
  if (left.length !== right.length || left.some((id, index) => id !== right[index])
    || (locked && left.some(id => !locked.has(id)))) throw new Error(TREE_REFUSAL)
}

type TreeRow = {
  id: string; workspaceId: string; name: string; nestParentId: string | null
  position: number; teamspaceId: string | null; projectId: string | null; sharedProjectId: string | null
  updatedAt: Date
}
const TREE_SELECT = `id, workspace_id AS "workspaceId", name,
  nest_parent_id AS "nestParentId", position, teamspace_id AS "teamspaceId", project_id AS "projectId",
  shared_project_id AS "sharedProjectId", updated_at AS "updatedAt"`

/** Resolve an insertion against the same live ordering as the displayed tree. */
function anchoredOrder(siblings: TreeRow[], moving: TreeRow, anchor: PageSiblingAnchor) {
  siblings.sort((a, b) => a.position - b.position
    || b.updatedAt.getTime() - a.updatedAt.getTime() || a.id.localeCompare(b.id))
  const index = siblings.findIndex(row => row.id === anchor.id)
  if (index < 0) throw new Error(TREE_REFUSAL)
  const insertion = anchor.side === 'after' ? index + 1 : index
  siblings.splice(insertion, 0, moving)
  const shifts = siblings.flatMap((row, index) =>
    row.id !== moving.id && row.position !== index ? [{ id: row.id, position: index }] : [])
  return { insertion, shifts }
}

async function writeSiblingPositions(client: PoolClient, changes: { id: string; position: number }[], locked: Set<string>) {
  if (!changes.length) return
  const ids = changes.map(row => row.id)
  const result = await client.query<{ id: string }>(`UPDATE saved_views sv SET position=dest.position
    FROM unnest($1::uuid[], $2::int[]) AS dest(id, position)
    WHERE sv.id=dest.id RETURNING sv.id`, [ids, changes.map(row => row.position)])
  requireTreeIds(ids, result.rows.map(row => row.id), locked)
}

async function lockTreeChanges(client: PoolClient, ids: string[]): Promise<Set<string>> {
  const locked = await client.query<{ id: string }>(
    'SELECT id FROM saved_views WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE', [ids])
  requireTreeIds(ids, locked.rows.map(row => row.id))
  // A lock wait can outlive an existing-grant downgrade. Do not reuse its
  // statement snapshot as admission for subsequent writes.
  const admitted = await client.query<{ id: string }>(`SELECT id FROM saved_views
    WHERE id=ANY($1::uuid[]) AND public.saved_view_edit_operation_scope_allows(id)`, [ids])
  requireTreeIds(ids, admitted.rows.map(row => row.id))
  return new Set(ids)
}

// ── Factory ───────────────────────────────────────────────────────────

/** Construction deps for the saved-views store. */
export type DbSavedViewStoreDeps = {
  /**
   * Best-effort page-lifecycle sink — fired after a successful create / update
   * / move so the workflow event-trigger dispatcher can run `page`-source
   * workflows. Synchronous and fire-and-forget by contract (the store does not
   * await it); a thrown error is swallowed so it never fails a page write.
   * Wired to `publishPageLifecycle` (`../page-event-fanout.ts`) at boot;
   * absent in tests and open builds with no dispatcher.
   */
  onPageLifecycle?: (event: PageLifecycleEvent) => void
}

export function createDbSavedViewStore(
  deps: DbSavedViewStoreDeps = {},
): SavedViewStore {
  // Best-effort emit — a broken sink must never break a page write.
  const emitLifecycle = (event: PageLifecycleEvent): void => {
    if (!deps.onPageLifecycle) return
    try {
      deps.onPageLifecycle(event)
    } catch {
      // swallow — the page write already succeeded
    }
  }
  return {
    async create({ userId, workspaceId, name, description, binding, writtenBy }, options) {
      // Manual /views/new — defaults to 'saved' (the user explicitly
      // created the view through the form). No auto-prune timestamp.
      // Page is seeded as a one-block data page so the new readers can
      // round-trip without a binding fallback.
      const page: Page = {
        blocks: [
          {
            kind: 'data',
            id: crypto.randomUUID(),
            binding,
          },
        ],
      }
      const result = await withPagePlacement(workspaceId, userId, {}, (client, placement) => client.query<FullRow>(
        // `name_origin = 'user'` — the /views/new form always carries a
        // user-chosen name, so it's never auto-title-eligible.
        // `teamspace_id` defaults to the workspace's General teamspace
        // (migration 313) so a programmatic root create stays team-visible.
        `INSERT INTO saved_views
           (workspace_id, created_by, name, name_origin, description, entity, view_type, binding, page, state, auto_prune_at, teamspace_id, clearance)
         VALUES ($1, $2, $3, 'user', $4, $5, $6, $7, $8, 'saved', NULL,
           CASE WHEN $9::boolean THEN $10::uuid ELSE (SELECT t.id FROM teamspaces t WHERE t.workspace_id = $1 AND t.is_default = true) END, $11)
         RETURNING ${FULL_SELECT}`,
        [
          workspaceId,
          userId,
          name,
          description ?? null,
          binding.entity,
          binding.viewType,
          JSON.stringify(binding),
          JSON.stringify(page),
          placement.teamspaceId !== undefined, placement.teamspaceId ?? null, placement.clearance ?? 'internal',
        ],
      ), options)
      const view = rowToFull(result.rows[0])
      emitLifecycle({
        workspaceId: view.workspaceId,
        pageId: view.id,
        sourceVersion: result.rows[0].pageEventRevision ?? undefined,
        parentId: view.nestParentId ?? null,
        title: view.name,
        actorId: userId,
        action: 'created',
        isSystem: writtenBy === 'system',
      })
      return view
    },

    async getById(userId, id) {
      const result = await queryWithRLS<FullRow>(
        userId,
        `SELECT ${FULL_SELECT}, ${CAPABILITY_SELECT} FROM saved_views WHERE id = $1`,
        [id],
      )
      return result.rows[0] ? rowToFull(result.rows[0]) : null
    },

    async list({ userId, workspaceId, entity, state, limit }) {
      const values: unknown[] = [workspaceId]
      let entityClause = ''
      if (entity) {
        values.push(entity)
        entityClause = ` AND entity = $${values.length}`
      }
      // Default to 'saved' — the sidebar lists saved views by default.
      // 'all' includes drafts (used by the /views home page when a user
      // wants to see "everything", e.g. recent drafts surfaced at top).
      let stateClause = ''
      const effectiveState: ViewState | 'all' = state ?? 'saved'
      if (effectiveState !== 'all') {
        values.push(effectiveState)
        stateClause = ` AND state = $${values.length}`
      }
      const cap = Math.min(limit ?? 100, 500)
      values.push(cap)
      const result = await queryWithRLS<ListRow>(
        userId,
        `SELECT ${LIST_SELECT}, ${CAPABILITY_SELECT} FROM saved_views
         WHERE workspace_id = $1${entityClause}${stateClause}
         ORDER BY updated_at DESC
         LIMIT $${values.length}`,
        values,
      )
      return result.rows.map(rowToList)
    },

    async update(userId, id, fields: SavedViewUpdateFields, writtenBy) {
      const sets: string[] = []
      const values: unknown[] = []
      let idx = 1

      if (fields.name !== undefined) {
        sets.push(`name = $${idx++}`)
        values.push(fields.name)
      }
      if (fields.nameOrigin !== undefined) {
        // Stamped alongside a user-driven rename (`'user'`) to freeze the
        // title against auto-title. The placeholder→auto transition uses
        // the dedicated guarded `setAutoTitle` instead. See migration 218.
        sets.push(`name_origin = $${idx++}`)
        values.push(fields.nameOrigin)
      }
      if (fields.description !== undefined) {
        sets.push(`description = $${idx++}`)
        values.push(fields.description)
      }
      if (fields.icon !== undefined) {
        // `null` clears the icon (back to a derived glyph); a string sets it.
        sets.push(`icon = $${idx++}`)
        values.push(fields.icon)
      }
      if (fields.fullWidth !== undefined) {
        // Notion-style per-page width toggle (migration 220).
        sets.push(`full_width = $${idx++}`)
        values.push(fields.fullWidth)
      }
      if (fields.clearance !== undefined) {
        // Page-level clearance (migration 212). The route validates the new
        // value is ≤ the setter's own clearance before reaching here.
        sets.push(`clearance = $${idx++}`)
        values.push(fields.clearance)
      }
      if (fields.binding !== undefined) {
        sets.push(`binding = $${idx++}`)
        values.push(JSON.stringify(fields.binding))
        sets.push(`entity = $${idx++}`)
        values.push(fields.binding.entity)
        sets.push(`view_type = $${idx++}`)
        values.push(fields.binding.viewType)
      }
      if (fields.brainSyncEnabled !== undefined) {
        // Per-page "Sync to brain" toggle (migration 001_doc_brain_sync). The
        // route gates it on the caller being able to write the page; enabling
        // it doesn't ingest here — the auto-on-save trigger does that on the
        // next authored-content change.
        sets.push(`brain_sync_enabled = $${idx++}`)
        values.push(fields.brainSyncEnabled)
      }
      if (fields.linkedRecordingId !== undefined) {
        // Manually-linked recording (migration 339). `null` unlinks. The route
        // has already checked the recording is in this page's workspace and the
        // caller can see it — the FK only guarantees it is a real recording.
        sets.push(`linked_recording_id = $${idx++}`)
        values.push(fields.linkedRecordingId)
      }
      if (fields.projectId !== undefined) {
        sets.push(`project_id = $${idx++}`)
        values.push(fields.projectId)
      }

      if (sets.length === 0) {
        // No-op update — return current row unchanged.
        const cur = await queryWithRLS<FullRow>(
          userId,
          `SELECT ${FULL_SELECT} FROM saved_views WHERE id = $1`,
          [id],
        )
        return cur.rows[0] ? rowToFull(cur.rows[0]) : null
      }

      values.push(id)
      let condition = ''
      if (fields.expectedMetadata) {
        const columns = { name: 'name', icon: 'icon', fullWidth: 'full_width', clearance: 'clearance' } as const
        const column = columns[fields.expectedMetadata.field]
        if (!column) throw new Error('Invalid metadata condition')
        values.push(fields.expectedMetadata.value)
        condition = ` AND ${column} IS NOT DISTINCT FROM $${idx + 1}`
      }
      const result = await queryWithRLS<FullRow>(
        userId,
        `UPDATE saved_views SET ${sets.join(', ')}
         WHERE id = $${idx}${condition}
         RETURNING ${FULL_SELECT}`,
        values,
      )
      if (!result.rows[0]) return null
      const view = rowToFull(result.rows[0])
      // Real metadata change (rename / icon / clearance / binding / brain-sync).
      // The no-op early-return above never reaches here, and the guarded
      // placeholder→auto title transition runs through `setAutoTitle`, not this
      // path, so the auto-titler never self-fires an `updated` event.
      emitLifecycle({
        workspaceId: view.workspaceId,
        pageId: view.id,
        sourceVersion: result.rows[0].pageEventRevision ?? undefined,
        parentId: view.nestParentId ?? null,
        title: view.name,
        actorId: userId,
        action: 'updated',
        isSystem: writtenBy === 'system',
      })
      return view
    },

    async remove(userId, id) {
      const result = await queryWithRLS<{ id: string }>(
        userId,
        `DELETE FROM saved_views WHERE id = $1 RETURNING id`,
        [id],
      )
      return result.rows.length > 0
    },

    // ── Notion-redesign extensions ────────────────────────────────────

    async getPage(userId, id) {
      // Prefer the live collaborative snapshot (documents) over the
      // frozen legacy `saved_views.page` so the AI's lazy block reads
      // (getBlock / queryDataBlock) see what humans see. Falls back to the
      // legacy column for pages never opened collaboratively. See doc.md
      // → "Real-time collaboration".
      const result = await queryWithRLS<{ page: Page | null }>(
        userId,
        `SELECT COALESCE(cd.snapshot_json, sv.page) AS page
           FROM saved_views sv
           LEFT JOIN documents cd ON cd.page_id = sv.id
          WHERE sv.id = $1`,
        [id],
      )
      return result.rows[0]?.page ?? null
    },

    async updatePage(userId, id, page) {
      const result = await queryWithRLS<{ id: string }>(
        userId,
        `UPDATE saved_views SET page = $1 WHERE id = $2 RETURNING id`,
        [JSON.stringify(page), id],
      )
      return result.rows.length > 0
    },

    async setState(userId, id, state) {
      const result = await queryWithRLS<{ id: string }>(
        userId,
        `UPDATE saved_views SET state = $1 WHERE id = $2 RETURNING id`,
        [state, id],
      )
      return result.rows.length > 0
    },

    async setAutoPruneAt(userId, id, when) {
      const result = await queryWithRLS<{ id: string }>(
        userId,
        `UPDATE saved_views SET auto_prune_at = $1 WHERE id = $2 RETURNING id`,
        [when, id],
      )
      return result.rows.length > 0
    },

    async createDraft({ id, userId, workspaceId, name, nameOrigin, icon, entity, viewType, binding, page, nestParentId, autoPruneDays, originPrompt, anchorKey, writtenBy, deferCreatedEvent, teamspaceId, projectId, sharedProjectId, state }, options) {
      // Born-saved rows are durable artifacts (a paid synthesis brief), not
      // speculative renders: no prune date at all, so neither the daily prune
      // worker nor a later `unsave` can strand them on an expired timestamp.
      // The worker's WHERE already requires `state='draft'`; the NULL is the
      // second lock. See CreateDraftInput.state.
      const bornState: ViewState = state ?? 'draft'
      const days = autoPruneDays ?? DEFAULT_DRAFT_TTL_DAYS
      const autoPruneAt = bornState === 'saved' ? null : addDays(new Date(), days)
      // Snapshot the genesis prompt (migration 231). Trim + cap so a pasted
      // wall of text can't bloat the page row — the History card only previews
      // it. Empty / whitespace-only → NULL (no origin entry shown).
      const moving = options?.provenance.kind === 'page-block-move'
      const originPromptValue = moving ? null : originPrompt?.trim().slice(0, 2000) || null
      // Born auto-title-eligible unless the caller already supplied a real
      // title (renderPage/createSubPage pass 'user'). Migration 218.
      const origin: NameOrigin = nameOrigin ?? 'placeholder'
      let replay = false
      const result = await withPagePlacement(workspaceId, userId, { teamspaceId, projectId, nestParentId, ...(sharedProjectId !== undefined ? { sharedProjectId } : {}) }, async (client, placement, source) => {
        if (moving && (!source || !isDeepStrictEqual(source.page, page))) throw new Error('Canonical move source changed before the copy.')
        const privateProof = options?.provenance.kind === 'research-private' ? options.provenance : null
        if (privateProof) {
          if (id !== privateProof.pageId || !(await readResearchDefaultPageSource(client, { userId,workspaceId,activityId:privateProof.activityId,requestMessageId:privateProof.requestMessageId,pageId:privateProof.pageId })).private) throw researchSourceUnavailable()
        }
        const inserted = await client.query<FullRow>(
        // `position` appends to the end of the destination sibling set so
        // new pages get a distinct, contiguous slot instead of all sharing
        // 0 (which broke reparent's gap-open reindexing). The sibling set is
        // scoped exactly like `reparent`/`reorderSiblings`: `nest_parent_id
        // IS NOT DISTINCT FROM` matches the root list (NULL) and any concrete
        // parent, and `workspace_id` keeps the root list per-workspace.
        // `icon` ($10) seeds the page emoji (migration 211) — null when the
        // caller passed none, leaving auto-title's COALESCE suggestion free.
        // `origin_prompt` ($11) snapshots the creating prompt (migration 231 —
        // see `originPromptValue` above); `auto_prune_at` ($12) precedes the
        // trailing `anchor_key` ($13).
        // `anchor_key` ($13) is the stable cross-run identity for workflow
        // `page.reuse === 'per-workflow'` (migration 279); null on every other
        // path. The partial unique index (workspace_id, anchor_key) enforces
        // row-uniqueness only — it does NOT make this find-or-create atomic;
        // the boot `createAnchorPage` adapter converges on a 23505 race by
        // re-reading the winner. See findIdByAnchorKey below.
        // `created_event_pending` ($14) defers the `created` page-event for
        // interactive drafts (migration 283): true → the `created` emit below
        // is skipped and the client fires it later via `commitCreatedEvent`.
        // Programmatic creates pass false (default) and emit immediately.
        // `teamspace_id` (migration 313) is tri-state via $15/$16: an explicit
        // placement ($15 true — a teamspace id, or NULL for a private page)
        // wins; else a nested draft inherits its parent's teamspace; else the
        // workspace's default (General) teamspace, so every AI / workflow /
        // programmatic root create stays team-visible. The subqueries run
        // under RLS: an invisible parent or missing default resolves NULL →
        // a private page, never an insert into a teamspace the caller can't
        // see (the policy WITH CHECK backstops that anyway).
        `INSERT INTO saved_views
           (workspace_id, created_by, name, name_origin, description, icon, entity, view_type, binding, page, state, nest_parent_id, position, origin_prompt, auto_prune_at, anchor_key, created_event_pending, teamspace_id, project_id, clearance, shared_project_id${id ? ', id' : ''})
         VALUES ($1, $2, $3, $4, NULL, $10, $5, $6, $7, $8, $17, $9,
           (SELECT COALESCE(MAX(position) + 1, 0) FROM saved_views
              WHERE nest_parent_id IS NOT DISTINCT FROM $9 AND workspace_id = $1
                AND shared_project_id IS NOT DISTINCT FROM $21::uuid),
           $11, $12, $13, $14,
           CASE
             WHEN $15::boolean THEN $16::uuid
             WHEN $9::uuid IS NOT NULL THEN (SELECT p.teamspace_id FROM saved_views p WHERE p.id = $9)
             ELSE (SELECT t.id FROM teamspaces t WHERE t.workspace_id = $1 AND t.is_default = true)
           END,
           CASE
             WHEN $18::boolean THEN $19::uuid
             WHEN $9::uuid IS NOT NULL THEN (SELECT p.project_id FROM saved_views p WHERE p.id = $9)
             ELSE NULL
           END, $20, $21::uuid${id ? ', $22::uuid' : ''})
         ${id ? 'ON CONFLICT (id) DO NOTHING' : ''}
         RETURNING ${FULL_SELECT}`,
        [
          workspaceId,
          userId,
          name,
          origin,
          entity,
          viewType,
          JSON.stringify(binding),
          JSON.stringify(source?.page ?? page),
          nestParentId ?? null,
          icon ?? null,
          originPromptValue,
          autoPruneAt,
          anchorKey ?? null,
          deferCreatedEvent === true,
          placement.teamspaceId !== undefined,
          placement.teamspaceId ?? null,
          bornState,
          placement.projectId !== undefined,
          placement.projectId ?? null,
          placement.clearance ?? 'internal',
          placement.sharedProjectId ?? null,
          ...(id ? [id] : []),
        ],
        )
        if (!id || inserted.rows.length) return inserted
        // Replays are authenticated on the same live transaction; a read-only
        // grant or ownership in a different workspace is not mutation authority.
        const existing = await client.query<FullRow>(
          `SELECT ${FULL_SELECT} FROM saved_views
           WHERE id = $1 AND workspace_id = $2 AND created_by = $3
             AND saved_view_root_operation_scope_allows(id,true)
             AND (NOT $4::boolean OR (teamspace_id IS NULL AND nest_parent_id IS NULL AND project_id IS NULL
               AND shared_project_id IS NULL AND clearance='internal' AND public.saved_view_edit_operation_scope_allows(id)))`,
          [id, workspaceId, userId, !!privateProof])
        if (!existing.rows[0]) {
          throw Object.assign(new Error('Page ID is already in use'), { code: privateProof ? 'research_page_placement_conflict' : 'PAGE_ID_CONFLICT' })
        }
        replay = true
        return existing
      }, options)
      const view = rowToFull(result.rows[0])
      // Deferred (interactive) drafts hold their `created` event until the
      // client commits it (debounced typing / navigate-away) via
      // `commitCreatedEvent`; every other create fires it now.
      if (!deferCreatedEvent && !replay) {
        emitLifecycle({
          workspaceId: view.workspaceId,
          pageId: view.id,
          sourceVersion: result.rows[0].pageEventRevision ?? undefined,
          parentId: view.nestParentId ?? null,
          title: view.name,
          actorId: userId,
          action: 'created',
          isSystem: writtenBy === 'system',
        })
      }
      return view
    },

    async commitCreatedEvent(userId, id) {
      // Atomic single-fire: only the call that flips `created_event_pending`
      // from true → false emits. Concurrent commits (typing debounce vs the
      // navigate-away flush, a double-click, a reload re-arming) see 0 rows and
      // no-op, so the workflow fires exactly once. RLS-scoped by `userId`.
      const result = await queryWithRLS<FullRow>(
        userId,
        `UPDATE saved_views
            SET created_event_pending = false
          WHERE id = $1 AND created_event_pending = true
          RETURNING ${FULL_SELECT}`,
        [id],
      )
      const row = result.rows[0]
      if (!row) return false
      const view = rowToFull(row)
      // A human committing through the doc editor — always a `user` write (the
      // deferral path is interactive-only), so it fires for a default
      // `fromBots: false` subscription.
      emitLifecycle({
        workspaceId: view.workspaceId,
        pageId: view.id,
        sourceVersion: result.rows[0].pageEventRevision ?? undefined,
        parentId: view.nestParentId ?? null,
        title: view.name,
        actorId: userId,
        action: 'created',
        isSystem: false,
      })
      return true
    },

    async findDraftByBinding(userId, workspaceId, binding) {
      // Out-app renderView reuse (see SavedViewStore.findDraftByBinding).
      // jsonb `=` is structural (key order independent), so the exact
      // binding a repeat call re-sends matches the stored one. The page
      // predicate keeps the match to untouched chat-minted seeds: one
      // block, kind 'data' — an edited or saved page never matches.
      const result = await queryWithRLS<{ id: string; name: string }>(
        userId,
        `SELECT id, name FROM saved_views
          WHERE workspace_id = $1
            AND state = 'draft'
            AND binding = $2::jsonb
            AND jsonb_array_length(page->'blocks') = 1
            AND page->'blocks'->0->>'kind' = 'data'
          ORDER BY created_at DESC
          LIMIT 1`,
        [workspaceId, JSON.stringify(binding)],
      )
      return result.rows[0] ?? null
    },

    async findIdByAnchorKey(userId, workspaceId, anchorKey) {
      // Find-or-create lookup for workflow `page.reuse === 'per-workflow'`
      // (migration 279). RLS-scoped by `userId` (a workspace member); the
      // `(workspace_id, anchor_key)` partial unique index makes this a single
      // index probe.
      const result = await queryWithRLS<{ id: string }>(
        userId,
        `SELECT id FROM saved_views
          WHERE workspace_id = $1 AND anchor_key = $2
          LIMIT 1`,
        [workspaceId, anchorKey],
      )
      return result.rows[0]?.id ?? null
    },

    async setAutoTitle(userId, id, title, icon) {
      // Conditional placeholder→auto transition (migration 218). The
      // `WHERE name_origin = 'placeholder'` predicate is the race guard:
      // exactly one of the concurrent human/AI triggers matches, the other
      // sees 0 rows and no-ops. Idempotent after the flip.
      //
      // `icon = COALESCE(icon, $3)` fills the suggested emoji only when the
      // user hasn't already chosen one — a user emoji is never clobbered, and
      // a null suggestion (model emitted no emoji) leaves the column be.
      const result = await queryWithRLS<{ name: string; icon: string | null }>(
        userId,
        `UPDATE saved_views
            SET name = $2, name_origin = 'auto', icon = COALESCE(icon, $3), updated_at = now()
          WHERE id = $1 AND name_origin = 'placeholder'
          RETURNING name, icon`,
        [id, title, icon ?? null],
      )
      const row = result.rows[0]
      return row ? { name: row.name, icon: row.icon ?? null } : null
    },

    // ── Doc page-tree (migration 210) ──────────────────────────────

    async reparent(userId, id, newNestParentId, position, writtenBy, teamspaceId, projectId, contextMoveConfirmed, siblingAnchor, sharedProjectId) {
      const client = await getAppPool().connect()
      try {
        await client.query('BEGIN')
        await applyRLSGucs(client, userId)
        const initial = (await client.query<{ workspaceId: string }>(
          'SELECT workspace_id AS "workspaceId" FROM saved_views WHERE id=$1', [id])).rows[0]
        if (!initial) throw new Error(TREE_REFUSAL)
        // Same order as authored placement: workspace barrier before Page locks.
        const workspace = await client.query('SELECT id FROM workspaces WHERE id=$1 FOR UPDATE', [initial.workspaceId])
        if (!workspace.rows.length) throw new Error(TREE_REFUSAL)
        const workspaceId = initial.workspaceId

        const plan = async () => {
          const root = (await client.query<TreeRow>(`SELECT ${TREE_SELECT} FROM saved_views WHERE id=$1 AND workspace_id=$2`, [id, workspaceId])).rows[0]
          if (!root) throw new Error(TREE_REFUSAL)
          const parent = newNestParentId === null ? undefined : (await client.query<TreeRow>(
            `SELECT ${TREE_SELECT} FROM saved_views WHERE id=$1 AND workspace_id=$2`, [newNestParentId, workspaceId])).rows[0]
          if (newNestParentId !== null && !parent) throw new Error(TREE_REFUSAL)
          // A collection is an audience, unlike a legacy Project focus. Root
          // promotion without a destination keeps both; leaving a collection
          // must not carry its Project focus into the Teamspace.
          const destShared = parent ? parent.sharedProjectId : sharedProjectId !== undefined
            ? sharedProjectId : teamspaceId ? null : root.sharedProjectId
          if (sharedProjectId !== undefined && sharedProjectId !== destShared) throw new Error(TREE_REFUSAL)
          if (destShared && (teamspaceId || (projectId !== undefined && projectId !== destShared))) throw new Error(TREE_REFUSAL)
          const destTeamspaceId = parent ? parent.teamspaceId : destShared ? null
            : teamspaceId === undefined ? root.teamspaceId : teamspaceId
          const collectionChanged = destShared !== root.sharedProjectId
          const destProjectId = parent ? parent.projectId : collectionChanged ? destShared
            : projectId === undefined ? root.projectId : projectId
          if (collectionChanged && ((!root.teamspaceId && !root.sharedProjectId) || (!destTeamspaceId && !destShared))) throw new Error(TREE_REFUSAL)
          const contextChanged = collectionChanged || destTeamspaceId !== root.teamspaceId || destProjectId !== root.projectId
          if (contextChanged && contextMoveConfirmed !== true) throw new Error(TREE_REFUSAL)
          // Visible structural set only; this does not certify hidden descendants.
          // UNION bounds corrupt cycles without inventing a new tree-size limit.
          const related = await client.query<TreeRow>(`WITH RECURSIVE subtree AS (
              SELECT id FROM saved_views WHERE id=$1
              UNION SELECT sv.id FROM saved_views sv JOIN subtree s ON sv.nest_parent_id=s.id
            ), ancestors AS (
              SELECT id,nest_parent_id FROM saved_views WHERE id=$2
              UNION SELECT sv.id,sv.nest_parent_id FROM saved_views sv JOIN ancestors a ON sv.id=a.nest_parent_id
            ) SELECT ${TREE_SELECT} FROM saved_views
              WHERE workspace_id=$3 AND (id IN(SELECT id FROM ancestors)
                OR (id IN(SELECT id FROM subtree) AND $5::boolean)
                OR id=$1 OR (nest_parent_id IS NOT DISTINCT FROM $2
                  AND ($2::uuid IS NOT NULL OR teamspace_id IS NOT DISTINCT FROM $4::uuid)))`,
          [id, newNestParentId, workspaceId, destTeamspaceId, contextChanged])
          const rows = new Map(related.rows.map(row => [row.id, row]))
          if (reparentWouldCycle(id, newNestParentId, parentId => rows.get(parentId)?.nestParentId)) throw new Error(TREE_REFUSAL)
          const affected = new Set([id])
          const siblings = related.rows.filter(row => row.id !== id && row.nestParentId === newNestParentId
            && (newNestParentId !== null || row.teamspaceId === destTeamspaceId)
            && row.sharedProjectId === destShared)
          const order = siblingAnchor ? anchoredOrder(siblings, root, siblingAnchor) : null
          if (order) {
            for (const row of order.shifts) affected.add(row.id)
          } else {
            const projected = siblings.map(row => ({ id: row.id, position: row.position >= position ? row.position + 1 : row.position }))
            for (const row of siblings) if (row.position >= position) affected.add(row.id)
            projected.push({ id, position })
            projected.sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
            projected.forEach((row, index) => { if (row.position !== index) affected.add(row.id) })
          }
          if (contextChanged) {
            const descendants = new Set([id])
            let changed = true
            while (changed) {
              changed = false
              for (const row of related.rows) if (row.nestParentId && descendants.has(row.nestParentId) && !descendants.has(row.id)) {
                descendants.add(row.id); changed = true
              }
            }
            for (const descendant of descendants) affected.add(descendant)
          }
          return { root, destTeamspaceId, destProjectId, destShared, collectionChanged, contextChanged, order, affected: [...affected] }
        }

        const before = await plan(), locked = await lockTreeChanges(client, before.affected)
        const current = await plan()
        requireTreeIds(before.affected, current.affected, locked)
        const { order } = current
        const movedPosition = order?.insertion ?? position
        if (order && !order.shifts.length && current.root.nestParentId === newNestParentId
          && !current.contextChanged && current.root.position === movedPosition) {
          await client.query('COMMIT')
          return true
        }
        await client.query(`SELECT set_config('app.page_event_moved_id',$1,true),
          set_config('app.page_project_move',CASE WHEN $2::boolean THEN $1 ELSE '' END,true)`, [id, current.collectionChanged])
        if (order) {
          await writeSiblingPositions(client, order.shifts, locked)
        } else {
          const gapParams = [newNestParentId, id, position, workspaceId, current.destTeamspaceId, current.destShared]
          const gapWhere = `nest_parent_id IS NOT DISTINCT FROM $1 AND id<>$2 AND position>=$3
            AND workspace_id=$4 AND ($1::uuid IS NOT NULL OR teamspace_id IS NOT DISTINCT FROM $5::uuid)
            AND shared_project_id IS NOT DISTINCT FROM $6::uuid`
          const gap = (await client.query<{ id: string }>(`SELECT id FROM saved_views WHERE ${gapWhere}`, gapParams)).rows.map(row => row.id)
          requireTreeIds(gap, gap, locked)
          const shifted = await client.query<{ id: string }>(`UPDATE saved_views SET position=position+1 WHERE ${gapWhere} RETURNING id`, gapParams)
          requireTreeIds(gap, shifted.rows.map(row => row.id), locked)
        }
        const moved = await client.query<{ id: string }>(`UPDATE saved_views
          SET nest_parent_id=$1,position=$2,teamspace_id=$4,project_id=$5,shared_project_id=$6 WHERE id=$3 RETURNING id`,
        [newNestParentId, movedPosition, id, current.destTeamspaceId, current.destProjectId, current.destShared])
        requireTreeIds([id], moved.rows.map(row => row.id), locked)

        if (current.contextChanged) {
          const subtree = `WITH RECURSIVE subtree AS (
            SELECT id FROM saved_views WHERE id=$1
            UNION SELECT sv.id FROM saved_views sv JOIN subtree s ON sv.nest_parent_id=s.id
          )`
          const expected = (await client.query<{ id: string }>(`${subtree} SELECT id FROM subtree`, [id])).rows.map(row => row.id)
          requireTreeIds(expected, expected, locked)
          const propagated = await client.query<{ id: string }>(`${subtree} UPDATE saved_views
            SET teamspace_id=$2,project_id=$3,shared_project_id=$4 WHERE id IN(SELECT id FROM subtree) RETURNING id`,
          [id, current.destTeamspaceId, current.destProjectId, current.destShared])
          requireTreeIds(expected, propagated.rows.map(row => row.id), locked)
        }

        if (!order) {
          const ordered = `WITH ordered AS (
            SELECT id,ROW_NUMBER() OVER(ORDER BY position ASC,id ASC)-1 AS rn FROM saved_views
            WHERE nest_parent_id IS NOT DISTINCT FROM $1 AND workspace_id=$2
              AND ($1::uuid IS NOT NULL OR teamspace_id IS NOT DISTINCT FROM $3::uuid)
              AND shared_project_id IS NOT DISTINCT FROM $4::uuid
          )`
          const orderParams = [newNestParentId, workspaceId, current.destTeamspaceId, current.destShared]
          const expectedOrder = (await client.query<{ id: string }>(`${ordered} SELECT sv.id FROM saved_views sv
            JOIN ordered ON sv.id=ordered.id WHERE sv.position<>ordered.rn`, orderParams)).rows.map(row => row.id)
          requireTreeIds(expectedOrder, expectedOrder, locked)
          const normalized = await client.query<{ id: string }>(`${ordered} UPDATE saved_views sv
            SET position=ordered.rn FROM ordered WHERE sv.id=ordered.id AND sv.position<>ordered.rn RETURNING sv.id`, orderParams)
          requireTreeIds(expectedOrder, normalized.rows.map(row => row.id), locked)
        }
        const eventRow = (await client.query<{ pageEventRevision: string }>(
          'SELECT page_event_revision AS "pageEventRevision" FROM saved_views WHERE id=$1', [id])).rows[0]
        if (!eventRow) throw new Error(TREE_REFUSAL)
        await client.query('COMMIT')
        emitLifecycle({ workspaceId, pageId: id, parentId: newNestParentId, title: current.root.name,
          sourceVersion: eventRow.pageEventRevision, actorId: userId, action: 'moved', isSystem: writtenBy === 'system' })
        return true
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {})
        if ((err as { code?: string }).code === '42501' || (err as Error).message === TREE_REFUSAL) return false
        throw err
      } finally {
        await rollbackAndRelease(client)
      }
    },

    async reorderSiblings(userId, nestParentId, orderedIds) {
      if (orderedIds.length === 0) return
      if (new Set(orderedIds).size !== orderedIds.length) throw new Error(TREE_REFUSAL)
      const client = await getAppPool().connect()
      try {
        await client.query('BEGIN')
        await applyRLSGucs(client, userId)
        const read = () => client.query<TreeRow>(`SELECT ${TREE_SELECT} FROM saved_views WHERE id=ANY($1::uuid[])`, [orderedIds])
        const initial = await read()
        requireTreeIds(orderedIds, initial.rows.map(row => row.id))
        const workspaceId = initial.rows[0].workspaceId
        if (initial.rows.some(row => row.workspaceId !== workspaceId || row.nestParentId !== nestParentId)) throw new Error(TREE_REFUSAL)
        const workspace = await client.query('SELECT id FROM workspaces WHERE id=$1 FOR UPDATE', [workspaceId])
        if (!workspace.rows.length) throw new Error(TREE_REFUSAL)
        const plan = async () => {
          const rows = (await read()).rows
          requireTreeIds(orderedIds, rows.map(row => row.id))
          if (rows.some(row => row.workspaceId !== workspaceId || row.nestParentId !== nestParentId)) throw new Error(TREE_REFUSAL)
          return rows.filter(row => row.position !== orderedIds.indexOf(row.id)).map(row => row.id)
        }
        const affected = await plan(), locked = await lockTreeChanges(client, affected)
        requireTreeIds(affected, await plan(), locked)
        for (const [position, id] of orderedIds.entries()) {
          if (!locked.has(id)) continue
          const updated = await client.query<{ id: string }>(`UPDATE saved_views SET position=$1
            WHERE id=$2 AND nest_parent_id IS NOT DISTINCT FROM $3 AND workspace_id=$4 AND position<>$1 RETURNING id`,
          [position, id, nestParentId, workspaceId])
          requireTreeIds([id], updated.rows.map(row => row.id), locked)
        }
        await client.query('COMMIT')
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {})
        if ((err as { code?: string }).code === '42501') throw new Error(TREE_REFUSAL)
        throw err
      } finally {
        await rollbackAndRelease(client)
      }
    },

    async pruneExpiredDraftsSystem() {
      // System-bypass path — the prune worker has no userId. Bare query
      // is fine here because saved_views' system_bypass RLS policy
      // defaults open.
      //
      // A draft filed inside a *saved* (Favorites) subtree is **kept by
      // ancestry**: the parent's save covers it, so it must never be
      // pruned even once its own `auto_prune_at` lapses. We first collect
      // the expired-draft candidates (cheap — the partial index on
      // `(auto_prune_at) WHERE state='draft' AND auto_prune_at IS NOT NULL`
      // from migration 184 drives the `candidate` CTE), then climb each
      // candidate's `nest_parent_id` chain and drop any candidate that has
      // a `state='saved'` ancestor. The depth cap (100) makes the recursion
      // terminate even on a corrupt parent cycle. Mirrors the frontend
      // `savedAncestorIds` rule — the two MUST agree, or the sidebar would
      // hide a draft's Save CTA while this worker silently deletes it.
      const result = await query<{ id: string }>(
        `WITH RECURSIVE candidate AS (
           SELECT id, nest_parent_id
             FROM saved_views
            WHERE state = 'draft'
              AND auto_prune_at IS NOT NULL
              AND auto_prune_at < now()
         ),
         ancestry AS (
           SELECT c.id AS candidate_id, p.id AS ancestor_id,
                  p.state AS ancestor_state, p.nest_parent_id AS next_parent,
                  1 AS depth
             FROM candidate c
             JOIN saved_views p ON p.id = c.nest_parent_id
           UNION ALL
           SELECT a.candidate_id, p.id, p.state, p.nest_parent_id, a.depth + 1
             FROM ancestry a
             JOIN saved_views p ON p.id = a.next_parent
            WHERE a.depth < 100
         ),
         kept AS (
           SELECT DISTINCT candidate_id FROM ancestry WHERE ancestor_state = 'saved'
         )
         DELETE FROM saved_views
          WHERE id IN (SELECT id FROM candidate)
            AND id NOT IN (SELECT candidate_id FROM kept)
          RETURNING id`,
      )
      return result.rows.map((r) => r.id)
    },

    // ── Brain sync (migration 001_doc_brain_sync) ──────────────────────

    async getBrainSyncStateSystem(id) {
      // System-bypass read — the auto-on-save trigger (doc-sync → API
      // /internal/ingest-page) has no member userId; the route authorises by
      // resolving the page owner. `createdBy` + `workspaceId` scope the ingest.
      const result = await query<{
        workspaceId: string
        createdBy: string
        brainSyncEnabled: boolean
        brainLastIngestHash: string | null
        brainLastIngestAt: Date | null
      }>(
        `SELECT workspace_id AS "workspaceId",
                created_by    AS "createdBy",
                brain_sync_enabled     AS "brainSyncEnabled",
                brain_last_ingest_hash AS "brainLastIngestHash",
                brain_last_ingest_at   AS "brainLastIngestAt"
           FROM saved_views WHERE id = $1`,
        [id],
      )
      return result.rows[0] ?? null
    },

    async getPageEventContextSystem(id) {
      // A new body-settle receipt captures current parent/Teamspace metadata
      // under a page lock without pretending that an earlier write is current.
      const result = await query<{
        sourceVersion: string
        workspaceId: string
        parentId: string | null
        title: string | null
      }>(
        `SELECT context->>'sourceVersion' AS "sourceVersion",
                context->>'workspaceId' AS "workspaceId",
                context->>'parentId' AS "parentId",
                context->>'title' AS "title"
           FROM (SELECT capture_page_body_event_context($1) AS context) captured
          WHERE context IS NOT NULL`,
        [id],
      )
      return result.rows[0] ?? null
    },
  }
}

/**
 * System-side page read (no RLS, no `AccessContext`). Returns the live
 * page blocks — preferring the collaborative snapshot over the legacy
 * column, same COALESCE as the RLS-scoped `getPage`. Used by the anonymous
 * public-share route, which has no member `userId`; access is already
 * gated by the link-token resolver before this is called.
 *
 * [COMP:doc/public-share-route]
 */
export async function getPageSystem(id: string): Promise<Page | null> {
  const result = await query<{ page: Page | null }>(
    `SELECT COALESCE(cd.snapshot_json, sv.page) AS page
       FROM saved_views sv
       LEFT JOIN documents cd ON cd.page_id = sv.id
      WHERE sv.id = $1`,
    [id],
  )
  return result.rows[0]?.page ?? null
}

/**
 * System-side read of a page's recording pointer — the two ways a page carries
 * a recording (`anchor_key = 'recording-synthesis:<id>'` for a synthesis
 * brief, `linked_recording_id` for a manual link, migration 339). Used by the
 * anonymous public-share render to surface the page's recording chrome; access
 * is already gated by the link/publish/site resolver before this is called.
 *
 * [COMP:doc/public-recording]
 */
export async function getPageRecordingPointerSystem(
  id: string,
): Promise<{ anchorKey: string | null; linkedRecordingId: string | null } | null> {
  const result = await query<{ anchorKey: string | null; linkedRecordingId: string | null }>(
    `SELECT anchor_key AS "anchorKey", linked_recording_id AS "linkedRecordingId"
       FROM saved_views
      WHERE id = $1`,
    [id],
  )
  return result.rows[0] ?? null
}

type PageTreeNeighborRow = {
  rel: 'self' | 'teamspace' | 'ancestor' | 'sibling' | 'child'
  id: string
  name: string
  icon: string | null
  state: ViewState | null
  /** ancestor: distance from the page (1 = parent); sibling/child: `position`. */
  ord: number
  /** sibling/child: the FULL count of that set (window count, pre-LIMIT). */
  total: string | number
}

/**
 * The page's neighbourhood in the nested page tree, for the doc chat's
 * `# Where this page sits` block (doc.md → "Page-tree visibility"): the
 * ancestor chain (root → parent, depth-capped), the siblings under the same
 * parent, the direct sub-pages, and the teamspace it lives in. ONE round trip,
 * RLS-scoped through `queryWithRLS` - workspace membership + per-page
 * clearance already decide what the caller may see, so a hidden ancestor
 * simply ends the walk early and a hidden sibling is absent, never leaked.
 *
 * Siblings of a ROOT page are the other root pages of the SAME teamspace
 * (`nest_parent_id IS NULL` alone would mix every teamspace's roots); nested
 * pages share their parent regardless of teamspace. Both lists are fetched to
 * `PAGE_TREE_LIST_CAP` (the renderer's cut) plus the true total via a window
 * count, so "…and N more" is exact. Ancestor depth is capped at 32 as a
 * belt-and-braces stop on a corrupt (cyclic) tree - the reparent cycle guard
 * makes one unreachable through the product.
 *
 * Returns `null` when the page is invisible to the caller (missing or RLS-hidden) -
 * detected by the absence of the `self` row in the same result set.
 */
export async function getPageTreeNeighborhood(
  userId: string,
  pageId: string,
): Promise<PageTreeNeighborhood | null> {
  const result = await queryWithRLS<PageTreeNeighborRow>(
    userId,
    `WITH RECURSIVE self AS (
       SELECT id, workspace_id, nest_parent_id, teamspace_id, shared_project_id
         FROM saved_views WHERE id = $1
     ), anc AS (
       SELECT p.id, p.name, p.icon, p.state, p.nest_parent_id, 1 AS depth
         FROM saved_views p JOIN self s ON p.id = s.nest_parent_id
       UNION ALL
       SELECT p.id, p.name, p.icon, p.state, p.nest_parent_id, a.depth + 1
         FROM saved_views p JOIN anc a ON p.id = a.nest_parent_id
        WHERE a.depth < 32
     ), sib AS (
       SELECT v.id, v.name, v.icon, v.state, v.position, count(*) OVER () AS total
         FROM saved_views v JOIN self s ON v.workspace_id = s.workspace_id
        WHERE v.id <> s.id
          AND v.nest_parent_id IS NOT DISTINCT FROM s.nest_parent_id
          AND (s.nest_parent_id IS NOT NULL OR (v.teamspace_id IS NOT DISTINCT FROM s.teamspace_id
            AND v.shared_project_id IS NOT DISTINCT FROM s.shared_project_id))
        ORDER BY v.position ASC, v.updated_at DESC
        LIMIT $2
     ), kid AS (
       SELECT v.id, v.name, v.icon, v.state, v.position, count(*) OVER () AS total
         FROM saved_views v
        WHERE v.nest_parent_id = $1
        ORDER BY v.position ASC, v.updated_at DESC
        LIMIT $2
     )
     SELECT 'self'::text AS rel, id, ''::text AS name, NULL::text AS icon, NULL::text AS state, 0 AS ord, 0::bigint AS total FROM self
     UNION ALL
     SELECT 'ancestor'::text, id, name, icon, state, depth, 0::bigint FROM anc
     UNION ALL
     SELECT 'sibling'::text, id, name, icon, state, position, total FROM sib
     UNION ALL
     SELECT 'child'::text, id, name, icon, state, position, total FROM kid
     UNION ALL
     SELECT 'teamspace'::text, t.id, t.name, t.icon, NULL::text, 0, 0::bigint
       FROM teamspaces t JOIN self s ON t.id = s.teamspace_id`,
    [pageId, PAGE_TREE_LIST_CAP],
  )

  // No `self` row = the page is missing or RLS-hidden from this caller.
  if (!result.rows.some((r) => r.rel === 'self')) return null

  const toNeighbor = (r: PageTreeNeighborRow): PageTreeNeighbor => ({
    id: r.id,
    title: r.name,
    icon: r.icon,
    state: r.state,
  })
  const ancestors = result.rows
    .filter((r) => r.rel === 'ancestor')
    .sort((a, b) => b.ord - a.ord) // deepest first = root first
    .map(toNeighbor)
  const sibRows = result.rows.filter((r) => r.rel === 'sibling').sort((a, b) => a.ord - b.ord)
  const kidRows = result.rows.filter((r) => r.rel === 'child').sort((a, b) => a.ord - b.ord)
  const teamspaceRow = result.rows.find((r) => r.rel === 'teamspace')

  return {
    teamspace: teamspaceRow ? { id: teamspaceRow.id, name: teamspaceRow.name } : null,
    ancestors,
    siblings: sibRows.map(toNeighbor),
    siblingTotal: sibRows.length > 0 ? Number(sibRows[0].total) : 0,
    children: kidRows.map(toNeighbor),
    childTotal: kidRows.length > 0 ? Number(kidRows[0].total) : 0,
  }
}

/** How a `child_page` target is reachable from a shared page (doc.md "Subtree
 *  share"): `subtree` = nested under the rendered page, addressable through
 *  the same share (token-scoped URL on a link share); `published` = outside
 *  the subtree but independently published (universal `/share/p/<id>` URL). */
export type ChildPageLabel = { name: string; icon: string | null; via: 'subtree' | 'published' }

/**
 * System-side batch lookup of `child_page` display labels for a public render.
 * `anchorPageId` is the SHARE-SUBTREE ROOT the caller already verified access
 * through: the token's granted root for a link share (so sibling/up-tree
 * targets inside the token subtree still resolve), the rendered page for a
 * published render, or the previewed page for the owner preview. A child
 * resolves
 * when it is (a) inside that subtree — its `nest_parent_id` chain passes
 * through the anchor — or (b) independently published (a live `published`
 * grant on it or an ancestor that is still `clearance='public'`, covering
 * "Link to page" targets outside the subtree). The child's own clearance is
 * deliberately NOT a gate for (a): sharing a page shares everything nested
 * under it. Any other child resolves to no entry and the renderer blanks the
 * block (no id/title leak). Only name + icon are read.
 */
export async function getChildPageLabelsSystem(
  ids: string[],
  anchorPageId: string,
): Promise<Map<string, ChildPageLabel>> {
  const map = new Map<string, ChildPageLabel>()
  if (ids.length === 0) return map
  const result = await query<{
    id: string
    name: string
    icon: string | null
    inSubtree: boolean
    published: boolean
  }>(
    `WITH RECURSIVE walk AS (
       SELECT id AS start_id, id, nest_parent_id, clearance
         FROM saved_views WHERE id = ANY($1)
       UNION ALL
       SELECT w.start_id, sv.id, sv.nest_parent_id, sv.clearance
         FROM saved_views sv JOIN walk w ON sv.id = w.nest_parent_id
     )
     SELECT t.id, t.name, t.icon,
            bool_or(w.id = $2::uuid) AS "inSubtree",
            bool_or(pg.id IS NOT NULL AND w.clearance = 'public') AS published
       FROM saved_views t
       JOIN walk w ON w.start_id = t.id
       LEFT JOIN page_grants pg
              ON pg.page_id = w.id
             AND pg.principal_type = 'published'
             AND pg.revoked_at IS NULL
             AND (pg.expires_at IS NULL OR pg.expires_at > now())
      WHERE t.id = ANY($1)
      GROUP BY t.id, t.name, t.icon`,
    [ids, anchorPageId],
  )
  for (const r of result.rows) {
    if (r.inSubtree) map.set(r.id, { name: r.name, icon: r.icon, via: 'subtree' })
    else if (r.published) map.set(r.id, { name: r.name, icon: r.icon, via: 'published' })
  }
  return map
}

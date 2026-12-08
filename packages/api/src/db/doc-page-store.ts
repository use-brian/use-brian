/**
 * Doc v1 — `DocPageStore` adapter backed by `saved_views` rows.
 *
 * Phase 1 Batch 2 / Agent P1C. Fulfils the `DocPageStore` interface
 * declared in `packages/core/src/doc/tools.ts`.
 *
 * The interface is intentionally narrow:
 *   - `getVersionedPage(userId, pageId)` — RLS-gated SELECT of
 *     `(page, version, name)` from a single `saved_views` row.
 *   - `applyPatch(...)` — atomic compare-and-swap on `version`. Lock #8:
 *     concurrent patches against the same base version are mutually
 *     exclusive because exactly one row matches the `WHERE version =
 *     $expectedVersion` predicate at a time. Loser sees 0 rows affected.
 *
 * Title source. Phase 1's compatibility seam stores the page title in
 * `saved_views.name` (see `core/src/doc/page-types.ts` →
 * `VersionedPage.title`). Phase 5 may split title-as-block, at which
 * point this adapter changes.
 *
 * RLS. `saved_views_workspace_member` already gates reads/writes by
 * workspace membership; we route through `queryWithRLS(userId, ...)`
 * which sets `app.current_user_id` per call. No system bypass needed —
 * every doc patch is initiated by a logged-in user (or a workflow
 * step whose userId carries through).
 *
 * [COMP:api/doc-page-store]
 */

import type { DocPageRead, DocPageStore } from '@use-brian/core/doc/tools.js'
import type { SessionContextAuthority } from '@use-brian/core/memory/session-state-types.js'
import type { Page } from '@use-brian/core/views/blocks.js'
import type { NameOrigin } from '@use-brian/core/views/types.js'
import type { ScopeSource } from '@use-brian/agent-runtime/security/derived-scope.js'
import type { ToolContext } from '@use-brian/agent-runtime/tools/types.js'
import { readCurrentPageReceipt } from '../application-platform/conversation-evidence.js'
import { assertSynthesisSourceRetention } from '../synthesis/source-retention.js'
import { isSensitivity, maxSensitivity } from '@use-brian/agent-runtime/security/sensitivity.js'
import { assertScopeEvidenceFitsCeiling, validateCallerScopeEvidence, validateAudienceScopeEvidence } from '../context-scope/caller-evidence.js'
import { nativeSourceAssistant } from '../context-scope/native-invocation-evidence.js'
import { runWithAgentAccess } from './agent-access-context.js'
import { queryWithRLS, withRLSTransaction } from './client.js'
import { readPageThreadAudienceAuthority } from '../context-scope/page-thread-audience.js'
import type { PoolClient } from 'pg'

type PagePatch = Parameters<DocPageStore['applyPatch']>[0]
export type SynthesisPageStore = DocPageStore & {
  applySynthesisPatch?: (patch: PagePatch, invocation: SessionContextAuthority) => ReturnType<DocPageStore['applyPatch']>
}

export class SynthesisPageAudienceError extends Error {
  constructor() { super('This Page cannot receive the research findings.') }
}

function writePagePatch({ pageId, nextPage, undo, expectedVersion }: PagePatch,
  query: (sql: string, values: unknown[]) => Promise<{ rows: { version: number }[] }>) {
  return query(`UPDATE saved_views
    SET page       = $1::jsonb,
        version    = version + 1,
        last_undo  = $2::jsonb,
        updated_at = now()
    WHERE id = $3
      AND version = $4
    RETURNING version`, [JSON.stringify(nextPage), JSON.stringify(undo), pageId, expectedVersion])
}

/** Derivation is a separate decision from the editor's Page role. Hold the
 * recipient and version through the actual app-role write. */
async function applySynthesisPatch(patch: PagePatch, { execution, accumulator }: SessionContextAuthority) {
  const { userId, pageId } = patch
  const { security } = execution
  const { workspaceId } = security.ceiling
  if (!security.destination || security.access.userId !== userId || patch.moveGuard) throw new SynthesisPageAudienceError()
  await security.authority.assertCurrent()
  return runWithAgentAccess(security.access, () => withRLSTransaction(userId, async client => {
    const placement = (await client.query<{ teamspace: string | null }>(`SELECT teamspace_id AS teamspace FROM saved_views
      WHERE id=$1 AND workspace_id=$2`, [pageId, workspaceId])).rows[0]
    if (!placement) throw new SynthesisPageAudienceError()
    // Teamspace metadata follows the usual workspace-first placement lock.
    // Recheck its identity below, after acquiring the Page lock.
    const team = placement.teamspace ? (await client.query<{ sensitivity: string; label: string }>(
      'SELECT sensitivity,compartment AS label FROM lock_page_placement_teamspace($1,$2)', [workspaceId, placement.teamspace])).rows[0] : null
    const member = await client.query(`SELECT w.id FROM workspaces w JOIN workspace_members m ON m.workspace_id=w.id
      WHERE w.id=$1 AND m.user_id=$2 FOR SHARE OF w,m`, [workspaceId, userId])
    if (!member.rowCount) throw new SynthesisPageAudienceError()
    const target = (await client.query<{ version: number; clearance: string; owner: string; teamspace: string | null;
      sharedProject: string | null; parent: string | null }>(`SELECT version,clearance,created_by AS owner,
      teamspace_id AS teamspace,shared_project_id AS "sharedProject",nest_parent_id AS parent
      FROM saved_views WHERE id=$1 AND workspace_id=$2 AND saved_view_edit_operation_scope_allows(id) FOR UPDATE`, [pageId, workspaceId])).rows[0]
    if (!target || target.teamspace !== placement.teamspace || !isSensitivity(target.clearance)) throw new SynthesisPageAudienceError()
    if (target.version !== patch.expectedVersion) return null
    // A native Y.Doc has a different writer. This CAS cannot publish into it.
    if ((await client.query('SELECT 1 FROM documents WHERE page_id=$1', [pageId])).rowCount) throw new SynthesisPageAudienceError()

    // A nested Page may inherit publication. Reconstruct the locked ancestry
    // before inspecting its grants, since the upward walk can race a move.
    const lineage = (await client.query<{ id: string; parent: string | null }>(`WITH RECURSIVE ancestry AS (
      SELECT id,nest_parent_id,ARRAY[id] AS path FROM saved_views WHERE id=$1
      UNION ALL
      SELECT p.id,p.nest_parent_id,a.path||p.id FROM ancestry a JOIN saved_views p ON p.id=a.nest_parent_id
      WHERE p.workspace_id=$2 AND NOT p.id=ANY(a.path) AND cardinality(a.path)<64
    ) SELECT p.id,p.nest_parent_id AS parent FROM saved_views p JOIN ancestry a ON a.id=p.id
      ORDER BY p.id FOR UPDATE OF p`, [pageId, workspaceId])).rows
    const parents = new Map(lineage.map(({ id, parent }) => [id, parent]))
    if (!parents.has(pageId)) throw new SynthesisPageAudienceError()
    const path = new Set<string>([pageId])
    for (let parent = target.parent; parent !== null; parent = parents.get(parent)!) {
      if (!parents.has(parent) || path.has(parent)) throw new SynthesisPageAudienceError()
      path.add(parent)
    }
    // A new grant references one of the locked Pages. Existing grants are
    // also locked, so an inactive grant cannot activate during publication.
    const grants = (await client.query<{ kind: string; principal: string; active: boolean }>(`SELECT principal_type AS kind,
      principal_ref AS principal,revoked_at IS NULL AND (expires_at IS NULL OR expires_at>now()) AS active
      FROM page_grants WHERE page_id=ANY($1::uuid[]) ORDER BY id FOR SHARE`, [[...path]])).rows.filter(grant => grant.active)
    const publicPage = grants.some(grant => !['user', 'group', 'workspace'].includes(grant.kind))
    const privatePage = !target.teamspace && !target.sharedProject
      && grants.every(grant => grant.kind === 'user' && grant.principal === userId)
    if (privatePage && target.owner !== userId) throw new SynthesisPageAudienceError()
    let clearance = target.clearance
    const compartments: string[] = []
    if (target.teamspace) {
      if (!team?.label || !isSensitivity(team.sensitivity)) throw new SynthesisPageAudienceError()
      clearance = maxSensitivity(clearance, team.sensitivity)
      compartments.push(team.label)
    }
    if (target.sharedProject && !(await client.query(`SELECT project_id FROM project_shared_scopes
      WHERE project_id=$1 AND workspace_id=$2 AND status='active'`, [target.sharedProject, workspaceId])).rowCount) {
      throw new SynthesisPageAudienceError()
    }
    const receiving = { workspaceId, userId: privatePage ? userId : '',
      clearance: publicPage ? 'public' as const : clearance,
      compartments: publicPage ? [] : compartments, mutationCompartments: [],
      projectIds: !publicPage && target.sharedProject ? [target.sharedProject] : [],
      visibilityAssistantIds: privatePage ? security.ceiling.visibilityAssistantIds : [] }
    const evidence = accumulator.evidence
    // A Page cannot retain independently governed data without a matching
    // release for this destination, even for the source reader's own Page.
    await assertSynthesisSourceRetention(workspaceId, evidence.sources ?? [], client)
    await validateAudienceScopeEvidence(evidence, receiving, client)
    if (JSON.stringify(evidence) !== JSON.stringify(accumulator.evidence)) throw new SynthesisPageAudienceError()
    execution.lifecycle.abortSignal.throwIfAborted()
    const updated = await writePagePatch(patch, (sql, values) => client.query(sql, values))
    return updated.rows[0] ? { newVersion: updated.rows[0].version } : null
  }, nativeSourceAssistant(execution) ?? undefined))
}

/** Hold the current placement and edit grant through the actual source
 * mutation. The two writers differ only in where their Page bodies live. */
export async function withSubPageMoveAuthority<T>(
  userId: string, parentId: string, childId: string, expectedVersion: number,
  write: (client: PoolClient) => Promise<T>,
): Promise<T | null> {
  return withRLSTransaction(userId, async client => {
    const ids = [parentId, childId]
    const workspace = await client.query(`SELECT w.id FROM workspaces w JOIN saved_views p ON p.workspace_id=w.id
      JOIN workspace_members m ON m.workspace_id=w.id AND m.user_id=$2 WHERE p.id=$1 FOR SHARE OF w,m`, [parentId,userId])
    if (!workspace.rowCount) return null
    const locked = await client.query(`SELECT id FROM saved_views WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE`, [ids])
    if (locked.rowCount !== 2) return null
    await client.query('SELECT id FROM page_grants WHERE page_id=ANY($1::uuid[]) ORDER BY id FOR SHARE',[ids])
    const admitted = await client.query(`SELECT p.id FROM saved_views p JOIN saved_views c
      ON c.nest_parent_id=p.id AND c.workspace_id=p.workspace_id AND c.clearance=p.clearance
        AND c.teamspace_id IS NOT DISTINCT FROM p.teamspace_id AND c.project_id IS NOT DISTINCT FROM p.project_id
        AND c.shared_project_id IS NOT DISTINCT FROM p.shared_project_id
      LEFT JOIN documents d ON d.page_id=p.id
      WHERE p.id=$1 AND c.id=$2 AND coalesce(d.seq,p.version)=$3
      AND saved_view_edit_operation_scope_allows(p.id) AND saved_view_edit_operation_scope_allows(c.id)`,
      [parentId,childId,expectedVersion])
    return admitted.rowCount ? write(client) : null
  })
}

// ── Row projections ────────────────────────────────────────────────────

type VersionedPageRow = {
  collaborative?: boolean
  pageRevision?: string
  source?: (ScopeSource & { requiredSources: ScopeSource[] }) | null
  page: Page | null
  version: number
  name: string | null
  nameOrigin: NameOrigin | null
  icon: string | null
}

// ── Factory ────────────────────────────────────────────────────────────

/**
 * Build a `DocPageStore` that reads/writes the doc v1 columns on
 * `saved_views` (`page` JSONB, `version` INT, `last_undo` JSONB,
 * `name` TEXT for the title).
 */
export function createDbDocPageStore(): SynthesisPageStore {
  return {
    applySynthesisPatch,
    async getVersionedPage(userId, pageId, context?: ToolContext): Promise<DocPageRead | null> {
      // Prefer the live collaborative snapshot. Once a page goes live in
      // Yjs (a human opened it, or the AI patched it), `documents`
      // is authoritative and `saved_views.page` is frozen — reading the
      // legacy column would show the AI a stale page that ignores every
      // human edit. The LEFT JOIN + COALESCE falls back to the legacy
      // column for pages that have never been opened collaboratively. The
      // version becomes the Yjs `seq` when live (so the outline reflects
      // the merged state). See doc.md → "Real-time collaboration".
      const execution = context?.executionContext
      if (execution) {
        if (execution.security.ceiling.userId !== userId || !context?.scopeAccumulator) throw new Error('page_source_authority_required')
        await execution.security.authority.assertCurrent()
      }
      const nativeAssistantId = execution && nativeSourceAssistant(execution)
      const readSql =
        // `name_origin` + `icon` live only on `saved_views` (not the Yjs
        // snapshot), so they're read straight from `sv` — no COALESCE.
        // `name_origin` drives auto-title; `icon` seeds the `setIcon` op's
        // undo capture in `patchPage`.
        // `cd.seq` is a BIGINT, which node-postgres deserializes as a STRING —
        // unguarded it flows into `current.version + 1` in patchPage and
        // concatenates ("187" + 1 = "1871"), feeding the model garbage
        // versions. Cast to int so `version` is a JS number on both branches.
        `SELECT COALESCE(cd.snapshot_json, sv.page)   AS page,
                COALESCE(cd.seq::int, sv.version)     AS version,
                cd.page_id IS NOT NULL                AS collaborative,
                COALESCE(cd.snapshot_title, sv.name)  AS name,
                sv.name_origin                        AS "nameOrigin",
                sv.icon                               AS icon
                ${execution ? ',sv.page_event_revision AS "pageRevision"' : ''}
                ${execution && !nativeAssistantId ? ",read_entity_derivation_source(sv.workspace_id,'page_event_changed',sv.page_event_revision) AS source" : ''}
           FROM saved_views sv
           LEFT JOIN documents cd ON cd.page_id = sv.id
          WHERE sv.id = $1${nativeAssistantId ? ' AND sv.workspace_id = $2' : ''}`
      const read = () => queryWithRLS<VersionedPageRow>(userId, readSql, [pageId])
      let row: VersionedPageRow | undefined
      if (execution && nativeAssistantId) {
        const { access, ceiling, authority } = execution.security
        const outcome = await runWithAgentAccess(access, () => withRLSTransaction(userId, async client => {
          const selected = (await client.query<VersionedPageRow>(readSql, [pageId, access.workspaceId])).rows[0]
          if (!selected) return null
          if (!selected.pageRevision) throw new Error('page_source_unavailable')
          const evidence = await readCurrentPageReceipt(client, access.workspaceId, selected.pageRevision, userId)
          return { row: selected, revision: selected.pageRevision, evidence }
        }, nativeAssistantId))
        if (!outcome) return null
        let evidence = outcome.evidence
        if (access.sharedAudience && (!evidence || evidence.sources?.some(source => source.userId !== null))) {
          // The private Page's own discussion has its distinct principal.
          // Its owner runs after the app transaction releases Page locks.
          const proof = await readPageThreadAudienceAuthority(access.workspaceId,
            { resourceKind: 'page_event_changed', resourceId: outcome.revision },
            { sessionId: execution.lifecycle.sessionId, actorUserId: userId })
          evidence = proof?.source ? { sources: [proof.source, ...proof.requiredSources] } : null
        }
        if (!evidence) throw new Error('page_source_unavailable')
        assertScopeEvidenceFitsCeiling(evidence, ceiling, 'caller')
        await authority.assertCurrent()
        context!.scopeAccumulator!.note(evidence)
        row = outcome.row
      } else {
        row = (execution ? await runWithAgentAccess(execution.security.access, read) : await read()).rows[0]
      }
      if (!row) return null
      if (execution && !nativeAssistantId) {
        // A private Page can have its own Page-gated discussion. Prove that
        // exact destination with the original actor before admitting its receipt;
        // the generic shared entity reader intentionally refuses private roots.
        if (!row.source && execution.security.access.sharedAudience && row.pageRevision) {
          const proof = await readPageThreadAudienceAuthority(execution.security.access.workspaceId,
            { resourceKind:'page_event_changed',resourceId:row.pageRevision },
            { sessionId:execution.lifecycle.sessionId,actorUserId:userId })
          if (!proof?.source) throw new Error('page_source_unavailable')
          row.source = { ...proof.source,requiredSources:proof.requiredSources }
        }
        if (!row.source || !Array.isArray(row.source.requiredSources)) throw new Error('page_source_unavailable')
        const { requiredSources, ...source } = row.source
        const evidence = { sources: [source, ...requiredSources] }
        if (execution.security.access.sharedAudience && evidence.sources.some(value => value.userId !== null
          && !['page_event_changed','page_event_destination','page_live_changed','page_live_destination'].includes(value.resourceKind))) throw new Error('page_source_unavailable')
        const checked = await validateCallerScopeEvidence(evidence, execution.security.ceiling)
        await validateAudienceScopeEvidence(checked, execution.security.ceiling)
        await execution.security.authority.assertCurrent()
        context!.scopeAccumulator!.note(checked)
      }
      if (!row.page) {
        // A pre-doc-redesign row that's never been opened in the
        // editor — `page` JSONB is null. The chat tools treat this as
        // an empty page rather than not-found; surface the empty
        // structure here so callers don't special-case.
        return {
          ...(row.collaborative && { collaborative: true as const }),
          page: { blocks: [] },
          version: row.version ?? 1,
          title: row.name ?? 'Untitled',
          nameOrigin: row.nameOrigin ?? 'placeholder',
          icon: row.icon ?? null,
        }
      }
      return {
        ...(row.collaborative && { collaborative: true as const }),
        page: row.page,
        version: row.version,
        title: row.name ?? 'Untitled',
        nameOrigin: row.nameOrigin ?? 'placeholder',
        icon: row.icon ?? null,
      }
    },

    async applyPatch(patch) {
      const { userId, pageId, expectedVersion, nextPage, undo, moveGuard } = patch
      if (moveGuard) {
        return withSubPageMoveAuthority(userId,pageId,moveGuard.childId,expectedVersion,async client => {
          const updated = await client.query<{ version: number }>(`UPDATE saved_views p
            SET page=$1::jsonb,version=p.version+1,last_undo=$2::jsonb,updated_at=now()
            FROM saved_views child
            WHERE p.id=$3 AND p.version=$4 AND p.page=$5::jsonb
              AND child.id=$6 AND child.nest_parent_id=p.id AND child.page=$7::jsonb
              AND NOT EXISTS(SELECT 1 FROM documents WHERE page_id IN (p.id,child.id))
            RETURNING p.version`,
            [JSON.stringify(nextPage), JSON.stringify(undo), pageId, expectedVersion,
              JSON.stringify(moveGuard.parent), moveGuard.childId, JSON.stringify(moveGuard.child)])
          return updated.rows[0] ? { newVersion: updated.rows[0].version } : null
        })
      }
      // Atomic compare-and-swap. The whole patch lands or none of it
      // does — Lock #8 in `docs/plans/doc-v1-execution.md`. The
      // `RETURNING version` projection lets us read the post-bump
      // value back without a second SELECT.
      const result = await writePagePatch(patch, (sql, values) => queryWithRLS(userId, sql, values))
      if (result.rows.length === 0) return null
      return { newVersion: result.rows[0].version }
    },
  }
}

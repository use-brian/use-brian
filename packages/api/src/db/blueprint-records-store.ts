/**
 * Blueprint records store, backed by PostgreSQL (migration 307).
 *
 * A record is one filled instance of a blueprint's typed contract: subject +
 * `{ key → value }` under the contract's `ExtractionField[]`, with provenance
 * (`source_kind`/`source_id`), inherited sensitivity, completeness
 * (`status`/`missing`), and an optional page PROJECTION (`page_id`). The
 * record — not the page — is what workflows and assistants read for handoff.
 *
 * Write shape mirrors how a fill actually runs:
 *   `ensure` (find-or-create by anchor, artifact-before-the-loop) →
 *   incremental `mergeFields` (each validated `writeField` call flushes, so a
 *   timed-out run still leaves partial values) → `finalize` (status + missing
 *   + the projection link).
 *
 * RLS via the `blueprint_records_workspace_member` policy — workspace-shared
 * like page templates. All access goes through `queryWithRLS(userId, ...)`.
 *
 * Spec: docs/architecture/brain/structural-synthesis.md → "The record".
 *
 * [COMP:api/blueprint-records-store]
 */

import type {
  BlueprintRecordFields,
  BlueprintRecordStatus,
} from '@use-brian/core/doc/blueprint-record.js'
import type { ExtractionField } from '@use-brian/core/doc/custom-template-types.js'
import type { FieldCitation } from '@use-brian/core/media/index.js'

import type { PoolClient } from 'pg'
import { queryWithRLS, withRLSTransaction } from './client.js'

export type BlueprintRecordSourceKind = 'recording' | 'brain' | 'research' | 'chat' | 'workflow'

/**
 * Citations per field key (migration 337) — a SIDECAR to `fields`, never nested
 * inside it: `fields` is a pure key → value map and its readers (the page
 * projection, `getBlueprintRecord`, `send_page`'s recordField, `{{lastRun.*}}`)
 * all stringify whatever they find there.
 */
export type BlueprintRecordCitations = Record<string, FieldCitation[]>

export type BlueprintRecord = {
  id: string
  workspaceId: string
  /** Null after the source blueprint was deleted — `specSnapshot` keeps the record self-describing. */
  blueprintId: string | null
  specSnapshot: ExtractionField[]
  subject: string
  anchorKey: string
  fields: BlueprintRecordFields
  /** Per-field citations (migration 337). `{}` for fills with no cited source. */
  fieldCitations: BlueprintRecordCitations
  status: BlueprintRecordStatus
  missing: string[]
  sourceKind: BlueprintRecordSourceKind
  sourceId: string | null
  sensitivity: string
  compartments: string[]
  projectIds: string[]
  /** The page projection, when one was rendered. */
  pageId: string | null
  createdBy: string
  createdAt: string
  updatedAt: string
}

export type EnsureBlueprintRecordInput = {
  workspaceId: string
  blueprintId: string | null
  specSnapshot: ExtractionField[]
  subject: string
  anchorKey: string
  sourceKind: BlueprintRecordSourceKind
  sourceId?: string | null
  sensitivity: string
  compartments?: string[]
  projectIds?: string[]
  /**
   * True (a fresh fill) wipes prior field values so a re-run never leaves
   * stale keys behind; false (a direct partial save) merges over what exists.
   */
  resetFields: boolean
}

export type BlueprintRecordStore = {
  /** Find-or-create by (workspace, anchor) — the artifact exists before any loop runs. */
  ensure(userId: string, input: EnsureBlueprintRecordInput): Promise<BlueprintRecord>
  /**
   * Shallow-merge validated values into `fields` (jsonb `||`), and their
   * citations into the `field_citations` sidecar under the same keys. Both
   * merge in ONE statement so a field's value and its provenance can never
   * disagree about which fill wrote them.
   */
  mergeFields(
    userId: string,
    id: string,
    patch: BlueprintRecordFields,
    citations?: BlueprintRecordCitations,
    admit?: (client: Pick<PoolClient, 'query'>, record: BlueprintRecord) => Promise<void>,
  ): Promise<boolean>
  /** Stamp completeness (+ the page projection when one was rendered). */
  finalize(
    userId: string,
    id: string,
    outcome: { status: BlueprintRecordStatus; missing: string[]; pageId?: string | null; detachPage?: true },
  ): Promise<BlueprintRecord | null>
  getById(userId: string, id: string): Promise<BlueprintRecord | null>
  getByAnchor(userId: string, workspaceId: string, anchorKey: string): Promise<BlueprintRecord | null>
  /**
   * The record a page PROJECTS (mig 321 index) — the forward read behind
   * page-action button resolution and `send_page`'s recordField lookup.
   * Newest first if several records ever point at one page (SET NULL churn).
   */
  getByPageId(userId: string, workspaceId: string, pageId: string): Promise<BlueprintRecord | null>
  /** Latest record a given source produced (e.g. workflow runId) — `{{lastRun.output.*}}`. */
  getLatestForSource(
    userId: string,
    workspaceId: string,
    sourceKind: BlueprintRecordSourceKind,
    sourceId: string,
  ): Promise<BlueprintRecord | null>
  /** Latest record for (blueprint, subject) — the `getBlueprintRecord` handoff read. */
  getLatestBySubject(
    userId: string,
    workspaceId: string,
    blueprintId: string,
    subject: string,
  ): Promise<BlueprintRecord | null>
  /** A blueprint's records, newest first (the Brain → Blueprints rows view). */
  listForBlueprint(
    userId: string,
    workspaceId: string,
    blueprintId: string,
    limit?: number,
  ): Promise<BlueprintRecord[]>
}

type Row = {
  id: string
  workspace_id: string
  blueprint_id: string | null
  spec_snapshot: ExtractionField[]
  subject: string
  anchor_key: string
  fields: BlueprintRecordFields
  field_citations: BlueprintRecordCitations | null
  status: string
  missing: string[]
  source_kind: string
  source_id: string | null
  sensitivity: string
  compartments: string[]
  project_ids: string[]
  page_id: string | null
  created_by: string
  created_at: Date
  updated_at: Date
}

const SELECT =
  'id, workspace_id, blueprint_id, spec_snapshot, subject, anchor_key, fields, field_citations, status, missing, source_kind, source_id, sensitivity, compartments, project_ids, page_id, created_by, created_at, updated_at'

function rowToRecord(row: Row): BlueprintRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    blueprintId: row.blueprint_id,
    specSnapshot: row.spec_snapshot,
    subject: row.subject,
    anchorKey: row.anchor_key,
    fields: row.fields ?? {},
    fieldCitations: row.field_citations ?? {},
    status: row.status === 'complete' ? 'complete' : 'incomplete',
    missing: Array.isArray(row.missing) ? row.missing : [],
    sourceKind: row.source_kind as BlueprintRecordSourceKind,
    sourceId: row.source_id,
    sensitivity: row.sensitivity,
    compartments: row.compartments ?? [],
    projectIds: row.project_ids ?? [],
    pageId: row.page_id,
    createdBy: row.created_by,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  }
}

export function createDbBlueprintRecordStore(): BlueprintRecordStore {
  return {
    async ensure(userId, input) {
      const insert = `INSERT INTO blueprint_records
           (workspace_id, blueprint_id, spec_snapshot, subject, anchor_key,
            source_kind, source_id, sensitivity, compartments, project_ids, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`
      const assignments = `
           blueprint_id = EXCLUDED.blueprint_id,
           spec_snapshot = EXCLUDED.spec_snapshot,
           subject = EXCLUDED.subject,
           source_kind = EXCLUDED.source_kind,
           source_id = EXCLUDED.source_id,
           sensitivity = CASE
             WHEN sensitivity_rank(blueprint_records.sensitivity) >= sensitivity_rank(EXCLUDED.sensitivity)
               THEN blueprint_records.sensitivity ELSE EXCLUDED.sensitivity END,
           compartments = ARRAY(
             SELECT DISTINCT value
               FROM unnest(blueprint_records.compartments || EXCLUDED.compartments) AS u(value)
              ORDER BY value
           ),
           project_ids = ARRAY(
             SELECT DISTINCT value
               FROM unnest(blueprint_records.project_ids || EXCLUDED.project_ids) AS u(value)
              ORDER BY value
           ),
           fields = CASE WHEN $12 THEN '{}'::jsonb ELSE blueprint_records.fields END,
           -- Citations reset with the values they describe: a fresh fill that
           -- kept them would attribute new text to the old fill's moments.
           field_citations = CASE WHEN $12 THEN '{}'::jsonb ELSE blueprint_records.field_citations END,
           status = 'incomplete',
           missing = '[]'::jsonb`
      const values = [
          input.workspaceId,
          input.blueprintId,
          JSON.stringify(input.specSnapshot),
          input.subject,
          input.anchorKey,
          input.sourceKind,
          input.sourceId ?? null,
          input.sensitivity,
          input.compartments ?? [],
          input.projectIds ?? [],
          userId,
          input.resetFields,
      ]
      if (input.sourceKind === 'research') {
        return withRLSTransaction(userId, async client => {
          // The read policy looks up the record by ID. In a single UPSERT
          // PostgreSQL applies that policy before the new row is visible.
          const inserted = await client.query(`${insert} ON CONFLICT DO NOTHING`, values.slice(0, 11))
          if (!inserted.rowCount) {
            const updated = await client.query(`UPDATE blueprint_records SET ${assignments}
              FROM (SELECT $2::uuid AS blueprint_id,$3::jsonb AS spec_snapshot,$4::text AS subject,$6::text AS source_kind,
                $7::text AS source_id,$8::text AS sensitivity,$9::text[] AS compartments,$10::uuid[] AS project_ids,$11::uuid AS created_by) excluded
              WHERE workspace_id=$1 AND anchor_key=$5`, values)
            if (!updated.rowCount) throw new Error('Blueprint record is unavailable under the current scope.')
          }
          const current = (await client.query<Row>(`SELECT ${SELECT} FROM blueprint_records WHERE workspace_id=$1 AND anchor_key=$2`,
            [input.workspaceId, input.anchorKey])).rows[0]
          if (!current) throw new Error('Blueprint record is unavailable under the current scope.')
          return rowToRecord(current)
        })
      }
      const result = await queryWithRLS<Row>(userId,
        `${insert} ON CONFLICT (workspace_id, anchor_key) DO UPDATE SET ${assignments} RETURNING ${SELECT}`, values)
      return rowToRecord(result.rows[0])
    },

    async mergeFields(userId, id, patch, citations, admit) {
      const sql = `UPDATE blueprint_records
         SET fields = fields || $2::jsonb,
             field_citations = field_citations || $3::jsonb
         WHERE id = $1
         RETURNING id`
      const values = [id, JSON.stringify(patch), JSON.stringify(citations ?? {})]
      if (admit) return withRLSTransaction(userId, async client => {
        const current = (await client.query<Row>(`SELECT ${SELECT} FROM blueprint_records WHERE id=$1 FOR UPDATE`, [id])).rows[0]
        if (!current) return false
        await admit(client, rowToRecord(current))
        return (await client.query(sql, values)).rows.length > 0
      })
      const result = await queryWithRLS<{ id: string }>(userId, sql, values)
      return result.rows.length > 0
    },

    async finalize(userId, id, outcome) {
      const result = await queryWithRLS<Row>(
        userId,
        `UPDATE blueprint_records
         SET status = $2, missing = $3::jsonb, page_id = ${outcome.detachPage ? '$4::uuid' : 'COALESCE($4, page_id)'}
         WHERE id = $1
         RETURNING ${SELECT}`,
        [id, outcome.status, JSON.stringify(outcome.missing), outcome.pageId ?? null],
      )
      return result.rows[0] ? rowToRecord(result.rows[0]) : null
    },

    async getById(userId, id) {
      const result = await queryWithRLS<Row>(
        userId,
        `SELECT ${SELECT} FROM blueprint_records WHERE id = $1`,
        [id],
      )
      return result.rows[0] ? rowToRecord(result.rows[0]) : null
    },

    async getByAnchor(userId, workspaceId, anchorKey) {
      const result = await queryWithRLS<Row>(
        userId,
        `SELECT ${SELECT} FROM blueprint_records WHERE workspace_id = $1 AND anchor_key = $2`,
        [workspaceId, anchorKey],
      )
      return result.rows[0] ? rowToRecord(result.rows[0]) : null
    },

    async getByPageId(userId, workspaceId, pageId) {
      const result = await queryWithRLS<Row>(
        userId,
        `SELECT ${SELECT} FROM blueprint_records
         WHERE workspace_id = $1 AND page_id = $2
         ORDER BY updated_at DESC
         LIMIT 1`,
        [workspaceId, pageId],
      )
      return result.rows[0] ? rowToRecord(result.rows[0]) : null
    },

    async getLatestForSource(userId, workspaceId, sourceKind, sourceId) {
      const result = await queryWithRLS<Row>(
        userId,
        `SELECT ${SELECT} FROM blueprint_records
         WHERE workspace_id = $1 AND source_kind = $2 AND source_id = $3
         ORDER BY updated_at DESC
         LIMIT 1`,
        [workspaceId, sourceKind, sourceId],
      )
      return result.rows[0] ? rowToRecord(result.rows[0]) : null
    },

    async getLatestBySubject(userId, workspaceId, blueprintId, subject) {
      const result = await queryWithRLS<Row>(
        userId,
        `SELECT ${SELECT} FROM blueprint_records
         WHERE workspace_id = $1 AND blueprint_id = $2 AND lower(subject) = lower($3)
         ORDER BY updated_at DESC
         LIMIT 1`,
        [workspaceId, blueprintId, subject],
      )
      return result.rows[0] ? rowToRecord(result.rows[0]) : null
    },

    async listForBlueprint(userId, workspaceId, blueprintId, limit = 100) {
      const result = await queryWithRLS<Row>(
        userId,
        `SELECT ${SELECT} FROM blueprint_records
         WHERE workspace_id = $1 AND blueprint_id = $2
         ORDER BY updated_at DESC
         LIMIT $3`,
        [workspaceId, blueprintId, Math.min(Math.max(limit, 1), 500)],
      )
      return result.rows.map(rowToRecord)
    },
  }
}

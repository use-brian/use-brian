/**
 * Session resume points store — Path B durable chat resume (Q22 RESOLVED).
 *
 * A row is INSERTed by the tool executor when a `describeConfirmation` tool
 * suspends a turn, alongside the `pending_approvals` row. It captures the
 * minimum state needed to re-enter the query loop after a Cloud Run
 * restart: the suspended tool name, the model-proposed input (frozen at
 * suspension), the initiating access ceiling, and the loop step index.
 *
 * Lifecycle:
 *   - INSERT at suspension time (tool executor, WU-6.3 territory).
 *   - DELETE on turn completion (live Path A or restart-path resume).
 *   - CASCADE delete on `pending_approvals` expiry or session deletion.
 *
 * RLS posture: system-bypass only — `app.system_bypass='true'` is the pool
 * default, so the bare `query()` helper is the right entry point. Migration
 * 124 enforces this; workspace-member direct reads are not needed.
 *
 * See migration 124 + docs/plans/company-brain/approvals.md → "Chat resume
 * — Path B (lightweight checkpoint) — Q22 RESOLVED".
 *
 * [COMP:api/session-resume-store]
 */

import { intersectAccessCeilings, type AccessCeiling } from '@use-brian/agent-runtime/security/access-ceiling.js'
import type { ConnectorResumeTarget } from '@use-brian/agent-runtime/tools/types.js'
import { z } from 'zod'
import { query } from './client.js'

const officeResumeBinding = z.object({
  artifactId: z.string().uuid(),
  canEdit: z.boolean(),
  scope: z.object({
    clearance: z.enum(['public', 'internal', 'confidential']),
    compartments: z.array(z.string().min(1)),
    projectIds: z.array(z.string().uuid()),
  }).strict(),
}).strict()
export type OfficeResumeBinding = z.infer<typeof officeResumeBinding>

export type SessionResumePoint = {
  sessionId: string
  approvalId: string
  suspendedToolName: string
  suspendedToolInput: unknown
  connectorTarget?: ConnectorResumeTarget
  loopStepIndex: number
  selectedCustomModel?: string
  selectedTier?: string
  selectedLegacyByo?: boolean
  selectedMeteredModel?: string
  webSearchAllowance?: number | 'research'
  /** Exact durable worker runs owned by this suspension. Absent on legacy rows. */
  workerRunIds?: string[]
  /** Original authoring/security principal. Absent only on legacy rows. */
  startingAccessCeiling?: AccessCeiling
  startingDestinationVersion?: string
  startingResponderAssistantId?: string
  startingOfficeFile?: OfficeResumeBinding
  createdAt: Date
}

export type CreateSessionResumePointParams = {
  sessionId: string
  approvalId: string
  suspendedToolName: string
  suspendedToolInput: unknown
  connectorTarget?: ConnectorResumeTarget
  loopStepIndex: number
  selectedCustomModel?: string
  selectedTier?: string
  selectedLegacyByo?: boolean
  selectedMeteredModel?: string
  webSearchAllowance?: number | 'research'
  workerRunIds: string[]
  startingAccessCeiling: AccessCeiling
  startingDestinationVersion?: string
  startingResponderAssistantId?: string
  startingOfficeFile?: OfficeResumeBinding
}

const COLS = `
  session_id            AS "sessionId",
  approval_id           AS "approvalId",
  suspended_tool_name   AS "suspendedToolName",
  suspended_tool_input  AS "suspendedToolInput",
  loop_step_index       AS "loopStepIndex",
  created_at            AS "createdAt"
`

export type SessionResumeStore = {
  /** Insert a resume point. Idempotent on (session_id) — a re-insert for an
   * already-suspended session returns the existing row instead of erroring,
   * so a retried suspension path is safe. */
  create(params: CreateSessionResumePointParams): Promise<SessionResumePoint>

  /** Atomically reserve ordinary queries before dispatch across live workers and restart. */
  reserveWebSearchQueries(sessionId: string, approvalId: string, queries: number): Promise<boolean>

  /** Lookup by session — used by the chat-route post-turn cleanup to spot a
   * lingering resume point that needs sweeping. */
  getBySessionId(sessionId: string): Promise<SessionResumePoint | null>

  /** Lookup by approval — used by the resume worker dispatch on
   * `trigger_kind='session_resume'` jobs to fetch the suspended state. */
  getByApprovalId(approvalId: string): Promise<SessionResumePoint | null>

  /** Delete by session id. Returns true if a row was removed. Called by the
   * resume worker on successful turn completion and by the live Path A
   * resume on normal turn end. */
  deleteBySessionId(sessionId: string): Promise<boolean>

  /** Delete by approval id. Returns true if a row was removed. Useful in
   * tests and any path that has the approval id but not the session id. */
  deleteByApprovalId(approvalId: string): Promise<boolean>
}

function rowToPoint(row: Record<string, unknown>): SessionResumePoint {
  const storedInput = row.suspendedToolInput
  const envelopeVersion = storedInput && typeof storedInput === 'object'
    ? (storedInput as Record<string, unknown>).__useBrianResumeVersion
    : undefined
  const envelope = envelopeVersion === 1 || envelopeVersion === 2 || envelopeVersion === 3
    ? storedInput as {
        toolInput?: unknown
        connectorTarget?: Partial<ConnectorResumeTarget>
        selectedCustomModel?: unknown
        selectedTier?: unknown
        selectedLegacyByo?: unknown
        webSearchAllowance?: unknown
        selectedMeteredModel?: unknown
        startingAccessCeiling?: unknown
        startingDestinationVersion?: unknown
        startingResponderAssistantId?: unknown
        startingOfficeFile?: unknown
        workerRunIds?: unknown
      }
    : null
  let startingAccessCeiling: AccessCeiling | undefined
  let startingDestinationVersion: string | undefined
  let startingResponderAssistantId: string | undefined
  let startingOfficeFile: OfficeResumeBinding | undefined
  if ((envelopeVersion === 2 || envelopeVersion === 3) && envelope?.startingAccessCeiling) {
    try {
      const candidate = envelope.startingAccessCeiling as AccessCeiling
      if (typeof candidate.workspaceId !== 'string' || !candidate.workspaceId
        || typeof candidate.userId !== 'string' || !candidate.userId) throw new Error('access_ceiling_missing')
      startingAccessCeiling = intersectAccessCeilings(candidate, candidate)
      if (envelope.startingDestinationVersion !== undefined) {
        if (typeof envelope.startingDestinationVersion !== 'string'
          || !/^[1-9][0-9]*$/.test(envelope.startingDestinationVersion)) throw new Error('destination_missing')
        startingDestinationVersion = envelope.startingDestinationVersion
      }
      if (envelope.startingResponderAssistantId !== undefined) {
        if (typeof envelope.startingResponderAssistantId !== 'string' || !envelope.startingResponderAssistantId.trim())
          throw new Error('responder_missing')
        startingResponderAssistantId = envelope.startingResponderAssistantId
      }
      if (envelope.startingOfficeFile !== undefined) {
        startingOfficeFile = officeResumeBinding.parse(envelope.startingOfficeFile)
      }
    } catch {
      // A malformed persisted authority snapshot is indistinguishable from a
      // missing one. Leave it absent so replay fails closed.
      startingAccessCeiling = undefined
    }
  }
  return {
    sessionId: row.sessionId as string,
    approvalId: row.approvalId as string,
    suspendedToolName: row.suspendedToolName as string,
    suspendedToolInput: envelope ? envelope.toolInput : storedInput,
    ...(envelopeVersion === 3 && typeof envelope?.connectorTarget?.serverName === 'string'
      && typeof envelope.connectorTarget.version === 'string'
      ? { connectorTarget: { serverName: envelope.connectorTarget.serverName, version: envelope.connectorTarget.version } }
      : {}),
    loopStepIndex: row.loopStepIndex as number,
    ...(typeof envelope?.selectedCustomModel === 'string'
      ? { selectedCustomModel: envelope.selectedCustomModel }
      : {}),
    ...(typeof envelope?.selectedTier === 'string'
      ? { selectedTier: envelope.selectedTier }
      : {}),
    ...(typeof envelope?.selectedLegacyByo === 'boolean'
      ? { selectedLegacyByo: envelope.selectedLegacyByo }
      : {}),
    ...(typeof envelope?.selectedMeteredModel === 'string'
      ? { selectedMeteredModel: envelope.selectedMeteredModel }
      : {}),
    ...(envelopeVersion === 3 && envelope && 'webSearchAllowance' in envelope
      ? { webSearchAllowance: envelope.webSearchAllowance === 'research' ? 'research' as const
          : typeof envelope.webSearchAllowance === 'number' && Number.isSafeInteger(envelope.webSearchAllowance)
            ? Math.max(0, envelope.webSearchAllowance) : 0 }
      : {}),
    ...(startingAccessCeiling ? { startingAccessCeiling } : {}),
    ...(startingDestinationVersion ? { startingDestinationVersion } : {}),
    ...(startingResponderAssistantId ? { startingResponderAssistantId } : {}),
    ...(startingOfficeFile ? { startingOfficeFile } : {}),
    ...(envelopeVersion === 3
      ? {
          workerRunIds: Array.isArray(envelope?.workerRunIds)
            ? envelope.workerRunIds.filter((id): id is string => typeof id === 'string')
            : [],
        }
      : {}),
    createdAt: row.createdAt as Date,
  }
}

export function createDbSessionResumeStore(): SessionResumeStore {
  return {
    async create(params) {
      // ON CONFLICT (session_id) DO NOTHING then re-read on conflict — a
      // session has at most one active suspension at a time (PRIMARY KEY on
      // session_id enforces this), so a duplicate insert is a no-op rather
      // than an error. RETURNING is empty on conflict, hence the re-read.
      const inserted = await query(
        `INSERT INTO session_resume_points (
           session_id, approval_id, suspended_tool_name, suspended_tool_input, loop_step_index
         )
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (session_id) DO NOTHING
         RETURNING ${COLS}`,
        [
          params.sessionId,
          params.approvalId,
          params.suspendedToolName,
          JSON.stringify({
            __useBrianResumeVersion: 3,
            toolInput: params.suspendedToolInput,
            connectorTarget: params.connectorTarget,
            selectedCustomModel: params.selectedCustomModel,
            selectedTier: params.selectedTier,
            selectedLegacyByo: params.selectedLegacyByo,
            selectedMeteredModel: params.selectedMeteredModel,
            webSearchAllowance: params.webSearchAllowance,
            startingAccessCeiling: intersectAccessCeilings(
              params.startingAccessCeiling,
              params.startingAccessCeiling,
            ),
            startingDestinationVersion: params.startingDestinationVersion,
            startingResponderAssistantId: params.startingResponderAssistantId,
            startingOfficeFile: params.startingOfficeFile,
            workerRunIds: params.workerRunIds,
          }),
          params.loopStepIndex,
        ],
      )
      if (inserted.rows[0]) {
        return rowToPoint(inserted.rows[0] as Record<string, unknown>)
      }
      const existing = await query(
        `SELECT ${COLS} FROM session_resume_points WHERE session_id = $1`,
        [params.sessionId],
      )
      return rowToPoint(existing.rows[0] as Record<string, unknown>)
    },

    async reserveWebSearchQueries(sessionId, approvalId, queries) {
      if (!Number.isSafeInteger(queries) || queries < 1) return false
      const result = await query(
        `UPDATE session_resume_points
            SET suspended_tool_input = jsonb_set(suspended_tool_input, '{webSearchAllowance}',
                  to_jsonb((suspended_tool_input->>'webSearchAllowance')::numeric - $3::integer))
          WHERE session_id = $1 AND approval_id = $2
            AND suspended_tool_input @> '{"__useBrianResumeVersion":3}'
            AND jsonb_typeof(suspended_tool_input->'webSearchAllowance') = 'number'
            AND suspended_tool_input->'webSearchAllowance' >= to_jsonb($3::integer)`,
        [sessionId, approvalId, queries],
      )
      return result.rowCount === 1
    },

    async getBySessionId(sessionId) {
      const result = await query(
        `SELECT ${COLS} FROM session_resume_points WHERE session_id = $1`,
        [sessionId],
      )
      return result.rows[0]
        ? rowToPoint(result.rows[0] as Record<string, unknown>)
        : null
    },

    async getByApprovalId(approvalId) {
      const result = await query(
        `SELECT ${COLS} FROM session_resume_points WHERE approval_id = $1`,
        [approvalId],
      )
      return result.rows[0]
        ? rowToPoint(result.rows[0] as Record<string, unknown>)
        : null
    },

    async deleteBySessionId(sessionId) {
      const result = await query(
        `DELETE FROM session_resume_points WHERE session_id = $1`,
        [sessionId],
      )
      return (result.rowCount ?? 0) > 0
    },

    async deleteByApprovalId(approvalId) {
      const result = await query(
        `DELETE FROM session_resume_points WHERE approval_id = $1`,
        [approvalId],
      )
      return (result.rowCount ?? 0) > 0
    },
  }
}

/** The session's lease as seen by a resume job continuing `approvalId`. */
export type ResumePredecessorLease = {
  running: boolean
  /** The running lease token, only when it is the one this resume point names. */
  predecessorToken: string | null
  /** The running lease's heartbeat is older than the staleness window. */
  stale: boolean
}

/**
 * Read the session lease for the resume of `approvalId`: whether a turn is
 * running, whether its token is the suspended turn's own lease (named by the
 * approval of THIS session's resume point), and whether that lease is stale.
 * The token stays server-side; see askquestion-suspend-resume.md → "Resumed turn
 * execution (D9)", step 1.
 *
 * [COMP:api/session-resume-store]
 */
export async function readResumePredecessorLease(
  sessionId: string,
  approvalId: string,
  staleAfterMs: number,
): Promise<ResumePredecessorLease | null> {
  const result = await query<{ status: string; predecessorToken: string | null; stale: boolean }>(
    `SELECT s.status,
            CASE WHEN s.turn_lease_token IS NOT NULL
                  AND s.turn_lease_token::text = p.approval_payload->>'turnLeaseToken'
                 THEN s.turn_lease_token::text END AS "predecessorToken",
            coalesce(s.turn_heartbeat_at, s.last_active_at) < clock_timestamp() - ($3 || ' milliseconds')::interval AS stale
       FROM sessions s
       LEFT JOIN session_resume_points r ON r.session_id = s.id AND r.approval_id = $2
       LEFT JOIN pending_approvals p ON p.id = r.approval_id
      WHERE s.id = $1`,
    [sessionId, approvalId, String(staleAfterMs)],
  )
  const row = result.rows[0]
  if (!row) return null
  return { running: row.status === 'running', predecessorToken: row.predecessorToken ?? null, stale: row.stale === true }
}

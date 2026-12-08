import type { WorkspaceMcpConsent } from '../workspace-mcp/consent.js'
import { createExternalKey } from './external-key-admission.js'
/**
 * Brain key store — workspace-scoped API keys for the brain MCP server.
 *
 * See docs/architecture/features/programmatic-access.md for the full design.
 * Component tag: [COMP:api/brain-key-store].
 *
 * Plaintext format: `sk_brain_<keyId>_<base64url(32)>` — the same shape as
 * the public-API `sk_live_` keys (docs/architecture/features/public-api.md),
 * with a distinct prefix. The scrypt hashing util (`hashSecret` /
 * `verifySecret`) is shared with `api-key-store.ts`; only the plaintext
 * format helpers differ — `brain_keys` is a separate, *workspace*-scoped
 * table (api_keys is *assistant*-scoped).
 *
 * Plaintext is shown ONCE — at creation. Subsequent reads return only the
 * prefix and metadata.
 */

import { randomBytes } from 'node:crypto'
import type { Sensitivity } from '@use-brian/agent-runtime/security/sensitivity.js'
import { query, queryWithRLS } from './client.js'
import { hashSecret } from './api-key-store.js'

const KEY_PREFIX = 'sk_brain_'
const SECRET_BYTES = 32
// `sk_brain_` (9) + the first 4 chars of the keyId UUID — enough to
// disambiguate keys in the settings UI, not enough to identify the secret.
const DISPLAY_PREFIX_LEN = 13

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// ── Types ──────────────────────────────────────────────────────

export type BrainKeyScope = 'read' | 'read_write'

export type BrainKeyRow = {
  workspaceMcpConsent?: WorkspaceMcpConsent | null
  id: string
  workspaceId: string
  name: string
  prefix: string
  scope: BrainKeyScope
  status: 'active' | 'revoked'
  /**
   * Per-key clearance override (migration 262). NULL = the workspace primary
   * assistant's clearance governs; a tier = `min(primary, max_clearance)`.
   * Pre-262 keys are backfilled to 'internal' (no silent widening — see
   * docs/architecture/integrations/agent-capability-surface.md §12.1).
   */
  maxClearance: Sensitivity | null
  contextGroupId: string | null
  contextProjectId: string | null
  /** Assistant whose default profile receives routed programmatic capture. */
  captureAssistantId?: string | null
  /** Optional connection-level override of the selected assistant's profile. */
  captureProfileId?: string | null
  createdBy: string | null
  createdAt: Date
  lastUsedAt: Date | null
}

/** Internal — includes the hash. Never returned from public store methods. */
type BrainKeyRowWithHash = BrainKeyRow & {
  keyHash: string
  /**
   * The human the key acts as (permission model v2 D13/K2): its issuer while
   * that person is still a workspace member, the workspace owner for a legacy
   * key with no recorded issuer, and NULL when the issuer has left, which
   * makes the key unusable rather than handing it to the owner.
   */
  credentialOwnerUserId?: string | null
  configurationSessionId?: string | null
  admittedCompartments?: string[] | null
  admittedProjectIds?: string[] | null
}

export type CreatedBrainKey = BrainKeyRow & {
  /** The plaintext key. Returned ONCE at creation; never retrievable again. */
  plaintext: string
}

// ── Plaintext format helpers ───────────────────────────────────

/**
 * Generate a fresh plaintext key bound to a row id. The row id must already
 * exist (or be inserted with this id) — the MCP endpoint uses the id segment
 * to look up the row before scrypt-comparing the secret.
 */
export function mintBrainPlaintext(keyId: string): {
  plaintext: string
  secret: string
  prefix: string
} {
  const secret = randomBytes(SECRET_BYTES).toString('base64url')
  const plaintext = `${KEY_PREFIX}${keyId}_${secret}`
  const prefix = plaintext.slice(0, DISPLAY_PREFIX_LEN)
  return { plaintext, secret, prefix }
}

/**
 * Parse an inbound `Authorization: Bearer ...` token. Returns null on any
 * structural problem so the caller returns a uniform 401 without leaking
 * which part was wrong.
 */
export function parseBrainAuthToken(
  token: string,
): { keyId: string; secret: string } | null {
  if (!token.startsWith(KEY_PREFIX)) return null
  const rest = token.slice(KEY_PREFIX.length)
  // `<keyId>_<secret>` — keyId is a UUID (contains hyphens). Split at the
  // first underscore so underscores in the base64url secret are preserved.
  const sep = rest.indexOf('_')
  if (sep < 0) return null
  const keyId = rest.slice(0, sep)
  const secret = rest.slice(sep + 1)
  if (!keyId || !secret) return null
  // Cheap UUID shape gate — protects scrypt from being run on garbage.
  if (!UUID_RE.test(keyId)) return null
  return { keyId, secret }
}

// ── Store ──────────────────────────────────────────────────────

export type BrainKeyStore = {
  /**
   * Create a new active brain key. Returns the plaintext exactly once.
   * RLS-gated: `actingUserId` must own or admin the workspace.
   */
  create(params: {
    workspaceMcpConsent?: WorkspaceMcpConsent | null
    workspaceId: string
    name: string
    scope: BrainKeyScope
    actingUserId: string
    /** Omitted / null = the workspace primary assistant's clearance governs. */
    maxClearance?: Sensitivity | null
    /** Optional immutable Team/Project binding for every turn using this key. */
    contextGroupId?: string | null
    contextProjectId?: string | null
    captureAssistantId?: string | null
    captureProfileId?: string | null
  }): Promise<CreatedBrainKey>

  /** List keys for a workspace. RLS-gated (owner/admin). Plaintext never returned. */
  listForWorkspace(actingUserId: string, workspaceId: string): Promise<BrainKeyRow[]>

  /**
   * MCP-endpoint hot-path lookup by id. System-level (no RLS) — the request
   * is pre-auth and the returned hash is only used for the constant-time
   * compare, never exposed to the client.
   */
  getByIdSystem(id: string): Promise<BrainKeyRowWithHash | null>

  /** Soft-delete: status='revoked'. RLS-gated. Idempotent. */
  revoke(actingUserId: string, id: string): Promise<boolean>

  /**
   * Set or clear the per-key clearance override. RLS-gated (owner/admin).
   * `null` clears the cap — the primary assistant's clearance then governs.
   * Returns false when the key is not visible to the caller.
   */
  updateMaxClearance(
    actingUserId: string,
    id: string,
    maxClearance: Sensitivity | null,
  ): Promise<boolean>

  /** Set the routed-capture assistant and optional profile override. */
  updateCaptureBinding(
    actingUserId: string,
    id: string,
    workspaceId: string,
    captureAssistantId: string | null,
    captureProfileId: string | null,
  ): Promise<boolean>

  /** Rotate only the secret, retaining the exact row and admitted binding. */
  rotate(actingUserId: string, workspaceId: string, id: string): Promise<CreatedBrainKey | null>

  /** Fire-and-forget. System-level. */
  touchLastUsedAt(id: string): Promise<void>
}

const captureColumns = (memberView: boolean) => memberView
  ? `CASE WHEN binding.visible THEN capture_assistant_id END AS "captureAssistantId",
     CASE WHEN binding.visible THEN capture_profile_id END AS "captureProfileId"`
  : `capture_assistant_id AS "captureAssistantId", capture_profile_id AS "captureProfileId"`

const keyColumns = (memberView = false) => `
  id,
  workspace_id as "workspaceId",
  name,
  key_prefix   as "prefix",
  scope,
  status,
  max_clearance as "maxClearance",
  context_group_id AS "contextGroupId",
  context_project_id AS "contextProjectId",
  ${captureColumns(memberView)},
  workspace_mcp_consent AS "workspaceMcpConsent",
  created_by   as "createdBy",
  created_at   as "createdAt",
  last_used_at as "lastUsedAt"
`

export function createDbBrainKeyStore(): BrainKeyStore {
  return {
    async create(params) {
      const { randomUUID } = await import('node:crypto')
      const id = randomUUID()
      const { plaintext, secret, prefix } = mintBrainPlaintext(id)
      const keyHash = await hashSecret(secret)

      const result = await createExternalKey<BrainKeyRowWithHash>(
        params.actingUserId,
        { workspaceId: params.workspaceId },
        `INSERT INTO brain_keys
           (id, workspace_id, name, key_hash, key_prefix, scope,
            max_clearance, created_by, context_group_id, context_project_id,
            capture_assistant_id, capture_profile_id, workspace_mcp_consent)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         RETURNING ${keyColumns()}, key_hash as "keyHash"`,
        [
          id,
          params.workspaceId,
          params.name,
          keyHash,
          prefix,
          params.scope,
          params.maxClearance ?? null,
          params.actingUserId,
          params.contextGroupId ?? null,
          params.contextProjectId ?? null,
          params.captureAssistantId ?? null,
          params.captureProfileId ?? null,
          params.workspaceMcpConsent ? JSON.stringify(params.workspaceMcpConsent) : null,
        ],
        params.contextGroupId !== undefined && params.contextProjectId !== undefined,
      )
      if (result.rows.length === 0) {
        // RLS WITH CHECK rejected the insert — caller is not owner/admin.
        throw new Error('Not authorized to create a brain key for this workspace')
      }
      // Strip the hash before returning — store results flow into JSON.
      const { keyHash: _omit, ...publicRow } = result.rows[0]
      return { ...publicRow, plaintext }
    },

    async listForWorkspace(actingUserId, workspaceId) {
      const result = await queryWithRLS<BrainKeyRow>(
        actingUserId,
        `SELECT ${keyColumns(true)}
         FROM brain_keys
         CROSS JOIN LATERAL (SELECT public.assistant_visible_to_member($2,capture_assistant_id) AS visible) binding
         WHERE workspace_id = $1
         ORDER BY created_at DESC`,
        [workspaceId, actingUserId],
      )
      return result.rows
    },

    async getByIdSystem(id) {
      const result = await query<BrainKeyRowWithHash>(
        `SELECT ${keyColumns()}, key_hash as "keyHash",
                configuration_session_id AS "configurationSessionId",
                admitted_compartments AS "admittedCompartments",
                admitted_project_ids AS "admittedProjectIds",
                CASE WHEN issuer_user_id IS NULL
                       THEN (SELECT owner_user_id FROM workspaces WHERE id=brain_keys.workspace_id)
                     WHEN EXISTS (SELECT 1 FROM workspace_members m
                                   WHERE m.workspace_id=brain_keys.workspace_id AND m.user_id=brain_keys.issuer_user_id)
                       THEN issuer_user_id
                END AS "credentialOwnerUserId"
         FROM brain_keys
         WHERE id = $1 AND external_brain_key_current(id)
         LIMIT 1`,
        [id],
      )
      return result.rows[0] ?? null
    },

    async revoke(actingUserId, id) {
      // Idempotent — revoking an already-revoked key still returns true if
      // the caller is authorized for the row. RLS scopes the UPDATE to
      // workspaces the caller owns/admins.
      const result = await queryWithRLS<{ id: string }>(
        actingUserId,
        `UPDATE brain_keys
         SET status = 'revoked'
         WHERE id = $1
         RETURNING id`,
        [id],
      )
      return result.rows.length > 0
    },

    async updateMaxClearance(actingUserId, id, maxClearance) {
      const result = await queryWithRLS<{ id: string }>(
        actingUserId,
        `UPDATE brain_keys
         SET max_clearance = $2
         WHERE id = $1
         RETURNING id`,
        [id, maxClearance],
      )
      return result.rows.length > 0
    },

    async updateCaptureBinding(
      actingUserId,
      id,
      workspaceId,
      captureAssistantId,
      captureProfileId,
    ) {
      const result = await queryWithRLS<{ id: string }>(
        actingUserId,
        `UPDATE brain_keys k
            SET capture_assistant_id = $3,
                capture_profile_id = $4
          WHERE k.id = $1 AND k.workspace_id = $2
            AND k.status = 'active'
            AND ($3::uuid IS NOT NULL OR $4::uuid IS NULL)
            AND (
              $3::uuid IS NULL
              OR EXISTS (SELECT 1 FROM assistants a WHERE a.id = $3 AND a.workspace_id = $2)
            )
            AND (
              $4::uuid IS NULL
              OR EXISTS (
                SELECT 1 FROM programmatic_capture_profiles p
                 WHERE p.id = $4 AND p.workspace_id = $2
              )
            )
          RETURNING k.id`,
        [id, workspaceId, captureAssistantId, captureProfileId],
      )
      return result.rows.length > 0
    },

    async rotate(actingUserId, workspaceId, id) {
      const { plaintext, secret, prefix } = mintBrainPlaintext(id)
      const keyHash = await hashSecret(secret)
      const result = await createExternalKey<BrainKeyRow>(actingUserId, { workspaceId },
        `UPDATE brain_keys SET key_hash=$3,key_prefix=$4
         WHERE id=$1 AND workspace_id=$2 AND status='active'
           AND (capture_assistant_id IS NULL OR public.assistant_visible_to_member($5,capture_assistant_id))
         RETURNING ${keyColumns()}`,
        [id, workspaceId, keyHash, prefix, actingUserId])
      return result.rows[0] ? { ...result.rows[0], plaintext } : null
    },

    async touchLastUsedAt(id) {
      await query(`UPDATE brain_keys SET last_used_at = now() WHERE id = $1`, [id])
    },
  }
}

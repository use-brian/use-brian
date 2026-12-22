/** Workspace-scoped OpenAI-compatible connections, profiles, and tier routing. */

import { servingModelAlias } from '@use-brian/shared/model-registry'
import { validWorkspaceCredential } from '../qwen-plan-credentials.js'
import { randomUUID } from 'node:crypto'
import { applyRLSGucs, getAppPool, query, queryWithRLS, rollbackAndRelease } from './client.js'
import { decryptApiKey, encryptApiKey } from './workspace-llm-provider-settings.js'

export const CUSTOM_LLM_TIERS = ['standard', 'pro', 'max', 'research'] as const
export type CustomLlmTier = (typeof CUSTOM_LLM_TIERS)[number]

export function isCustomLlmTier(value: string): value is CustomLlmTier {
  return (CUSTOM_LLM_TIERS as readonly string[]).includes(value)
}

export type WorkspaceCustomLlmProfile = {
  id: string
  endpointId: string
  /** Explicit admin consent for a single, separately billed custom profile. */
  quotaFallbackProfileId?: string | null
  workspaceId: string
  name: string
  modelId: string
  contextWindow: number
  maxOutputTokens: number
  supportsTools: boolean
  /**
   * Probe-verified: this endpoint accepted an inline `image_url` part and read
   * it back correctly. False is the safe answer, not an unknown one - a turn
   * carrying an image is served by a built-in model instead of forwarding the
   * bytes to an endpoint that may reject or silently ignore them.
   */
  supportsVision: boolean
  verifiedAt: Date
  createdAt: Date
  updatedAt: Date
}

export type WorkspaceCustomLlmEndpoint = {
  id: string
  workspaceId: string
  name: string
  baseUrl: string
  hasApiKey: boolean
  /**
   * Admin opt-in. False (the default, and the only behavior before migration
   * 491) means a failed turn on this endpoint fails the turn. True re-answers
   * it on the platform model the tier would otherwise have used - which sends
   * the turn's content to a provider the admin did not originally select and
   * bills it as platform usage, so it is a consent flag, never an inference.
   * Spec: docs/architecture/platform/byo-llm-key.md -> "Endpoint failure
   * fallback".
   */
  fallbackToDefaultOnFailure: boolean
  createdAt: Date
  updatedAt: Date
  profiles: WorkspaceCustomLlmProfile[]
}

export type WorkspaceCustomLlmProfileRuntime = WorkspaceCustomLlmProfile & {
  endpointName: string
  baseUrl: string
  /** Inherited from the owning connection - see `WorkspaceCustomLlmEndpoint`. */
  fallbackToDefaultOnFailure: boolean
  apiKey: string | null
}

export type WorkspaceCustomLlmEndpointRuntime = Omit<WorkspaceCustomLlmEndpoint, 'profiles'> & {
  apiKey: string | null
}

export type WorkspaceCustomLlmTierDefault = {
  workspaceId: string
  tier: CustomLlmTier
  profileId: string
  updatedAt: Date
}

export type WorkspaceModelTierRoute = {
  workspaceId: string
  tier: CustomLlmTier
  profileId: string | null
  modelAlias: string | null
  updatedAt: Date
}

function servingTierRoute(row: WorkspaceModelTierRoute): WorkspaceModelTierRoute {
  return row.modelAlias ? { ...row, modelAlias: servingModelAlias(row.modelAlias) } : row
}

export type VerifiedCustomLlmProfileInput = {
  name: string
  modelId: string
  contextWindow: number
  maxOutputTokens: number
  supportsTools: true
  supportsVision: boolean
  verifiedAt: Date
}

export type VerifiedCustomLlmEndpointInput = VerifiedCustomLlmProfileInput & {
  baseUrl: string
  apiKey?: string | null
}

export type WorkspaceCustomLlmEndpointStore = {
  list(params: { actingUserId: string; workspaceId: string }): Promise<WorkspaceCustomLlmEndpoint[]>
  listProfiles(params: { actingUserId: string; workspaceId: string }): Promise<WorkspaceCustomLlmProfile[]>
  listTierDefaults(params: { actingUserId: string; workspaceId: string }): Promise<WorkspaceCustomLlmTierDefault[]>
  listModelRoutes(params: { actingUserId: string; workspaceId: string }): Promise<WorkspaceModelTierRoute[]>
  create(params: { actingUserId: string; workspaceId: string; input: VerifiedCustomLlmEndpointInput }): Promise<WorkspaceCustomLlmEndpoint>
  createProfile(params: { actingUserId: string; workspaceId: string; endpointId: string; input: VerifiedCustomLlmProfileInput }): Promise<WorkspaceCustomLlmProfile | null>
  updateProfile(params: { actingUserId: string; workspaceId: string; endpointId: string; profileId: string; input: VerifiedCustomLlmProfileInput }): Promise<WorkspaceCustomLlmProfile | null>
  delete(params: { actingUserId: string; workspaceId: string; endpointId: string }): Promise<boolean>
  deleteProfile(params: { actingUserId: string; workspaceId: string; endpointId: string; profileId: string }): Promise<boolean>
  setTierDefault(params: { actingUserId: string; workspaceId: string; tier: CustomLlmTier; profileId: string }): Promise<WorkspaceCustomLlmTierDefault | null>
  setManagedTierRoute(params: { actingUserId: string; workspaceId: string; tier: CustomLlmTier; modelAlias: string }): Promise<WorkspaceModelTierRoute>
  clearTierDefault(params: { actingUserId: string; workspaceId: string; tier: CustomLlmTier }): Promise<void>
  setQuotaFallback(params: {
    actingUserId: string
    workspaceId: string
    endpointId: string
    profileId: string
    quotaFallbackProfileId: string | null
  }): Promise<WorkspaceCustomLlmProfile | null>
  setFallbackPolicy(params: {
    actingUserId: string
    workspaceId: string
    endpointId: string
    fallbackToDefaultOnFailure: boolean
  }): Promise<WorkspaceCustomLlmEndpoint | null>
  getEndpointRuntimeSystem(params: { workspaceId: string; endpointId: string }): Promise<WorkspaceCustomLlmEndpointRuntime | null>
  getRuntimeSystem(params: { workspaceId: string; profileId: string }): Promise<WorkspaceCustomLlmProfileRuntime | null>
  getTierRuntimeSystem(params: { workspaceId: string; tier: CustomLlmTier }): Promise<WorkspaceCustomLlmProfileRuntime | null>
  getTierRouteSystem(params: { workspaceId: string; tier: CustomLlmTier }): Promise<WorkspaceModelTierRoute | null>
}

const ENDPOINT_COLS = `
  id,
  workspace_id AS "workspaceId",
  name,
  base_url AS "baseUrl",
  (api_key_encrypted IS NOT NULL) AS "hasApiKey",
  fallback_to_default_on_failure AS "fallbackToDefaultOnFailure",
  created_at AS "createdAt",
  updated_at AS "updatedAt"
`

const PROFILE_COLS = `
  id,
  endpoint_id AS "endpointId",
  quota_fallback_profile_id AS "quotaFallbackProfileId",
  workspace_id AS "workspaceId",
  name,
  model_id AS "modelId",
  context_window AS "contextWindow",
  max_output_tokens AS "maxOutputTokens",
  supports_tools AS "supportsTools",
  supports_vision AS "supportsVision",
  verified_at AS "verifiedAt",
  created_at AS "createdAt",
  updated_at AS "updatedAt"
`

const RUNTIME_PROFILE_COLS = `
  p.id,
  p.endpoint_id AS "endpointId",
  p.quota_fallback_profile_id AS "quotaFallbackProfileId",
  p.workspace_id AS "workspaceId",
  p.name,
  p.model_id AS "modelId",
  p.context_window AS "contextWindow",
  p.max_output_tokens AS "maxOutputTokens",
  p.supports_tools AS "supportsTools",
  p.supports_vision AS "supportsVision",
  p.verified_at AS "verifiedAt",
  p.created_at AS "createdAt",
  p.updated_at AS "updatedAt",
  e.name AS "endpointName",
  e.base_url AS "baseUrl",
  e.fallback_to_default_on_failure AS "fallbackToDefaultOnFailure",
  e.api_key_encrypted AS "apiKeyEncrypted"
`

type EndpointRow = Omit<WorkspaceCustomLlmEndpoint, 'profiles'>
type RuntimeProfileRow = Omit<WorkspaceCustomLlmProfileRuntime, 'apiKey'> & { apiKeyEncrypted: Buffer | null }
type RuntimeEndpointRow = EndpointRow & { apiKeyEncrypted: Buffer | null }

export class CustomLlmEncryptionKeyRequiredError extends Error {
  constructor() {
    super('LLM_PROVIDER_KEY_ENCRYPTION_KEY is required to store a custom endpoint bearer key')
    this.name = 'CustomLlmEncryptionKeyRequiredError'
  }
}

export function createDbWorkspaceCustomLlmEndpointStore(
  encryptionKey?: Buffer,
): WorkspaceCustomLlmEndpointStore {
  const encryptOptional = (apiKey: string | null | undefined): Buffer | null => {
    const normalized = apiKey?.trim()
    if (!normalized) return null
    if (!encryptionKey) throw new CustomLlmEncryptionKeyRequiredError()
    return encryptApiKey(normalized, encryptionKey)
  }

  const decryptOptional = (baseUrl: string, encrypted: Buffer | null): string | null => {
    if (!encrypted) return null
    if (!encryptionKey) throw new CustomLlmEncryptionKeyRequiredError()
    const key = decryptApiKey(encrypted, encryptionKey)
    if (!validWorkspaceCredential(baseUrl, key)) throw new Error('Invalid credential for this endpoint')
    return key
  }

  const runtimeProfileFromRow = (row: RuntimeProfileRow | undefined): WorkspaceCustomLlmProfileRuntime | null => {
    if (!row) return null
    const { apiKeyEncrypted, ...profile } = row
    return { ...profile, apiKey: decryptOptional(profile.baseUrl, apiKeyEncrypted) }
  }

  const tierDefaultFromRow = (row: {
    workspaceId: string
    tier: CustomLlmTier
    profileId: string
    updatedAt: Date
  }): WorkspaceCustomLlmTierDefault => row

  return {
    async list({ actingUserId, workspaceId }) {
      const [endpoints, profiles] = await Promise.all([
        queryWithRLS<EndpointRow>(
          actingUserId,
          `SELECT ${ENDPOINT_COLS}
             FROM workspace_custom_llm_endpoints
            WHERE workspace_id = $1
            ORDER BY lower(name), created_at`,
          [workspaceId],
        ),
        queryWithRLS<WorkspaceCustomLlmProfile>(
          actingUserId,
          `SELECT ${PROFILE_COLS}
             FROM workspace_custom_llm_profiles
            WHERE workspace_id = $1
            ORDER BY lower(name), created_at`,
          [workspaceId],
        ),
      ])
      return endpoints.rows.map((endpoint) => ({
        ...endpoint,
        profiles: profiles.rows.filter((profile) => profile.endpointId === endpoint.id),
      }))
    },

    async listProfiles({ actingUserId, workspaceId }) {
      const result = await queryWithRLS<WorkspaceCustomLlmProfile>(
        actingUserId,
        `SELECT ${PROFILE_COLS}
           FROM workspace_custom_llm_profiles
          WHERE workspace_id = $1
          ORDER BY lower(name), created_at`,
        [workspaceId],
      )
      return result.rows
    },

    async listTierDefaults({ actingUserId, workspaceId }) {
      const result = await queryWithRLS<WorkspaceCustomLlmTierDefault>(
        actingUserId,
        `SELECT workspace_id AS "workspaceId", tier,
                profile_id AS "profileId", updated_at AS "updatedAt"
           FROM workspace_model_tier_routes
          WHERE workspace_id = $1 AND profile_id IS NOT NULL
          ORDER BY tier`,
        [workspaceId],
      )
      return result.rows.map(tierDefaultFromRow)
    },

    async listModelRoutes({ actingUserId, workspaceId }) {
      const result = await queryWithRLS<WorkspaceModelTierRoute>(
        actingUserId,
        `SELECT workspace_id AS "workspaceId", tier,
                profile_id AS "profileId", model_alias AS "modelAlias",
                updated_at AS "updatedAt"
           FROM workspace_model_tier_routes
          WHERE workspace_id = $1
          ORDER BY tier`,
        [workspaceId],
      )
      return result.rows.map(servingTierRoute)
    },

    async create({ actingUserId, workspaceId, input }) {
      const id = randomUUID()
      if (!validWorkspaceCredential(input.baseUrl, input.apiKey)) throw new Error('Invalid credential for this endpoint')
      const encrypted = encryptOptional(input.apiKey)
      const client = await getAppPool().connect()
      try {
        await client.query('BEGIN')
        await applyRLSGucs(client, actingUserId)
        const endpointResult = await client.query<EndpointRow>(
          `INSERT INTO workspace_custom_llm_endpoints
             (id, workspace_id, name, base_url, api_key_encrypted)
           VALUES ($1, $2, $3, $4, $5)
           RETURNING ${ENDPOINT_COLS}`,
          [id, workspaceId, input.name, input.baseUrl, encrypted],
        )
        const profileResult = await client.query<WorkspaceCustomLlmProfile>(
          `INSERT INTO workspace_custom_llm_profiles
             (id, endpoint_id, workspace_id, name, model_id, context_window,
              max_output_tokens, supports_tools, supports_vision, verified_at)
           VALUES ($1, $1, $2, $3, $4, $5, $6, true, $7, $8)
           RETURNING ${PROFILE_COLS}`,
          [id, workspaceId, input.name, input.modelId, input.contextWindow, input.maxOutputTokens, input.supportsVision, input.verifiedAt],
        )
        await client.query('COMMIT')
        return { ...endpointResult.rows[0]!, profiles: [profileResult.rows[0]!] }
      } finally {
        await rollbackAndRelease(client)
      }
    },

    async createProfile({ actingUserId, workspaceId, endpointId, input }) {
      const result = await queryWithRLS<WorkspaceCustomLlmProfile>(
        actingUserId,
        `INSERT INTO workspace_custom_llm_profiles
           (endpoint_id, workspace_id, name, model_id, context_window,
            max_output_tokens, supports_tools, supports_vision, verified_at)
         SELECT e.id, e.workspace_id, $3, $4, $5, $6, true, $7, $8
           FROM workspace_custom_llm_endpoints e
          WHERE e.workspace_id = $1 AND e.id = $2
         RETURNING ${PROFILE_COLS}`,
        [workspaceId, endpointId, input.name, input.modelId, input.contextWindow, input.maxOutputTokens, input.supportsVision, input.verifiedAt],
      )
      return result.rows[0] ?? null
    },

    async updateProfile({ actingUserId, workspaceId, endpointId, profileId, input }) {
      const result = await queryWithRLS<WorkspaceCustomLlmProfile>(
        actingUserId,
        `UPDATE workspace_custom_llm_profiles
            SET name = $4,
                quota_fallback_profile_id = CASE WHEN model_id = $5 THEN quota_fallback_profile_id END,
                model_id = $5,
                context_window = $6,
                max_output_tokens = $7,
                supports_tools = true,
                supports_vision = $8,
                verified_at = $9,
                updated_at = now()
          WHERE workspace_id = $1 AND endpoint_id = $2 AND id = $3
          RETURNING ${PROFILE_COLS}`,
        [workspaceId, endpointId, profileId, input.name, input.modelId, input.contextWindow, input.maxOutputTokens, input.supportsVision, input.verifiedAt],
      )
      return result.rows[0] ?? null
    },

    async delete({ actingUserId, workspaceId, endpointId }) {
      const result = await queryWithRLS(
        actingUserId,
        `DELETE FROM workspace_custom_llm_endpoints WHERE workspace_id = $1 AND id = $2`,
        [workspaceId, endpointId],
      )
      return (result.rowCount ?? 0) > 0
    },

    async deleteProfile({ actingUserId, workspaceId, endpointId, profileId }) {
      const result = await queryWithRLS(
        actingUserId,
        `DELETE FROM workspace_custom_llm_profiles
          WHERE workspace_id = $1 AND endpoint_id = $2 AND id = $3`,
        [workspaceId, endpointId, profileId],
      )
      return (result.rowCount ?? 0) > 0
    },

    async setTierDefault({ actingUserId, workspaceId, tier, profileId }) {
      const result = await queryWithRLS<WorkspaceCustomLlmTierDefault>(
        actingUserId,
        `INSERT INTO workspace_model_tier_routes
           (workspace_id, tier, profile_id, model_alias, updated_by_user_id)
         SELECT p.workspace_id, $2, p.id, NULL, $4
           FROM workspace_custom_llm_profiles p
          WHERE p.workspace_id = $1 AND p.id = $3
         ON CONFLICT (workspace_id, tier)
         DO UPDATE SET profile_id = EXCLUDED.profile_id,
                       model_alias = NULL,
                       updated_by_user_id = EXCLUDED.updated_by_user_id,
                       updated_at = now()
         RETURNING workspace_id AS "workspaceId", tier,
                   profile_id AS "profileId", updated_at AS "updatedAt"`,
        [workspaceId, tier, profileId, actingUserId],
      )
      return result.rows[0] ?? null
    },

    async setManagedTierRoute({ actingUserId, workspaceId, tier, modelAlias }) {
      const result = await queryWithRLS<WorkspaceModelTierRoute>(
        actingUserId,
        `INSERT INTO workspace_model_tier_routes
           (workspace_id, tier, profile_id, model_alias, updated_by_user_id)
         VALUES ($1, $2, NULL, $3, $4)
         ON CONFLICT (workspace_id, tier)
         DO UPDATE SET profile_id = NULL,
                       model_alias = EXCLUDED.model_alias,
                       updated_by_user_id = EXCLUDED.updated_by_user_id,
                       updated_at = now()
         RETURNING workspace_id AS "workspaceId", tier,
                   profile_id AS "profileId", model_alias AS "modelAlias",
                   updated_at AS "updatedAt"`,
        [workspaceId, tier, modelAlias, actingUserId],
      )
      return result.rows[0]!
    },

    async setQuotaFallback({ actingUserId, workspaceId, endpointId, profileId, quotaFallbackProfileId }) {
      const result = await queryWithRLS<WorkspaceCustomLlmProfile>(
        actingUserId,
        `UPDATE workspace_custom_llm_profiles AS src
            SET quota_fallback_profile_id = $4, updated_at = now()
          WHERE src.workspace_id = $1 AND src.endpoint_id = $2 AND src.id = $3
            AND ($4::uuid IS NULL OR EXISTS (
              SELECT 1 FROM workspace_custom_llm_profiles dst
               WHERE dst.workspace_id = src.workspace_id AND dst.id = $4
                 AND dst.endpoint_id <> src.endpoint_id AND dst.model_id = src.model_id
                 AND dst.supports_tools AND dst.verified_at IS NOT NULL
                 AND (NOT src.supports_vision OR dst.supports_vision)
            ))
          RETURNING ${PROFILE_COLS}`,
        [workspaceId, endpointId, profileId, quotaFallbackProfileId],
      )
      return result.rows[0] ?? null
    },

    async setFallbackPolicy({ actingUserId, workspaceId, endpointId, fallbackToDefaultOnFailure }) {
      const result = await queryWithRLS<EndpointRow>(
        actingUserId,
        `UPDATE workspace_custom_llm_endpoints
            SET fallback_to_default_on_failure = $3,
                updated_at = now()
          WHERE workspace_id = $1 AND id = $2
          RETURNING ${ENDPOINT_COLS}`,
        [workspaceId, endpointId, fallbackToDefaultOnFailure],
      )
      const endpoint = result.rows[0]
      if (!endpoint) return null
      const profiles = await queryWithRLS<WorkspaceCustomLlmProfile>(
        actingUserId,
        `SELECT ${PROFILE_COLS}
           FROM workspace_custom_llm_profiles
          WHERE workspace_id = $1 AND endpoint_id = $2
          ORDER BY lower(name), created_at`,
        [workspaceId, endpointId],
      )
      return { ...endpoint, profiles: profiles.rows }
    },

    async clearTierDefault({ actingUserId, workspaceId, tier }) {
      await queryWithRLS(
        actingUserId,
        `DELETE FROM workspace_model_tier_routes WHERE workspace_id = $1 AND tier = $2`,
        [workspaceId, tier],
      )
    },

    async getEndpointRuntimeSystem({ workspaceId, endpointId }) {
      const result = await query<RuntimeEndpointRow>(
        `SELECT ${ENDPOINT_COLS}, api_key_encrypted AS "apiKeyEncrypted"
           FROM workspace_custom_llm_endpoints
          WHERE workspace_id = $1 AND id = $2
          LIMIT 1`,
        [workspaceId, endpointId],
      )
      const row = result.rows[0]
      if (!row) return null
      const { apiKeyEncrypted, ...endpoint } = row
      return { ...endpoint, apiKey: decryptOptional(endpoint.baseUrl, apiKeyEncrypted) }
    },

    async getRuntimeSystem({ workspaceId, profileId }) {
      const result = await query<RuntimeProfileRow>(
        `SELECT ${RUNTIME_PROFILE_COLS}
           FROM workspace_custom_llm_profiles p
           JOIN workspace_custom_llm_endpoints e
             ON e.id = p.endpoint_id AND e.workspace_id = p.workspace_id
          WHERE p.workspace_id = $1 AND p.id = $2
            AND p.supports_tools AND p.verified_at IS NOT NULL
          LIMIT 1`,
        [workspaceId, profileId],
      )
      return runtimeProfileFromRow(result.rows[0])
    },

    async getTierRuntimeSystem({ workspaceId, tier }) {
      const result = await query<RuntimeProfileRow>(
        `SELECT ${RUNTIME_PROFILE_COLS}
           FROM workspace_model_tier_routes d
           JOIN workspace_custom_llm_profiles p
             ON p.id = d.profile_id AND p.workspace_id = d.workspace_id
           JOIN workspace_custom_llm_endpoints e
             ON e.id = p.endpoint_id AND e.workspace_id = p.workspace_id
          WHERE d.workspace_id = $1 AND d.tier = $2
            AND p.supports_tools AND p.verified_at IS NOT NULL
          LIMIT 1`,
        [workspaceId, tier],
      )
      return runtimeProfileFromRow(result.rows[0])
    },

    async getTierRouteSystem({ workspaceId, tier }) {
      const result = await query<WorkspaceModelTierRoute>(
        `SELECT workspace_id AS "workspaceId", tier,
                profile_id AS "profileId", model_alias AS "modelAlias",
                updated_at AS "updatedAt"
           FROM workspace_model_tier_routes
          WHERE workspace_id = $1 AND tier = $2
          LIMIT 1`,
        [workspaceId, tier],
      )
      return result.rows[0] ? servingTierRoute(result.rows[0]) : null
    },
  }
}

import { randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../client.js', () => ({
  query: vi.fn(),
  queryWithRLS: vi.fn(),
  getAppPool: vi.fn(),
  applyRLSGucs: vi.fn(),
  rollbackAndRelease: vi.fn(),
}))

import { getAppPool, query, queryWithRLS } from '../client.js'
import {
  createDbWorkspaceCustomLlmEndpointStore,
  CustomLlmEncryptionKeyRequiredError,
} from '../workspace-custom-llm-endpoints.js'
import { createWorkspaceModelDefaultsStore } from '../workspace-model-defaults-store.js'
import { decryptApiKey } from '../workspace-llm-provider-settings.js'

const mockQuery = vi.mocked(query)
const mockQueryWithRLS = vi.mocked(queryWithRLS)
const mockGetAppPool = vi.mocked(getAppPool)

const workspaceId = '00000000-0000-4000-8000-000000000010'
const endpointRow = {
  id: '00000000-0000-4000-8000-000000000001',
  workspaceId,
  name: 'Local gateway',
  baseUrl: 'http://model.example/v1',
  hasApiKey: true,
  createdAt: new Date(),
  updatedAt: new Date(),
}
const profileRow = {
  id: endpointRow.id,
  endpointId: endpointRow.id,
  workspaceId,
  name: 'Balanced',
  modelId: 'local-balanced',
  contextWindow: 32768,
  maxOutputTokens: 4096,
  supportsTools: true, supportsVision: false,
  verifiedAt: new Date(),
  createdAt: new Date(),
  updatedAt: new Date(),
}

function mockCreateTransaction() {
  const clientQuery = vi.fn()
    .mockResolvedValueOnce({})
    .mockResolvedValueOnce({ rows: [endpointRow], rowCount: 1 })
    .mockResolvedValueOnce({ rows: [profileRow], rowCount: 1 })
    .mockResolvedValueOnce({})
  mockGetAppPool.mockReturnValue({
    connect: vi.fn().mockResolvedValue({ query: clientQuery }),
  } as never)
  return clientQuery
}

beforeEach(() => vi.clearAllMocks())

describe('[COMP:api/custom-llm-endpoints] custom connection/profile store', () => {
  it.each(['standard', 'pro'] as const)('reads a saved Flash 3.6 %s pin as the current selector', async tier => {
    const oldAlias = `gemini-3.6-flash-${tier}`
    const modelAlias = tier === 'pro' ? 'gemini-4-hydrogen-pro' : 'gemini-3.8-flash-standard'
    const route = { workspaceId, tier, profileId: null, modelAlias: oldAlias, updatedAt: new Date() }
    const store = createDbWorkspaceCustomLlmEndpointStore()
    mockQueryWithRLS.mockResolvedValueOnce({ rows: [route] } as never)
    mockQuery.mockResolvedValueOnce({ rows: [route] } as never)
    await expect(store.listModelRoutes({ actingUserId: 'user-1', workspaceId })).resolves.toEqual([{ ...route, modelAlias }])
    await expect(store.getTierRouteSystem({ workspaceId, tier })).resolves.toEqual({ ...route, modelAlias })

    mockQuery.mockResolvedValueOnce({ rows: [{ workspace_id: workspaceId, model_class: 'standard-pro', model_alias: oldAlias }] } as never)
    await expect(createWorkspaceModelDefaultsStore().list(workspaceId)).resolves.toMatchObject([{ modelAlias }])
  })

  it('persists only compatible quota targets and clears the reference on deletion', async () => {
    const db = new PGlite()
    const store = createDbWorkspaceCustomLlmEndpointStore()
    try {
      await db.exec(`CREATE TABLE workspace_custom_llm_profiles (
        id uuid PRIMARY KEY, workspace_id uuid NOT NULL, endpoint_id uuid NOT NULL,
        model_id text, name text, context_window int, max_output_tokens int,
        supports_tools boolean DEFAULT true, supports_vision boolean DEFAULT false,
        verified_at timestamptz DEFAULT now(), created_at timestamptz, updated_at timestamptz,
        UNIQUE (id, workspace_id))`)
      await db.exec(await readFile(new URL('../../../migrations/8407_custom_llm_quota_fallback.sql', import.meta.url), 'utf8'))
      const target = randomUUID()
      const source = { actingUserId: 'admin', workspaceId, endpointId: endpointRow.id, profileId: profileRow.id }
      const save = (quotaFallbackProfileId: string | null) => store.setQuotaFallback({ ...source, quotaFallbackProfileId })
      await db.query(`INSERT INTO workspace_custom_llm_profiles (id, workspace_id, endpoint_id, model_id)
        VALUES ($1, $2, $1, 'qwen'), ($3, $2, $3, 'other')`, [source.profileId, workspaceId, target])
      mockQueryWithRLS.mockImplementation(async (_, sql, params) => await db.query(sql, params) as never)
      expect(await save(source.profileId)).toBeNull()
      expect(await save(target)).toBeNull()
      await db.query(`UPDATE workspace_custom_llm_profiles SET model_id = 'qwen' WHERE id = $1`, [target])
      expect(await save(target)).toMatchObject({ quotaFallbackProfileId: target })
      expect(await save(null)).toMatchObject({ quotaFallbackProfileId: null })
      await save(target)
      await db.query('DELETE FROM workspace_custom_llm_profiles WHERE id = $1', [target])
      expect((await db.query('SELECT workspace_id, quota_fallback_profile_id FROM workspace_custom_llm_profiles')).rows)
        .toEqual([{ workspace_id: workspaceId, quota_fallback_profile_id: null }])
    } finally {
      mockQueryWithRLS.mockReset()
      await db.close()
    }
  }, 20_000)

  it('stores the bearer key once on the connection and creates its first profile atomically', async () => {
    const key = randomBytes(32)
    const store = createDbWorkspaceCustomLlmEndpointStore(key)
    const clientQuery = mockCreateTransaction()
    const result = await store.create({
      actingUserId: 'user-1',
      workspaceId,
      input: {
        name: 'Local gateway',
        baseUrl: endpointRow.baseUrl,
        apiKey: 'private-token-1234',
        modelId: profileRow.modelId,
        contextWindow: 32768,
        maxOutputTokens: 4096,
        supportsTools: true, supportsVision: false,
        verifiedAt: new Date(),
      },
    })
    const endpointParams = clientQuery.mock.calls[1]![1] as unknown[]
    expect(decryptApiKey(endpointParams[4] as Buffer, key)).toBe('private-token-1234')
    expect(result).toMatchObject({ name: endpointRow.name, profiles: [profileRow] })
    expect(JSON.stringify(result)).not.toContain('private-token-1234')
  })

  it('round-trips a subscription-prefixed key through both custom endpoint runtime reads', async () => {
    const key = randomBytes(32)
    const store = createDbWorkspaceCustomLlmEndpointStore(key)
    const apiKey = 'sk-sp-fictional'
    const clientQuery = mockCreateTransaction()
    const result = await store.create({ actingUserId: 'user-1', workspaceId, input: {
      ...profileRow, supportsTools: true, baseUrl: endpointRow.baseUrl, apiKey,
    } })
    expect(JSON.stringify(result)).not.toContain(apiKey)
    const row = { ...profileRow, ...endpointRow, apiKeyEncrypted: clientQuery.mock.calls[1]![1][4] }
    mockQuery.mockResolvedValueOnce({ rows: [row] } as never).mockResolvedValueOnce({ rows: [row] } as never)
    await expect(store.getEndpointRuntimeSystem({ workspaceId, endpointId: row.id })).resolves.toMatchObject({ apiKey })
    await expect(store.getRuntimeSystem({ workspaceId, profileId: row.id })).resolves.toMatchObject({ apiKey })
  })

  it('allows a no-auth connection without an encryption key', async () => {
    const store = createDbWorkspaceCustomLlmEndpointStore()
    const clientQuery = mockCreateTransaction()
    await store.create({
      actingUserId: 'user-1', workspaceId,
      input: {
        name: endpointRow.name, baseUrl: endpointRow.baseUrl, apiKey: null,
        modelId: profileRow.modelId, contextWindow: 32768, maxOutputTokens: 4096,
        supportsTools: true, supportsVision: false, verifiedAt: new Date(),
      },
    })
    expect((clientQuery.mock.calls[1]![1] as unknown[])[4]).toBeNull()
  })

  it('fails closed before opening a transaction when a bearer key cannot be encrypted', async () => {
    const store = createDbWorkspaceCustomLlmEndpointStore()
    await expect(store.create({
      actingUserId: 'user-1', workspaceId,
      input: {
        name: endpointRow.name, baseUrl: endpointRow.baseUrl, apiKey: 'secret',
        modelId: profileRow.modelId, contextWindow: 32768, maxOutputTokens: 4096,
        supportsTools: true, supportsVision: false, verifiedAt: new Date(),
      },
    })).rejects.toBeInstanceOf(CustomLlmEncryptionKeyRequiredError)
    expect(mockGetAppPool).not.toHaveBeenCalled()
  })

  it('groups profiles under their reusable endpoint on administrative reads', async () => {
    const store = createDbWorkspaceCustomLlmEndpointStore()
    mockQueryWithRLS
      .mockResolvedValueOnce({ rows: [endpointRow], rowCount: 1 } as never)
      .mockResolvedValueOnce({ rows: [profileRow], rowCount: 1 } as never)
    await expect(store.list({ actingUserId: 'user-1', workspaceId }))
      .resolves.toEqual([{ ...endpointRow, profiles: [profileRow] }])
  })

  it('updates a verified profile in place without changing its selector identity', async () => {
    const store = createDbWorkspaceCustomLlmEndpointStore()
    const verifiedAt = new Date('2026-08-12T00:00:00Z')
    const updated = {
      ...profileRow,
      name: 'High context',
      modelId: 'terra-high',
      contextWindow: 1_048_576,
      maxOutputTokens: 65_536,
      verifiedAt,
    }
    mockQueryWithRLS.mockResolvedValueOnce({ rows: [updated], rowCount: 1 } as never)

    await expect(store.updateProfile({
      actingUserId: 'user-1',
      workspaceId,
      endpointId: endpointRow.id,
      profileId: profileRow.id,
      input: {
        name: updated.name,
        modelId: updated.modelId,
        contextWindow: updated.contextWindow,
        maxOutputTokens: updated.maxOutputTokens,
        supportsTools: true, supportsVision: false,
        verifiedAt,
      },
    })).resolves.toEqual(updated)

    expect(mockQueryWithRLS.mock.calls[0]![1]).toContain('UPDATE workspace_custom_llm_profiles')
    expect(mockQueryWithRLS.mock.calls[0]![2]).toEqual([
      workspaceId,
      endpointRow.id,
      profileRow.id,
      'High context',
      'terra-high',
      1_048_576,
      65_536,
      // Vision rides the same verified-profile write as the tool flag, so an
      // edit that re-probes a sightless endpoint records it as sightless
      // rather than leaving a stale `true` behind.
      false,
      verifiedAt,
    ])
  })

  it('decrypts connection auth only through a profile runtime accessor', async () => {
    const key = randomBytes(32)
    const store = createDbWorkspaceCustomLlmEndpointStore(key)
    const encrypted = Buffer.concat([Buffer.alloc(12), Buffer.alloc(16), Buffer.from('unused')])
    // Use a real encrypted value captured through the public helper path.
    const clientQuery = mockCreateTransaction()
    await store.create({
      actingUserId: 'user-1', workspaceId,
      input: {
        name: endpointRow.name, baseUrl: endpointRow.baseUrl, apiKey: 'system-only',
        modelId: profileRow.modelId, contextWindow: 32768, maxOutputTokens: 4096,
        supportsTools: true, supportsVision: false, verifiedAt: new Date(),
      },
    })
    const realEncrypted = (clientQuery.mock.calls[1]![1] as unknown[])[4] as Buffer
    expect(encrypted).not.toEqual(realEncrypted)
    mockQuery.mockResolvedValueOnce({
      rows: [{ ...profileRow, endpointName: endpointRow.name, baseUrl: endpointRow.baseUrl, apiKeyEncrypted: realEncrypted }],
      rowCount: 1,
    } as never)
    await expect(store.getRuntimeSystem({ workspaceId, profileId: profileRow.id }))
      .resolves.toMatchObject({ apiKey: 'system-only', id: profileRow.id, endpointId: endpointRow.id })
  })

  it('persists one independent custom profile assignment per Brian tier', async () => {
    const store = createDbWorkspaceCustomLlmEndpointStore()
    const setting = { workspaceId, tier: 'max', profileId: profileRow.id, updatedAt: new Date() }
    mockQueryWithRLS.mockResolvedValueOnce({ rows: [setting], rowCount: 1 } as never)
    await expect(store.setTierDefault({
      actingUserId: 'user-1', workspaceId, tier: 'max', profileId: profileRow.id,
    })).resolves.toEqual(setting)
    expect(mockQueryWithRLS.mock.calls[0]![2]).toEqual([workspaceId, 'max', profileRow.id, 'user-1'])
  })

  it('replaces a tier route with an exact managed alias', async () => {
    const store = createDbWorkspaceCustomLlmEndpointStore()
    const route = {
      workspaceId,
      tier: 'max',
      profileId: null,
      modelAlias: 'gpt-5.6-sol',
      updatedAt: new Date(),
    }
    mockQueryWithRLS.mockResolvedValueOnce({ rows: [route], rowCount: 1 } as never)
    await expect(store.setManagedTierRoute({
      actingUserId: 'user-1',
      workspaceId,
      tier: 'max',
      modelAlias: 'gpt-5.6-sol',
    })).resolves.toEqual(route)
    expect(mockQueryWithRLS.mock.calls[0]![1]).toContain('profile_id = NULL')
    expect(mockQueryWithRLS.mock.calls[0]![2]).toEqual([
      workspaceId,
      'max',
      'gpt-5.6-sol',
      'user-1',
    ])
  })
})

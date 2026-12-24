import express from 'express'
import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { workspaceCustomLlmEndpointsRoutes } from '../workspace-custom-llm-endpoints.js'
import type { WorkspaceCustomLlmEndpointStore } from '../../db/workspace-custom-llm-endpoints.js'
import type { WorkspaceStore } from '../../db/workspace-store.js'
import { CustomLlmProbeError, type CustomLlmNetworkPolicy } from '../../custom-llm-runtime.js'

const workspaceId = '00000000-0000-4000-8000-000000000010'
const endpointId = '00000000-0000-4000-8000-000000000001'
const profileId = '00000000-0000-4000-8000-000000000002'
const profile = {
  id: endpointId,
  endpointId,
  workspaceId,
  name: 'Balanced',
  modelId: 'terra-high',
  contextWindow: 32768,
  maxOutputTokens: 4096,
  supportsTools: true,
  supportsVision: false,
  verifiedAt: new Date('2026-08-10T00:00:00Z'),
  createdAt: new Date('2026-08-10T00:00:00Z'),
  updatedAt: new Date('2026-08-10T00:00:00Z'),
}
const endpoint = {
  id: endpointId,
  workspaceId,
  name: 'Local gateway',
  baseUrl: 'http://model.example/v1',
  hasApiKey: false,
  createdAt: new Date('2026-08-10T00:00:00Z'),
  updatedAt: new Date('2026-08-10T00:00:00Z'),
  profiles: [profile],
}

function setup(networkPolicy: CustomLlmNetworkPolicy = 'private-network', hasDeploymentProvider = false) {
  const fallbackStore = { list: vi.fn().mockResolvedValue({}), read: vi.fn(), save: vi.fn(async (_, __, policy) => policy) }
  const endpointStore = {
    list: vi.fn().mockResolvedValue([endpoint]),
    listTierDefaults: vi.fn().mockResolvedValue([]),
    create: vi.fn().mockResolvedValue(endpoint),
    createProfile: vi.fn().mockResolvedValue({ ...profile, id: profileId, endpointId }),
    updateProfile: vi.fn().mockResolvedValue({ ...profile, id: profileId, endpointId }),
    delete: vi.fn().mockResolvedValue(true),
    deleteProfile: vi.fn().mockResolvedValue(true),
    setTierDefault: vi.fn().mockResolvedValue({ workspaceId, tier: 'max', profileId, updatedAt: new Date() }),
    clearTierDefault: vi.fn().mockResolvedValue(undefined),
    listProfiles: vi.fn().mockResolvedValue([profile]),
    getEndpointRuntimeSystem: vi.fn().mockResolvedValue({
      ...endpoint,
      profiles: undefined,
      apiKey: null,
    }),
    getRuntimeSystem: vi.fn().mockResolvedValue({
      ...profile,
      id: profileId,
      endpointId,
      baseUrl: endpoint.baseUrl,
      apiKey: null,
    }),
  } as unknown as WorkspaceCustomLlmEndpointStore
  const workspaceStore = { getRole: vi.fn().mockResolvedValue('owner') } as unknown as WorkspaceStore
  const probe = vi.fn().mockResolvedValue({ supportsTools: true as const, verifiedAt: profile.verifiedAt })
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    ;(req as typeof req & { userId?: string }).userId = 'user-1'
    next()
  })
  app.use(
    '/api/workspaces/:workspaceId/custom-llm-endpoints',
    workspaceCustomLlmEndpointsRoutes({ endpointStore, workspaceStore, networkPolicy, probe, fallbackStore, hasDeploymentProvider }),
  )
  return { app, endpointStore, workspaceStore, probe, fallbackStore }
}

describe('[COMP:api/custom-llm-endpoints] custom endpoint route', () => {
  beforeEach(() => vi.clearAllMocks())

  it('requires an admin and an explicit backup id or null', async () => {
    const { app, fallbackStore, workspaceStore } = setup()
    const url = `/api/workspaces/${workspaceId}/custom-llm-endpoints/profile-fallback`
    const selector = `custom:${profile.id}`
    const body = { selector, fallbackProfileId: profileId, useDeployment: false }
    await request(app).put(url).send({}).expect(400)
    await request(app).put(url).send({ ...body, fallbackProfileId: profile.id }).expect(400)
    await request(app).put(url).send({ ...body, useDeployment: true }).expect(400)
    vi.mocked(workspaceStore.getRole).mockResolvedValueOnce('member')
    await request(app).put(url).send(body).expect(403)
    expect(fallbackStore.save).not.toHaveBeenCalled()
    for (const fallbackProfileId of [profileId, null]) {
      await request(app).put(url).send({ ...body, fallbackProfileId }).expect(200)
      expect(fallbackStore.save).toHaveBeenLastCalledWith({ workspaceId, selector }, 'user-1', { fallbackProfileId, useDeployment: false })
    }
  })

  it('is available under the hosted public-endpoint policy', async () => {
    const { app, workspaceStore } = setup('public-only')
    await request(app).get(`/api/workspaces/${workspaceId}/custom-llm-endpoints`).expect(200)
    expect(workspaceStore.getRole).toHaveBeenCalledWith('user-1', workspaceId)
  })

  it('requires HTTPS before probing a hosted endpoint', async () => {
    const { app, probe } = setup('public-only')
    const res = await request(app)
      .post(`/api/workspaces/${workspaceId}/custom-llm-endpoints`)
      .send({
        name: 'Hosted gateway', baseUrl: 'http://models.example.com/v1',
        modelId: 'terra-high', contextWindow: 32768, maxOutputTokens: 4096,
      })
      .expect(400)
    expect(res.body.code).toBe('endpoint_public_https_required')
    expect(probe).not.toHaveBeenCalled()
  })

  it('lists masked connections, child profiles, stable selectors, and tier assignments', async () => {
    const { app, endpointStore } = setup()
    vi.mocked(endpointStore.listTierDefaults).mockResolvedValueOnce([
      { workspaceId, tier: 'max', profileId: profile.id, updatedAt: new Date() },
    ])
    const res = await request(app).get(`/api/workspaces/${workspaceId}/custom-llm-endpoints`).expect(200)
    expect(res.body.endpoints[0]).toMatchObject({ id: endpointId, hasApiKey: false })
    expect(res.body.endpoints[0].profiles[0]).toMatchObject({
      id: endpointId,
      selector: `custom:${endpointId}`,
      modelId: 'terra-high',
    })
    expect(res.body.endpoints[0]).not.toHaveProperty('apiKey')
    expect(res.body.tierDefaults[0]).toMatchObject({ tier: 'max', profileId: endpointId })
  })

  it.each([
    'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    'https://gateway.example/v1',
    'https://coding-intl.dashscope.aliyuncs.com/v1',
    'https://coding.dashscope.aliyuncs.com/v1',
  ])('accepts a subscription-prefixed key after successful verification at %s', async baseUrl => {
    const { app, probe, endpointStore } = setup()
    const apiKey = 'sk-sp-fictional'
    const response = await request(app).post(`/api/workspaces/${workspaceId}/custom-llm-endpoints`)
      .send({ name: 'Gateway', baseUrl, apiKey, modelId: 'example', contextWindow: 32768, maxOutputTokens: 4096 })
      .expect(201)
    expect(probe).toHaveBeenCalledWith({ baseUrl, apiKey, modelId: 'example' })
    expect(endpointStore.create).toHaveBeenCalledWith(expect.objectContaining({
      input: expect.objectContaining({ baseUrl, apiKey }),
    }))
    expect(response.text).not.toContain(apiKey)
  })

  it('probes before saving a normalized connection and its first profile', async () => {
    const { app, endpointStore, probe } = setup()
    const res = await request(app)
      .post(`/api/workspaces/${workspaceId}/custom-llm-endpoints`)
      .send({
        name: 'Local gateway', baseUrl: 'http://model.example/v1/', apiKey: null,
        modelId: 'terra-high', contextWindow: 32768, maxOutputTokens: 4096,
      })
      .expect(201)
    expect(probe).toHaveBeenCalledWith({
      baseUrl: 'http://model.example/v1', apiKey: null, modelId: 'terra-high',
    })
    expect(endpointStore.create).toHaveBeenCalledWith(expect.objectContaining({
      workspaceId,
      input: expect.objectContaining({ supportsTools: true, baseUrl: 'http://model.example/v1' }),
    }))
    expect(res.body.endpoint.profiles[0].selector).toBe(`custom:${endpointId}`)
  })

  it('uses the stored subscription-prefixed key to add and reverify profiles', async () => {
    const { app, endpointStore, probe } = setup()
    const apiKey = 'sk-sp-fictional'
    const path = `/api/workspaces/${workspaceId}/custom-llm-endpoints/${endpointId}/profiles`
    const body = { name: 'Max', modelId: 'sol-max', contextWindow: 200000, maxOutputTokens: 32768 }
    vi.mocked(endpointStore.getEndpointRuntimeSystem).mockResolvedValueOnce({ ...endpoint, apiKey })
    vi.mocked(endpointStore.getRuntimeSystem).mockResolvedValueOnce({ ...profile, endpointId, baseUrl: endpoint.baseUrl,
      apiKey })
    const created = await request(app).post(path).send(body).expect(201)
    const updated = await request(app).patch(`${path}/${profileId}`).send(body).expect(200)
    expect(created.text).not.toContain(apiKey)
    expect(updated.text).not.toContain(apiKey)
    expect(probe).toHaveBeenCalledTimes(2)
    expect(probe).toHaveBeenCalledWith({ apiKey, baseUrl: endpoint.baseUrl, modelId: body.modelId })
  })

  it('creates another verified model profile without resending connection auth', async () => {
    const { app, endpointStore, probe } = setup()
    const res = await request(app)
      .post(`/api/workspaces/${workspaceId}/custom-llm-endpoints/${endpointId}/profiles`)
      .send({ name: 'Max', modelId: 'sol-max', contextWindow: 200000, maxOutputTokens: 32768 })
      .expect(201)
    expect(endpointStore.getEndpointRuntimeSystem).toHaveBeenCalledWith({ workspaceId, endpointId })
    expect(probe).toHaveBeenCalledWith({
      baseUrl: endpoint.baseUrl, apiKey: null, modelId: 'sol-max',
    })
    expect(res.body.profile.selector).toBe(`custom:${profileId}`)
  })

  it('reverifies and updates a profile without changing its selector or tier identity', async () => {
    const { app, endpointStore, probe } = setup()
    const res = await request(app)
      .patch(`/api/workspaces/${workspaceId}/custom-llm-endpoints/${endpointId}/profiles/${profileId}`)
      .send({ name: 'High context', modelId: 'terra-high', contextWindow: 1048576, maxOutputTokens: 65536 })
      .expect(200)

    expect(endpointStore.getRuntimeSystem).toHaveBeenCalledWith({ workspaceId, profileId })
    expect(probe).toHaveBeenCalledWith({
      baseUrl: endpoint.baseUrl,
      apiKey: null,
      modelId: 'terra-high',
    })
    expect(endpointStore.updateProfile).toHaveBeenCalledWith({
      actingUserId: 'user-1',
      workspaceId,
      endpointId,
      profileId,
      input: expect.objectContaining({
        name: 'High context',
        contextWindow: 1048576,
        maxOutputTokens: 65536,
        supportsTools: true,
      }),
    })
    expect(res.body.profile.selector).toBe(`custom:${profileId}`)
  })

  it('keeps the stored profile unchanged when edit verification fails', async () => {
    const { app, endpointStore, probe } = setup()
    vi.mocked(probe).mockRejectedValueOnce(
      new CustomLlmProbeError('endpoint_tools_unsupported', 'The endpoint did not return the required streamed tool call'),
    )

    await request(app)
      .patch(`/api/workspaces/${workspaceId}/custom-llm-endpoints/${endpointId}/profiles/${profileId}`)
      .send({ name: 'Broken', modelId: 'chat-only', contextWindow: 32768, maxOutputTokens: 4096 })
      .expect(422)

    expect(endpointStore.updateProfile).not.toHaveBeenCalled()
  })

  it('assigns and clears a custom profile independently for one Brian tier', async () => {
    const { app, endpointStore } = setup()
    await request(app)
      .put(`/api/workspaces/${workspaceId}/custom-llm-endpoints/tiers/max`)
      .send({ profileId })
      .expect(200)
    expect(endpointStore.setTierDefault).toHaveBeenCalledWith({
      actingUserId: 'user-1', workspaceId, tier: 'max', profileId,
    })
    await request(app)
      .delete(`/api/workspaces/${workspaceId}/custom-llm-endpoints/tiers/max`)
      .expect(204)
    expect(endpointStore.clearTierDefault).toHaveBeenCalledWith({
      actingUserId: 'user-1', workspaceId, tier: 'max',
    })
  })

  it('gates writes to workspace admins', async () => {
    const { app, workspaceStore, probe } = setup()
    vi.mocked(workspaceStore.getRole).mockResolvedValueOnce('member')
    await request(app)
      .post(`/api/workspaces/${workspaceId}/custom-llm-endpoints`)
      .send({ name: 'x', baseUrl: 'http://model.example/v1', modelId: 'm', contextWindow: 4096, maxOutputTokens: 512 })
      .expect(403)
    expect(probe).not.toHaveBeenCalled()
  })
})

it('[COMP:api/custom-llm-endpoints] checks source, destination capability and deployment consent separately', async () => {
  const { app, endpointStore, fallbackStore } = setup('private-network', true)
  const url = `/api/workspaces/${workspaceId}/custom-llm-endpoints`
  expect((await request(app).get(url)).body.hasDeploymentProvider).toBe(true)
  const body = { selector: `custom:${profile.id}`, fallbackProfileId: null, useDeployment: true }
  await request(app).put(`${url}/profile-fallback`).send({ ...body, useDeployment: 'yes' }).expect(400)
  await request(app).put(`${url}/profile-fallback`).send({ ...body, selector: `custom:${profileId}` }).expect(404)
  vi.mocked(endpointStore.listProfiles).mockResolvedValueOnce([{ ...profile, supportsVision: true }])
  await request(app).put(`${url}/profile-fallback`).send({ ...body, fallbackProfileId: profileId }).expect(400)
  expect(fallbackStore.save).not.toHaveBeenCalled()
  await request(app).put(`${url}/profile-fallback`).send(body).expect(200, { fallbackProfileId: null, useDeployment: true })
})

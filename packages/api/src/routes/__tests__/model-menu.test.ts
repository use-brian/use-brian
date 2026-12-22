/**
 * [COMP:api/model-menu] Model selection routes — menus derive from the
 * registry gated by configured providers (L12), profiles CRUD is
 * membership-gated, estimates ride the injected closed seam.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import express from 'express'
import request from 'supertest'
import { MutableProviderAvailability } from '@use-brian/shared/model-registry'
import { modelMenuRoutes, type ModelMenuRouteOptions } from '../model-menu.js'

const getRole = vi.fn()
const profiles = {
  list: vi.fn(),
  get: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
}
const modelDefaults = {
  list: vi.fn(),
  setCurated: vi.fn(),
  setProfile: vi.fn(),
  clear: vi.fn(),
}
const endpointStore = {
  list: vi.fn(),
  listTierDefaults: vi.fn(),
  listModelRoutes: vi.fn(),
  setManagedTierRoute: vi.fn(),
  setTierDefault: vi.fn(),
  clearTierDefault: vi.fn(),
}
const decisionRoutingStore = {
  get: vi.fn(),
  getSystem: vi.fn(),
  set: vi.fn(),
}
const decisionEvaluationProfileStore = {
  listApproved: vi.fn(),
}

function makeApp(overrides?: Partial<ModelMenuRouteOptions>, native = false) {
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    req.userId = 'u1'
    if (native) { req.authSessionId = 'browser'; req.authVersion = 1 }
    next()
  })
  app.use('/api', modelMenuRoutes({
    workspaceStore: { getRole } as never,
    meteredProfileStore: profiles as never,
    modelDefaultsStore: modelDefaults as never,
    configuredProviders: new Set(['gemini', 'openai-compat:dashscope-intl']),
    estimateMeteredTurn: (alias, rounds) => ({ modelAlias: alias, toolRounds: rounds, minCredits: 9, maxCredits: 12 * rounds }),
    ...overrides,
  }))
  return app
}

beforeEach(() => {
  vi.clearAllMocks()
  getRole.mockResolvedValue('member')
  profiles.list.mockResolvedValue([])
  modelDefaults.list.mockResolvedValue([])
  endpointStore.list.mockResolvedValue([])
  endpointStore.listTierDefaults.mockResolvedValue([])
  endpointStore.listModelRoutes.mockResolvedValue([])
  decisionRoutingStore.get.mockResolvedValue(null)
  decisionEvaluationProfileStore.listApproved.mockResolvedValue([])
})

describe('[COMP:api/model-menu] personal Coding Plan', () => {
  const workspaceId = '00000000-0000-4000-8000-000000000001'
  const path = `/api/workspaces/${workspaceId}/me/qwen-coding-plan?viewerId=u1`
  const codingPlan = { connect: vi.fn(), remove: vi.fn(), connected: vi.fn().mockResolvedValue(true) }
  const apiKey = 'sk-sp-fictional'

  it('keeps fallback consent private to the signed-in subscriber', async () => {
    const policy = { useDeployment: true, fallbackProfileId: null }
    const fallbackStore = { save: vi.fn(), read: vi.fn().mockResolvedValue(policy), list: vi.fn() }
    const opts = { codingPlan, fallbackStore, customLlmEndpointStore: endpointStore as never }
    await request(makeApp(opts, true)).patch(path).send(policy).expect(400)
    const app = makeApp({ ...opts, hasDeploymentProvider: true }, true)
    await request(app).patch(path.replace('u1','u2')).send(policy).expect(403)
    await request(app).patch(path).send({ ...policy, subscriberId: 'u2' }).expect(400)
    const response = await request(app).patch(path).send(policy).expect(200)
    expect(fallbackStore.save).toHaveBeenCalledExactlyOnceWith({ workspaceId, selector: 'qwen-coding-plan', subscriberId: 'u1' }, 'u1', policy)
    expect(response.body).toEqual({ enabled: true, connected: true, fallback: policy, hasDeploymentProvider: true, candidates: [] })
  })

  it('keeps Beijing opt-in and subscription mutations independent', async () => {
    const tokenPlan = { ...codingPlan, connect: vi.fn() }
    const beijing = path.replace('me/qwen-coding-plan', 'aliyun-token-plan')
    await request(makeApp({ codingPlan }, true)).put(beijing).send({ apiKey }).expect(404)
    const app = makeApp({ tokenPlan }, true)
    await request(app).put(path).send({ apiKey }).expect(404)
    await request(app).put(beijing).send({ apiKey }).expect(403)
    await request(app).delete(beijing).expect(403)
    expect(tokenPlan.connect).not.toHaveBeenCalled()
    getRole.mockResolvedValue('admin')
    await request(app).put(beijing).send({ apiKey }).expect(200, { enabled: true, connected: true })
    expect(tokenPlan.connect).toHaveBeenCalledExactlyOnceWith({ userId: 'u1', workspaceId }, apiKey)
    const opaqueKey = 'sk-sp-fictional.a~b+c/d=='
    await request(app).put(beijing).send({ apiKey: ` ${opaqueKey} ` }).expect(200)
    expect(tokenPlan.connect).toHaveBeenLastCalledWith({ userId: 'u1', workspaceId }, opaqueKey)
    expect(codingPlan.connect).not.toHaveBeenCalled()
  })

  it('offers exact Aliyun routes only to connected workspaces, never to the metered picker', async () => {
    const tokenPlan = { ...codingPlan, connected: vi.fn().mockResolvedValue(false) }
    const app = makeApp({ tokenPlan, customLlmEndpointStore: endpointStore as never }, true)
    const menu = `/api/models/menu?workspaceId=${workspaceId}`
    const route = `/api/workspaces/${workspaceId}/model-routes/pro`
    const modelAlias = 'aliyun-token-plan:qwen3.7-max'
    getRole.mockResolvedValue('admin')
    expect((await request(app).get(menu)).body.managedRouteModels.pro).not.toContainEqual(expect.objectContaining({ alias: modelAlias }))
    await request(app).put(route).send({ modelAlias }).expect(400)
    tokenPlan.connected.mockResolvedValue(true)
    const { body } = await request(app).get(menu).expect(200)
    expect(JSON.stringify(body.classes)).not.toContain('aliyun-token-plan:')
    for (const tier of ['standard','pro','max','research']) {
      expect(body.managedRouteModels[tier]).toContainEqual(expect.objectContaining({ alias: modelAlias, apiModelId: 'qwen3.7-max', tier, metered: false }))
    }
    await request(app).put(route).send({ modelAlias: 'aliyun-token-plan:unknown' }).expect(400)
    await request(app).put(route).send({ modelAlias: 'qwen3.7-max' }).expect(400)
    expect(endpointStore.setManagedTierRoute).not.toHaveBeenCalled()
    await request(app).put(route).send({ modelAlias }).expect(200)
    expect(endpointStore.setManagedTierRoute).toHaveBeenCalledExactlyOnceWith({ actingUserId: 'u1', workspaceId, tier: 'pro', modelAlias })
  })

  it('requires opt-in, membership and the same native viewer after token refresh', async () => {
    await request(makeApp({}, true)).get(path).expect(200, { enabled: false, connected: false })
    await request(makeApp({}, true)).put(path).send({ apiKey }).expect(404)
    await request(makeApp({ codingPlan })).get(path).expect(401)
    const app = makeApp({ codingPlan }, true)
    await request(app).put(path.replace('u1', 'u2')).send({ apiKey }).expect(403)
    getRole.mockResolvedValue(null)
    await request(app).delete(path).expect(403)
    expect(codingPlan.connected).not.toHaveBeenCalled()
    expect(codingPlan.connect).not.toHaveBeenCalled()
    expect(codingPlan.remove).not.toHaveBeenCalled()
  })

  it('rejects ordinary keys and extra fields, and returns only status or safe errors', async () => {
    const app = makeApp({ codingPlan }, true)
    const subscriber = { userId: 'u1', workspaceId }
    for (const body of [{ apiKey: 'sk-ordinary' }, { apiKey: 'sk-sp-' }, { apiKey: 'sk-sp-a b' }, { apiKey: 'sk-sp-a\r\nb' },
      { apiKey: 'sk-sp-****' }, { apiKey, userId: 'u2' }, { apiKey, baseUrl: 'https://example.org' }]) {
      await request(app).put(path).send(body).expect(400, { code: 'invalid_coding_plan_key' })
    }
    expect(codingPlan.connect).not.toHaveBeenCalled()
    codingPlan.connect.mockRejectedValueOnce(new Error(apiKey))
    await request(app).put(path).send({ apiKey }).expect(500, { code: 'coding_plan_unavailable' })
    await request(app).put(path).send({ apiKey }).expect(200, { enabled: true, connected: true })
    expect(codingPlan.connect).toHaveBeenCalledWith(subscriber, apiKey)
    await request(app).get(path).expect('cache-control', /no-store/).expect(200, { enabled: true, connected: true })
    await request(app).delete(path).expect(200, { enabled: true, connected: false })
    expect(codingPlan.remove).toHaveBeenCalledExactlyOnceWith(subscriber)
  })
})

describe('[COMP:api/model-menu] GET /models/menu', () => {
  it('lists per-class menus with the wave-1 metered ports when the key is configured', async () => {
    const res = await request(makeApp()).get('/api/models/menu?workspaceId=00000000-0000-0000-0000-000000000001').expect(200)
    expect(res.body.classes['standard-pro'].map((m: { alias: string }) => m.alias))
      .toEqual(['gemini-3.8-flash-standard', 'gemini-4-hydrogen-pro'])
    expect(res.body.classes['standard-pro'].map((m: { apiModelId: string }) => m.apiModelId))
      .toEqual(['gemini-3.8-flash', 'gemini-4-hydrogen'])
    expect(res.body.classes['standard-pro'].map((m: { displayName: string }) => m.displayName))
      .toEqual(['Gemini 3.8 Flash', 'Gemini 4 Hydrogen'])
    expect(res.body.classes['metered'].map((m: { alias: string }) => m.alias).sort())
      .toEqual(['deepseek-v4-flash', 'deepseek-v4-pro', 'qwen3.7-max', 'qwen3.7-plus'])
    expect(res.body.meteredBillingAvailable).toBe(true)
  })

  it('drops keyless-provider models from every menu without error (L12)', async () => {
    const res = await request(makeApp({ configuredProviders: new Set(['gemini']) }))
      .get('/api/models/menu?workspaceId=00000000-0000-0000-0000-000000000001').expect(200)
    expect(res.body.classes['metered']).toEqual([])
    expect(res.body.classes['standard-pro'].length).toBeGreaterThan(0)
  })

  it('offers entitled Sol selectors and Astra, and removes them when entitlement changes', async () => {
    const availability = new MutableProviderAvailability()
    availability.setModelCatalog('openai-codex', new Set(['gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6.2-sol', 'gpt-6.2-astra']))
    const app = makeApp({ configuredProviders: availability })
    const menu = await request(app)
      .get('/api/models/menu?workspaceId=00000000-0000-0000-0000-000000000001').expect(200)
    expect(menu.body.classes['standard-pro']).toEqual([
      expect.objectContaining({ alias: 'gpt-6.2-sol-pro', apiModelId: 'gpt-6.2-sol', displayName: 'GPT-6.2 Sol', tier: 'pro' }),
      expect.objectContaining({ alias: 'gpt-6.1-terra', displayName: 'GPT-6.1 Terra', tier: 'pro' }),
      expect.objectContaining({ alias: 'gpt-6.1-sol-pro', apiModelId: 'gpt-6.1-sol', displayName: 'GPT-6.1 Sol', tier: 'pro' }),
    ])
    expect(menu.body.classes.max).toEqual([
      expect.objectContaining({ alias: 'gpt-6.2-sol', tier: 'max' }),
      expect.objectContaining({ alias: 'gpt-6.1-sol', tier: 'max' }),
    ])
    expect(menu.body.classes.research).toEqual([
      expect.objectContaining({ alias: 'gpt-6.2-astra', displayName: 'GPT-6.2 Astra', tier: 'research' }),
    ])

    availability.setModelCatalog('openai-codex', new Set(['gpt-6.1-sol']))
    const refreshed = await request(app)
      .get('/api/models/menu?workspaceId=00000000-0000-0000-0000-000000000001').expect(200)
    expect(refreshed.body.classes['standard-pro']).toEqual([
      expect.objectContaining({ alias: 'gpt-6.1-sol-pro', tier: 'pro' }),
    ])
    expect(refreshed.body.classes.max).toEqual([expect.objectContaining({ alias: 'gpt-6.1-sol' })])
    expect(refreshed.body.classes.research).toEqual([])
    availability.setModelCatalog('openai-codex', new Set([]))
    const disconnected = await request(app)
      .get('/api/models/menu?workspaceId=00000000-0000-0000-0000-000000000001').expect(200)
    expect(disconnected.body.classes['standard-pro']).toEqual([])
    expect(disconnected.body.classes.max).toEqual([])
  })

  it('shows only the account-scoped Codex catalog intersection', async () => {
    const availability = new MutableProviderAvailability()
    availability.setModelCatalog(
      'openai-codex',
      new Set(['gpt-5.6-terra', 'gpt-5.6-sol']),
    )
    const res = await request(makeApp({ configuredProviders: availability }))
      .get('/api/models/menu?workspaceId=00000000-0000-0000-0000-000000000001')
      .expect(200)
    expect(res.body.classes['standard-pro'].map((m: { alias: string }) => m.alias))
      .toEqual(['gpt-5.6-terra'])
    expect(res.body.classes['max'].map((m: { alias: string }) => m.alias))
      .toEqual(['gpt-5.6-sol'])
    expect(res.body.classes['research']).toEqual([])
  })

  it('hides profiles whose model lost its key, keeps them in the store', async () => {
    profiles.list.mockResolvedValue([
      { id: 'p1', workspaceId: 'w', name: 'deep', modelAlias: 'deepseek-v4-pro', toolRounds: 100, thinking: null },
    ])
    const res = await request(makeApp({ configuredProviders: new Set(['gemini']) }))
      .get('/api/models/menu?workspaceId=00000000-0000-0000-0000-000000000001').expect(200)
    expect(res.body.profiles).toEqual([])
  })

  it('403s non-members', async () => {
    getRole.mockResolvedValue(null)
    await request(makeApp()).get('/api/models/menu?workspaceId=00000000-0000-0000-0000-000000000001').expect(403)
  })
})

describe('[COMP:api/model-menu] metered estimate + profiles CRUD', () => {
  it('estimates at the requested budget through the injected seam', async () => {
    const res = await request(makeApp())
      .post('/api/models/metered-estimate')
      .send({ workspaceId: '00000000-0000-0000-0000-000000000001', modelAlias: 'qwen3.7-max', toolRounds: 100 })
      .expect(200)
    expect(res.body.estimate).toMatchObject({ modelAlias: 'qwen3.7-max', toolRounds: 100, maxCredits: 1200 })
  })

  it('creates a profile with clamped fields and returns it', async () => {
    profiles.create.mockResolvedValue({ id: 'p1', name: 'deep' })
    await request(makeApp())
      .post('/api/workspaces/00000000-0000-0000-0000-000000000001/metered-profiles')
      .send({ name: 'deep', modelAlias: 'deepseek-v4-pro', toolRounds: 100 })
      .expect(200)
    expect(profiles.create).toHaveBeenCalledWith(expect.objectContaining({ modelAlias: 'deepseek-v4-pro', toolRounds: 100 }))
  })

  it('maps a non-metered model to a 400', async () => {
    profiles.create.mockRejectedValue(new Error("metered-profile: 'gemini-4-hydrogen' is not an active metered registry model"))
    const res = await request(makeApp())
      .post('/api/workspaces/00000000-0000-0000-0000-000000000001/metered-profiles')
      .send({ name: 'x', modelAlias: 'gemini-4-hydrogen', toolRounds: 10 })
      .expect(400)
    expect(res.body.error).toBe('Not a metered model')
  })
})

describe('[COMP:api/model-menu] workspace model defaults', () => {
  const WID = '00000000-0000-0000-0000-000000000001'

  it('returns defaults in the menu, hiding keyless-profile and legacy curated pins', async () => {
    // 'not-a-model' stands in for an alias whose provider key is gone: it is
    // absent from the metered menu, so its profile — and any default pointing
    // at that profile — hides with it (L12). Flash 3.7 is a legacy Max row
    // after the 3.8 cutover and must also fall through to the registry default.
    profiles.list.mockResolvedValue([
      { id: 'p-visible', workspaceId: WID, name: 'deep', modelAlias: 'deepseek-v4-pro', toolRounds: 100, thinking: null },
      { id: 'p-hidden', workspaceId: WID, name: 'gone', modelAlias: 'not-a-model', toolRounds: 50, thinking: null },
    ])
    modelDefaults.list.mockResolvedValue([
      { workspaceId: WID, modelClass: 'max', modelAlias: null, meteredProfileId: 'p-visible', updatedAt: 'now' },
      { workspaceId: WID, modelClass: 'research', modelAlias: null, meteredProfileId: 'p-hidden', updatedAt: 'now' },
      { workspaceId: WID, modelClass: 'max', modelAlias: 'gemini-3.7-flash', meteredProfileId: null, updatedAt: 'now' },
    ])
    const res = await request(makeApp()).get(`/api/models/menu?workspaceId=${WID}`).expect(200)
    expect(res.body.defaults).toEqual([
      expect.objectContaining({ modelClass: 'max', meteredProfileId: 'p-visible' }),
    ])
  })

  it('403s a plain member on writes (owner/admin only)', async () => {
    getRole.mockResolvedValue('member')
    await request(makeApp())
      .put(`/api/workspaces/${WID}/model-defaults/max`)
      .send({ modelAlias: 'gemini-4-hydrogen' })
      .expect(403)
    await request(makeApp()).delete(`/api/workspaces/${WID}/model-defaults/max`).expect(403)
    expect(modelDefaults.setCurated).not.toHaveBeenCalled()
  })

  it('sets a curated pin for an admin and maps cross-class rejection to 400', async () => {
    getRole.mockResolvedValue('admin')
    modelDefaults.setCurated.mockResolvedValue({ workspaceId: WID, modelClass: 'max', modelAlias: 'gemini-4-hydrogen', meteredProfileId: null, updatedAt: 'now' })
    const ok = await request(makeApp())
      .put(`/api/workspaces/${WID}/model-defaults/max`)
      .send({ modelAlias: 'gemini-4-hydrogen' })
      .expect(200)
    expect(ok.body.default.modelAlias).toBe('gemini-4-hydrogen')

    modelDefaults.setCurated.mockRejectedValue(new Error("model-default: 'qwen3.7-max' is not an active curated menu model of class 'max'"))
    const bad = await request(makeApp())
      .put(`/api/workspaces/${WID}/model-defaults/max`)
      .send({ modelAlias: 'qwen3.7-max' })
      .expect(400)
    expect(bad.body.error).toBe('Not a curated model of this class')
  })

  it('rejects an unknown class before touching auth or the store', async () => {
    await request(makeApp()).put(`/api/workspaces/${WID}/model-defaults/metered`).send({ modelAlias: 'x' }).expect(400)
    expect(getRole).not.toHaveBeenCalled()
  })

  it('clears a default for an owner', async () => {
    getRole.mockResolvedValue('owner')
    modelDefaults.clear.mockResolvedValue(true)
    await request(makeApp()).delete(`/api/workspaces/${WID}/model-defaults/research`).expect(200)
    expect(modelDefaults.clear).toHaveBeenCalledWith(WID, 'research')
  })
})

describe('[COMP:api/model-menu] workspace tier routes', () => {
  const WID = '00000000-0000-0000-0000-000000000001'
  afterEach(() => vi.unstubAllEnvs())

  it.each(['oss', 'outpost'])('lists and saves an entitled model once in every %s tier', async profile => {
    vi.stubEnv('USEBRIAN_EDITION', profile)
    getRole.mockResolvedValue('owner')
    const availability = new MutableProviderAvailability()
    availability.setModelCatalog('openai-codex', new Set(['gpt-6.2-sol', 'gpt-6.2-astra']))
    availability.setStaticProvider('openai-compat:dashscope-intl', true)
    const routes = new Map<string, { tier: string; modelAlias: string }>()
    endpointStore.setManagedTierRoute.mockImplementation(async ({ tier, modelAlias }) => {
      const route = { tier, modelAlias }
      routes.set(tier, route)
      return route
    })
    endpointStore.listModelRoutes.mockImplementation(async () => [...routes.values()])
    const app = makeApp({ configuredProviders: availability, customLlmEndpointStore: endpointStore as never })
    const menu = () => request(app).get(`/api/models/menu?workspaceId=${WID}`).expect(200)
    const first = await menu()
    for (const tier of ['standard', 'pro', 'max', 'research']) {
      const choices = first.body.managedRouteModels[tier] as { alias: string; apiModelId: string; class: string }[]
      expect(choices.filter(row => row.apiModelId === 'gpt-6.2-sol').map(row => row.alias))
        .toEqual([tier === 'pro' ? 'gpt-6.2-sol-pro' : 'gpt-6.2-sol'])
      expect(choices.some(row => row.apiModelId === 'gpt-6.2-astra')).toBe(true)
      expect(choices.some(row => row.class === 'metered')).toBe(false)
      const saved = await request(app).put(`/api/workspaces/${WID}/model-routes/${tier}`)
        .send({ modelAlias: 'gpt-6.2-sol' }).expect(200)
      expect(saved.body.route).toMatchObject({ tier, modelAlias: 'gpt-6.2-sol' })
    }
    const persisted = await menu()
    expect(persisted.body.modelRoutes).toHaveLength(4)
    expect(persisted.body.managedRouteModels.pro).toContainEqual(expect.objectContaining({ alias: 'gpt-6.2-sol' }))
    expect(persisted.body.managedRouteModels.pro).not.toContainEqual(expect.objectContaining({ alias: 'gpt-6.2-sol-pro' }))
    availability.setModelCatalog('openai-codex', new Set())
    expect((await menu()).body.managedRouteModels.standard).not.toContainEqual(expect.objectContaining({ apiModelId: 'gpt-6.2-sol' }))
    for (const modelAlias of ['gpt-6.2-sol', 'qwen3.7-plus', 'gemini-3.7-flash', 'typesafe-jev-1.13']) {
      await request(app).put(`/api/workspaces/${WID}/model-routes/standard`).send({ modelAlias }).expect(400)
    }
    expect(endpointStore.setManagedTierRoute).toHaveBeenCalledTimes(4)
  })

  it('stores an exact available managed model for its matching tier', async () => {
    getRole.mockResolvedValue('admin')
    const availability = new MutableProviderAvailability()
    availability.setModelCatalog('openai-codex', new Set(['gpt-5.6-sol']))
    endpointStore.setManagedTierRoute.mockResolvedValue({
      workspaceId: WID,
      tier: 'max',
      profileId: null,
      modelAlias: 'gpt-5.6-sol',
      updatedAt: new Date(),
    })

    const res = await request(makeApp({
      configuredProviders: availability,
      customLlmEndpointStore: endpointStore as never,
    }))
      .put(`/api/workspaces/${WID}/model-routes/max`)
      .send({ modelAlias: 'gpt-5.6-sol' })
      .expect(200)

    expect(res.body.route.modelAlias).toBe('gpt-5.6-sol')
    expect(endpointStore.setManagedTierRoute).toHaveBeenCalledWith({
      actingUserId: 'u1',
      workspaceId: WID,
      tier: 'max',
      modelAlias: 'gpt-5.6-sol',
    })
  })

  it('rejects a cross-tier or unavailable managed alias', async () => {
    vi.stubEnv('USEBRIAN_EDITION', 'hosted')
    getRole.mockResolvedValue('admin')
    const availability = new MutableProviderAvailability()
    availability.setModelCatalog('openai-codex', new Set(['gpt-5.6-sol']))
    const app = makeApp({
      configuredProviders: availability,
      customLlmEndpointStore: endpointStore as never,
    })
    const menu = await request(app).get(`/api/models/menu?workspaceId=${WID}`).expect(200)
    expect(menu.body.managedRouteModels.max).toContainEqual(expect.objectContaining({ alias: 'gpt-5.6-sol' }))
    expect(menu.body.managedRouteModels.pro).toEqual([])
    await request(app)
      .put(`/api/workspaces/${WID}/model-routes/pro`)
      .send({ modelAlias: 'gpt-5.6-sol' })
      .expect(400)
    expect(endpointStore.setManagedTierRoute).not.toHaveBeenCalled()
  })

  it.each([
    {
      scenario: 'disconnected account',
      entitled: [],
      expected: { standard: 'gpt-5.6-luna', pro: 'gpt-6.1-terra', max: 'gpt-5.6-sol', research: 'gpt-5.5' },
    },
    {
      scenario: 'mixed generations',
      entitled: ['gpt-5.6-luna', 'gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-sol', 'gpt-5.5', 'gpt-6-astra'],
      expected: { standard: 'gpt-6-luna', pro: 'gpt-6.2-sol-pro', max: 'gpt-6.2-sol', research: 'gpt-6-astra' },
    },
    {
      scenario: 'partially entitled account',
      entitled: ['gpt-6.1-sol', 'gpt-6.2-sol', 'gpt-6-astra'],
      expected: { standard: 'gpt-5.6-luna', pro: 'gpt-6.2-sol-pro', max: 'gpt-6.2-sol', research: 'gpt-6-astra' },
    },
  ])('promotes the legacy Codex preference for a $scenario when no workspace routes exist', async ({ entitled, expected }) => {
    getRole.mockResolvedValue('owner')
    const availability = new MutableProviderAvailability()
    availability.setPreferredProvider('openai-codex')
    if (entitled.length) availability.setModelCatalog('openai-codex', new Set(entitled))
    endpointStore.listModelRoutes
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { workspaceId: WID, tier: 'max', profileId: null, modelAlias: expected.max, updatedAt: new Date() },
      ])

    const res = await request(makeApp({
      configuredProviders: availability,
      customLlmEndpointStore: endpointStore as never,
    })).get(`/api/models/menu?workspaceId=${WID}`).expect(200)

    expect(endpointStore.setManagedTierRoute).toHaveBeenCalledTimes(4)
    for (const [tier, modelAlias] of Object.entries(expected)) {
      expect(endpointStore.setManagedTierRoute).toHaveBeenCalledWith(expect.objectContaining({ tier, modelAlias }))
    }
    expect(res.body.modelRoutes).toHaveLength(1)
  })
})

describe('[COMP:decisions/workspace-routing] workspace decision classifier', () => {
  const WID = '00000000-0000-0000-0000-000000000001'

  it('lists configured decision adapters separately from chat models', async () => {
    decisionRoutingStore.get.mockResolvedValue({
      workspaceId: WID,
      mode: 'shadow',
      modelAlias: 'typesafe-jev-1.13',
      updatedAt: 'now',
    })
    const res = await request(makeApp({
      decisionRoutingStore: decisionRoutingStore as never,
      configuredDecisionAdapters: new Set(['typesafe']),
    })).get(`/api/models/menu?workspaceId=${WID}`).expect(200)

    expect(res.body.decisionRouting).toMatchObject({
      mode: 'shadow',
      modelAlias: 'typesafe-jev-1.13',
      shadowSampleRate: 0.1,
      models: [{ alias: 'typesafe-jev-1.13', displayName: 'Jev 1.13', adapterId: 'typesafe' }],
    })
    expect(Object.values(res.body.classes).flat()).not.toContainEqual(
      expect.objectContaining({ alias: 'typesafe-jev-1.13' }),
    )
  })

  it('shows the inherited deployment operator default when no workspace row exists', async () => {
    const res = await request(makeApp({
      decisionRoutingStore: decisionRoutingStore as never,
      configuredDecisionAdapters: new Set(['typesafe']),
      operatorDecisionDefault: {
        mode: 'operator_hybrid',
        modelAlias: 'typesafe-jev-1.13',
      },
    })).get(`/api/models/menu?workspaceId=${WID}`).expect(200)

    expect(res.body.decisionRouting).toMatchObject({
      mode: 'hybrid',
      modelAlias: 'typesafe-jev-1.13',
      updatedAt: null,
      operatorOverride: true,
    })
  })

  it('shows an explicit workspace setting instead of the deployment operator default', async () => {
    decisionRoutingStore.get.mockResolvedValue({
      workspaceId: WID,
      mode: 'llm_only',
      modelAlias: null,
      updatedAt: 'now',
    })
    const res = await request(makeApp({
      decisionRoutingStore: decisionRoutingStore as never,
      configuredDecisionAdapters: new Set(['typesafe']),
      operatorDecisionDefault: {
        mode: 'operator_hybrid',
        modelAlias: 'typesafe-jev-1.13',
      },
    })).get(`/api/models/menu?workspaceId=${WID}`).expect(200)

    expect(res.body.decisionRouting).toMatchObject({
      mode: 'llm_only',
      modelAlias: null,
      updatedAt: 'now',
      operatorOverride: false,
    })
  })

  it('lets an admin enable shadow but rejects an unconfigured adapter', async () => {
    getRole.mockResolvedValue('admin')
    decisionRoutingStore.set.mockResolvedValue({
      workspaceId: WID,
      mode: 'shadow',
      modelAlias: 'typesafe-jev-1.13',
      updatedAt: 'now',
    })
    await request(makeApp({
      decisionRoutingStore: decisionRoutingStore as never,
      configuredDecisionAdapters: new Set(['typesafe']),
    }))
      .put(`/api/workspaces/${WID}/decision-routing`)
      .send({ mode: 'shadow', modelAlias: 'typesafe-jev-1.13' })
      .expect(200)
    expect(decisionRoutingStore.set).toHaveBeenCalledWith({
      actingUserId: 'u1',
      workspaceId: WID,
      mode: 'shadow',
      modelAlias: 'typesafe-jev-1.13',
      shadowSampleRate: 0.1,
    })

    await request(makeApp({
      decisionRoutingStore: decisionRoutingStore as never,
      configuredDecisionAdapters: new Set(),
    }))
      .put(`/api/workspaces/${WID}/decision-routing`)
      .send({ mode: 'shadow', modelAlias: 'typesafe-jev-1.13' })
      .expect(400)
  })

  it('exposes exact hybrid capability and lets an admin opt in', async () => {
    getRole.mockResolvedValue('admin')
    decisionEvaluationProfileStore.listApproved.mockResolvedValue([{
      id: 'approved-research-intent',
      version: '1',
      operationId: 'research.intent',
      operationVersion: '1',
      stateVersion: '1',
      questionVersion: '1',
      modelCatalogId: 'typesafe-jev-1.13',
      modelWireId: 'jev-1.13.0',
      evaluationSegment: 'global',
      reportSha256: 'a'.repeat(64),
      approvedAt: '2026-09-29T00:00:00.000Z',
    }])
    decisionRoutingStore.set.mockResolvedValue({
      workspaceId: WID,
      mode: 'hybrid',
      modelAlias: 'typesafe-jev-1.13',
      updatedAt: 'now',
    })
    const options = {
      decisionRoutingStore: decisionRoutingStore as never,
      decisionEvaluationProfileStore: decisionEvaluationProfileStore as never,
      configuredDecisionAdapters: new Set(['typesafe']),
    }
    const menu = await request(makeApp(options))
      .get(`/api/models/menu?workspaceId=${WID}`)
      .expect(200)
    expect(menu.body.decisionRouting.models[0].hybridOperations).toEqual([{
      operationId: 'research.intent',
      operationVersion: '1',
      evaluationSegment: 'global',
      profileId: 'approved-research-intent',
      profileVersion: '1',
    }])

    await request(makeApp(options))
      .put(`/api/workspaces/${WID}/decision-routing`)
      .send({ mode: 'hybrid', modelAlias: 'typesafe-jev-1.13' })
      .expect(200)
    expect(decisionRoutingStore.set).toHaveBeenCalledWith({
      actingUserId: 'u1',
      workspaceId: WID,
      mode: 'hybrid',
      modelAlias: 'typesafe-jev-1.13',
      shadowSampleRate: 0.1,
    })
  })

  it('rejects hybrid without approved authority-bearing evidence', async () => {
    getRole.mockResolvedValue('admin')
    decisionEvaluationProfileStore.listApproved.mockResolvedValue([{
      id: 'observation-only',
      version: '1',
      operationId: 'ingest.sensitivity',
      operationVersion: '1',
      stateVersion: '1',
      questionVersion: '1',
      modelCatalogId: 'typesafe-jev-1.13',
      modelWireId: 'jev-1.13.0',
      evaluationSegment: 'global',
      reportSha256: 'a'.repeat(64),
      approvedAt: '2026-09-29T00:00:00.000Z',
    }])
    const res = await request(makeApp({
      decisionRoutingStore: decisionRoutingStore as never,
      decisionEvaluationProfileStore: decisionEvaluationProfileStore as never,
      configuredDecisionAdapters: new Set(['typesafe']),
    }))
      .put(`/api/workspaces/${WID}/decision-routing`)
      .send({ mode: 'hybrid', modelAlias: 'typesafe-jev-1.13' })
      .expect(400)
    expect(res.body.error).toMatch(/No approved hybrid operation/)
    expect(decisionRoutingStore.set).not.toHaveBeenCalled()
  })

  it('keeps decision-routing writes owner/admin only', async () => {
    getRole.mockResolvedValue('member')
    await request(makeApp({
      decisionRoutingStore: decisionRoutingStore as never,
      configuredDecisionAdapters: new Set(['typesafe']),
    }))
      .put(`/api/workspaces/${WID}/decision-routing`)
      .send({ mode: 'llm_only' })
      .expect(403)
    expect(decisionRoutingStore.set).not.toHaveBeenCalled()
  })
})

describe('[COMP:api/model-menu] explicit classifier-first grant', () => {
  const WID = '00000000-0000-0000-0000-000000000001'
  const modelAlias = 'typesafe-jev-1.13'
  const operatorDecisionDefault = { mode: 'classifier_first' as const, modelAlias }
  const options = {
    decisionRoutingStore: decisionRoutingStore as never,
    configuredDecisionAdapters: new Set(['typesafe']),
    operatorDecisionDefault,
  }
  const saved = (mode: string, alias: string | null = modelAlias) => ({
    workspaceId: WID, mode, modelAlias: alias, updatedAt: 'now',
  })
  const put = (overrides: Partial<ModelMenuRouteOptions> = {}) => request(makeApp({ ...options, ...overrides }))
    .put(`/api/workspaces/${WID}/decision-routing`).send({ mode: 'hybrid', modelAlias })

  it.each([undefined, ['chat.tool-selection']])('advertises the grant separately from approved evidence (scope=%j)', async operationIds => {
    decisionRoutingStore.get.mockResolvedValue(saved('hybrid'))
    const res = await request(makeApp({ ...options,
      operatorDecisionDefault: { ...operatorDecisionDefault, ...(operationIds ? { operationIds } : {}) },
    })).get(`/api/models/menu?workspaceId=${WID}`).expect(200)
    expect(res.body.decisionRouting).toMatchObject({ mode: 'hybrid', modelAlias, updatedAt: 'now', operatorOverride: true })
    expect(res.body.decisionRouting.models).toEqual([expect.objectContaining({
      alias: modelAlias, classifierFirst: { operationIds: operationIds ?? null }, hybridOperations: [],
    })])
    expect(Object.values(res.body.classes).flat()).not.toContainEqual(expect.objectContaining({ alias: modelAlias }))
  })

  it('inherits the classifier-first deployment default without a saved row', async () => {
    const res = await request(makeApp(options)).get(`/api/models/menu?workspaceId=${WID}`).expect(200)
    expect(res.body.decisionRouting).toMatchObject({ mode: 'hybrid', modelAlias, updatedAt: null, operatorOverride: true })
  })

  it.each(['llm_only', 'shadow'])('does not label explicit %s opt-out an override', async mode => {
    decisionRoutingStore.get.mockResolvedValue(saved(mode, mode === 'llm_only' ? null : modelAlias))
    const res = await request(makeApp(options)).get(`/api/models/menu?workspaceId=${WID}`).expect(200)
    expect(res.body.decisionRouting).toMatchObject({ mode, operatorOverride: false, updatedAt: 'now' })
    // Capability remains visible, without changing the selected policy.
    expect(res.body.decisionRouting.models[0].classifierFirst).toEqual({ operationIds: null })
  })

  it.each(['adapter-only', 'legacy', 'other-model', 'empty-scope'] as const)
    ('does not advertise new-mode authority for %s', async variant => {
      decisionRoutingStore.get.mockResolvedValue(saved('hybrid'))
      const defaults = variant === 'adapter-only' ? undefined : variant === 'legacy'
        ? { mode: 'operator_hybrid' as const, modelAlias }
        : variant === 'other-model' ? { ...operatorDecisionDefault, modelAlias: 'not-this-model' }
        : { ...operatorDecisionDefault, operationIds: [] }
      const res = await request(makeApp({ ...options, operatorDecisionDefault: defaults }))
        .get(`/api/models/menu?workspaceId=${WID}`).expect(200)
      expect(res.body.decisionRouting.operatorOverride).toBe(false)
      expect(res.body.decisionRouting.models[0]).toMatchObject({ classifierFirst: null, hybridOperations: [] })
    })

  it('hides an unavailable adapter even with an explicit grant', async () => {
    const res = await request(makeApp({ ...options, configuredDecisionAdapters: new Set() }))
      .get(`/api/models/menu?workspaceId=${WID}`).expect(200)
    expect(res.body.decisionRouting.models).toEqual([])
    getRole.mockResolvedValue('admin')
    await put({ configuredDecisionAdapters: new Set() }).expect(400)
    expect(decisionRoutingStore.set).not.toHaveBeenCalled()
  })

  it.each(['owner', 'admin'])('lets an %s persist exact granted hybrid without any profile registry', async role => {
    getRole.mockResolvedValue(role)
    decisionRoutingStore.set.mockResolvedValue(saved('hybrid'))
    const res = await put().expect(200)
    expect(res.body.decisionRouting).toEqual({ ...saved('hybrid'), shadowSampleRate: 0.1 })
    expect(decisionRoutingStore.set).toHaveBeenCalledWith({ actingUserId: 'u1', workspaceId: WID, mode: 'hybrid', modelAlias, shadowSampleRate: 0.1 })
    expect(decisionEvaluationProfileStore.listApproved).not.toHaveBeenCalled()
  })

  it('does not consult a broken registry on granted writes; menu remains explicit, not approved', async () => {
    getRole.mockResolvedValue('admin')
    decisionRoutingStore.set.mockResolvedValue(saved('hybrid'))
    decisionEvaluationProfileStore.listApproved.mockRejectedValue(new Error('registry unavailable'))
    const overrides = { decisionEvaluationProfileStore: decisionEvaluationProfileStore as never }
    await put(overrides).expect(200)
    expect(decisionEvaluationProfileStore.listApproved).not.toHaveBeenCalled()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const res = await request(makeApp({ ...options, ...overrides }))
        .get(`/api/models/menu?workspaceId=${WID}`).expect(200)
      expect(res.body.decisionRouting.models[0]).toMatchObject({ classifierFirst: { operationIds: null }, hybridOperations: [] })
      expect(warn).toHaveBeenCalledOnce()
    } finally { warn.mockRestore() }
  })

  it('keeps approved hybrid operations separate from a scoped deployment grant', async () => {
    decisionEvaluationProfileStore.listApproved.mockResolvedValue([{
      id: 'approved-research', version: '7', operationId: 'research.intent', operationVersion: '1',
      stateVersion: '1', questionVersion: '1', modelCatalogId: modelAlias, modelWireId: 'jev-1.13.0',
      evaluationSegment: 'global', reportSha256: 'a'.repeat(64), approvedAt: 'now',
    }])
    const res = await request(makeApp({ ...options,
      operatorDecisionDefault: { ...operatorDecisionDefault, operationIds: ['chat.tool-selection'] },
      decisionEvaluationProfileStore: decisionEvaluationProfileStore as never,
    })).get(`/api/models/menu?workspaceId=${WID}`).expect(200)
    expect(res.body.decisionRouting.models[0]).toMatchObject({
      classifierFirst: { operationIds: ['chat.tool-selection'] },
      hybridOperations: [{ operationId: 'research.intent', operationVersion: '1', evaluationSegment: 'global',
        profileId: 'approved-research', profileVersion: '7' }],
    })
  })

  it.each(['adapter-only', 'legacy', 'other-model', 'empty-scope'] as const)
    ('still requires the approval registry for %s writes', async variant => {
      getRole.mockResolvedValue('admin')
      const defaults = variant === 'adapter-only' ? undefined : variant === 'legacy'
        ? { mode: 'operator_hybrid' as const, modelAlias }
        : variant === 'other-model' ? { ...operatorDecisionDefault, modelAlias: 'not-this-model' }
        : { ...operatorDecisionDefault, operationIds: [] }
      await put({ operatorDecisionDefault: defaults }).expect(503)
      decisionEvaluationProfileStore.listApproved.mockResolvedValue([])
      await put({ operatorDecisionDefault: defaults,
        decisionEvaluationProfileStore: decisionEvaluationProfileStore as never }).expect(400)
      decisionEvaluationProfileStore.listApproved.mockRejectedValue(new Error('registry unavailable'))
      await put({ operatorDecisionDefault: defaults,
        decisionEvaluationProfileStore: decisionEvaluationProfileStore as never }).expect(503)
      expect(decisionRoutingStore.set).not.toHaveBeenCalled()
    })

  it.each([
    { operatorOverride: true },
    { classifierFirst: { operationIds: null } },
    { profile: { authority: 'workspace_admin_override' } },
  ])('rejects client-supplied deployment authority %j', async authority => {
    getRole.mockResolvedValue('admin')
    await request(makeApp({ ...options, operatorDecisionDefault: undefined }))
      .put(`/api/workspaces/${WID}/decision-routing`)
      .send({ mode: 'hybrid', modelAlias, ...authority }).expect(400)
    expect(decisionRoutingStore.set).not.toHaveBeenCalled()
    expect(decisionEvaluationProfileStore.listApproved).not.toHaveBeenCalled()
  })

  it('allows scoped grants without claiming all operations are approved', async () => {
    getRole.mockResolvedValue('admin')
    decisionRoutingStore.set.mockResolvedValue(saved('hybrid'))
    await put({ operatorDecisionDefault: { ...operatorDecisionDefault, operationIds: ['chat.tool-selection'] } }).expect(200)
    expect(decisionEvaluationProfileStore.listApproved).not.toHaveBeenCalled()
  })

  it.each(['member', null])('does not bypass membership/admin checks for %s', async role => {
    getRole.mockResolvedValue(role)
    await put().expect(403)
    expect(decisionRoutingStore.set).not.toHaveBeenCalled()
    expect(decisionEvaluationProfileStore.listApproved).not.toHaveBeenCalled()
  })

  it('does not bypass routing store availability or model validation', async () => {
    getRole.mockResolvedValue('admin')
    await put({ decisionRoutingStore: undefined }).expect(503)
    for (const alias of ['not-a-model', 'gemini-3.8-flash-standard', 'typesafe-jev-1.13 ']) {
      await request(makeApp(options)).put(`/api/workspaces/${WID}/decision-routing`)
        .send({ mode: 'hybrid', modelAlias: alias }).expect(400)
    }
    expect(decisionRoutingStore.set).not.toHaveBeenCalled()
  })
})

describe('selectable workspace shadow sampling', () => {
  const WID = '00000000-0000-0000-0000-000000000001'
  it.each(['typesafe-jev-1.13', 'openai-decisions-gpt-6-luna'])('round trips both rates for %s without authority', async modelAlias => {
    getRole.mockResolvedValue('admin')
    const options = {
      decisionRoutingStore: decisionRoutingStore as never,
      configuredDecisionAdapters: new Set(['typesafe', 'openai-decisions']),
      operatorDecisionDefault: { mode: 'classifier_first' as const, modelAlias },
    }
    for (const rate of [undefined, 0.1, 1]) {
      const saved = { workspaceId: WID, mode: 'shadow', modelAlias, shadowSampleRate: rate ?? 0.1, updatedAt: 'now' }
      decisionRoutingStore.set.mockResolvedValue(saved)
      decisionRoutingStore.get.mockResolvedValue(saved)
      const response = await request(makeApp(options)).put(`/api/workspaces/${WID}/decision-routing`)
        .send({ mode: 'shadow', modelAlias, ...(rate === undefined ? {} : { shadowSampleRate: rate }) }).expect(200)
      expect(response.body.decisionRouting).toEqual(saved)
      expect(decisionRoutingStore.set).toHaveBeenLastCalledWith({
        actingUserId: 'u1', workspaceId: WID, mode: 'shadow', modelAlias, shadowSampleRate: rate ?? 0.1,
      })
      const menu = await request(makeApp(options)).get(`/api/models/menu?workspaceId=${WID}`).expect(200)
      expect(menu.body.decisionRouting).toMatchObject({ mode: 'shadow', modelAlias, shadowSampleRate: rate ?? 0.1, operatorOverride: false })
    }
  })

  it.each([0, 0.2, 10, 100, -1, null, '1', true])('rejects invalid shadow rate %j', async shadowSampleRate => {
    getRole.mockResolvedValue('admin')
    await request(makeApp({ decisionRoutingStore: decisionRoutingStore as never }))
      .put(`/api/workspaces/${WID}/decision-routing`)
      .send({ mode: 'shadow', modelAlias: 'typesafe-jev-1.13', shadowSampleRate }).expect(400)
    expect(decisionRoutingStore.set).not.toHaveBeenCalled()
  })

  it.each(['llm_only', 'hybrid'])('rejects a rate on %s', async mode => {
    getRole.mockResolvedValue('admin')
    await request(makeApp({ decisionRoutingStore: decisionRoutingStore as never }))
      .put(`/api/workspaces/${WID}/decision-routing`)
      .send({ mode, ...(mode === 'hybrid' ? { modelAlias: 'typesafe-jev-1.13' } : {}), shadowSampleRate: 1 }).expect(400)
    expect(decisionRoutingStore.set).not.toHaveBeenCalled()
  })

  it.each(['member', null])('forbids full shadow writes by %s', async role => {
    getRole.mockResolvedValue(role)
    await request(makeApp({ decisionRoutingStore: decisionRoutingStore as never }))
      .put(`/api/workspaces/${WID}/decision-routing`)
      .send({ mode: 'shadow', modelAlias: 'typesafe-jev-1.13', shadowSampleRate: 1 }).expect(403)
    expect(decisionRoutingStore.set).not.toHaveBeenCalled()
  })
})

describe('workspace-admin classifier-first selection', () => {
  const WID = '00000000-0000-0000-0000-000000000001'
  const models = ['typesafe-jev-1.13', 'openai-decisions-gpt-6-luna']
  const options = { decisionRoutingStore: decisionRoutingStore as never, configuredDecisionAdapters: new Set(['typesafe', 'openai-decisions']) }
  it.each(models)('persists %s for owner/admin without a deployment grant or approval registry', async modelAlias => {
    for (const role of ['owner', 'admin']) {
      getRole.mockResolvedValue(role)
      const saved = { workspaceId: WID, mode: 'classifier_first', modelAlias, updatedAt: 'now' }
      decisionRoutingStore.set.mockResolvedValue(saved)
      await request(makeApp(options)).put(`/api/workspaces/${WID}/decision-routing`).send({ mode: 'classifier_first', modelAlias }).expect(200)
      expect(decisionRoutingStore.set).toHaveBeenLastCalledWith({ actingUserId: 'u1', workspaceId: WID, mode: 'classifier_first', modelAlias, shadowSampleRate: 0.1 })
      decisionRoutingStore.get.mockResolvedValue(saved)
      const menu = await request(makeApp(options)).get(`/api/models/menu?workspaceId=${WID}`).expect(200)
      expect(menu.body.decisionRouting).toMatchObject({ mode: 'classifier_first', modelAlias, operatorOverride: true })
      expect(menu.body.decisionRouting.models.every((m: { classifierFirst: unknown }) => m.classifierFirst === null)).toBe(true)
      expect(decisionEvaluationProfileStore.listApproved).not.toHaveBeenCalled()
    }
  })
  it.each(['member', null])('rejects writes by %s', async role => {
    getRole.mockResolvedValue(role)
    await request(makeApp(options)).put(`/api/workspaces/${WID}/decision-routing`).send({ mode: 'classifier_first', modelAlias: models[0] }).expect(403)
    expect(decisionRoutingStore.set).not.toHaveBeenCalled()
  })
  it.each([
    {}, { modelAlias: null }, { modelAlias: 'invalid' }, { modelAlias: 'gemini-3-flash-standard' },
    ...['authority', 'operatorOverride', 'profile', 'profileId', 'classifierFirst', 'shadowSampleRate'].map(key => ({ modelAlias: models[0], [key]: key === 'shadowSampleRate' ? 1 : true })),
  ])('rejects invalid selection or client authority %j', async body => {
    getRole.mockResolvedValue('admin')
    await request(makeApp(options)).put(`/api/workspaces/${WID}/decision-routing`).send({ mode: 'classifier_first', ...body }).expect(400)
    expect(decisionRoutingStore.set).not.toHaveBeenCalled()
  })
  it('rejects an unconfigured adapter', async () => {
    getRole.mockResolvedValue('owner')
    await request(makeApp({ ...options, configuredDecisionAdapters: new Set() })).put(`/api/workspaces/${WID}/decision-routing`).send({ mode: 'classifier_first', modelAlias: models[0] }).expect(400)
    expect(decisionRoutingStore.set).not.toHaveBeenCalled()
  })
})

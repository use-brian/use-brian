/**
 * Model selection surfaces (docs/architecture/platform/model-registry.md →
 * L10): per-class menus derived from the model registry, workspace-saved
 * metered profiles (L15), and the metered pre-flight estimate (L8).
 *
 *   GET    /api/models/menu?workspaceId=            — per-class menus + profiles + defaults
 *   POST   /api/models/metered-estimate             — estimate at a tool-round budget
 *   GET    /api/workspaces/:wid/metered-profiles    — list profiles
 *   POST   /api/workspaces/:wid/metered-profiles    — create
 *   PATCH  /api/workspaces/:wid/metered-profiles/:id — rename / re-budget
 *   DELETE /api/workspaces/:wid/metered-profiles/:id — delete
 *   PUT    /api/workspaces/:wid/model-defaults/:cls — set a class default (owner/admin)
 *   DELETE /api/workspaces/:wid/model-defaults/:cls — back to registry default (owner/admin)
 *   PUT    /api/workspaces/:wid/decision-routing  — LLM-only, shadow, approved hybrid, or admin classifier-first (owner/admin)
 *
 * Menus honor key presence (L12): a model whose provider key is absent at
 * boot is absent from every menu — never listed, never erroring. Metered
 * entries are pickable ONLY through the estimate→confirm flow; the chat
 * route enforces it server-side regardless of the client.
 *
 * All routes require an authenticated user; workspace membership via
 * `WorkspaceStore.getRole`. Mount point: `/api`.
 *
 * [COMP:api/model-menu]
 */
import { Router } from 'express'
import { z } from 'zod'
import {
  MODEL_REGISTRY, QWEN_CODING_PLAN,
  canRouteManagedModel,
  decisionModelRows,
  isRegistryModelAvailable,
  managedRouteModelMenu,
  menuForClass,
  registryRow,
  type ModelClass,
  type ModelRegistryRow,
  type ProviderAvailability,
} from '@use-brian/shared/model-registry'
import type { WorkspaceStore } from '../db/workspace-store.js'
import type { MeteredProfileStore } from '../db/metered-profile-store.js'
import { isDefaultableClass, type WorkspaceModelDefaultsStore } from '../db/workspace-model-defaults-store.js'
import type { WorkspaceCustomLlmEndpointStore } from '../db/workspace-custom-llm-endpoints.js'
import { CUSTOM_LLM_TIERS, isCustomLlmTier } from '../db/workspace-custom-llm-endpoints.js'
import { compatibleBackup, fallbackBody } from '../model-profile-fallback.js'
import type { profileFallbackStore } from '../db/model-profile-fallbacks.js'
import type { CodingPlan } from '../qwen-coding-plan.js'
import { tokenPlanModel, tokenPlanModels } from '../aliyun-token-plan.js'
import { CustomLlmProbeError, customLlmAlias } from '../custom-llm-runtime.js'
import { deploymentCapabilities } from '../edition.js'
import type { WorkspaceDecisionRoutingStore } from '../db/workspace-decision-routing.js'
import type {
  ApprovedDecisionProfileSummary,
  DecisionEvaluationProfileStore,
} from '../db/decision-evaluation-profiles.js'
import { isAuthorityBearingDecisionOperation } from '../decision-promotion.js'
import {
  classifierFirstGrant,
  WORKSPACE_DECISION_SHADOW_SAMPLE_RATE,
  type OperatorDecisionDefault,
} from '../workspace-decision-routing.js'

export type ModelMenuRouteOptions = {
  workspaceStore: WorkspaceStore
  fallbackStore?: typeof profileFallbackStore
  hasDeploymentProvider?: boolean
  codingPlan?: Pick<CodingPlan, 'connected' | 'connect' | 'remove'>
  tokenPlan?: Pick<CodingPlan, 'connected' | 'connect' | 'remove'>
  meteredProfileStore: MeteredProfileStore
  modelDefaultsStore: WorkspaceModelDefaultsStore
  customLlmEndpointStore?: WorkspaceCustomLlmEndpointStore
  decisionRoutingStore?: WorkspaceDecisionRoutingStore
  decisionEvaluationProfileStore?: Pick<DecisionEvaluationProfileStore, 'listApproved'>
  configuredDecisionAdapters?: ReadonlySet<string>
  /** Explicit deployment policy; classifier_first also permits matching hybrid selections. */
  operatorDecisionDefault?: OperatorDecisionDefault
  /** Provider keys configured at boot (the routing table's keys). */
  configuredProviders: ProviderAvailability
  /** Closed billing seam; absent on the open build (menus still work,
   * estimates return null and the UI hides credit figures). */
  estimateMeteredTurn?: (modelAlias: string, toolRounds: number) => { modelAlias: string; toolRounds: number; minCredits: number; maxCredits: number } | null
}

const MENU_CLASSES: ModelClass[] = ['standard-pro', 'max', 'research', 'metered']

// The old provider preference had no exact model. Preserve its historical
// choices for tiers where the account cannot currently advertise a selection.
const LEGACY_CODEX_TIER_ALIASES = {
  standard: 'gpt-5.6-luna',
  pro: 'gpt-6.1-terra',
  max: 'gpt-5.6-sol',
  research: 'gpt-5.5',
} as const

function serializeRow(row: ModelRegistryRow) {
  return {
    alias: row.alias,
    // Human product name — what every picker label shows (aliases and wire
    // ids stay technical identities).
    displayName: row.displayName,
    // Wire id: lets pickers collapse alias rows of the same underlying
    // model (standard-pro's two tier labels) instead of listing fake choices.
    apiModelId: row.apiModelId,
    class: row.class,
    tier: row.tier,
    provider: row.provider,
    contextWindow: row.contextWindow,
    capabilities: row.capabilities,
    metered: row.class === 'metered',
  }
}

const createProfileSchema = z.object({
  name: z.string().min(1).max(60),
  modelAlias: z.string().min(1),
  toolRounds: z.number().int().min(10).max(200),
  thinking: z.boolean().nullish(),
})

const updateProfileSchema = z.object({
  name: z.string().min(1).max(60).optional(),
  toolRounds: z.number().int().min(10).max(200).optional(),
  thinking: z.boolean().nullish(),
})

const estimateSchema = z.object({
  workspaceId: z.string().uuid(),
  modelAlias: z.string().min(1),
  toolRounds: z.number().int().min(10).max(200),
})

// Exactly one of the two targets: a curated same-class pin or a saved
// metered profile (§4.4 — raw metered models are never defaults).
const setDefaultSchema = z.union([
  z.object({ modelAlias: z.string().min(1) }),
  z.object({ meteredProfileId: z.string().uuid() }),
])

const setModelRouteSchema = z.union([
  z.object({ modelAlias: z.string().min(1) }).strict(),
  z.object({ profileId: z.string().uuid() }).strict(),
])

const setDecisionRoutingSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('llm_only') }).strict(),
  z.object({
    mode: z.literal('shadow'),
    modelAlias: z.string().min(1),
    shadowSampleRate: z.union([z.literal(0.1), z.literal(1)]).optional(),
  }).strict(),
  z.object({ mode: z.literal('hybrid'), modelAlias: z.string().min(1) }).strict(),
  z.object({ mode: z.literal('classifier_first'), modelAlias: z.string().min(1) }).strict(),
])

function configuredProviderForPreference(preference: string): string {
  return preference === 'dashscope-intl' ? 'openai-compat:dashscope-intl' : preference
}

export function modelMenuRoutes(opts: ModelMenuRouteOptions): Router {
  const router = Router()
  const { selfManagedProviders } = deploymentCapabilities()

  async function memberOr403(req: { userId?: string }, res: { status(n: number): { json(b: unknown): void } }, workspaceId: string): Promise<boolean> {
    const userId = req.userId
    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' })
      return false
    }
    const role = await opts.workspaceStore.getRole(userId, workspaceId)
    if (!role) {
      res.status(403).json({ error: 'Not a workspace member' })
      return false
    }
    return true
  }

  // Never include a personal subscription in workspace model menus or defaults.
  // The suffix is an opaque bearer token (RFC 6750), not an identifier.
  const planKey = z.object({ apiKey: z.string().trim().max(2048).regex(/^sk-sp-[A-Za-z0-9._~+/-]+=*$/) }).strict()
  for (const [path, plan] of [['me/qwen-coding-plan', opts.codingPlan], ['aliyun-token-plan', opts.tokenPlan]] as const)
    router.all(`/workspaces/:workspaceId/${path}`, async (req, res) => {
    res.set('Cache-Control', 'private, no-store')
    if (!req.userId || !req.authSessionId || req.authVersion === undefined) {
      return void res.status(401).json({ error: 'Sign in to manage a connection.' })
    }
    const { workspaceId } = req.params
    if (!z.string().uuid().safeParse(workspaceId).success) return void res.sendStatus(400)
    if (!(req.method === 'PATCH' && path === 'me/qwen-coding-plan') && !['GET', 'PUT', 'DELETE'].includes(req.method)) return void res.sendStatus(405)
    // A browser can refresh credentials into a different account mid-request.
    // The expected viewer only narrows authority; never use it for a lookup.
    if (req.query.viewerId !== req.userId) return void res.sendStatus(403)
    if (!plan) {
      if (req.method === 'GET') return void res.json({ enabled: false, connected: false })
      return void res.sendStatus(404)
    }
    try {
      const gate = path === 'aliyun-token-plan' ? adminOr403 : memberOr403
      if (!(await gate(req, res, workspaceId))) return
      const subscriber = { userId: req.userId, workspaceId }
      const owner = { workspaceId, subscriberId: req.userId, selector: QWEN_CODING_PLAN.selector }
      const status = async (connected: boolean) => {
        if (!connected || path !== 'me/qwen-coding-plan' || !opts.fallbackStore || !opts.customLlmEndpointStore) return { enabled: true, connected }
        const [fallback, endpoints] = await Promise.all([opts.fallbackStore.read(owner),
          opts.customLlmEndpointStore.list({ workspaceId, actingUserId: subscriber.userId })])
        return { enabled: true, connected, fallback, hasDeploymentProvider: !!opts.hasDeploymentProvider,
          candidates: endpoints.flatMap(e => e.profiles.filter(p => p.supportsTools && p.verifiedAt && p.canBeFallback)
            .map(p => ({ id: p.id, name: `${e.name} / ${p.name}` }))) }
      }
      if (req.method === 'GET') return void res.json(await status(await plan.connected(subscriber)))
      if (req.method === 'PATCH') {
        if (!opts.fallbackStore || !opts.customLlmEndpointStore || !await plan.connected(subscriber)) return void res.sendStatus(404)
        const input = fallbackBody.safeParse(req.body)
        if (!input.success || (input.data.useDeployment && !opts.hasDeploymentProvider)) return void res.sendStatus(400)
        const id = input.data.fallbackProfileId
        if (id && !compatibleBackup(await opts.customLlmEndpointStore.getRuntimeSystem({ workspaceId, profileId: id }),
          workspaceId, id, false)) return void res.sendStatus(400)
        await opts.fallbackStore.save(owner, req.userId, input.data)
        return void res.json(await status(true))
      }
      if (req.method === 'DELETE') {
        await plan.remove(subscriber)
        return void res.json({ enabled: true, connected: false })
      }
      const input = planKey.safeParse(req.body)
      if (!input.success) return void res.status(400).json({ code: 'invalid_coding_plan_key' })
      await plan.connect(subscriber, input.data.apiKey)
      res.json(await status(true))
    } catch (error) {
      if (error instanceof CustomLlmProbeError) return void res.status(error.httpStatus).json({ code: error.code })
      res.status(500).json({ code: 'coding_plan_unavailable' })
    }
  })

  router.get('/models/menu', async (req, res) => {
    const workspaceId = typeof req.query.workspaceId === 'string' ? req.query.workspaceId : ''
    if (!workspaceId) return void res.status(400).json({ error: 'workspaceId is required' })
    if (!(await memberOr403(req as { userId?: string }, res, workspaceId))) return

    const classes: Record<string, ReturnType<typeof serializeRow>[]> = {}
    for (const cls of MENU_CLASSES) {
      classes[cls] = menuForClass(cls, opts.configuredProviders).map(serializeRow)
    }
    const [
      profiles,
      defaults,
      customConnections,
      customTierDefaults,
      storedRoutes,
      decisionSetting,
      approvedDecisionProfiles,
      tokenPlanConnected,
    ] = await Promise.all([
      opts.meteredProfileStore.list(workspaceId),
      opts.modelDefaultsStore.list(workspaceId),
      opts.customLlmEndpointStore
        ? opts.customLlmEndpointStore.list({ actingUserId: req.userId!, workspaceId })
        : Promise.resolve([]),
      opts.customLlmEndpointStore
        ? opts.customLlmEndpointStore.listTierDefaults({ actingUserId: req.userId!, workspaceId })
        : Promise.resolve([]),
      opts.customLlmEndpointStore
        ? opts.customLlmEndpointStore.listModelRoutes({ actingUserId: req.userId!, workspaceId })
        : Promise.resolve([]),
      opts.decisionRoutingStore
        ? opts.decisionRoutingStore.get({ actingUserId: req.userId!, workspaceId })
        : Promise.resolve(null),
      opts.decisionEvaluationProfileStore
        ? opts.decisionEvaluationProfileStore.listApproved().catch((error: unknown) => {
            console.warn('[decision-routing] profile capability read failed', {
              error: error instanceof Error ? error.message : String(error),
            })
            return []
          })
        : Promise.resolve([]),
      opts.tokenPlan?.connected({ workspaceId, userId: req.userId! }) ?? false,
    ])
    let modelRoutes = storedRoutes
    const legacyPreference = opts.configuredProviders.preferredProvider
    if (
      opts.customLlmEndpointStore &&
      modelRoutes.length === 0 &&
      legacyPreference &&
      legacyPreference !== 'auto'
    ) {
      const role = await opts.workspaceStore.getRole(req.userId!, workspaceId)
      if (role === 'owner' || role === 'admin') {
        const provider = configuredProviderForPreference(legacyPreference)
        for (const tier of CUSTOM_LLM_TIERS) {
          const candidates = MODEL_REGISTRY.filter((candidate) =>
            candidate.provider === provider &&
            candidate.tier === tier &&
            candidate.status === 'active' &&
            candidate.menu === true,
          )
          const row = provider === 'openai-codex'
            ? candidates.find(candidate => isRegistryModelAvailable(candidate, opts.configuredProviders))
              ?? candidates.find(candidate => candidate.alias === LEGACY_CODEX_TIER_ALIASES[tier])
            : candidates[0]
          if (!row) continue
          await opts.customLlmEndpointStore.setManagedTierRoute({
            actingUserId: req.userId!,
            workspaceId,
            tier,
            modelAlias: row.alias,
          })
        }
        modelRoutes = await opts.customLlmEndpointStore.listModelRoutes({
          actingUserId: req.userId!,
          workspaceId,
        })
      }
    }
    // Profiles and curated pins over models whose key is gone are hidden with
    // their models (L12) — kept in the DB so a re-keyed deployment restores
    // them. A legacy curated pin (for example an older Max Flash after the 3.8
    // cutover) is likewise hidden, making selection fall through to the
    // registry class default without destructive data migration.
    const available = new Set(classes['metered']!.map((m) => m.alias))
    const visibleProfiles = profiles.filter((p) => available.has(p.modelAlias))
    const visibleProfileIds = new Set(visibleProfiles.map((p) => p.id))
    const availableCurated = new Set(
      Object.entries(classes)
        .filter(([cls]) => cls !== 'metered')
        .flatMap(([, models]) => models.map((m) => m.alias)),
    )
    res.json({
      classes,
      managedRouteModels: Object.fromEntries(CUSTOM_LLM_TIERS.map(tier => [
        tier,
        [
          ...managedRouteModelMenu(tier, selfManagedProviders, opts.configuredProviders,
            modelRoutes.find(route => route.tier === tier)?.modelAlias).map(serializeRow),
          ...(tokenPlanConnected ? tokenPlanModels.map(({ maxOutput: _, ...model }) => ({ ...model, tier, class: 'subscription' })) : []),
        ],
      ])),
      profiles: visibleProfiles,
      defaults: defaults.filter((d) =>
        d.meteredProfileId !== null
          ? visibleProfileIds.has(d.meteredProfileId)
          : d.modelAlias !== null && availableCurated.has(d.modelAlias),
      ),
      customEndpoints: customConnections.flatMap((endpoint) =>
        endpoint.profiles.map((profile) => ({
          id: profile.id,
          endpointId: endpoint.id,
          endpointName: endpoint.name,
          selector: customLlmAlias(profile.id),
          name: profile.name,
          modelId: profile.modelId,
          contextWindow: profile.contextWindow,
          tiers: customTierDefaults
            .filter((setting) => setting.profileId === profile.id)
            .map((setting) => setting.tier),
          isDefault: customTierDefaults.some((setting) => setting.profileId === profile.id),
        })),
      ),
      customTierDefaults,
      modelRoutes: modelRoutes.map((route) => {
        const row = route.modelAlias ? tokenPlanModel(route.modelAlias) ?? registryRow(route.modelAlias) : undefined
        return {
          ...route,
          modelDisplayName: row?.displayName ?? null,
          provider: row?.provider ?? null,
        }
      }),
      decisionRouting: {
        mode: decisionSetting?.mode ?? (opts.operatorDecisionDefault ? 'hybrid' : 'llm_only'),
        modelAlias: decisionSetting
          ? decisionSetting.modelAlias
          : opts.operatorDecisionDefault?.modelAlias ?? null,
        updatedAt: decisionSetting?.updatedAt ?? null,
        operatorOverride: decisionSetting?.mode === 'classifier_first'
          || (!decisionSetting && Boolean(opts.operatorDecisionDefault))
          || (decisionSetting?.mode === 'hybrid'
            && Boolean(classifierFirstGrant(opts.operatorDecisionDefault, decisionSetting.modelAlias))),
        shadowSampleRate: decisionSetting?.shadowSampleRate ?? WORKSPACE_DECISION_SHADOW_SAMPLE_RATE,
        models: decisionModelRows()
          .filter((row) => opts.configuredDecisionAdapters?.has(row.decisionCapabilities.adapterId))
          .map((row) => ({
            alias: row.alias,
            displayName: row.displayName,
            provider: row.provider,
            adapterId: row.decisionCapabilities.adapterId,
            classifierFirst: classifierFirstGrant(opts.operatorDecisionDefault, row.alias),
            hybridOperations: approvedDecisionProfiles
              .filter((profile) => (
                profile.modelCatalogId === row.alias
                && profile.modelWireId === row.decisionCapabilities.wireModelId
                && isAuthorityBearingDecisionOperation(profile.operationId)
              ))
              .map((profile) => ({
                operationId: profile.operationId,
                operationVersion: profile.operationVersion,
                evaluationSegment: profile.evaluationSegment,
                profileId: profile.id,
                profileVersion: profile.version,
              })),
          })),
      },
      meteredBillingAvailable: Boolean(opts.estimateMeteredTurn),
    })
  })

  router.post('/models/metered-estimate', async (req, res) => {
    const parsed = estimateSchema.safeParse(req.body)
    if (!parsed.success) return void res.status(400).json({ error: 'Invalid estimate request' })
    if (!(await memberOr403(req as { userId?: string }, res, parsed.data.workspaceId))) return
    const estimate = opts.estimateMeteredTurn?.(parsed.data.modelAlias, parsed.data.toolRounds) ?? null
    res.json({ estimate })
  })

  router.get('/workspaces/:wid/metered-profiles', async (req, res) => {
    if (!(await memberOr403(req as { userId?: string }, res, req.params.wid))) return
    res.json({ profiles: await opts.meteredProfileStore.list(req.params.wid) })
  })

  router.post('/workspaces/:wid/metered-profiles', async (req, res) => {
    if (!(await memberOr403(req as { userId?: string }, res, req.params.wid))) return
    const parsed = createProfileSchema.safeParse(req.body)
    if (!parsed.success) return void res.status(400).json({ error: 'Invalid profile' })
    try {
      const profile = await opts.meteredProfileStore.create({
        workspaceId: req.params.wid,
        name: parsed.data.name,
        modelAlias: parsed.data.modelAlias,
        toolRounds: parsed.data.toolRounds,
        thinking: parsed.data.thinking ?? null,
        createdByUserId: (req as { userId?: string }).userId ?? null,
      })
      res.json({ profile })
    } catch (err) {
      const message = (err as Error).message
      if (message.includes('not an active metered registry model')) {
        return void res.status(400).json({ error: 'Not a metered model' })
      }
      if (message.includes('duplicate key')) {
        return void res.status(409).json({ error: 'A profile with this name already exists for this model' })
      }
      throw err
    }
  })

  router.patch('/workspaces/:wid/metered-profiles/:id', async (req, res) => {
    if (!(await memberOr403(req as { userId?: string }, res, req.params.wid))) return
    const parsed = updateProfileSchema.safeParse(req.body)
    if (!parsed.success) return void res.status(400).json({ error: 'Invalid profile update' })
    const profile = await opts.meteredProfileStore.update({
      workspaceId: req.params.wid,
      id: req.params.id,
      name: parsed.data.name,
      toolRounds: parsed.data.toolRounds,
      thinking: parsed.data.thinking,
    })
    if (!profile) return void res.status(404).json({ error: 'Profile not found' })
    res.json({ profile })
  })

  router.delete('/workspaces/:wid/metered-profiles/:id', async (req, res) => {
    if (!(await memberOr403(req as { userId?: string }, res, req.params.wid))) return
    const removed = await opts.meteredProfileStore.remove(req.params.wid, req.params.id)
    if (!removed) return void res.status(404).json({ error: 'Profile not found' })
    res.json({ ok: true })
  })

  // Workspace-wide defaults change what every member's picker prefers, so
  // writes are owner/admin — plain members read them via /models/menu.
  async function adminOr403(req: { userId?: string }, res: { status(n: number): { json(b: unknown): void } }, workspaceId: string): Promise<boolean> {
    const userId = req.userId
    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' })
      return false
    }
    const role = await opts.workspaceStore.getRole(userId, workspaceId)
    if (role !== 'owner' && role !== 'admin') {
      res.status(403).json({ error: 'Owner or admin role required' })
      return false
    }
    return true
  }

  router.put('/workspaces/:wid/model-defaults/:cls', async (req, res) => {
    const cls = req.params.cls
    if (!isDefaultableClass(cls)) return void res.status(400).json({ error: 'Unknown model class' })
    if (!(await adminOr403(req as { userId?: string }, res, req.params.wid))) return
    const parsed = setDefaultSchema.safeParse(req.body)
    if (!parsed.success) return void res.status(400).json({ error: 'Invalid default' })
    const userId = (req as { userId?: string }).userId ?? null
    try {
      const setting =
        'modelAlias' in parsed.data
          ? await opts.modelDefaultsStore.setCurated({
              workspaceId: req.params.wid,
              modelClass: cls,
              modelAlias: parsed.data.modelAlias,
              updatedByUserId: userId,
            })
          : await opts.modelDefaultsStore.setProfile({
              workspaceId: req.params.wid,
              modelClass: cls,
              meteredProfileId: parsed.data.meteredProfileId,
              updatedByUserId: userId,
            })
      res.json({ default: setting })
    } catch (err) {
      const message = (err as Error).message
      if (message.includes('not an active curated menu model')) {
        return void res.status(400).json({ error: 'Not a curated model of this class' })
      }
      if (message.includes('not found in workspace')) {
        return void res.status(404).json({ error: 'Profile not found' })
      }
      throw err
    }
  })

  router.delete('/workspaces/:wid/model-defaults/:cls', async (req, res) => {
    const cls = req.params.cls
    if (!isDefaultableClass(cls)) return void res.status(400).json({ error: 'Unknown model class' })
    if (!(await adminOr403(req as { userId?: string }, res, req.params.wid))) return
    await opts.modelDefaultsStore.clear(req.params.wid, cls)
    res.json({ ok: true })
  })

  router.put('/workspaces/:wid/model-routes/:tier', async (req, res) => {
    const tier = req.params.tier
    if (!isCustomLlmTier(tier)) return void res.status(400).json({ error: 'Unknown model tier' })
    if (!(await adminOr403(req as { userId?: string }, res, req.params.wid))) return
    if (!opts.customLlmEndpointStore) return void res.status(503).json({ error: 'Model routing is unavailable' })
    const parsed = setModelRouteSchema.safeParse(req.body)
    if (!parsed.success) return void res.status(400).json({ error: 'Invalid model route' })
    const actingUserId = (req as { userId?: string }).userId!

    if ('modelAlias' in parsed.data) {
      const tokenModel = tokenPlanModel(parsed.data.modelAlias)
      const row = registryRow(parsed.data.modelAlias)
      const modelAlias = tokenModel
        ? await opts.tokenPlan?.connected({ workspaceId: req.params.wid, userId: actingUserId }) && tokenModel.alias
        : row && canRouteManagedModel(row, tier, selfManagedProviders) && isRegistryModelAvailable(row, opts.configuredProviders) && row.alias
      if (!modelAlias) {
        return void res.status(400).json({ error: 'Model is not available for this tier' })
      }
      const route = await opts.customLlmEndpointStore.setManagedTierRoute({
        actingUserId,
        workspaceId: req.params.wid,
        tier,
        modelAlias,
      })
      return void res.json({ route })
    }

    const setting = await opts.customLlmEndpointStore.setTierDefault({
      actingUserId,
      workspaceId: req.params.wid,
      tier,
      profileId: parsed.data.profileId,
    })
    if (!setting) return void res.status(404).json({ error: 'Profile not found' })
    res.json({
      route: {
        ...setting,
        modelAlias: null,
      },
    })
  })

  router.delete('/workspaces/:wid/model-routes/:tier', async (req, res) => {
    const tier = req.params.tier
    if (!isCustomLlmTier(tier)) return void res.status(400).json({ error: 'Unknown model tier' })
    if (!(await adminOr403(req as { userId?: string }, res, req.params.wid))) return
    if (!opts.customLlmEndpointStore) return void res.status(503).json({ error: 'Model routing is unavailable' })
    await opts.customLlmEndpointStore.clearTierDefault({
      actingUserId: (req as { userId?: string }).userId!,
      workspaceId: req.params.wid,
      tier,
    })
    res.json({ ok: true })
  })

  router.put('/workspaces/:wid/decision-routing', async (req, res) => {
    if (!(await adminOr403(req as { userId?: string }, res, req.params.wid))) return
    if (!opts.decisionRoutingStore) {
      return void res.status(503).json({ error: 'Decision routing is unavailable' })
    }
    const parsed = setDecisionRoutingSchema.safeParse(req.body)
    if (!parsed.success) return void res.status(400).json({ error: 'Invalid decision route' })

    if (parsed.data.mode !== 'llm_only') {
      const modelAlias = parsed.data.modelAlias
      const row = decisionModelRows().find((candidate) => candidate.alias === modelAlias)
      if (!row || !opts.configuredDecisionAdapters?.has(row.decisionCapabilities.adapterId)) {
        return void res.status(400).json({ error: 'Decision classifier is not available' })
      }
      // The deployment owner can explicitly grant 100% classifier-first
      // routing for this exact model. This is not evaluation approval; all
      // other hybrid selections retain the existing profile-registry gate.
      if (parsed.data.mode === 'hybrid' && !classifierFirstGrant(opts.operatorDecisionDefault, row.alias)) {
        if (!opts.decisionEvaluationProfileStore) {
          return void res.status(503).json({ error: 'Decision profile registry is unavailable' })
        }
        let approved: ApprovedDecisionProfileSummary[]
        try {
          approved = await opts.decisionEvaluationProfileStore.listApproved()
        } catch {
          return void res.status(503).json({ error: 'Decision profile registry is unavailable' })
        }
        const eligible = approved.some((profile) => (
          profile.modelCatalogId === row.alias
          && profile.modelWireId === row.decisionCapabilities.wireModelId
          && isAuthorityBearingDecisionOperation(profile.operationId)
        ))
        if (!eligible) {
          return void res.status(400).json({ error: 'No approved hybrid operation is available for this classifier' })
        }
      }
    }

    const setting = await opts.decisionRoutingStore.set({
      actingUserId: (req as { userId?: string }).userId!,
      workspaceId: req.params.wid,
      mode: parsed.data.mode,
      modelAlias: parsed.data.mode === 'llm_only' ? null : parsed.data.modelAlias,
      shadowSampleRate: parsed.data.mode === 'shadow'
        ? parsed.data.shadowSampleRate ?? WORKSPACE_DECISION_SHADOW_SAMPLE_RATE
        : WORKSPACE_DECISION_SHADOW_SAMPLE_RATE,
    })
    res.json({ decisionRouting: {
      ...setting,
      shadowSampleRate: setting.shadowSampleRate ?? WORKSPACE_DECISION_SHADOW_SAMPLE_RATE,
    } })
  })

  return router
}

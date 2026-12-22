/** Runtime construction and verification for workspace custom LLM endpoints. */

import {
  wrapDocumentAdaptation,
  type DistillateCachePort,
  type DocumentDistillPort,
} from '@use-brian/agent-runtime/providers/document-adaptation.js'
import { createOpenAICompatProvider } from '@use-brian/agent-runtime/providers/openai-compat.js'
import { bindExactModelProvider } from '@use-brian/agent-runtime/providers/routing.js'
import type { ContentBlock, LLMProvider } from '@use-brian/agent-runtime/providers/types.js'
import {
  wrapEndpointFallback,
  type EndpointFallbackEvent,
} from '@use-brian/agent-runtime/providers/wrap-endpoint-fallback.js'
import { wrapProvider } from '@use-brian/agent-runtime/providers/wrappers.js'
import { canRouteManagedModel, registryRow, type ChatTierKey } from '@use-brian/shared/model-registry'
import { isSubscriptionKey, validWorkspaceCredential } from './qwen-plan-credentials.js'
import type { FallbackOwner, profileFallbackStore } from './db/model-profile-fallbacks.js'
import { compatibleBackup, withProfileLimits, type deploymentFallback } from './model-profile-fallback.js'
import { deploymentCapabilities } from './edition.js'
import { TOKEN_PLAN_PREFIX, tokenPlanModel } from './aliyun-token-plan.js'
import type {
  WorkspaceCustomLlmProfileRuntime,
  WorkspaceCustomLlmEndpointStore,
} from './db/workspace-custom-llm-endpoints.js'
import { CUSTOM_LLM_TIERS, isCustomLlmTier } from './db/workspace-custom-llm-endpoints.js'
import {
  createPublicCustomLlmFetch,
  CustomLlmPublicEndpointError,
} from './custom-llm-public-fetch.js'

export const CUSTOM_LLM_ALIAS_PREFIX = 'custom:'
export type CustomLlmNetworkPolicy = 'private-network' | 'public-only'

export function customLlmAlias(endpointId: string): string {
  return `${CUSTOM_LLM_ALIAS_PREFIX}${endpointId}`
}

export function customLlmEndpointIdFromAlias(alias: string | undefined): string | null {
  if (!alias?.startsWith(CUSTOM_LLM_ALIAS_PREFIX)) return null
  const id = alias.slice(CUSTOM_LLM_ALIAS_PREFIX.length)
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
    ? id
    : null
}

export function normalizeCustomLlmBaseUrl(
  raw: string,
  networkPolicy: CustomLlmNetworkPolicy = 'private-network',
): string {
  let parsed: URL
  try {
    parsed = new URL(raw.trim())
  } catch {
    throw new CustomLlmProbeError('endpoint_invalid_url', 'Enter a valid HTTP or HTTPS endpoint URL', 400)
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new CustomLlmProbeError(
      'endpoint_invalid_url',
      'The endpoint must be an HTTP or HTTPS base URL without credentials, query parameters, or a fragment',
      400,
    )
  }
  if (networkPolicy === 'public-only' && parsed.protocol !== 'https:') {
    throw new CustomLlmProbeError(
      'endpoint_public_https_required',
      'Hosted Brian requires a public HTTPS endpoint URL',
      400,
    )
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, '')
  if (normalizedPath.endsWith('/chat/completions')) {
    throw new CustomLlmProbeError('endpoint_invalid_url', 'Enter the API base URL, not the /chat/completions URL', 400)
  }
  parsed.pathname = normalizedPath
  return parsed.toString().replace(/\/$/, '')
}

export type CustomLlmProbeErrorCode =
  | 'endpoint_invalid_url'
  | 'endpoint_public_https_required'
  | 'endpoint_public_address_required'
  | 'endpoint_unreachable'
  | 'endpoint_auth_failed'
  | 'endpoint_access_denied'
  | 'endpoint_limited'
  | 'endpoint_model_missing'
  | 'endpoint_tools_unsupported'
  | 'endpoint_invalid_response'
  | 'endpoint_timeout'

export class CustomLlmProbeError extends Error {
  constructor(
    readonly code: CustomLlmProbeErrorCode,
    message: string,
    readonly httpStatus = 422,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'CustomLlmProbeError'
  }
}

export type CustomLlmConnectionInput = {
  baseUrl: string
  apiKey?: string | null
  modelId: string
}

function providerFor(
  profile: CustomLlmConnectionInput & { profileId: string },
  fetchFn: typeof fetch = fetch,
  supportsVision = false,
): LLMProvider {
  if (!validWorkspaceCredential(profile.baseUrl, profile.apiKey)) {
    throw new CustomLlmProbeError('endpoint_auth_failed', 'Invalid credential for this endpoint')
  }
  const recordedModel = customLlmAlias(profile.profileId)
  const subscription = isSubscriptionKey(profile.apiKey)
  const usageCompatibleFetch: typeof fetch = async (input, init) => {
    if (subscription) init = { ...init, redirect: 'error' }
    const response = await fetchFn(input, init)
    if (response.status !== 400 || typeof init?.body !== 'string') return response
    try {
      const body = JSON.parse(init.body) as Record<string, unknown>
      if (!('stream_options' in body)) return response
      delete body.stream_options
      return fetchFn(input, { ...init, body: JSON.stringify(body) })
    } catch {
      return response
    }
  }
  return createOpenAICompatProvider({
    apiKey: profile.apiKey?.trim() || undefined,
    baseURL: profile.baseUrl,
    label: `workspace-${profile.profileId}`,
    wireModel: profile.modelId,
    recordedModel,
    models: [recordedModel],
    fetchFn: usageCompatibleFetch,
    includeStreamUsage: true,
    enableThinkingField: false,
    supportsJsonMode: false,
    // Vision is a PROBED fact per profile, not a property of "custom
    // endpoints" as a class. An unprobed profile stays text-only: the
    // compat layer then degrades an image block to an honest note instead
    // of posting bytes an endpoint may reject or silently drop.
    supportsVision,
    includeErrorDetail: false,
    redactDiagnostics: subscription ? 'quota-only' : false,
  })
}

/**
 * One bounded live call proves the endpoint can stream and emit a tool call.
 * That is the minimum protocol Brian's agent loop requires; a text-only 200 is
 * intentionally not accepted.
 */
export async function probeCustomLlmEndpoint(
  input: CustomLlmConnectionInput,
  options?: {
    fetchFn?: typeof fetch
    timeoutMs?: number
    networkPolicy?: CustomLlmNetworkPolicy
  },
): Promise<{ supportsTools: true; supportsVision: boolean; verifiedAt: Date }> {
  const networkPolicy = options?.networkPolicy ?? 'private-network'
  const baseUrl = normalizeCustomLlmBaseUrl(input.baseUrl, networkPolicy)
  const provider = providerFor(
    { ...input, baseUrl, profileId: '00000000-0000-4000-8000-000000000000' },
    options?.fetchFn ?? (networkPolicy === 'public-only' ? createPublicCustomLlmFetch() : fetch),
  )
  await probeStreamingTools(provider, options?.timeoutMs)
  return {
    supportsTools: true,
    supportsVision: await probeCustomLlmVision(input, options),
    verifiedAt: new Date(),
  }
}

export async function probeStreamingTools(provider: LLMProvider, timeoutMs = 30_000, disableThinking = false): Promise<void> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)
  let toolName = ''
  let toolInput = ''
  let ended = false
  let calls = 0
  let responseStarted = false

  try {
    for await (const chunk of provider.stream({
      model: 'custom-probe',
      systemPrompt: 'You are verifying an API connection. Call connectionCheck exactly once. Do not answer with text.',
      messages: [{ role: 'user', content: 'Call connectionCheck with ok set to true.' }],
      tools: [{
        name: 'connectionCheck',
        description: 'Verify streamed function calling.',
        parameters: {
          type: 'object',
          properties: { ok: { type: 'boolean', description: 'Must be true.' } },
          required: ['ok'],
        },
      }],
      maxTokens: 128,
      ...(disableThinking ? { thinkingLevel: 'low' as const } : {}),
      signal: controller.signal,
    })) {
      responseStarted = true
      if (chunk.type === 'tool_use_start') { toolName = chunk.name; calls++ }
      if (chunk.type === 'tool_use_delta') toolInput += chunk.input
      if (chunk.type === 'tool_use_end') ended = true
    }
  } catch (err) {
    if (controller.signal.aborted) {
      throw new CustomLlmProbeError('endpoint_timeout', 'The endpoint did not complete the verification call in time', 504, { cause: err })
    }
    if (err instanceof CustomLlmPublicEndpointError) {
      throw new CustomLlmProbeError(err.code, err.message, 422, { cause: err })
    }
    const status = typeof err === 'object' && err !== null && 'status' in err
      ? Number((err as { status?: unknown }).status)
      : undefined
    if (status === 429) throw new CustomLlmProbeError('endpoint_limited', 'The provider limited the verification request')
    if (status === 403) throw new CustomLlmProbeError('endpoint_access_denied', 'The provider denied access to this model')
    if (status === 401) {
      throw new CustomLlmProbeError('endpoint_auth_failed', 'The endpoint rejected the bearer credential', 422, { cause: err })
    }
    if (status === 404) {
      throw new CustomLlmProbeError('endpoint_model_missing', 'The endpoint or configured model was not found', 422, { cause: err })
    }
    if (responseStarted && status === undefined) {
      throw new CustomLlmProbeError('endpoint_invalid_response', 'The provider returned an invalid verification stream')
    }
    if (status !== undefined) {
      throw new CustomLlmProbeError('endpoint_invalid_response', `The endpoint rejected the verification request (HTTP ${status})`, 422, { cause: err })
    }
    throw new CustomLlmProbeError('endpoint_unreachable', 'Brian could not reach the endpoint from the API server', 422, { cause: err })
  } finally {
    clearTimeout(timeout)
  }

  if (!ended || calls !== 1 || toolName !== 'connectionCheck') {
    throw new CustomLlmProbeError('endpoint_tools_unsupported', 'The endpoint did not return the required streamed tool call')
  }
  try {
    const parsed = JSON.parse(toolInput) as { ok?: unknown }
    if (parsed.ok !== true) throw new Error('ok was not true')
  } catch {
    // JSON parse errors can quote arbitrary upstream text, including a reflected bearer.
    throw new CustomLlmProbeError('endpoint_invalid_response', 'The endpoint returned invalid tool-call arguments')
  }
}

/**
 * A solid #FF0000 8x8 PNG (100 base64 chars). Every pixel is the same color,
 * so a model that receives the bytes at all can name it, and a model that
 * cannot has nothing in the prompt to guess from - the question is
 * unanswerable from the text alone, which is exactly what makes the answer
 * evidence.
 */
const VISION_PROBE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR42mP4z8CAFTEMLQkAKP8/wc53yE8AAAAASUVORK5CYII='

const VISION_PROBE_ACCEPTED = /red|crimson|scarlet|maroon/i

/**
 * Does this endpoint actually READ an inline image?
 *
 * Accepting an `image_url` part without a 400 is not enough. An
 * OpenAI-compatible gateway in front of a text-only model can take the part
 * and drop it, and that failure is worse than a rejection: the turn succeeds,
 * the model answers confidently about an image it never saw, and nothing in
 * the response says so. So the probe asks a question only sight can answer
 * and checks the answer.
 *
 * It never throws. A refusal, a timeout, an unreachable host, a wrong color
 * all mean the same thing to the caller - treat this profile as text-only -
 * and none of them is a reason to fail a connection that already proved it
 * can stream and call tools.
 */
export async function probeCustomLlmVision(
  input: CustomLlmConnectionInput,
  options?: {
    fetchFn?: typeof fetch
    timeoutMs?: number
    networkPolicy?: CustomLlmNetworkPolicy
  },
): Promise<boolean> {
  const networkPolicy = options?.networkPolicy ?? 'private-network'
  let baseUrl: string
  try {
    baseUrl = normalizeCustomLlmBaseUrl(input.baseUrl, networkPolicy)
    if (!validWorkspaceCredential(baseUrl, input.apiKey)) return false
  } catch {
    return false
  }
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), options?.timeoutMs ?? 30_000)
  const provider = providerFor(
    { ...input, baseUrl, profileId: '00000000-0000-4000-8000-000000000000' },
    options?.fetchFn ?? (networkPolicy === 'public-only' ? createPublicCustomLlmFetch() : fetch),
    true,
  )
  let toolName = ''
  let toolInput = ''
  try {
    for await (const chunk of provider.stream({
      model: 'custom-probe',
      systemPrompt: 'You are verifying image support. Call describeImage exactly once with the dominant color of the attached image. Do not answer with text.',
      messages: [{
        role: 'user',
        content: [
          { type: 'image', mimeType: 'image/png', data: VISION_PROBE_PNG_BASE64 },
          { type: 'text', text: 'Call describeImage with the dominant color of this image, as one lowercase English word.' },
        ],
      }],
      tools: [{
        name: 'describeImage',
        description: 'Report what the attached image looks like.',
        parameters: {
          type: 'object',
          properties: { color: { type: 'string', description: 'Dominant color, one lowercase English word.' } },
          required: ['color'],
        },
      }],
      maxTokens: 128,
      signal: controller.signal,
    })) {
      if (chunk.type === 'tool_use_start') toolName = chunk.name
      if (chunk.type === 'tool_use_delta') toolInput += chunk.input
    }
  } catch {
    return false
  } finally {
    clearTimeout(timeout)
  }
  if (toolName !== 'describeImage') return false
  try {
    const parsed = JSON.parse(toolInput) as { color?: unknown }
    return typeof parsed.color === 'string' && VISION_PROBE_ACCEPTED.test(parsed.color)
  } catch {
    return false
  }
}

/** Billing follows the current call. Notices and analytics remember each
 * destination that served output during this turn. */
export type ProfileFallbackState = {
  serving?: 'primary' | EndpointFallbackEvent['destination']
  customProfileId?: string
  deployment?: Pick<EndpointFallbackEvent, 'reason' | 'status' | 'model'>
}

export type ResolvedWorkspaceCustomLlm = {
  provider: LLMProvider
  /** The original route, before interactive fallback consent was applied. */
  primary?: Pick<ResolvedWorkspaceCustomLlm, 'provider' | 'providerKeySource'>
  selector: string
  fallback: ProfileFallbackState
  profileId: string | null
  modelTier: import('./db/workspace-custom-llm-endpoints.js').CustomLlmTier
  inputTokenLimit: number
  maxTokens: number
  providerKeySource: 'user' | 'platform'
  routeKind: 'custom' | 'managed'
  /**
   * Can the model behind this route read an inline image?
   *
   * For a managed route it is the registry's answer about a Brian model. For
   * a custom endpoint it is what the connection probe measured, and it
   * defaults to false: an image turn on a text-only endpoint is served by a
   * built-in model rather than forwarding bytes the endpoint would reject or
   * quietly discard.
   */
  supportsVision: boolean
  /** Per-run connection for the isolated browser-use process. Never serialize. */
  browserUse?: {
    apiKeyEnvName: 'OPENAI_API_KEY'
    apiKey: string
    model: string
    baseUrl: string
  }
}

/**
 * What to do with a turn that carries an inline image.
 *
 * One policy, two call sites (the chat route and the channel pipeline), for
 * the reason forked surfaces keep teaching this codebase: the two used to
 * hold the same rule as two copies of one `if`, and the copies drifted the
 * moment the rule gained a third outcome. A channel turn cannot carry an
 * explicit `custom:<id>`, so it simply never produces that branch.
 *
 *   serve_on_route       - the route can see; nothing to decide.
 *   fall_back_to_builtin - the route is sightless but a built-in model can
 *                          answer. The caller MUST announce it (byo-llm-key.md
 *                          forbids a silent fallback, not a fallback).
 *   refuse               - either the user picked this endpoint for this very
 *                          message, or there is no built-in to fall back to.
 */
export type ImageTurnRouteDecision = 'serve_on_route' | 'fall_back_to_builtin' | 'refuse'

/**
 * The `turnHasImage` input to `decideImageTurnRoute`, shared by both callers.
 *
 * Counts only `image/*` blocks. A PDF also travels as an `image` block (the
 * engine's contract for Gemini's native reader), but reading one needs no
 * vision: the resolver wraps every custom route in `wrapDocumentAdaptation`,
 * which hands the endpoint the PDF's distilled text. Counting PDFs here would
 * move a readable PDF turn off the workspace's own endpoint for no reason.
 */
export function turnHasInlineImage(blocks: readonly ContentBlock[]): boolean {
  return blocks.some((block) => block.type === 'image' && block.mimeType.startsWith('image/'))
}

export function decideImageTurnRoute(params: {
  /** The resolved workspace route, or null when none applies. */
  route: { supportsVision: boolean; selector?: string } | null
  turnHasImage: boolean
  /** The request named `custom:<id>` itself, rather than resolving a tier. */
  explicitCustomSelection: boolean
  /** A built-in model is configured AND servable on this deployment. */
  builtInServable: boolean
}): ImageTurnRouteDecision {
  if (!params.route || !params.turnHasImage || params.route.supportsVision) return 'serve_on_route'
  if (params.explicitCustomSelection || params.route.selector?.startsWith(TOKEN_PLAN_PREFIX) || !params.builtInServable) return 'refuse'
  return 'fall_back_to_builtin'
}

/** Workers inherit only the primary provider and its credential attribution. */
export function primaryWorkerRuntime(runtime: ResolvedWorkspaceCustomLlm | null) {
  if (!runtime) return undefined
  const { provider, providerKeySource } = runtime.primary ?? runtime
  return { provider, providerKeySource, model: runtime.selector, modelTier: runtime.modelTier,
    inputTokenLimit: runtime.inputTokenLimit, maxTokens: runtime.maxTokens }
}

export type WorkspaceCustomLlmResolver = (params: {
  workspaceId: string
  requestedModel?: string
  requestedTier?: string
  allowDefault?: boolean
  allowAnyDefault?: boolean
  allowManagedRoutes?: boolean
  /** Only web and channel replies can announce a switch and bill each call.
   * Other lanes must leave this off. See docs/qwen-quota-fallback.md. */
  allowFailureFallback?: boolean
}) => Promise<ResolvedWorkspaceCustomLlm | null>

export type BackgroundRuntimeResolver = (
  workspaceId: string | null | undefined,
) => Promise<ResolvedWorkspaceCustomLlm | null>

/** Bind an exact alias already recorded by a workspace route or a durable
 * checkpoint. Request-supplied model strings do not enter this boundary. */
export function bindRecordedManagedRoute(
  selector: string,
  routeTier: ChatTierKey,
  modelTier: ChatTierKey,
  provider: LLMProvider | undefined,
): ResolvedWorkspaceCustomLlm {
  const row = registryRow(selector)
  if (!row || row.status !== 'active' || !row.menu) {
    throw new Error(`[workspace-model-route] '${selector}' is not an active selectable registry model`)
  }
  if (!canRouteManagedModel(row, routeTier, deploymentCapabilities().selfManagedProviders)) {
    throw new Error(`[workspace-model-route] '${selector}' cannot serve the '${routeTier}' tier`)
  }
  if (!provider) throw new Error('[workspace-model-route] managed provider routing is unavailable')
  return {
    provider: bindExactModelProvider(provider, selector),
    selector,
    fallback: {},
    profileId: null,
    modelTier,
    inputTokenLimit: row.contextWindow,
    maxTokens: row.maxOutput,
    providerKeySource: 'platform',
    routeKind: 'managed',
    supportsVision: row.capabilities.vision,
  }
}

type RuntimeOptions = {
    readFallback?: typeof profileFallbackStore.read
    resolveDeployment?: ReturnType<typeof deploymentFallback>
    networkPolicy?: CustomLlmNetworkPolicy
    fetchFn?: typeof fetch
    managedProvider?: LLMProvider
    resolveTokenPlan?: (workspaceId: string, selector: string) => Promise<LLMProvider>
    /**
     * Ports for `wrapDocumentAdaptation`, the same pair the routing provider
     * receives. A custom route is built here, not by `createRoutingProvider`,
     * so it never passed through that wrapper: an attached PDF reached the
     * OpenAI-compatible adapter as raw bytes and was replaced by a "cannot be
     * read" note, and the assistant told the user it could not read the file.
     * Omitted => the endpoint receives the honest "no distillation backend"
     * note instead.
     */
    documentAdaptation?: {
      distill?: DocumentDistillPort
      cache?: DistillateCachePort
    }
}

/** Personal and legacy keys are already bound by their own authority gates.
 * This helper reads only the selected owner's policy, never another route. */
export function createProfileFallbackResolver(store: WorkspaceCustomLlmEndpointStore, options: RuntimeOptions) {
  return async (owner: FallbackOwner, primary: LLMProvider, tier: ChatTierKey, vision: boolean) => {
    const fallback: ProfileFallbackState = {}
    const policy = await options.readFallback?.(owner)
    const id = policy?.fallbackProfileId
    let customFallback: LLMProvider | undefined
    if (id) {
      try {
        const target = await store.getRuntimeSystem({ workspaceId: owner.workspaceId, profileId: id })
        if (compatibleBackup(target, owner.workspaceId, id, vision, customLlmEndpointIdFromAlias(owner.selector))) {
          customFallback = buildProfileProvider(target, options)
        }
      } catch {
        // Unreadable backup keys do not disable a healthy primary.
        console.warn('[model-fallback] backup unavailable', id)
      }
    }
    const exclude = owner.selector.startsWith('managed:') ? owner.selector.slice(8) : undefined
    const deployment = policy?.useDeployment ? options.resolveDeployment?.(tier, vision, exclude) : undefined
    const provider = deployment || customFallback ? wrapEndpointFallback(primary, deployment, {
      customFallback,
      onServing(side) { fallback.serving = side },
      onFallback({ destination, reason, status, model }) {
        if (destination === 'deployment') fallback.deployment = { reason, status, model }
        else if (id) fallback.customProfileId = id
      },
    }) : primary
    return { provider, fallback }
  }
}

export function createWorkspaceCustomLlmResolver(
  store: WorkspaceCustomLlmEndpointStore, options: RuntimeOptions = {},
): WorkspaceCustomLlmResolver {
  const resolveFallback = createProfileFallbackResolver(store, options)
  return async ({
    workspaceId,
    requestedModel,
    requestedTier,
    allowDefault = true,
    allowAnyDefault = false,
    allowManagedRoutes = true,
    allowFailureFallback = false,
  }) => {
    const explicitId = customLlmEndpointIdFromAlias(requestedModel)
    let profile: WorkspaceCustomLlmProfileRuntime | null = explicitId
      ? await store.getRuntimeSystem({ workspaceId, profileId: explicitId })
      : null
    let managedModel: string | null = null
    const modelTier = requestedTier && isCustomLlmTier(requestedTier) ? requestedTier : 'standard'
    let routeTier = modelTier

    const resolveTierRoute = async (tier: (typeof CUSTOM_LLM_TIERS)[number]) => {
      const route = await store.getTierRouteSystem({ workspaceId, tier })
      if (!route) return false
      routeTier = tier
      if (route.modelAlias) {
        if (!allowManagedRoutes) return false
        managedModel = route.modelAlias
        return true
      }
      if (route.profileId) {
        profile = await store.getRuntimeSystem({ workspaceId, profileId: route.profileId })
        return profile !== null
      }
      return false
    }

    if (!explicitId && allowDefault && requestedTier && isCustomLlmTier(requestedTier)) {
      await resolveTierRoute(requestedTier)
    }
    if (!profile && !managedModel && allowDefault && allowAnyDefault) {
      for (const tier of CUSTOM_LLM_TIERS) {
        if (tier === requestedTier) continue
        if (await resolveTierRoute(tier)) break
      }
    }

    async function withPolicy(runtime: ResolvedWorkspaceCustomLlm, selector: string): Promise<ResolvedWorkspaceCustomLlm> {
      if (!allowFailureFallback || !options.readFallback) return runtime
      const { provider, fallback } = await resolveFallback({ workspaceId, selector }, runtime.provider,
        modelTier, runtime.supportsVision)
      if (provider === runtime.provider) return runtime
      return { ...runtime, primary: { provider: runtime.provider, providerKeySource: runtime.providerKeySource }, provider, fallback,
        get providerKeySource() {
          if (fallback.serving === 'custom') return 'user'
          return fallback.serving === 'deployment' ? 'platform' : runtime.providerKeySource
        } }
    }
    if (managedModel) {
      const row = tokenPlanModel(managedModel)
      if (row) {
        if (!options?.resolveTokenPlan) throw new Error('Workspace Aliyun Token Plan is unavailable')
        return withPolicy({
          provider: await options.resolveTokenPlan(workspaceId, row.alias), selector: row.alias,
          modelTier, routeKind: 'managed', providerKeySource: 'user', profileId: null,
          fallback: {}, supportsVision: row.capabilities.vision,
          inputTokenLimit: row.contextWindow, maxTokens: row.maxOutput,
        }, row.alias)
      }
      return withPolicy(bindRecordedManagedRoute(managedModel, routeTier, modelTier, options.managedProvider), `managed:${managedModel}`)
    }

    if (!profile) return null
    const selector = customLlmAlias(profile.id)
    return withPolicy({
      provider: buildProfileProvider(profile, options), selector,
      fallback: {},
      profileId: profile.id, modelTier, inputTokenLimit: profile.contextWindow, maxTokens: profile.maxOutputTokens,
      providerKeySource: 'user', routeKind: 'custom', supportsVision: profile.supportsVision,
      browserUse: { apiKeyEnvName: 'OPENAI_API_KEY', apiKey: profile.apiKey?.trim() || 'not-required',
        model: profile.modelId, baseUrl: profile.baseUrl },
    }, selector)
  }
}

function buildProfileProvider(p: WorkspaceCustomLlmProfileRuntime, options: RuntimeOptions): LLMProvider {
  const fetchFn = options.fetchFn ?? (options.networkPolicy === 'public-only' ? createPublicCustomLlmFetch() : fetch)
  // Keep probes raw. Distill PDFs only; image admission and the adapter's
  // verified vision flag handle images without billing platform vision.
  const provider = wrapDocumentAdaptation(wrapProvider(providerFor({
    profileId: p.id, baseUrl: p.baseUrl, apiKey: p.apiKey, modelId: p.modelId,
  }, fetchFn, p.supportsVision)), { nativePdf: false, vision: true, ...options.documentAdaptation })
  return withProfileLimits(provider, p.contextWindow, p.maxOutputTokens)
}

import { describe, expect, it, vi } from 'vitest'
import {
  createWorkspaceCustomLlmResolver,
  customLlmAlias,
  customLlmEndpointIdFromAlias,
  normalizeCustomLlmBaseUrl,
  decideImageTurnRoute,
  probeCustomLlmEndpoint,
  probeCustomLlmVision,
  turnHasInlineImage,
} from '../custom-llm-runtime.js'
import type { WorkspaceCustomLlmEndpointStore, WorkspaceCustomLlmProfileRuntime } from '../db/workspace-custom-llm-endpoints.js'
import type { LLMProvider, ProviderRequest } from '@use-brian/agent-runtime/providers/types.js'
import { MutableProviderAvailability, ALIYUN_TOKEN_PLAN, QWEN_CODING_PLAN, type PersonalPlanSelector } from '@use-brian/shared/model-registry'
import { assertDeploymentKey, codingPlanBaseUrl, deploymentCredentialPool, tokenPlanBaseUrl } from '../qwen-plan-credentials.js'
import { createCodingPlan } from '../qwen-coding-plan.js'
import { resolveChatModelSelection } from '../model-resolution.js'

function toolSse(): Response {
  const events = [
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'connectionCheck', arguments: '{"ok":' } }] } }] },
    // DashScope sends an empty ID on argument continuations, not a new call.
    { choices: [{ delta: { tool_calls: [{ index: 0, id: '', function: { name: null, arguments: 'true}' } }] } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    '[DONE]',
  ]
  return new Response(events.map((event) => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`).join(''))
}

function visionSse(color: string): Response {
  const events = [
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_v', function: { name: 'describeImage', arguments: `{"color":"` } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: `${color}"}` } }] } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    '[DONE]',
  ]
  return new Response(events.map((event) => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`).join(''))
}

function textSse(): Response {
  const events = [
    { choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] },
    '[DONE]',
  ]
  return new Response(events.map((event) => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`).join(''))
}

describe('[COMP:api/custom-llm-endpoints] custom endpoint runtime', () => {
  it('normalizes an API base URL and rejects a full chat-completions URL', () => {
    expect(normalizeCustomLlmBaseUrl('http://127.0.0.1:11434/v1/')).toBe('http://127.0.0.1:11434/v1')
    expect(() => normalizeCustomLlmBaseUrl('http://127.0.0.1:11434/v1/chat/completions'))
      .toThrow('API base URL')
    expect(customLlmEndpointIdFromAlias(customLlmAlias('00000000-0000-4000-8000-000000000001')))
      .toBe('00000000-0000-4000-8000-000000000001')
  })

  it('requires HTTPS only for the hosted public-network policy', () => {
    expect(() => normalizeCustomLlmBaseUrl('http://models.example.com/v1', 'public-only'))
      .toThrow('public HTTPS')
    expect(normalizeCustomLlmBaseUrl('https://models.example.com/v1/', 'public-only'))
      .toBe('https://models.example.com/v1')
    expect(normalizeCustomLlmBaseUrl('http://127.0.0.1:11434/v1', 'private-network'))
      .toBe('http://127.0.0.1:11434/v1')
  })

  it('accepts only a streamed connectionCheck tool call', async () => {
    const fetchFn = vi.fn().mockResolvedValue(toolSse())
    const result = await probeCustomLlmEndpoint({
      baseUrl: 'http://model.example/v1',
      modelId: 'local-model',
      apiKey: null,
    }, { fetchFn, timeoutMs: 1000 })
    expect(result.supportsTools).toBe(true)
    const [, init] = fetchFn.mock.calls[0] as [string, RequestInit]
    expect((init.headers as Record<string, string>).Authorization).toBeUndefined()
    expect(JSON.parse(init.body as string)).toMatchObject({ model: 'local-model', stream: true })
  })

  it('fails a text-only endpoint instead of saving an agent-incompatible profile', async () => {
    const body = [
      { choices: [{ delta: { content: 'connected' }, finish_reason: 'stop' }] },
      '[DONE]',
    ].map((event) => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`).join('')
    await expect(probeCustomLlmEndpoint({
      baseUrl: 'http://model.example/v1',
      modelId: 'text-only',
    }, { fetchFn: vi.fn().mockResolvedValue(new Response(body)), timeoutMs: 1000 }))
      .rejects.toMatchObject({ code: 'endpoint_tools_unsupported' })
  })

  it('resolves an explicit workspace profile to a fixed-model, text-only provider', async () => {
    const endpointId = '00000000-0000-4000-8000-000000000001'
    const runtime = {
      id: endpointId,
      endpointId,
      workspaceId: '00000000-0000-4000-8000-000000000010',
      name: 'Local',
      endpointName: 'Gateway',
      baseUrl: 'http://model.example/v1',
      apiKey: null,
      modelId: 'llama-local',
      contextWindow: 32768,
      maxOutputTokens: 4096,
      supportsTools: true,
      verifiedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    }
    const store = {
      getRuntimeSystem: vi.fn().mockResolvedValue(runtime),
      getTierRuntimeSystem: vi.fn(),
      getTierRouteSystem: vi.fn(),
    } as unknown as WorkspaceCustomLlmEndpointStore
    const fetchFn = vi.fn().mockResolvedValue(textSse())
    const resolved = await createWorkspaceCustomLlmResolver(store, { fetchFn })({
      workspaceId: runtime.workspaceId,
      requestedModel: customLlmAlias(endpointId),
    })
    expect(resolved).toMatchObject({
      selector: customLlmAlias(endpointId),
      inputTokenLimit: 32768,
      maxTokens: 4096,
      modelTier: 'standard',
      providerKeySource: 'user',
      routeKind: 'custom',
    })
    expect(store.getRuntimeSystem).toHaveBeenCalledWith({ workspaceId: runtime.workspaceId, profileId: endpointId })
    expect(store.getTierRuntimeSystem).not.toHaveBeenCalled()

    if (!resolved) throw new Error('expected a resolved custom provider')
    for await (const _chunk of resolved.provider.stream({
      model: resolved.selector,
      systemPrompt: '',
      messages: [{
        role: 'user',
        content: [
          { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
          { type: 'text', text: 'Continue.' },
        ],
      }],
    })) {
      // Drain the stream so the request body can be inspected below.
    }
    const [, init] = fetchFn.mock.calls[0] as [string, RequestInit]
    const requestBody = JSON.parse(init.body as string) as { messages: unknown; stream_options?: unknown; max_tokens?: number }
    expect(JSON.stringify(requestBody.messages)).not.toContain('image_url')
    expect(JSON.stringify(requestBody.messages)).toContain('text-only model cannot inspect it')
    expect(requestBody.stream_options).toEqual({ include_usage: true })
    expect(requestBody.max_tokens).toBe(4096)
  })

  it('resolves the assigned profile for the already-resolved Brian tier', async () => {
    const profileId = '00000000-0000-4000-8000-000000000002'
    const runtime = {
      id: profileId,
      endpointId: '00000000-0000-4000-8000-000000000001',
      workspaceId: '00000000-0000-4000-8000-000000000010',
      name: 'Max',
      endpointName: 'Gateway',
      baseUrl: 'http://model.example/v1',
      apiKey: null,
      modelId: 'sol-max',
      contextWindow: 200000,
      maxOutputTokens: 32768,
      supportsTools: true,
      verifiedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    }
    const store = {
      getRuntimeSystem: vi.fn().mockResolvedValue(runtime),
      getTierRuntimeSystem: vi.fn(),
      getTierRouteSystem: vi.fn().mockResolvedValue({
        workspaceId: runtime.workspaceId,
        tier: 'max',
        profileId,
        modelAlias: null,
        updatedAt: new Date(),
      }),
    } as unknown as WorkspaceCustomLlmEndpointStore
    const resolved = await createWorkspaceCustomLlmResolver(store)({
      workspaceId: runtime.workspaceId,
      requestedTier: 'max',
    })
    expect(resolved).toMatchObject({ selector: customLlmAlias(profileId), maxTokens: 32768, modelTier: 'max' })
    expect(store.getTierRouteSystem).toHaveBeenCalledWith({ workspaceId: runtime.workspaceId, tier: 'max' })
  })

  it('uses each logical tier default even when DashScope serves every application alias', async () => {
    const workspaceId = '00000000-0000-4000-8000-000000000010'
    const mixed = new MutableProviderAvailability()
    mixed.setStaticProvider('gemini', true)
    mixed.setStaticProvider('openai-compat:dashscope-intl', true)
    mixed.setPreferredProvider('dashscope-intl')
    const profileIdForTier = (tier: string) =>
      `00000000-0000-4000-8000-00000000000${tier === 'standard' ? 1 : tier === 'pro' ? 2 : tier === 'max' ? 3 : 4}`
    const getTierRouteSystem = vi.fn().mockImplementation(async ({ tier }: { tier: string }) => ({
      workspaceId,
      tier,
      profileId: profileIdForTier(tier),
      modelAlias: null,
      updatedAt: new Date(),
    }))
    const getRuntimeSystem = vi.fn().mockImplementation(async ({ profileId }: { profileId: string }) => ({
      id: profileId,
      endpointId: '00000000-0000-4000-8000-000000000099',
      workspaceId,
      name: 'Custom model',
      endpointName: 'Gateway',
      baseUrl: 'https://model.example/v1',
      apiKey: null,
      modelId: 'custom-model',
      contextWindow: 32768,
      maxOutputTokens: 4096,
      supportsTools: true,
      verifiedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    }))
    const resolver = createWorkspaceCustomLlmResolver({
      getRuntimeSystem,
      getTierRouteSystem,
    } as unknown as WorkspaceCustomLlmEndpointStore)

    for (const tier of ['standard', 'pro', 'max', 'research'] as const) {
      const selection = resolveChatModelSelection(tier, 'max_5x', 'ok', mixed)
      expect(selection.servingModel).toBe('qwen3.7-plus')
      const runtime = await resolver({ workspaceId, requestedTier: selection.logicalTier })
      expect(runtime?.modelTier).toBe(tier)
    }
    expect(getTierRouteSystem.mock.calls.map(([arg]) => arg.tier))
      .toEqual(['standard', 'pro', 'max', 'research'])
  })

  it('retries once without streamed usage for older compatible endpoints', async () => {
    const profileId = '00000000-0000-4000-8000-000000000004'
    const runtime = {
      id: profileId, endpointId: profileId,
      workspaceId: '00000000-0000-4000-8000-000000000010',
      name: 'Legacy', endpointName: 'Gateway', baseUrl: 'https://model.example/v1',
      apiKey: null, modelId: 'legacy-model', contextWindow: 32768, maxOutputTokens: 4096,
      supportsTools: true, verifiedAt: new Date(), createdAt: new Date(), updatedAt: new Date(),
    }
    const store = {
      getRuntimeSystem: vi.fn().mockResolvedValue(runtime),
      getTierRuntimeSystem: vi.fn(),
      getTierRouteSystem: vi.fn(),
    } as unknown as WorkspaceCustomLlmEndpointStore
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(new Response('unsupported stream_options', { status: 400 }))
      .mockResolvedValueOnce(textSse())
    const resolved = await createWorkspaceCustomLlmResolver(store, { fetchFn })({
      workspaceId: runtime.workspaceId,
      requestedModel: customLlmAlias(profileId),
    })
    if (!resolved) throw new Error('expected runtime')

    for await (const _chunk of resolved.provider.stream({
      model: resolved.selector,
      systemPrompt: '',
      messages: [{ role: 'user', content: 'hello' }],
    })) { /* drain */ }

    expect(fetchFn).toHaveBeenCalledTimes(2)
    expect(JSON.parse((fetchFn.mock.calls[0]![1] as RequestInit).body as string)).toHaveProperty('stream_options')
    expect(JSON.parse((fetchFn.mock.calls[1]![1] as RequestInit).body as string)).not.toHaveProperty('stream_options')
  })

  it('uses another configured tier default for background work when Standard is unset', async () => {
    const profileId = '00000000-0000-4000-8000-000000000003'
    const runtime = {
      id: profileId,
      endpointId: profileId,
      workspaceId: '00000000-0000-4000-8000-000000000010',
      name: 'Pro gateway', endpointName: 'Gateway', baseUrl: 'https://model.example/v1',
      apiKey: null, modelId: 'pro-model', contextWindow: 100000, maxOutputTokens: 8192,
      supportsTools: true, verifiedAt: new Date(), createdAt: new Date(), updatedAt: new Date(),
    }
    const getTierRouteSystem = vi.fn(async ({ tier }: { tier: string }) => tier === 'pro'
      ? { workspaceId: runtime.workspaceId, tier: 'pro', profileId, modelAlias: null, updatedAt: new Date() }
      : null)
    const store = {
      getRuntimeSystem: vi.fn().mockResolvedValue(runtime),
      getTierRuntimeSystem: vi.fn(),
      getTierRouteSystem,
    } as unknown as WorkspaceCustomLlmEndpointStore

    const resolved = await createWorkspaceCustomLlmResolver(store)({
      workspaceId: runtime.workspaceId,
      requestedTier: 'standard',
      allowAnyDefault: true,
    })

    expect(resolved).toMatchObject({ selector: customLlmAlias(profileId), modelTier: 'standard' })
    expect(getTierRouteSystem.mock.calls.map(([arg]) => arg.tier)).toEqual(['standard', 'pro'])
  })

  it('forces an exact managed route and disables provider substitution', async () => {
    const requests: ProviderRequest[] = []
    const managedProvider: LLMProvider = {
      name: 'routing',
      models: [],
      async *stream(request) {
        requests.push(request)
      },
      createSession(options) {
        return { send: (messages) => this.stream({ ...options, messages }) }
      },
    }
    const store = {
      getRuntimeSystem: vi.fn(),
      getTierRuntimeSystem: vi.fn(),
      getTierRouteSystem: vi.fn().mockResolvedValue({
        workspaceId: '00000000-0000-4000-8000-000000000010',
        tier: 'max',
        profileId: null,
        modelAlias: 'gpt-5.6-sol',
        updatedAt: new Date(),
      }),
    } as unknown as WorkspaceCustomLlmEndpointStore
    const resolved = await createWorkspaceCustomLlmResolver(store, { managedProvider })({
      workspaceId: '00000000-0000-4000-8000-000000000010',
      requestedTier: 'max',
    })
    expect(resolved).toMatchObject({
      selector: 'gpt-5.6-sol',
      modelTier: 'max',
      providerKeySource: 'platform',
      routeKind: 'managed',
    })
    if (!resolved) throw new Error('expected a managed route')
    for await (const _chunk of resolved.provider.stream({
      model: 'gemini-3.8-flash',
      systemPrompt: '',
      messages: [],
    })) { /* drain */ }
    expect(requests[0]).toMatchObject({
      model: 'gpt-5.6-sol',
      allowProviderFallback: false,
    })
  })

  it('leaves the internal background lane alone when managed routes are disabled', async () => {
    const store = {
      getRuntimeSystem: vi.fn(),
      getTierRuntimeSystem: vi.fn(),
      getTierRouteSystem: vi.fn().mockResolvedValue({
        workspaceId: '00000000-0000-4000-8000-000000000010',
        tier: 'standard',
        profileId: null,
        modelAlias: 'gpt-5.6-luna',
        updatedAt: new Date(),
      }),
    } as unknown as WorkspaceCustomLlmEndpointStore

    await expect(createWorkspaceCustomLlmResolver(store)({
      workspaceId: '00000000-0000-4000-8000-000000000010',
      requestedTier: 'standard',
      allowManagedRoutes: false,
    })).resolves.toBeNull()
  })
})

describe('[COMP:api/custom-llm-endpoints] endpoint vision probe', () => {
  const connection = { baseUrl: 'http://model.example/v1', modelId: 'local-model', apiKey: null }

  // The probe asks a question the prompt cannot answer: the image is a solid
  // red square and nothing in the text says so. Naming the color is therefore
  // evidence the bytes arrived AND were read.
  it('reports vision when the endpoint names the color of the probe image', async () => {
    const fetchFn = vi.fn().mockResolvedValue(visionSse('red'))
    expect(await probeCustomLlmVision(connection, { fetchFn, timeoutMs: 1000 })).toBe(true)
    const [, init] = fetchFn.mock.calls[0] as [string, RequestInit]
    expect(JSON.stringify(JSON.parse(init.body as string).messages)).toContain('image_url')
  })

  // A gateway in front of a text-only model can accept the image_url part and
  // drop it. That answers without an error, which is worse than a rejection,
  // so a wrong answer has to count as "no vision" exactly like a refusal.
  it('treats an accepted-but-unread image as no vision', async () => {
    const fetchFn = vi.fn().mockResolvedValue(visionSse('blue'))
    expect(await probeCustomLlmVision(connection, { fetchFn, timeoutMs: 1000 })).toBe(false)
  })

  it('never throws when the endpoint refuses the image', async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response('nope', { status: 400 }))
    expect(await probeCustomLlmVision(connection, { fetchFn, timeoutMs: 1000 })).toBe(false)
  })

  // Vision is an extra, never a gate: an endpoint that streams and calls tools
  // is a usable Brian model whether or not it can see.
  it('still verifies a text-only endpoint, recording it as sightless', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(toolSse())
      .mockResolvedValueOnce(new Response('no image support', { status: 400 }))
    const result = await probeCustomLlmEndpoint(connection, { fetchFn, timeoutMs: 1000 })
    expect(result).toMatchObject({ supportsTools: true, supportsVision: false })
  })

  it('carries a probed vision profile through to image_url parts on the wire', async () => {
    const profileId = '00000000-0000-4000-8000-000000000003'
    const runtime = {
      id: profileId,
      endpointId: profileId,
      workspaceId: '00000000-0000-4000-8000-000000000010',
      name: 'Seeing',
      endpointName: 'Gateway',
      baseUrl: 'http://model.example/v1',
      apiKey: null,
      modelId: 'vision-local',
      contextWindow: 32768,
      maxOutputTokens: 4096,
      supportsTools: true,
      supportsVision: true,
      verifiedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    }
    const store = {
      getRuntimeSystem: vi.fn().mockResolvedValue(runtime),
      getTierRuntimeSystem: vi.fn(),
      getTierRouteSystem: vi.fn(),
    } as unknown as WorkspaceCustomLlmEndpointStore
    const fetchFn = vi.fn().mockResolvedValue(textSse())
    const resolved = await createWorkspaceCustomLlmResolver(store, { fetchFn })({
      workspaceId: runtime.workspaceId,
      requestedModel: customLlmAlias(profileId),
    })
    expect(resolved).toMatchObject({ routeKind: 'custom', supportsVision: true })
    if (!resolved) throw new Error('expected a resolved custom provider')
    for await (const _chunk of resolved.provider.stream({
      model: resolved.selector,
      systemPrompt: '',
      messages: [{
        role: 'user',
        content: [
          { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
          { type: 'text', text: 'What is in this screenshot?' },
        ],
      }],
    })) {
      // Drain so the request body can be inspected.
    }
    const [, init] = fetchFn.mock.calls[0] as [string, RequestInit]
    const messages = JSON.stringify(JSON.parse(init.body as string).messages)
    expect(messages).toContain('image_url')
    expect(messages).not.toContain('text-only model cannot inspect it')
  })
})

describe('[COMP:api/custom-llm-endpoints] attached PDFs on a custom route', () => {
  const profileId = '00000000-0000-4000-8000-000000000041'
  const runtime = {
    id: profileId,
    endpointId: profileId,
    workspaceId: '00000000-0000-4000-8000-000000000040',
    name: 'Text only',
    endpointName: 'Gateway',
    baseUrl: 'http://model.example/v1',
    apiKey: null,
    modelId: 'text-local',
    contextWindow: 32768,
    maxOutputTokens: 4096,
    supportsTools: true,
    supportsVision: false,
    verifiedAt: new Date(),
    createdAt: new Date(),
    updatedAt: new Date(),
  }
  const pdfTurn: ProviderRequest = {
    model: customLlmAlias(profileId),
    systemPrompt: '',
    messages: [{
      role: 'user',
      content: [
        { type: 'image', mimeType: 'application/pdf', data: 'JVBERi0xLjY=', name: 'reading-guide.pdf' },
        { type: 'text', text: 'Summarise this for class tomorrow.' },
      ],
    }],
  }

  async function sentMessages(options: Parameters<typeof createWorkspaceCustomLlmResolver>[1]) {
    const store = {
      getRuntimeSystem: vi.fn().mockResolvedValue(runtime),
      getTierRuntimeSystem: vi.fn(),
      getTierRouteSystem: vi.fn(),
    } as unknown as WorkspaceCustomLlmEndpointStore
    const fetchFn = vi.fn().mockResolvedValue(textSse())
    const resolved = await createWorkspaceCustomLlmResolver(store, { ...options, fetchFn })({
      workspaceId: runtime.workspaceId,
      requestedModel: customLlmAlias(profileId),
    })
    if (!resolved) throw new Error('expected a resolved custom provider')
    for await (const _chunk of resolved.provider.stream(pdfTurn)) {
      // Drain so the request body can be inspected.
    }
    const [, init] = fetchFn.mock.calls[0] as [string, RequestInit]
    return JSON.stringify(JSON.parse(init.body as string).messages)
  }

  // 2026-09-22: a Telegram user on a BYO endpoint attached a reading guide
  // twice and was told both times that the assistant could not read it. The
  // custom route bypassed the routing provider, so the PDF never reached the
  // distiller and the adapter swapped it for a "cannot be read" note.
  it('hands the endpoint the distilled text of an attached PDF', async () => {
    const distill = vi.fn().mockResolvedValue({ text: 'Week 7: close reading of chapter two.', model: 'distiller' })
    const messages = await sentMessages({
      documentAdaptation: { distill: { configKey: 'test', distill } },
    })
    expect(distill).toHaveBeenCalledTimes(1)
    expect(messages).toContain('distilled=\\"true\\"')
    expect(messages).toContain('Week 7: close reading of chapter two.')
    expect(messages).not.toContain('cannot be read inline by this model')
  })

  it('tells the model plainly when no distiller is configured', async () => {
    const messages = await sentMessages({})
    expect(messages).toContain('no attachment-distillation backend configured')
    expect(messages).not.toContain('JVBERi0xLjY=')
  })

  // Reading a PDF needs no vision, so a PDF turn must stay on the workspace's
  // own endpoint instead of triggering the built-in image fallback.
  it('does not count a PDF as an image for the image routing policy', () => {
    expect(turnHasInlineImage([{ type: 'image', mimeType: 'application/pdf', data: 'x' }])).toBe(false)
    expect(turnHasInlineImage([{ type: 'image', mimeType: 'image/png', data: 'x' }])).toBe(true)
    expect(turnHasInlineImage([{ type: 'text', text: 'hi' }])).toBe(false)
  })
})

describe('[COMP:api/custom-llm-endpoints] image turn routing policy', () => {
  const sightless = { supportsVision: false }
  const seeing = { supportsVision: true }
  const base = { turnHasImage: true, explicitCustomSelection: false, builtInServable: true }

  it('serves on the route whenever the route can see, or the turn has no image', () => {
    expect(decideImageTurnRoute({ ...base, route: seeing })).toBe('serve_on_route')
    expect(decideImageTurnRoute({ ...base, route: sightless, turnHasImage: false })).toBe('serve_on_route')
    expect(decideImageTurnRoute({ ...base, route: null })).toBe('serve_on_route')
  })

  // The 2026-08-19 incident: every tier in the workspace routed to a
  // text-only endpoint, so refusing sent the user to a model picker where
  // every entry lands back on the same endpoint. There was a built-in model
  // available the whole time.
  it('falls back to a built-in model for a tier-routed workspace', () => {
    expect(decideImageTurnRoute({ ...base, route: sightless })).toBe('fall_back_to_builtin')
  })

  // Answering on a model the user just declined for this message is a worse
  // answer than saying why the one they picked cannot be used.
  it('refuses when the user picked this endpoint for this very message', () => {
    expect(decideImageTurnRoute({ ...base, route: sightless, explicitCustomSelection: true }))
      .toBe('refuse')
  })

  // A self-host whose only configured model IS the endpoint. Falling back
  // would hand the turn to a provider that is not there.
  it('refuses when there is no built-in model to fall back to', () => {
    expect(decideImageTurnRoute({ ...base, route: sightless, builtInServable: false }))
      .toBe('refuse')
  })

  it('never refuses a sighted route, whatever else is true', () => {
    expect(decideImageTurnRoute({
      route: seeing, turnHasImage: true, explicitCustomSelection: true, builtInServable: false,
    })).toBe('serve_on_route')
  })
})

// ── Endpoint failure fallback (migration 491) ──────────────────
// byo-llm-key.md -> "Endpoint failure fallback". The wrapper's own behavior is
// covered by [COMP:providers/endpoint-fallback]; what matters here is the
// WIRING: that the opt-in actually gates it, that the state object the turn
// owner reads is written, and that the platform provider is only reachable
// with consent.

function fallbackRuntime(overrides: Partial<WorkspaceCustomLlmProfileRuntime> = {}): WorkspaceCustomLlmProfileRuntime {
  const endpointId = '00000000-0000-4000-8000-000000000031'
  return {
    id: endpointId,
    endpointId,
    workspaceId: '00000000-0000-4000-8000-000000000030',
    name: 'Max',
    endpointName: 'hosted-gateway',
    baseUrl: 'https://model.example/v1',
    apiKey: null,
    modelId: 'sol-high',
    contextWindow: 32768,
    maxOutputTokens: 4096,
    supportsTools: true,
    supportsVision: false,
    fallbackToDefaultOnFailure: false,
    verifiedAt: new Date(),
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  }
}

function platformProvider(text: string): LLMProvider {
  return {
    name: 'platform',
    models: ['gemini-pro'],
    async *stream(request: ProviderRequest) {
      yield { type: 'message_start' as const, model: request.model }
      yield { type: 'text_delta' as const, text }
      yield { type: 'message_end' as const, stopReason: 'end_turn' as const, usage: { inputTokens: 1, outputTokens: 1 } }
    },
    createSession() {
      throw new Error('not used')
    },
  }
}

async function drain(stream: AsyncIterable<{ type: string }>): Promise<string[]> {
  const seen: string[] = []
  for await (const chunk of stream) seen.push(chunk.type)
  return seen
}

describe('[COMP:api/custom-llm-endpoints] personal Coding Plan', () => {
  const owner = { workspaceId: 'workspace', userId: 'member' }
  const key = 'sk-sp-fictional'
  const request: ProviderRequest = { model: QWEN_CODING_PLAN.selector, systemPrompt: '', messages: [{ role: 'user', content: 'hi' }] }
  function setup(selector: PersonalPlanSelector = QWEN_CODING_PLAN.selector) {
    const fetchFn = vi.fn<typeof fetch>()
    const store = { plan: selector, load: vi.fn().mockResolvedValue(key), connected: vi.fn(), save: vi.fn(), remove: vi.fn() }
    return { fetchFn, store, plan: createCodingPlan(store, { fetchFn }) }
  }

  it.each([
    [QWEN_CODING_PLAN.selector, 'https://coding-intl.dashscope.aliyuncs.com/v1'],
    [ALIYUN_TOKEN_PLAN.selector, 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'],
  ] as const)('requires streamed tools before replace; pins %s endpoint, redirect policy, wire and accounting model', async (selector, base) => {
    const { fetchFn, store, plan } = setup(selector)
    store.load.mockResolvedValueOnce(null)
    expect(await plan.resolve(owner)).toBeNull()
    fetchFn.mockResolvedValueOnce(toolSse()).mockResolvedValueOnce(textSse()).mockResolvedValueOnce(textSse())
    await plan.connect(owner, key)
    await expect(plan.connect(owner, key + '-replacement')).rejects.toThrow()
    expect(store.save).toHaveBeenCalledExactlyOnceWith(owner, key)
    expect(JSON.parse(String(fetchFn.mock.calls[0]![1]?.body))).toMatchObject({ enable_thinking: false })
    const model = await plan.resolve(owner)
    const starts = []
    for await (const chunk of model!.stream({ ...request, model: selector })) if (chunk.type === 'message_start') starts.push(chunk.model)
    expect(starts).toEqual([selector])
    for (const [url, init] of fetchFn.mock.calls) {
      expect(url).toBe(`${base}/chat/completions`)
      expect(init?.redirect).toBe('error')
      expect(JSON.parse(String(init?.body))).toMatchObject({ model: QWEN_CODING_PLAN.model, stream: true })
    }
    expect(new Headers(fetchFn.mock.calls[2]![1]?.headers).get('authorization')).toBe(`Bearer ${key}`)
  })

  it.each([[401, 'endpoint_auth_failed'], [403, 'endpoint_access_denied'], [404, 'endpoint_model_missing'],
    [429, 'endpoint_limited'], [200, 'endpoint_invalid_response']] as const)('reports a safe reason for Beijing verification failure (%s)', async (status, code) => {
    const { fetchFn, store, plan } = setup(ALIYUN_TOKEN_PLAN.selector)
    fetchFn.mockResolvedValueOnce(new Response(`data: ${key}\n\n`, { status }))
    const error = await plan.connect(owner, key).catch((err: Error) => err)
    expect(error).toMatchObject({ code })
    expect(String(error)).not.toContain(key)
    expect(store.save).not.toHaveBeenCalled()
  })

  it('does not replace a key after an interrupted, duplicated or malformed verification call', async () => {
    const { fetchFn, store, plan } = setup()
    const call = { index: 0, id: 'probe', function: { name: 'connectionCheck', arguments: '{"ok":true}' } }
    const frame = (calls: object[], finish_reason?: string) =>
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: calls }, finish_reason }] })}\n\n`
    for (const data of [frame([call]), frame([call], 'length'), frame([call]) + `data: {"error":"${key}"}\n\n`,
      frame([call, { ...call, index: 1, id: 'duplicate', function: { ...call.function, arguments: '' } }], 'tool_calls'),
      frame([call]) + frame([{ index: 0, id: 'changed', function: { arguments: '' } }], 'tool_calls'),
      frame([call]) + `data: ${key}\n\n` + frame([], 'tool_calls'),
      frame([call], 'tool_calls') + `data: ${key}`,
      frame([call], 'tool_calls') + frame([call], 'tool_calls'),
      frame([call, { ...call, id: 'duplicate', function: { name: 'connectionCheck' } }], 'tool_calls'),
      frame([call, { index: 1, function: { arguments: '' } }], 'tool_calls'),
      frame([{ ...call, index: undefined }], 'tool_calls'),
      frame([{ ...call, function: { ...call.function, arguments: key } }], 'tool_calls')]) {
      fetchFn.mockResolvedValueOnce(new Response(data))
      const failure = await plan.connect(owner, key).catch((err: Error) => err)
      expect(failure).toBeInstanceOf(Error)
      expect(String((failure as Error).cause)).not.toContain(key)
    }
    expect(store.save).not.toHaveBeenCalled()
  })

  it('discards transport diagnostics and invalid usage without retrying the request', async () => {
    const { fetchFn, plan } = setup()
    const model = (await plan.resolve(owner))!
    fetchFn.mockRejectedValueOnce(new Error(key, { cause: key }))
      .mockResolvedValueOnce(new Response(new ReadableStream({ start(controller) { controller.error(new Error(key)) } })))
      .mockResolvedValueOnce(new Response(`data: {"usage":{"completion_tokens":"${key}"}}\n\n`))
    for (const reason of ['request failed', 'stream read failed', 'invalid token usage']) {
      const failure = await drain(model.stream(request)).catch((err: Error) => err)
      expect(String(failure)).toContain(reason)
      expect(String(failure)).not.toContain(key)
      expect((failure as Error).cause).toBeUndefined()
    }
    expect(fetchFn).toHaveBeenCalledTimes(3)
  })

  it('never falls back on subscription quota or leaks reflected errors in HTTP/SSE diagnostics', async () => {
    const { fetchFn, plan } = setup()
    const error = { message: `week allocated quota exceeded ${key}`, code: key }
    fetchFn.mockResolvedValueOnce(Response.json({ error }, { status: 429 }))
      .mockResolvedValueOnce(new Response(`data: ${JSON.stringify({ error })}\n\n`))
      .mockResolvedValueOnce(new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: 'partial' } }] })}\n\ndata: ${JSON.stringify({ error })}\n\n`))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const logError = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const model = (await plan.resolve(owner))!
      for (const [reason, cause] of [['HTTP 429', undefined], ['error', 'redacted']] as const) {
        const failure = await drain(model.stream(request)).catch((err: Error) => err)
        expect(failure).toBeInstanceOf(Error)
        expect(String(failure)).toContain(reason)
        expect(String(failure)).not.toContain(key)
        expect((failure as Error).cause).toBe(cause)
      }
      expect(await drain(model.stream(request))).toContain('text_delta')
      expect(logError).toHaveBeenCalledTimes(2)
      expect(JSON.stringify([warn.mock.calls, logError.mock.calls])).not.toContain(key)
      expect(fetchFn).toHaveBeenCalledTimes(3)
    } finally { warn.mockRestore(); logError.mockRestore() }
  })
})

describe('[COMP:api/custom-llm-endpoints] subscription credential boundaries', () => {
  const key = 'sk-sp-fictional'
  it('checks deployment keys and rotated credentials on every lease', async () => {
    const lease = { credentialId: 'one', provider: 'dashscope', source: 'managed' as const, secret: 'sk-normal', recordSpend: vi.fn() }
    const resolve = vi.fn().mockResolvedValueOnce(lease).mockResolvedValueOnce({ ...lease, secret: key })
    const pool = deploymentCredentialPool({ resolve })!
    expect(() => assertDeploymentKey(` ${key} `)).toThrow('deployment provider key')
    await expect(pool.resolve('dashscope', key)).rejects.toThrow('deployment provider key')
    expect(resolve).not.toHaveBeenCalled()
    await expect(pool.resolve('dashscope')).resolves.toBe(lease)
    await expect(pool.resolve('dashscope')).rejects.toThrow('deployment provider key')
  })

  it.each([tokenPlanBaseUrl, 'https://gateway.example/v1'])('probes and runs %s without a built-in plan', async baseUrl => {
    const profile = fallbackRuntime({ baseUrl, apiKey: key, modelId: 'qwen3.7-plus' })
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(toolSse())
      .mockResolvedValueOnce(visionSse('red')).mockResolvedValueOnce(textSse())
    await expect(probeCustomLlmEndpoint(profile, { fetchFn })).resolves.toMatchObject({ supportsTools: true, supportsVision: true })
    const store = { getRuntimeSystem: vi.fn().mockResolvedValue(profile) } as unknown as WorkspaceCustomLlmEndpointStore
    const route = await createWorkspaceCustomLlmResolver(store, { fetchFn })({
      workspaceId: profile.workspaceId, requestedModel: customLlmAlias(profile.id),
    })
    expect(route?.routeKind).toBe('custom')
    await drain(route!.provider.stream({ model: route!.selector, systemPrompt: '', messages: [{ role: 'user', content: 'hi' }] }))
    expect(fetchFn).toHaveBeenCalledTimes(3)
    for (const [url, init] of fetchFn.mock.calls) {
      expect(url).toBe(`${baseUrl}/chat/completions`)
      expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${key}`)
      expect(JSON.parse(init?.body as string).model).toBe(profile.modelId)
      expect(init?.redirect).toBe('error')
    }
  })
})

describe('[COMP:api/custom-llm-endpoints] subscription quota fallback', () => {
  const paidId = '00000000-0000-4000-8000-000000000032'
  const primary = fallbackRuntime({ apiKey: 'plan', quotaFallbackProfileId: paidId })
  const paid = fallbackRuntime({ id: paidId, endpointId: paidId, baseUrl: 'https://paid.example/v1',
    apiKey: 'metered', maxOutputTokens: 1024, quotaFallbackProfileId: primary.id })
  const request: ProviderRequest = { model: 'gemini-pro', systemPrompt: '', messages: [{ role: 'user', content: 'hi' }] }
  async function setup(fetchFn: typeof fetch, allowFailureFallback = true, backup = paid) {
    const store = {
      getRuntimeSystem: vi.fn().mockResolvedValueOnce(primary).mockResolvedValueOnce(backup),
    } as unknown as WorkspaceCustomLlmEndpointStore
    const resolved = await createWorkspaceCustomLlmResolver(store, { fetchFn })({
      workspaceId: primary.workspaceId, requestedModel: customLlmAlias(primary.id), allowFailureFallback,
    })
    if (!resolved) throw new Error('missing profile')
    return resolved
  }
  const quota = (period: string) => Response.json({ error: { message: `${period} allocated quota exceeded` } }, { status: 429 })

  it.each(['hour', 'week', 'month'])('uses the paid profile on %s exhaustion and retries primary on the next call', async period => {
    const fetchFn = vi.fn().mockResolvedValueOnce(quota(period)).mockResolvedValueOnce(textSse()).mockResolvedValueOnce(textSse())
    const route = await setup(fetchFn)
    const models: string[] = []
    for (let i = 0; i < 2; i++) {
      for await (const chunk of route.provider.stream(request)) if (chunk.type === 'message_start') models.push(chunk.model)
    }
    expect(models).toEqual([customLlmAlias(paidId), customLlmAlias(primary.id)])
    expect(fetchFn.mock.calls.map(([url, init]) => [url, new Headers(init.headers).get('authorization')])).toEqual([
      ['https://model.example/v1/chat/completions', 'Bearer plan'],
      ['https://paid.example/v1/chat/completions', 'Bearer metered'],
      ['https://model.example/v1/chat/completions', 'Bearer plan'],
    ])
    expect(JSON.parse(fetchFn.mock.calls[1]![1].body).max_tokens).toBe(1024)
    expect(route.providerKeySource).toBe('user')
    expect(route.fallback).toMatchObject({ used: false, quotaProfileId: paidId })
  })

  it.each(['http', 'stream'])('preserves authorized workspace quota fallback with redacted %s failures', async kind => {
    const key = 'sk-sp-fictional'
    const error = { message: `month allocated quota exceeded ${key}` }
    const store = { getRuntimeSystem: vi.fn().mockResolvedValueOnce({ ...primary, baseUrl: codingPlanBaseUrl, apiKey: key }).mockResolvedValueOnce(paid) }
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(kind === 'http' ? Response.json({ error }, { status: 429 })
      : new Response(`data: ${JSON.stringify({ error })}\n\n`)).mockResolvedValueOnce(textSse())
    const logger = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const route = await createWorkspaceCustomLlmResolver(store as unknown as WorkspaceCustomLlmEndpointStore, { fetchFn })({
        workspaceId: primary.workspaceId, requestedModel: customLlmAlias(primary.id), allowFailureFallback: true,
      })
      await drain(route!.provider.stream(request))
      expect(route!.fallback.quotaProfileId).toBe(paidId)
      expect(fetchFn.mock.calls[0]![1]?.redirect).toBe('error')
      expect(new Headers(fetchFn.mock.calls[1]![1]?.headers).get('authorization')).toBe('Bearer metered')
      expect(JSON.stringify(logger.mock.calls)).not.toContain(key)
    } finally { logger.mockRestore() }
  })

  it('keeps the primary usable if backup credentials cannot be read', async () => {
    const fetchFn = vi.fn().mockResolvedValueOnce(textSse())
    const store = { getRuntimeSystem: vi.fn().mockResolvedValueOnce(primary).mockRejectedValueOnce(new Error('key unavailable')) }
    const route = await createWorkspaceCustomLlmResolver(store as unknown as WorkspaceCustomLlmEndpointStore, { fetchFn })({
      workspaceId: primary.workspaceId, requestedModel: customLlmAlias(primary.id), allowFailureFallback: true,
    })
    await drain(route!.provider.stream(request))
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(fetchFn.mock.calls[0]![0]).toContain('model.example')
  })

  it('returns to the plan mid-session with complete tool history after an SSE quota error', async () => {
    const fetchFn = vi.fn().mockResolvedValueOnce(new Response('data: {"error":{"message":"week allocated quota exceeded"}}\n\n'))
      .mockResolvedValueOnce(toolSse()).mockResolvedValueOnce(textSse())
    const route = await setup(fetchFn)
    const session = route.provider.createSession({ model: request.model, systemPrompt: '' })
    await drain(session.send(request.messages))
    await drain(session.send([{ role: 'user', content: [{ type: 'tool_result', name: 'connectionCheck', toolUseId: 'call_1', content: 'done' }] }]))
    expect(fetchFn.mock.calls[2]![0]).toContain('model.example')
    expect(JSON.parse(fetchFn.mock.calls[2]![1].body).messages).toMatchObject([
      { role: 'user' }, { role: 'assistant', tool_calls: [{ id: 'call_1' }] }, { role: 'tool', tool_call_id: 'call_1' },
    ])
  })

  it.each(['usage', 'concurrency', 'unknown'])('does not bill for %s throttling', async period => {
    const fetchFn = vi.fn().mockResolvedValueOnce(quota(period))
    const route = await setup(fetchFn)
    await expect(drain(route.provider.stream(request))).rejects.toThrow('HTTP 429')
    expect(fetchFn).toHaveBeenCalledTimes(1)
  })

  it('does not use an incompatible target, run in background, or chain a failed backup', async () => {
    for (const [enabled, backup, calls] of [
      [true, { ...paid, modelId: 'other' }, 1],
      [true, { ...paid, apiKey: 'sk-sp-fictional' }, 2],
      [true, { ...paid, baseUrl: codingPlanBaseUrl, apiKey: 'sk-sp-other' }, 2],
      [true, { ...paid, apiKey: ' plan ' }, 1],
      [true, { ...paid, apiKey: null }, 1],
      [false, paid, 1], [true, paid, 2],
    ] as const) {
      const fetchFn = vi.fn().mockImplementation(() => quota('hour'))
      const route = await setup(fetchFn, enabled, backup)
      await expect(drain(route.provider.stream(request))).rejects.toThrow('HTTP 429')
      expect(fetchFn).toHaveBeenCalledTimes(calls)
      expect(route.fallback.quotaProfileId).toBeUndefined()
    }
  })
})

describe('[COMP:api/custom-llm-endpoints] endpoint failure fallback', () => {
  it('fails the turn when the connection has not opted in', async () => {
    const runtime = fallbackRuntime()
    const store = {
      getRuntimeSystem: vi.fn().mockResolvedValue(runtime),
      getTierRuntimeSystem: vi.fn(),
      getTierRouteSystem: vi.fn(),
    } as unknown as WorkspaceCustomLlmEndpointStore
    const managedProvider = platformProvider('platform answer')
    const managedSpy = vi.spyOn(managedProvider, 'stream')
    const fetchFn = vi.fn().mockResolvedValue(new Response('tunnel down', { status: 530 }))

    const resolved = await createWorkspaceCustomLlmResolver(store, { fetchFn, managedProvider })({
      workspaceId: runtime.workspaceId,
      requestedModel: customLlmAlias(runtime.id),
      allowFailureFallback: true,
    })
    if (!resolved) throw new Error('expected a resolved custom provider')

    expect(resolved.fallback.enabled).toBe(false)
    await expect(drain(resolved.provider.stream({
      model: 'gemini-max',
      systemPrompt: '',
      messages: [{ role: 'user', content: 'hi' }],
    }))).rejects.toThrow('HTTP 530')
    expect(managedSpy).not.toHaveBeenCalled()
    expect(resolved.fallback.used).toBe(false)
    expect(resolved.providerKeySource).toBe('user')
  })

  it('stays off for a lane that did not claim it, even with the connection opted in', async () => {
    // Fail-closed: a lane inherits the fallback only by asking, because the
    // fallback is only permissible where the reader can be TOLD it happened.
    // Background classifiers, consolidation and auto-titles have no reader.
    const runtime = fallbackRuntime({ fallbackToDefaultOnFailure: true })
    const store = {
      getRuntimeSystem: vi.fn().mockResolvedValue(runtime),
      getTierRuntimeSystem: vi.fn(),
      getTierRouteSystem: vi.fn(),
    } as unknown as WorkspaceCustomLlmEndpointStore
    const managedProvider = platformProvider('platform answer')
    const managedSpy = vi.spyOn(managedProvider, 'stream')
    const fetchFn = vi.fn().mockResolvedValue(new Response('tunnel down', { status: 530 }))

    const resolved = await createWorkspaceCustomLlmResolver(store, { fetchFn, managedProvider })({
      workspaceId: runtime.workspaceId,
      requestedModel: customLlmAlias(runtime.id),
    })
    if (!resolved) throw new Error('expected a resolved custom provider')

    expect(resolved.fallback.enabled).toBe(false)
    await expect(drain(resolved.provider.stream({
      model: 'gemini-max',
      systemPrompt: '',
      messages: [{ role: 'user', content: 'hi' }],
    }))).rejects.toThrow('HTTP 530')
    expect(managedSpy).not.toHaveBeenCalled()
  })

  it('serves the turn on the platform model once the admin opts in, and records it', async () => {
    const runtime = fallbackRuntime({ fallbackToDefaultOnFailure: true })
    const store = {
      getRuntimeSystem: vi.fn().mockResolvedValue(runtime),
      getTierRuntimeSystem: vi.fn(),
      getTierRouteSystem: vi.fn(),
    } as unknown as WorkspaceCustomLlmEndpointStore
    const managedProvider = platformProvider('platform answer')
    const managedSpy = vi.spyOn(managedProvider, 'stream')
    const fetchFn = vi.fn().mockResolvedValue(new Response('tunnel down', { status: 530 }))

    const resolved = await createWorkspaceCustomLlmResolver(store, { fetchFn, managedProvider })({
      workspaceId: runtime.workspaceId,
      requestedModel: customLlmAlias(runtime.id),
      allowFailureFallback: true,
    })
    if (!resolved) throw new Error('expected a resolved custom provider')

    expect(resolved.fallback.enabled).toBe(true)
    expect(resolved.providerKeySource).toBe('user')
    const seen = await drain(resolved.provider.stream({
      model: 'gemini-max',
      systemPrompt: '',
      messages: [{ role: 'user', content: 'hi' }],
    }))

    expect(seen).toEqual(['message_start', 'text_delta', 'message_end'])
    // The resolved Brian serving alias travels through untouched, so the
    // platform side routes the tier it would have served anyway.
    expect(managedSpy.mock.calls[0]?.[0]?.model).toBe('gemini-max')
    // What the turn owner reads to announce, log, and bill the turn.
    expect(resolved.fallback).toMatchObject({ used: true, reason: 'http_status', status: 530, endpointName: 'hosted-gateway' })
    // Derived, so every one of the ~20 usage-recording sites that reads this
    // field at record time bills the fallback turn as platform capacity. Left
    // at 'user' it would be free platform serving.
    expect(resolved.providerKeySource).toBe('platform')
  })

  it('stays off when no platform provider is configured to fall back to', async () => {
    const runtime = fallbackRuntime({ fallbackToDefaultOnFailure: true })
    const store = {
      getRuntimeSystem: vi.fn().mockResolvedValue(runtime),
      getTierRuntimeSystem: vi.fn(),
      getTierRouteSystem: vi.fn(),
    } as unknown as WorkspaceCustomLlmEndpointStore
    const fetchFn = vi.fn().mockResolvedValue(new Response('tunnel down', { status: 530 }))

    const resolved = await createWorkspaceCustomLlmResolver(store, { fetchFn })({
      workspaceId: runtime.workspaceId,
      requestedModel: customLlmAlias(runtime.id),
      allowFailureFallback: true,
    })
    if (!resolved) throw new Error('expected a resolved custom provider')

    expect(resolved.fallback.enabled).toBe(false)
    await expect(drain(resolved.provider.stream({
      model: 'gemini-max',
      systemPrompt: '',
      messages: [{ role: 'user', content: 'hi' }],
    }))).rejects.toThrow('HTTP 530')
  })
})

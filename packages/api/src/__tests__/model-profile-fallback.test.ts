import { describe, expect, it, vi } from 'vitest'
import type { LLMProvider, ProviderRequest } from '@use-brian/agent-runtime/providers/types.js'
import { QWEN_CODING_PLAN, registryRow } from '@use-brian/shared/model-registry'
import { deploymentFallback } from '../model-profile-fallback.js'
import { createProfileFallbackResolver, createWorkspaceCustomLlmResolver } from '../custom-llm-runtime.js'
import { createCodingPlan, createWorkspaceTokenPlan } from '../qwen-coding-plan.js'
import type { WorkspaceCustomLlmEndpointStore } from '../db/workspace-custom-llm-endpoints.js'
import { captureTurnUsageBilling, type TurnUsageRow } from '../turn/billing.js'

const request = { model: 'primary', systemPrompt: '', messages: [{ role: 'user', content: 'Hi' }] } satisfies ProviderRequest
const workspaceId = 'workspace'
const userId = 'subscriber'
const dashboard = new Set(['gemini', 'openai-compat:dashscope-intl', 'anthropic', 'openai-codex'])
const stream = vi.fn(async function* (input: ProviderRequest) {
  yield { type: 'message_start' as const, model: input.model }
  yield { type: 'text_delta' as const, text: 'answer' }
})
const deployment: LLMProvider = { name: 'platform', models: [], stream, createSession() { throw new Error('unused') } }
async function run(provider: LLMProvider) {
  for await (const _chunk of provider.stream(request)) { /* drain */ }
}

describe('[COMP:api/custom-llm-endpoints] deployment availability', () => {
  it('excludes pool-only, unregistered, blank, disabled and OAuth credentials', () => {
    expect(deploymentFallback({}, dashboard, deployment)).toBeUndefined()
    expect(deploymentFallback({ GEMINI_API_KEY: '   ', ANTHROPIC_API_KEY: 'disabled' }, dashboard, deployment)).toBeUndefined()
    expect(deploymentFallback({ GEMINI_API_KEY: 'key' }, new Set(['openai-codex']), deployment)).toBeUndefined()
  })
  it.each([
    [{ GEMINI_API_KEY: 'key' }, 'gemini'], [{ VERTEX_PROJECT_ID: 'project' }, 'gemini'],
    [{ DASHSCOPE_API_KEY: 'key' }, 'openai-compat:dashscope-intl'],
    [{ ANTHROPIC_API_KEY: 'key', FALLBACK_PROVIDER_ENABLED: true }, 'anthropic'],
  ] as const)('binds an exact environment route for %j', async (env, expected) => {
    const resolve = deploymentFallback(env, dashboard, deployment)!
    await run(resolve('standard', false)!)
    const actual = stream.mock.calls.at(-1)![0]
    expect(actual.allowProviderFallback).toBe(false)
    const row = registryRow(actual.model)!
    expect(row.provider).toBe(expected)
    expect(actual).toMatchObject({ inputTokenLimit: row.contextWindow, maxTokens: row.maxOutput })
    if (expected === 'openai-compat:dashscope-intl') expect(resolve('pro', true)).toBeUndefined()
  })
})

describe('[COMP:api/custom-llm-endpoints] dedicated subscriptions', () => {
  it.each(['personal','workspace'])('binds only the authorized %s policy and sends each credential to its own provider', async kind => {
    const secret = 'sk-sp-only-for-plan'
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(kind === 'workspace'
      ? new Response('data: {"error":{"message":"week allocated quota exceeded"}}\n\n')
      : Response.json({ error: { message: `month allocated quota exceeded ${secret}` } }, { status: 403 }))
    const storage = { plan: QWEN_CODING_PLAN.selector, load: vi.fn().mockResolvedValue(secret), connected: vi.fn(), save: vi.fn(), remove: vi.fn() }
    const target = { id: 'backup', workspaceId, baseUrl: 'https://paid.example/v1', apiKey: 'different-key',
      verifiedAt: new Date(), supportsTools: true, contextWindow: 8192, maxOutputTokens: 512, modelId: 'different-model' }
    const selector = kind === 'personal' ? QWEN_CODING_PLAN.selector : 'aliyun-token-plan:qwen3.7-max'
    const store = { getRuntimeSystem: vi.fn().mockResolvedValue(target),
      getTierRouteSystem: vi.fn().mockResolvedValue({ modelAlias: selector }) } as unknown as WorkspaceCustomLlmEndpointStore
    const backupFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response('busy', { status: 503 }))
    const readFallback = vi.fn().mockResolvedValue({ fallbackProfileId: target.id, useDeployment: true })
    const options = { readFallback, fetchFn: backupFetch, resolveDeployment: () => deployment }
    const owner = { workspaceId, selector, ...(kind === 'personal' && { subscriberId: userId }) }
    const route = kind === 'personal'
      ? await createProfileFallbackResolver(store, options)(owner, (await createCodingPlan(storage, { fetchFn }).resolve({ workspaceId, userId }))!, 'standard', false)
      : (await createWorkspaceCustomLlmResolver(store, { ...options, resolveTokenPlan: createWorkspaceTokenPlan(storage, { fetchFn }).resolve })(
        { workspaceId, requestedTier: 'pro', allowFailureFallback: true }))!
    await run(route.provider)
    expect(readFallback).toHaveBeenCalledExactlyOnceWith(owner)
    expect(new Headers(fetchFn.mock.calls[0]![1]?.headers).get('authorization')).toBe(`Bearer ${secret}`)
    expect(backupFetch.mock.calls[0]?.[0]).toBe('https://paid.example/v1/chat/completions')
    expect(new Headers(backupFetch.mock.calls[0]![1]?.headers).get('authorization')).toBe('Bearer different-key')
    expect(route.fallback).toMatchObject({ deployment: { status: 503 }, serving: 'deployment' })
    expect(JSON.stringify([route.fallback, stream.mock.calls.at(-1), backupFetch.mock.calls])).not.toContain(secret)
  })

  it('charges only the deployment round when a tool follow-up returns to a subscription', async () => {
    const rows: TurnUsageRow[] = []
    const settle = captureTurnUsageBilling({ metadata: { userId, assistantId: 'a', sessionId: 's', source: 'included', modelTier: 'standard' },
      costPolicy: 'calculate', recordUsage: async row => { rows.push(row) } }, () => 'user')
    const spend = (model: string, inputTokens: number) => ({ model, totalUsage: { inputTokens, outputTokens: inputTokens } })
    await settle(spend('qwen-coding-plan', 30), [
      { spend: spend('qwen-coding-plan', 10), keySource: 'user', nextTier: 'standard' },
      { spend: spend('claude-haiku-4-5', 22), keySource: 'platform', nextTier: 'standard' },
    ])
    expect(rows.map(r => [r.providerKeySource, r.inputTokens])).toEqual([['user',10],['platform',12],['user',8]])
    expect(rows.map(r => r.actualCostUsd > 0)).toEqual([false,true,false])
  })
})

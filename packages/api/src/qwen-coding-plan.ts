/** Separate credentials and fixed transports for personal and workspace subscriptions. */
import { createOpenAICompatProvider } from '@use-brian/agent-runtime/providers/openai-compat.js'
import { wrapProvider } from '@use-brian/agent-runtime/providers/wrappers.js'
import { wrapDocumentAdaptation, type DocumentDistillPort, type DistillateCachePort } from '@use-brian/agent-runtime/providers/document-adaptation.js'
import { ALIYUN_TOKEN_PLAN, QWEN_CODING_PLAN, registryRow } from '@use-brian/shared/model-registry'
import { codingPlanBaseUrl, tokenPlanBaseUrl } from './qwen-plan-credentials.js'
import { probeStreamingTools } from './custom-llm-runtime.js'
import type { createCodingPlanStore, Subscriber } from './db/personal-qwen-coding-plan.js'
import type { createWorkspaceTokenPlanStore } from './db/workspace-aliyun-token-plan.js'
import { tokenPlanModel } from './aliyun-token-plan.js'

export type CodingPlan = ReturnType<typeof createCodingPlan>

type Options = { fetchFn?: typeof fetch; distill?: DocumentDistillPort; cache?: DistillateCachePort }

function providerFor(plan: { selector: string; model: string }, baseURL: string, apiKey: string, options: Options) {
  return createOpenAICompatProvider({
    label: plan.selector,
    baseURL,
    apiKey,
    wireModel: plan.model,
    recordedModel: plan.selector,
    models: [plan.selector],
    includeErrorDetail: false,
    redactDiagnostics: 'quota-only',
    supportsJsonMode: false,
    supportsVision: registryRow(plan.model)?.capabilities.vision ?? false,
    enableThinkingField: plan.model.startsWith('qwen'),
    fetchFn: (input, init) => (options.fetchFn ?? fetch)(input, { ...init, redirect: 'error' }),
  })
}

export function createWorkspaceTokenPlan(store: ReturnType<typeof createWorkspaceTokenPlanStore>, options: Options = {}) {
  return {
    connected: store.connected,
    remove: store.remove,
    async connect(admin: Subscriber, apiKey: string) {
      await probeStreamingTools(providerFor(ALIYUN_TOKEN_PLAN, tokenPlanBaseUrl, apiKey, options), 30_000, true)
      await store.save(admin, apiKey)
    },
    async resolve(workspaceId: string, selector: string) {
      const model = tokenPlanModel(selector)
      if (!model) throw new Error('Unknown Aliyun Token Plan model')
      const key = await store.load(workspaceId)
      if (!key) throw new Error('Workspace Aliyun Token Plan is disconnected')
      const provider = providerFor({ selector, model: model.apiModelId }, tokenPlanBaseUrl, key, options)
      return wrapDocumentAdaptation(wrapProvider(provider), {
        nativePdf: false, vision: true, distill: options.distill, cache: options.cache,
      })
    },
  }
}

export function createCodingPlan(store: ReturnType<typeof createCodingPlanStore>, options: Options = {}) {
  const tokenPlan = store.plan === ALIYUN_TOKEN_PLAN.selector
  const provider = (apiKey: string) => providerFor(tokenPlan ? ALIYUN_TOKEN_PLAN : QWEN_CODING_PLAN,
    tokenPlan ? tokenPlanBaseUrl : codingPlanBaseUrl, apiKey, options)
  return {
    connected: store.connected,
    remove: store.remove,
    async connect(subscriber: Subscriber, apiKey: string) {
      // A failed replacement must leave the previous credential intact.
      await probeStreamingTools(provider(apiKey), 30_000, true)
      await store.save(subscriber, apiKey)
    },
    async resolve(subscriber: Subscriber) {
      const key = await store.load(subscriber)
      if (!key) return null
      return wrapDocumentAdaptation(wrapProvider(provider(key)), {
        // As with workspace endpoints, adapt PDFs only. New images are refused
        // at admission; historical images become notes, not paid vision calls.
        nativePdf: false, vision: true, distill: options.distill, cache: options.cache,
      })
    },
  }
}

/** Personal Chat only. Deliberately not a deployment provider, tier default or workspace endpoint. */
import { createOpenAICompatProvider } from '@use-brian/agent-runtime/providers/openai-compat.js'
import { wrapProvider } from '@use-brian/agent-runtime/providers/wrappers.js'
import { wrapDocumentAdaptation, type DocumentDistillPort, type DistillateCachePort } from '@use-brian/agent-runtime/providers/document-adaptation.js'
import { ALIYUN_TOKEN_PLAN, QWEN_CODING_PLAN, registryRow } from '@use-brian/shared/model-registry'
import { codingPlanBaseUrl, tokenPlanBaseUrl } from './qwen-plan-credentials.js'
import { probeStreamingTools } from './custom-llm-runtime.js'
import type { createCodingPlanStore, Subscriber } from './db/personal-qwen-coding-plan.js'

export type CodingPlan = ReturnType<typeof createCodingPlan>

export function createCodingPlan(store: ReturnType<typeof createCodingPlanStore>, options: {
  fetchFn?: typeof fetch; distill?: DocumentDistillPort; cache?: DistillateCachePort
} = {}) {
  // Both products issue sk-sp- keys. The credential partition, never the key
  // prefix or a request-supplied URL, determines where the bearer can go.
  const tokenPlan = store.plan === ALIYUN_TOKEN_PLAN.selector
  const plan = tokenPlan ? ALIYUN_TOKEN_PLAN : QWEN_CODING_PLAN
  const provider = (apiKey: string) => createOpenAICompatProvider({
    label: plan.selector,
    baseURL: tokenPlan ? tokenPlanBaseUrl : codingPlanBaseUrl,
    apiKey,
    wireModel: plan.model,
    recordedModel: plan.selector,
    models: [plan.selector],
    includeErrorDetail: false,
    redactDiagnostics: true,
    supportsJsonMode: false,
    supportsVision: registryRow(plan.model)!.capabilities.vision,
    fetchFn: (input, init) => (options.fetchFn ?? fetch)(input, { ...init, redirect: 'error' }),
  })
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

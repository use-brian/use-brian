import { z } from 'zod'
import { MODEL_REGISTRY, chatTierDefaults, isRegistryModelAvailable, registryRow, type ChatTierKey } from '@use-brian/shared/model-registry'
import { bindExactModelProvider } from '@use-brian/agent-runtime/providers/routing.js'
import type { LLMProvider } from '@use-brian/agent-runtime/providers/types.js'
import { ensureServableModel } from './model-resolution.js'
import { canReceiveFallback, isSubscriptionKey } from './qwen-plan-credentials.js'
import type { WorkspaceCustomLlmProfileRuntime } from './db/workspace-custom-llm-endpoints.js'

export const fallbackBody = z.object({ fallbackProfileId: z.string().uuid().nullable(), useDeployment: z.boolean() }).strict()

export function compatibleBackup(target: WorkspaceCustomLlmProfileRuntime | null, workspaceId: string,
  id: string, vision: boolean, sourceId?: string | null): target is WorkspaceCustomLlmProfileRuntime {
  return !!target && target.workspaceId === workspaceId && target.id === id && target.id !== sourceId &&
    !!target.verifiedAt && target.supportsTools && (!vision || target.supportsVision) &&
    !isSubscriptionKey(target.apiKey) && canReceiveFallback(target.baseUrl)
}

/** A backup may have smaller limits than the profile that prepared the turn. */
export function withProfileLimits(provider: LLMProvider, contextWindow: number, maxOutput: number): LLMProvider {
  const limits = (input: { maxTokens?: number; inputTokenLimit?: number }) => ({
    maxTokens: Math.min(input.maxTokens ?? maxOutput, maxOutput),
    inputTokenLimit: Math.min(input.inputTokenLimit ?? contextWindow, contextWindow),
  })
  return {
    ...provider,
    stream: request => provider.stream({ ...request, ...limits(request) }),
    createSession: session => provider.createSession({ ...session, ...limits(session) }),
  }
}

/** Restrict both the capability and the final hop to registered environment
 * providers. An OAuth login or pool-only credential must not be substituted. */
export function deploymentFallback(env: { GEMINI_API_KEY?: string; VERTEX_PROJECT_ID?: string; DASHSCOPE_API_KEY?: string;
  ANTHROPIC_API_KEY?: string; FALLBACK_PROVIDER_ENABLED?: boolean; USEBRIAN_PREFERRED_PROVIDER?: string },
  registered: ReadonlySet<string>, provider: LLMProvider) {
  const keys = new Set<string>()
  if (env.GEMINI_API_KEY?.trim() || env.VERTEX_PROJECT_ID?.trim()) keys.add('gemini')
  if (env.DASHSCOPE_API_KEY?.trim()) keys.add('openai-compat:dashscope-intl')
  if (env.FALLBACK_PROVIDER_ENABLED && env.ANTHROPIC_API_KEY?.trim()) keys.add('anthropic')
  for (const key of keys) if (!registered.has(key)) keys.delete(key)
  if (!keys.size) return undefined
  const available = Object.assign(keys, { preferredProvider: env.USEBRIAN_PREFERRED_PROVIDER })
  return (tier: ChatTierKey, vision: boolean, exclude?: string) => {
    const preferred = registryRow(ensureServableModel(chatTierDefaults()[tier], available))
    // Haiku is an active outage-only row, not a menu choice. A preferred
    // text-only provider must not mask a compatible vision deployment.
    const row = [preferred, registryRow(chatTierDefaults()[tier]), registryRow('claude-haiku-4-5'),
      ...MODEL_REGISTRY.filter(candidate => candidate.menu && candidate.tier === tier),
      ...MODEL_REGISTRY.filter(candidate => candidate.menu && candidate.class !== 'background')]
      .find(candidate => candidate && candidate.status === 'active' && candidate.alias !== exclude &&
        isRegistryModelAvailable(candidate, available) && candidate.capabilities.tools && (!vision || candidate.capabilities.vision))
    return row ? withProfileLimits(bindExactModelProvider(provider, row.alias), row.contextWindow, row.maxOutput) : undefined
  }
}

import { registryRow } from '@use-brian/shared/model-registry'

// Exact Beijing text model IDs, not PAYG aliases or the provider's auto router.
// https://help.aliyun.com/zh/model-studio/token-plan-personal-overview
const models = [
  ['qwen3.7-plus', 'Qwen 3.7 Plus'], ['qwen3.7-max', 'Qwen 3.7 Max'],
  ['qwen3.6-flash', 'Qwen 3.6 Flash'], ['qwen3.8-flash', 'Qwen 3.8 Flash'],
  ['qwen3.8-max', 'Qwen 3.8 Max'], ['qwen4-max', 'Qwen 4 Max'], ['qwen4-35b-a3b', 'Qwen 4 35B A3B'],
  ['deepseek-v4-pro', 'DeepSeek V4 Pro'], ['deepseek-v4-pro-0813', 'DeepSeek V4 Pro 0813'],
  ['deepseek-v4-flash-0731', 'DeepSeek V4 Flash 0731'], ['deepseek-v4.1-flash', 'DeepSeek V4.1 Flash'],
  ['deepseek-v4.1-flash-1017', 'DeepSeek V4.1 Flash 1017'], ['deepseek-v4.1-flash-1214', 'DeepSeek V4.1 Flash 1214'],
  ['glm-5.2', 'GLM 5.2'], ['glm-5.3', 'GLM 5.3'], ['glm-5.4', 'GLM 5.4'],
] as const

export const TOKEN_PLAN_PREFIX = 'aliyun-token-plan:'
export const tokenPlanModels = models.map(([apiModelId, name]) => {
  // Cap unregistered models conservatively like a new custom endpoint.
  const row = registryRow(apiModelId)
  return { alias: TOKEN_PLAN_PREFIX + apiModelId, apiModelId, displayName: `${name} · Aliyun Token Plan`,
    provider: 'Aliyun Token Plan', contextWindow: row?.contextWindow ?? 32768, maxOutput: row?.maxOutput ?? 4096,
    capabilities: { tools: true, vision: false, thinking: true }, metered: false }
})

export function tokenPlanModel(alias: string) {
  return tokenPlanModels.find(model => model.alias === alias)
}

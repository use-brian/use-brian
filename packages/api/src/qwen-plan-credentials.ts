import type { ExternalCredentialPool } from '@use-brian/agent-runtime/providers/credential-pool.js'

/** Both subscription products use the same prefix. It identifies neither a
 * region nor an entitlement to share a credential. */
export const codingPlanBaseUrl = 'https://coding-intl.dashscope.aliyuncs.com/v1'
export const tokenPlanBaseUrl = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'

export function isSubscriptionKey(key?: string | null): boolean {
  return key?.trim().startsWith('sk-sp-') ?? false
}

export function assertDeploymentKey(key?: string): void {
  if (isSubscriptionKey(key)) throw new Error('A Qwen subscription key cannot be used as a deployment provider key.')
}

/** Check every lease, not just the one used for availability at boot. */
export function deploymentCredentialPool(pool?: ExternalCredentialPool): ExternalCredentialPool | undefined {
  if (!pool) return undefined
  return {
    async resolve(provider, fallback) {
      assertDeploymentKey(fallback)
      const lease = await pool.resolve(provider, fallback)
      assertDeploymentKey(lease?.secret)
      return lease
    },
  }
}

export function canReceiveFallback(baseUrl: string): boolean {
  return baseUrl !== codingPlanBaseUrl && baseUrl !== 'https://coding.dashscope.aliyuncs.com/v1' && baseUrl !== tokenPlanBaseUrl
}

/** Keep the separately authorized workspace Coding Plan route. Don't send
 * likely subscription secrets to third-party probes, PAYG or shared Token Plan. */
export function validWorkspaceCredential(baseUrl: string, key?: string | null): boolean {
  return !isSubscriptionKey(key) || baseUrl === codingPlanBaseUrl || baseUrl === 'https://coding.dashscope.aliyuncs.com/v1'
}

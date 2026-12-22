/** Both subscription products use the same prefix. It identifies neither a
 * region nor an entitlement to share a credential. */
export const codingPlanBaseUrl = 'https://coding-intl.dashscope.aliyuncs.com/v1'
export const tokenPlanBaseUrl = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'

export function isSubscriptionKey(key?: string | null): boolean {
  return key?.trim().startsWith('sk-sp-') ?? false
}

import { QWEN_CODING_PLAN, type PersonalPlanSelector } from '@use-brian/shared/model-registry'
import { queryWithRLS } from './client.js'
import { decryptApiKey, encryptApiKey } from './workspace-llm-provider-settings.js'

export type Subscriber = { workspaceId: string; userId: string }

/** No system reader: even on single-role installations every query binds both IDs. */
export function createCodingPlanStore(encryptionKey: Buffer, plan: PersonalPlanSelector = QWEN_CODING_PLAN.selector) {
  return {
    plan,
    async connected({ workspaceId, userId }: Subscriber) {
      const result = await queryWithRLS(userId, `SELECT 1 FROM personal_qwen_coding_plan
        WHERE workspace_id = $1 AND user_id = $2 AND plan = $3`, [workspaceId, userId, plan])
      return result.rows.length > 0
    },
    async save({ workspaceId, userId }: Subscriber, apiKey: string) {
      await queryWithRLS(userId, `INSERT INTO personal_qwen_coding_plan (workspace_id, user_id, plan, api_key_encrypted)
        VALUES ($1, $2, $3, $4) ON CONFLICT (workspace_id, user_id, plan)
        DO UPDATE SET api_key_encrypted = EXCLUDED.api_key_encrypted`, [workspaceId, userId, plan, encryptApiKey(apiKey, encryptionKey)])
    },
    async remove({ workspaceId, userId }: Subscriber) {
      await queryWithRLS(userId, `DELETE FROM personal_qwen_coding_plan WHERE workspace_id = $1 AND user_id = $2 AND plan = $3`, [workspaceId, userId, plan])
    },
    async load({ workspaceId, userId }: Subscriber) {
      const result = await queryWithRLS<{ api_key_encrypted: Buffer }>(userId, `SELECT api_key_encrypted
        FROM personal_qwen_coding_plan WHERE workspace_id = $1 AND user_id = $2 AND plan = $3`, [workspaceId, userId, plan])
      return result.rows[0] ? decryptApiKey(result.rows[0].api_key_encrypted, encryptionKey) : null
    },
  }
}

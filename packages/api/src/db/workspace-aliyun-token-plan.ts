import { query, queryWithRLS } from './client.js'
import { decryptApiKey, encryptApiKey } from './workspace-llm-provider-settings.js'

/** Workspace-only. Never inherit or promote a member's private credential. */
export function createWorkspaceTokenPlanStore(encryptionKey: Buffer) {
  return {
    async connected({ workspaceId }: { workspaceId: string }) {
      const result = await query('SELECT 1 FROM workspace_aliyun_token_plan WHERE workspace_id = $1', [workspaceId])
      return result.rows.length > 0
    },
    async save({ workspaceId, userId }: { workspaceId: string; userId: string }, key: string) {
      const result = await queryWithRLS(userId, `INSERT INTO workspace_aliyun_token_plan (workspace_id, api_key_encrypted)
        SELECT workspace_id, $3 FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 AND role IN ('owner','admin')
        ON CONFLICT (workspace_id) DO UPDATE SET api_key_encrypted = EXCLUDED.api_key_encrypted`,
      [workspaceId, userId, encryptApiKey(key, encryptionKey)])
      if (result.rowCount !== 1) throw new Error('Workspace key update denied')
    },
    async remove({ workspaceId, userId }: { workspaceId: string; userId: string }) {
      await queryWithRLS(userId, `DELETE FROM workspace_aliyun_token_plan WHERE workspace_id = $1 AND EXISTS
        (SELECT FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 AND role IN ('owner','admin'))`, [workspaceId, userId])
    },
    async load(workspaceId: string) {
      const { rows } = await query<{ api_key_encrypted: Buffer }>(
        'SELECT api_key_encrypted FROM workspace_aliyun_token_plan WHERE workspace_id = $1', [workspaceId])
      return rows[0] ? decryptApiKey(rows[0].api_key_encrypted, encryptionKey) : null
    },
  }
}

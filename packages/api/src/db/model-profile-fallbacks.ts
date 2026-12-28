import { query, queryWithRLS } from './client.js'

export type ProfileFallback = { fallbackProfileId: string | null; useDeployment: boolean }
export type FallbackOwner = { workspaceId: string; selector: string; subscriberId?: string }
const columns = `fallback_profile_id AS "fallbackProfileId", use_deployment AS "useDeployment"`

export const profileFallbackStore = {
  async list(workspaceId: string, actingUserId: string) {
    const { rows } = await queryWithRLS<ProfileFallback & { selector: string }>(actingUserId,
      `SELECT selector, ${columns} FROM model_profile_fallbacks WHERE workspace_id=$1 AND subscriber_id IS NULL`, [workspaceId])
    return Object.fromEntries(rows.map(({ selector, ...policy }) => [selector, policy]))
  },
  async read({ workspaceId, selector, subscriberId }: FallbackOwner): Promise<ProfileFallback | undefined> {
    // Personal consent is read under the original member's RLS, never through the system pool.
    if (subscriberId) return (await queryWithRLS<ProfileFallback>(subscriberId,
      `SELECT ${columns} FROM model_profile_fallbacks WHERE workspace_id=$1 AND selector=$2 AND subscriber_id=$3`,
      [workspaceId, selector, subscriberId])).rows[0]
    return (await query<ProfileFallback>(`SELECT ${columns} FROM model_profile_fallbacks
      WHERE workspace_id=$1 AND selector=$2 AND subscriber_id IS NULL`, [workspaceId, selector])).rows[0]
  },
  async save({ workspaceId, selector, subscriberId }: FallbackOwner, actingUserId: string, policy: ProfileFallback) {
    const { rows } = await queryWithRLS<ProfileFallback>(actingUserId, `INSERT INTO model_profile_fallbacks
      (workspace_id, selector, source_profile_id, subscriber_id, plan, token_workspace_id, gemini_provider, fallback_profile_id, use_deployment)
      SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9 FROM workspace_members
      WHERE workspace_id=$1 AND user_id=$10 AND (($4::uuid IS NULL AND role IN ('owner','admin')) OR user_id=$4)
      ON CONFLICT (workspace_id, selector, subscriber_id) DO UPDATE SET
        fallback_profile_id=excluded.fallback_profile_id, use_deployment=excluded.use_deployment
      RETURNING ${columns}`, [workspaceId, selector, selector.startsWith('custom:') ? selector.slice(7) : null,
      subscriberId ?? null, subscriberId ? selector : null, selector.startsWith('aliyun-token-plan:') ? workspaceId : null,
      selector.startsWith('gemini:') ? 'gemini' : null, policy.fallbackProfileId, policy.useDeployment, actingUserId])
    if (!rows[0]) throw new Error('Fallback update denied')
    return rows[0]
  },
}

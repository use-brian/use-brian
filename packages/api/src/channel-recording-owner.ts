/** [COMP:api/channel-recording] Recover only the authenticated connector of this bot. */
import type { PoolClient } from 'pg'
import { getPool } from './db/client.js'
import { sessionKindSql } from './session-kind.js'

/** Restore a missing recorder from authenticated connection provenance or the
 * original owner's completed recovery of this exact installation. A recovery
 * receipt can reconnect an existing Work epoch, never create or change one. */
export async function recoverTelegramRecordingOwner(
  integrationId: string,
  db: Pick<PoolClient, 'query'> = getPool(),
): Promise<void> {
  await db.query(`UPDATE channel_integrations ci
    SET recording_owner_user_id = wm.user_id
    FROM channels c, workspace_members wm
    WHERE ci.id=$1 AND ci.channel_id=c.id AND ci.channel_type='telegram'
      AND ci.status='active' AND c.status='active'
      AND ci.recording_owner_user_id IS NULL
      AND wm.workspace_id=c.workspace_id
      AND ((wm.user_id=ci.connected_by_user_id AND ci.connected_workspace_id=c.workspace_id
          AND ci.connected_bot_user_id=ci.bot_user_id)
        OR (ci.identity_generation=1 AND ci.connected_by_user_id IS NULL
          AND ci.connected_workspace_id IS NULL AND ci.connected_bot_user_id IS NULL
          AND wm.user_id=(
            SELECT min(r.actor_id::text)::uuid FROM channel_recording_recovery_receipts r
            LEFT JOIN channel_recording_policies p ON p.id=r.policy_id
            LEFT JOIN sessions target ON target.id=r.target_session_id
            WHERE r.snapshot->>'integrationId'=ci.id::text AND r.snapshot->>'botId'=ci.bot_user_id
              AND r.snapshot->'sourceSnapshot'->>'workspaceId'=c.workspace_id::text
            HAVING count(DISTINCT r.actor_id)=1 AND bool_or(
              p.integration_id=ci.id AND p.workspace_id=c.workspace_id AND p.bot_id=ci.bot_user_id
              AND p.owner_user_id=r.actor_id AND p.conversation_id=r.snapshot->>'conversationId'
              AND p.enabled AND p.destination='workspace' AND p.revision=1 AND p.session_id=target.id
              AND target.recording_policy_id=p.id AND target.recording_revision=p.revision
              AND target.workspace_id=c.workspace_id AND target.user_id=r.actor_id
              AND target.channel_type='telegram' AND target.channel_id=p.conversation_id
              AND ${sessionKindSql.workspaceAudience('target')} AND NOT target.recording_privacy_held
              AND target.archived_at IS NULL)
          )))`, [integrationId])
}

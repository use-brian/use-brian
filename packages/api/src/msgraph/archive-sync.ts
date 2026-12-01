// [COMP:msgraph/archive-sync] Personal Graph chat capture and its resumable page worker.
import type pg from 'pg'
import type { CanonicalIngestMessageV2 } from '@use-brian/shared'
import type { IngestSinkStore } from '../db/ingest-sink-store.js'
import type { IngestOutboxStore } from '../db/ingest-outbox-store.js'
import { MsGraphError } from './client.js'
import { MsGraphTokenError } from './token.js'
import { normalizeTeamsArchiveMessage } from './archive-message.js'

type Owner = { instanceId: string; workspaceId: string; ownerUserId: string }
export type TeamsArchiveAccount = Owner & { tenantId: string; accountId: string }
export type TeamsArchiveChat = TeamsArchiveAccount & { chatId: string }
type ChatChoice = { chatId: string; label: string; includeHistory: boolean }
export class TeamsArchiveBindingError extends Error {}
class TeamsArchiveStoreVersionError extends Error {}

async function transaction<T>(pool: pg.Pool, run: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const result = await run(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

const ownerArgs = (scope: Owner) => [scope.instanceId, scope.workspaceId, scope.ownerUserId]
const sameOwner = 'instance_id=$1 AND workspace_id=$2 AND owner_user_id=$3'
const permitted = `EXISTS (
  SELECT FROM connector_instance i JOIN workspace_members wm ON wm.user_id=i.user_id
   WHERE i.id=c.instance_id AND i.scope='user' AND i.user_id=c.owner_user_id
     AND i.provider='msgraph' AND i.connected AND wm.workspace_id=c.workspace_id
)`

export function createTeamsArchiveSelections(pool: pg.Pool) {
  return {
    async list(owner: Owner) {
      const rows = await pool.query<ChatChoice & { lastSyncAt: string | null; lastError: string | null; status: 'syncing' | 'listening' | 'error' }>(
        `SELECT chat_id AS "chatId", display_name AS label, include_history AS "includeHistory",
           to_char(last_sync_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "lastSyncAt",
           CASE WHEN NOT auth.allowed THEN 'teams_access_required' ELSE coalesce(last_error,
             CASE WHEN delivery.failed THEN 'delivery_failed' END) END AS "lastError",
           CASE WHEN NOT auth.allowed OR last_error IS NOT NULL OR delivery.failed THEN 'error'
             WHEN last_sync_at IS NULL OR next_link IS NOT NULL OR delivery.waiting THEN 'syncing' ELSE 'listening' END AS status
           FROM msgraph_archive_chats c CROSS JOIN LATERAL (SELECT ${permitted} AS allowed) auth
           LEFT JOIN LATERAL (
             SELECT bool_or(status='dead') AS failed, bool_or(status IN ('processing','pending')) AS waiting
               FROM ingest_outbox WHERE source='msgraph' AND status<>'delivered'
                 AND source_cursor->>'selectionId'=c.id::text
           ) delivery ON true WHERE ${sameOwner} ORDER BY display_name, chat_id`, ownerArgs(owner))
      return rows.rows
    },
    async add(scope: TeamsArchiveAccount, choice: ChatChoice) {
      await transaction(pool, async client => {
        const args = [...ownerArgs(scope), scope.tenantId, scope.accountId]
        // Serialize first-use and rebinding even if no account row exists yet.
        await client.query("SELECT id FROM connector_instance WHERE id=$1 AND user_id=$2 FOR UPDATE", [scope.instanceId, scope.ownerUserId])
        const bound = await client.query(`INSERT INTO msgraph_archive_accounts AS a
            (instance_id,workspace_id,owner_user_id,tenant_id,account_id)
          SELECT i.id, wm.workspace_id, i.user_id, $4, $5 FROM connector_instance i
            JOIN workspace_members wm ON wm.user_id=i.user_id AND wm.workspace_id=$2
            WHERE i.id=$1 AND i.scope='user' AND i.user_id=$3 AND i.provider='msgraph' AND i.connected
          ON CONFLICT(instance_id) DO UPDATE SET workspace_id=EXCLUDED.workspace_id,
            owner_user_id=EXCLUDED.owner_user_id,tenant_id=EXCLUDED.tenant_id,account_id=EXCLUDED.account_id
            WHERE (a.workspace_id=EXCLUDED.workspace_id AND a.owner_user_id=EXCLUDED.owner_user_id
              AND a.tenant_id=EXCLUDED.tenant_id AND a.account_id=EXCLUDED.account_id)
              OR NOT EXISTS (SELECT FROM msgraph_archive_chats WHERE instance_id=a.instance_id)
          RETURNING instance_id`, args)
        if (!bound.rowCount) throw new TeamsArchiveBindingError('Remove the previous chat selections before changing the account or workspace.')
        await client.query(`INSERT INTO msgraph_archive_chats
          (instance_id,workspace_id,owner_user_id,tenant_id,account_id,chat_id,display_name,include_history)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
          ON CONFLICT(instance_id,chat_id) DO NOTHING`, [...args, choice.chatId, choice.label, choice.includeHistory])
      })
    },
    async remove(owner: Owner, chatId: string) {
      await pool.query(`DELETE FROM msgraph_archive_chats WHERE ${sameOwner} AND chat_id=$4`, [...ownerArgs(owner), chatId])
    },
  }
}

type Lease = TeamsArchiveChat & {
  id: string; lease: string; nextLink: string | null; modifiedSince: Date | null
  floor: Date | null; deleteId: string | null; deleteObservedAt: string | null
}
type SyncDeps = {
  pool: pg.Pool
  sinks: Pick<IngestSinkStore, 'ensureManagedLocalChatArchive'>
  outbox: Pick<IngestOutboxStore, 'enqueue'>
  endpointUrl: string
  secret: string
  fetchImpl?: typeof fetch
  readPage: (scope: TeamsArchiveChat, page: { nextLink: string | null; modifiedSince: string | null }) => Promise<{ value: unknown[]; nextLink: string | null }>
  readOne: (scope: TeamsArchiveChat, messageId: string) => Promise<unknown | null>
}

/** Lease one page. Advance only in the same transaction as the managed local sink's outbox writes. */
export function createTeamsArchiveSync(deps: SyncDeps) {
  const endpoint = new URL(deps.endpointUrl)
  if (endpoint.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname)) {
    throw new Error('Teams chat archive requires the local message store')
  }
  endpoint.pathname = '/append/msgraph-v1'
  const healthUrl = new URL('/health', endpoint)
  let nextHealthCheck = 0

  async function runOnce(): Promise<boolean> {
    const claim = await deps.pool.query<Lease>(`WITH candidate AS MATERIALIZED (
        SELECT c.id FROM msgraph_archive_chats c
         WHERE c.next_sync_at<=now() AND (c.lease_until IS NULL OR c.lease_until<now()) AND ${permitted}
         ORDER BY c.next_sync_at,c.id FOR UPDATE OF c SKIP LOCKED LIMIT 1
      ), leased AS (
        UPDATE msgraph_archive_chats c SET lease_id=gen_random_uuid(), lease_until=now()+interval '10 minutes',
          scan_started_at=coalesce(scan_started_at,now())
          FROM candidate WHERE c.id=candidate.id RETURNING c.*
      ) SELECT c.id,c.lease_id AS lease,c.instance_id AS "instanceId",c.workspace_id AS "workspaceId",
          c.owner_user_id AS "ownerUserId",c.tenant_id AS "tenantId",c.account_id AS "accountId",c.chat_id AS "chatId",
          c.next_link AS "nextLink", coalesce(c.last_sync_at - interval '1 minute',
            CASE WHEN NOT c.include_history THEN c.selected_at - interval '1 minute' END) AS "modifiedSince",
          CASE WHEN NOT c.include_history THEN c.selected_at END AS floor,
          d.message_id AS "deleteId", d.observed_at::text AS "deleteObservedAt"
        FROM leased c LEFT JOIN LATERAL (
          SELECT message_id,observed_at FROM msgraph_archive_deletions WHERE selection_id=c.id
          ORDER BY observed_at,message_id LIMIT 1) d ON true`)
    const job = claim.rows[0]
    if (!job) return false

    try {
      if (Date.now() >= nextHealthCheck) {
        const response = await (deps.fetchImpl ?? fetch)(healthUrl, { redirect: 'error', signal: AbortSignal.timeout(5000) })
        const health = response.ok && await response.json() as { teams_chat_archive?: string }
        if (!health || health.teams_chat_archive !== 'v1') throw new TeamsArchiveStoreVersionError()
        nextHealthCheck = Date.now() + 60_000
      }
      let nextLink: string | null = null
      let values: unknown[]
      if (job.deleteId && job.deleteObservedAt) {
        const current = await deps.readOne(job, job.deleteId)
        if (current !== null && (!current || typeof current !== 'object' || !('id' in current) || current.id !== job.deleteId)) {
          throw new Error('Graph returned another message during deletion reconciliation')
        }
        const observed = new Date(job.deleteObservedAt).toISOString()
        values = [current ?? { id: job.deleteId, chatId: job.chatId, createdDateTime: observed, deletedDateTime: observed }]
      } else {
        const page = await deps.readPage(job, { nextLink: job.nextLink, modifiedSince: job.modifiedSince?.toISOString() ?? null })
        nextLink = page.nextLink
        values = page.value
      }
      const messages = values.map(item => normalizeTeamsArchiveMessage(item, job))
        .filter(item => !job.floor || Date.parse(item.sent_at) >= job.floor.getTime())
      await transaction(deps.pool, async client => {
        const current = await client.query(`SELECT c.id FROM msgraph_archive_chats c
           WHERE c.id=$1 AND c.lease_id=$2 AND ${permitted} FOR UPDATE`, [job.id, job.lease])
        if (!current.rowCount) return
        if (messages.length) {
          const sink = await deps.sinks.ensureManagedLocalChatArchive({
            connectorInstanceId: job.instanceId, workspaceId: job.workspaceId, endpointUrl: endpoint.href, secret: deps.secret,
          }, client)
          await enqueueMessages(client, job, sink.id, messages)
        }
        if (job.deleteId) {
          await client.query(`DELETE FROM msgraph_archive_deletions WHERE selection_id=$1 AND message_id=$2 AND observed_at=$3`,
            [job.id, job.deleteId, job.deleteObservedAt])
          await client.query(`UPDATE msgraph_archive_chats SET next_sync_at=now(),lease_id=NULL,lease_until=NULL,last_error=NULL WHERE id=$1`, [job.id])
        } else {
          await client.query(`UPDATE msgraph_archive_chats SET next_link=$2, lease_id=NULL,lease_until=NULL,last_error=NULL,
             last_sync_at=CASE WHEN $2::text IS NULL THEN scan_started_at ELSE last_sync_at END,
             scan_started_at=CASE WHEN $2::text IS NULL THEN NULL ELSE scan_started_at END,
             next_sync_at=CASE WHEN $2::text IS NULL THEN now()+interval '1 minute' ELSE now() END
             WHERE id=$1`, [job.id, nextLink])
        }
      })
    } catch (error) {
      // An expired continuation must restart from the last COMPLETED scan,
      // including the initial unbounded history walk. Retries converge in the store.
      const status = error instanceof MsGraphError ? error.status : 0
      const reset = job.nextLink !== null && !job.deleteId && [400, 404, 410].includes(status)
      const needsAccess = [401, 403, 404, 409].includes(status) || (error instanceof MsGraphTokenError && error.isInvalidGrant)
      const reason = error instanceof TeamsArchiveStoreVersionError ? 'message_store_upgrade_required'
        : needsAccess ? 'teams_access_required'
        : 'sync_retry'
      await deps.pool.query(`UPDATE msgraph_archive_chats SET lease_id=NULL,lease_until=NULL,
         next_link=CASE WHEN $3 THEN NULL ELSE next_link END, last_error=$4,
         next_sync_at=now()+interval '1 minute' WHERE id=$1 AND lease_id=$2`, [job.id, job.lease, reset, reason])
    }
    return true
  }

  // Bound each relay payload (8 MiB sidecar body limit) without limiting the
  // number of Graph pages that a conversation can eventually archive.
  async function enqueueMessages(client: pg.PoolClient, job: Lease, sinkId: string, messages: CanonicalIngestMessageV2[]) {
    let batch: CanonicalIngestMessageV2[] = []
    let bytes = 0
    const enqueue = () => deps.outbox.enqueue({
      sinkId, connectorInstanceId: job.instanceId, workspaceId: job.workspaceId, ownerUserId: job.ownerUserId,
      source: 'msgraph', messages: batch, sourceCursor: { chatId: job.chatId, selectionId: job.id },
    }, client)
    for (const message of messages) {
      const size = Buffer.byteLength(JSON.stringify(message))
      if (batch.length && bytes + size > 4 * 1024 * 1024) {
        await enqueue()
        batch = []
        bytes = 0
      }
      batch.push(message)
      bytes += size
    }
    if (batch.length) await enqueue()
  }
  return { runOnce }
}

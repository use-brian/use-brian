import { createHash, createHmac, randomUUID } from 'node:crypto'
import { Router } from 'express'
import { z } from 'zod'
import { getPool } from '../db/client.js'
import { teamsChatId } from './archive-graph.js'

const subscriptionsUrl = 'https://graph.microsoft.com/v1.0/subscriptions'
const subscriptionLifetimeMs = 48 * 60 * 60 * 1000
const batchLimit = 8

type Account = {
  instanceId: string
  workspaceId: string
  ownerUserId: string
  tenantId: string
  accountId: string
}
type Job = Account & {
  selectionId: string
  chatId: string
  subscriptionId: string | null
  expiresAt: Date | null
  selected: boolean
  lease: string
}
type Options = {
  notificationUrl: string
  credentialKey: Buffer
  getAccessToken: (account: Account) => Promise<string>
  fetchImpl?: typeof fetch
}
const digest = (value: string) => createHash('sha256').update(value).digest('hex')

async function claimJob(): Promise<Job | undefined> {
  const result = await getPool().query<Job>(`
    WITH candidate AS (
      SELECT s.selection_id, c.id IS NOT NULL AS selected
      FROM msgraph_archive_subscriptions s LEFT JOIN msgraph_archive_chats c ON c.id=s.selection_id
      WHERE s.retry_at<=now() AND (s.lease_until IS NULL OR s.lease_until<=now())
        AND (s.renew_at<=now() OR c.id IS NULL)
      ORDER BY s.retry_at, s.selection_id LIMIT 1 FOR UPDATE OF s SKIP LOCKED
    )
    UPDATE msgraph_archive_subscriptions s SET lease=$1, lease_until=now()+interval '2 minutes'
    FROM candidate c WHERE s.selection_id=c.selection_id
    RETURNING s.selection_id AS "selectionId", s.instance_id AS "instanceId",
      s.workspace_id AS "workspaceId", s.owner_user_id AS "ownerUserId",
      s.tenant_id AS "tenantId", s.account_id AS "accountId", s.chat_id AS "chatId",
      s.subscription_id AS "subscriptionId", s.expires_at AS "expiresAt", c.selected, s.lease
  `, [randomUUID()])
  return result.rows[0]
}

class SubscriptionRequestError extends Error {
  constructor(readonly status: number, readonly retryMs: number) {
    super(`Teams archive subscription request returned ${status}`)
  }
}

const remoteSubscription = z.object({
  id: z.string().min(1).max(256),
  expirationDateTime: z.string().refine(s => Number.isFinite(Date.parse(s))),
})
const listedSubscription = remoteSubscription.extend({ resource: z.string(), notificationUrl: z.string() })

async function maintainJob(job: Job, opts: Options) {
  const deleteLocal = () => getPool().query(
    'DELETE FROM msgraph_archive_subscriptions WHERE selection_id=$1 AND lease=$2', [job.selectionId, job.lease],
  )
  // A disconnected account can no longer revoke remotely. Its finite Graph
  // lifetime is authoritative and the absent selection already fences capture.
  if (!job.selected && (!job.expiresAt || +new Date(job.expiresAt) <= Date.now())) {
    await deleteLocal()
    return
  }

  const token = await opts.getAccessToken(job)
  const request = async (url: string, method: string, body?: object): Promise<Response> => {
    const res = await (opts.fetchImpl ?? fetch)(url, {
      method, redirect: 'error', signal: AbortSignal.timeout(12_000),
      headers: { Authorization: `Bearer ${token}`, ...(body && { 'Content-Type': 'application/json' }) },
      ...(body && { body: JSON.stringify(body) }),
    })
    if (!res.ok) {
      const header = res.headers.get('retry-after')?.trim()
      const seconds = header && /^\d+$/.test(header) ? Number(header) : 0
      const retryMs = seconds > 0 ? seconds * 1000 : header ? Date.parse(header) - Date.now() : 0
      throw new SubscriptionRequestError(res.status, Number.isFinite(retryMs) ? retryMs : 0)
    }
    return res
  }
  const resource = `/chats/${encodeURIComponent(job.chatId)}/messages`
  const callback = new URL(opts.notificationUrl)
  callback.searchParams.set('selection', job.selectionId)
  const notificationUrl = callback.toString()
  const expirationDateTime = new Date(Date.now() + subscriptionLifetimeMs).toISOString()

  async function findExisting() {
    let page: string | undefined = subscriptionsUrl
    for (let i = 0; page && i < 10; i++) {
      const url = new URL(page)
      if (url.origin !== 'https://graph.microsoft.com' || url.pathname !== '/v1.0/subscriptions' ||
        url.username || url.password) throw new Error('Unexpected subscription continuation')
      const list = z.object({ value: z.array(listedSubscription), '@odata.nextLink': z.string().optional() })
        .parse(await (await request(url.href, 'GET')).json())
      const match = list.value.find(item => item.notificationUrl === notificationUrl &&
        decodeURIComponent(item.resource.replace(/^\//, '')) === `chats/${job.chatId}/messages`)
      if (match) return match
      page = list['@odata.nextLink']
    }
    return null
  }

  if (!job.selected && !job.subscriptionId) {
    // A POST may have succeeded just before a timeout or process death. Find
    // that registration by our unique callback and revoke it on deselection.
    const existing = await findExisting()
    if (existing) {
      try { await request(`${subscriptionsUrl}/${encodeURIComponent(existing.id)}`, 'DELETE') }
      catch (err) {
        if (!(err instanceof SubscriptionRequestError) || (err.status !== 404 && err.status !== 410)) throw err
      }
    }
    await deleteLocal()
    return
  }

  if (job.subscriptionId) {
    const url = `${subscriptionsUrl}/${encodeURIComponent(job.subscriptionId)}`
    try {
      if (!job.selected) {
        await request(url, 'DELETE')
        await deleteLocal()
        return
      }
      const renewed = remoteSubscription.parse(await (await request(url, 'PATCH', { expirationDateTime })).json())
      await saveRemote(job, renewed)
      return
    } catch (err) {
      if (!(err instanceof SubscriptionRequestError) || (err.status !== 404 && err.status !== 410)) throw err
      if (!job.selected) await deleteLocal()
      else await getPool().query(`UPDATE msgraph_archive_subscriptions SET subscription_id=NULL,
        expires_at=NULL, lease=NULL, lease_until=NULL, renew_at=now(), retry_at=now() WHERE selection_id=$1 AND lease=$2`,
      [job.selectionId, job.lease])
      return
    }
  }

  const clientState = createHmac('sha256', opts.credentialKey)
    .update(`msgraph-chat-archive-v1\0${job.selectionId}`).digest('base64url')
  // Publish the verifier before POST: Graph may deliver the first notification
  // before returning the subscription id, or the create response may be lost.
  const active = await getPool().query(`UPDATE msgraph_archive_subscriptions s SET state_digest=$3, expires_at=$4
    WHERE selection_id=$1 AND lease=$2 AND EXISTS (SELECT 1 FROM msgraph_archive_chats WHERE id=s.selection_id)
    RETURNING selection_id`, [job.selectionId, job.lease, digest(clientState), expirationDateTime])
  if (!active.rows.length) return
  try {
    const res = await request(subscriptionsUrl, 'POST', {
      changeType: 'created,updated,deleted', resource, notificationUrl,
      lifecycleNotificationUrl: notificationUrl, includeResourceData: false, expirationDateTime, clientState,
    })
    await saveRemote(job, remoteSubscription.parse(await res.json()))
  } catch (err) {
    if (!(err instanceof SubscriptionRequestError) || err.status !== 409) throw err
    // Duplicate creates return 409. Adopt only our exact callback generation,
    // which also identifies its original clientState after a process restart.
    const match = await findExisting()
    if (!match) throw err
    await saveRemote(job, match)
  }
}

async function saveRemote(job: Job, remote: z.infer<typeof remoteSubscription>) {
  await getPool().query(`UPDATE msgraph_archive_subscriptions SET subscription_id=$3, expires_at=$4,
    renew_at=$4::timestamptz-interval '6 hours', retry_at=now(), lease=NULL, lease_until=NULL
    WHERE selection_id=$1 AND lease=$2`, [job.selectionId, job.lease, remote.id, remote.expirationDateTime])
}

/** Call periodically on the worker; separate leases allow multiple replicas. */
export async function reconcileTeamsArchiveSubscriptions(opts: Options): Promise<void> {
  const url = new URL(opts.notificationUrl)
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw new Error('Teams archive notifications require a public HTTPS callback')
  }
  await getPool().query(`INSERT INTO msgraph_archive_subscriptions
    (selection_id,instance_id,workspace_id,owner_user_id,tenant_id,account_id,chat_id)
    SELECT id,instance_id,workspace_id,owner_user_id,tenant_id,account_id,chat_id FROM msgraph_archive_chats c
    WHERE NOT EXISTS(SELECT 1 FROM msgraph_archive_subscriptions s WHERE s.selection_id=c.id)
    ON CONFLICT(selection_id) DO NOTHING`)
  for (let i = 0; i < batchLimit; i++) {
    const job = await claimJob()
    if (!job) break
    try {
      await maintainJob(job, opts)
    } catch (err) {
      // Data polling continues independently. Avoid logging tokens or upstream
      // bodies, which can contain notification URLs and customer identities.
      const retryMs = Math.max(60_000, err instanceof SubscriptionRequestError ? err.retryMs : 0)
      console.warn('[msgraph] archive subscription maintenance failed', err instanceof SubscriptionRequestError ? err.status : 'unavailable')
      await getPool().query(`UPDATE msgraph_archive_subscriptions
        SET retry_at=now()+$3::double precision*interval '1 millisecond', lease=NULL, lease_until=NULL
        WHERE selection_id=$1 AND lease=$2`, [job.selectionId, job.lease, retryMs])
    }
  }
}

const eventSchema = z.object({
  subscriptionId: z.string().min(1).max(256).regex(/^[A-Za-z0-9_-]+$/), tenantId: z.string().uuid(),
  clientState: z.string().min(1).max(128),
  changeType: z.enum(['created','updated','deleted']).optional(),
  lifecycleEvent: z.enum(['reauthorizationRequired','subscriptionRemoved','missed']).optional(),
  resource: z.string().max(4096).optional(),
})

function resourceIds(resource: string) {
  const match = /^\/?chats\('([^']+)'\)\/messages\('([^']+)'\)$/i.exec(resource) ??
    /^\/?chats\/([^/]+)\/messages\/([^/?#]+)$/i.exec(resource)
  if (!match) return null
  try {
    const chat = teamsChatId.parse(decodeURIComponent(match[1]!))
    const message = teamsChatId.parse(decodeURIComponent(match[2]!))
    return { chat, message }
  } catch { return null }
}

export function createTeamsArchiveWebhook(): Router {
  const router = Router()
  router.post('/', async (req, res) => {
    if (typeof req.query.validationToken === 'string' && req.query.validationToken.length <= 4096) {
      res.set('X-Content-Type-Options', 'nosniff').type('text/plain').status(200).send(req.query.validationToken)
      return
    }
    const generation = z.string().uuid().safeParse(req.query.selection)
    const batch = z.object({ value: z.array(z.unknown()).max(1000) }).safeParse(req.body)
    if (!generation.success || !batch.success) { res.sendStatus(400); return }
    const events = batch.data.value.flatMap(raw => {
      const parsed = eventSchema.safeParse(raw)
      if (!parsed.success) return []
      const event = parsed.data
      const ids = event.resource ? resourceIds(event.resource) : null
      if (!event.lifecycleEvent && (!event.changeType || !ids)) return []
      return [{
        subscription: event.subscriptionId, tenant: event.tenantId, digest: digest(event.clientState),
        kind: event.lifecycleEvent ?? event.changeType, chat: ids?.chat, message: ids?.message,
      }]
    })
    if (events.length) {
      try {
        // Single transaction for the whole Graph batch. Tenant, secret and
        // subscription identify the sender. A still-live selection authorizes
        // every wake/delete; an old generation cannot target a reselected chat.
        await getPool().query(`WITH authorized AS MATERIALIZED (
          SELECT s.selection_id, n.kind, n.message FROM msgraph_archive_subscriptions s
          JOIN msgraph_archive_chats c ON c.id=s.selection_id
          JOIN jsonb_to_recordset($2::jsonb)
            AS n(subscription text,tenant text,digest text,kind text,chat text,message text)
            ON n.digest=s.state_digest AND lower(n.tenant)=lower(s.tenant_id)
            AND (n.subscription=s.subscription_id OR (s.subscription_id IS NULL AND n.kind IN ('created','updated','deleted')))
            AND (n.chat=c.chat_id OR n.kind IN ('missed','reauthorizationRequired','subscriptionRemoved'))
          WHERE s.selection_id=$1 FOR KEY SHARE OF c
        ), removed AS (
          INSERT INTO msgraph_archive_deletions(selection_id,message_id)
          SELECT DISTINCT selection_id,message FROM authorized WHERE kind='deleted'
          ON CONFLICT(selection_id,message_id) DO UPDATE SET observed_at=now()
        ), lifecycle AS (
          SELECT selection_id, bool_or(kind='subscriptionRemoved') AS removed FROM authorized
          WHERE kind IN ('subscriptionRemoved','reauthorizationRequired') GROUP BY selection_id
        ), renew AS (
          UPDATE msgraph_archive_subscriptions s SET subscription_id=CASE WHEN l.removed THEN NULL ELSE s.subscription_id END,
            renew_at=now(), retry_at=now(), lease=NULL, lease_until=NULL
          FROM lifecycle l WHERE s.selection_id=l.selection_id
        ) UPDATE msgraph_archive_chats c SET next_sync_at=least(c.next_sync_at,now())
          WHERE c.id IN (SELECT selection_id FROM authorized)`, [generation.data, JSON.stringify(events)])
      } catch { res.sendStatus(503); return }
    }
    res.sendStatus(202)
  })
  return router
}

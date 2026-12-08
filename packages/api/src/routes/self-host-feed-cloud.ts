import {createLocalLinkedInCloud} from '../content-planning/linkedin-cloud.js'
import { feedOutputProjection, type FeedSavedCanonical } from '../content-planning/projection.js'
import {withFeedTransaction} from '../db/feed-collaboration-store.js'
/**
 * Local API for linking an OSS Feed to paid hosted provider capabilities.
 *
 * [COMP:api/self-host-feed-cloud-link]
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { Router, type Request, type Response } from 'express'
import { query } from '../db/client.js'
import { z } from 'zod'
import { getUserAssistant } from '../db/users.js'
import { getWorkspaceMembershipSystem } from '../db/workspace-store.js'
import type {
  FeedCloudLink,
  SelfHostFeedCloudLinkStore,
} from '../db/self-host-feed-cloud-link-store.js'
import type { SavedContentDraft } from '../db/content-planning-store.js'

type CloudFetch = typeof fetch

export type SelfHostFeedCloudRouteOptions = {
  cloudBaseUrl: string
  localAppUrl: string
  store: SelfHostFeedCloudLinkStore
  fetchImpl?: CloudFetch
}

function cloudBase(raw: string): string {
  const url = new URL(raw)
  return url.toString().replace(/\/$/, '')
}

async function requireWorkspaceMember(
  userId: string | undefined,
  workspaceId: string,
  res: Response,
  admin: boolean | "draft" = false,
): Promise<boolean> {
  if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return false }
  const membership = await getWorkspaceMembershipSystem(userId, workspaceId)
  if (!membership) {
    res.status(403).json({ error: 'Not a member of this workspace.' })
    return false
  }
  if (admin && membership.role !== 'owner' && membership.role !== 'admin' && (admin !== 'draft' || !membership.canDraft)) {
    res.status(403).json({ error: admin === 'draft' ? 'Workspace draft permission is required.' : 'Workspace admin access is required.' })
    return false
  }
  return true
}

async function visibleFeedAssistant(userId: string, assistantId: string, workspaceId?: string) {
  if (!z.string().uuid().safeParse(assistantId).success) return null
  const assistant = await getUserAssistant(userId, assistantId)
  return assistant?.workspaceId && (!workspaceId || workspaceId === assistant.workspaceId)
    && assistant.kind === 'app' && assistant.appType === 'distribution' && assistant.clearance === 'public' ? assistant : null
}

async function memberLink(userId: string, workspaceId: string, link: FeedCloudLink | null) {
  return link && await visibleFeedAssistant(userId, link.assistantId, workspaceId) ? link : null
}

export function publicFeedCloudLink(link: FeedCloudLink | null) {
  if (!link) return { state: 'unlinked' as const }
  return {
    state: link.status,
    assistantId: link.assistantId,
    userCode: link.userCode,
    verificationUrl: link.verificationUrl,
    expiresAt: link.expiresAt?.toISOString() ?? null,
    hostedWorkspaceName: link.hostedWorkspaceName,
    plan: link.hostedPlan,
    entitlements: link.entitlements,
    lastCheckedAt: link.lastCheckedAt?.toISOString() ?? null,
    error: link.lastError,
    disclosure: {
      sendsPostContent: true,
      sendsAccountMetadata: true,
      sendsCompanyBrain: false,
    },
  }
}

export function selfHostFeedCloudRoutes(
  options: SelfHostFeedCloudRouteOptions,
): Router {
  const router = Router()
  const fetchImpl = options.fetchImpl ?? fetch
  const base = cloudBase(options.cloudBaseUrl)
  const localOrigin = new URL(options.localAppUrl).origin

  router.get('/:workspaceId/status', async (req, res) => {
    if (!(await requireWorkspaceMember(req.userId, req.params.workspaceId, res))) return
    res.json(publicFeedCloudLink(await memberLink(req.userId!, req.params.workspaceId, await options.store.get(req.params.workspaceId))))
  })

  router.post('/:workspaceId/start', async (req, res) => {
    const { workspaceId } = req.params
    if (!(await requireWorkspaceMember(req.userId, workspaceId, res, true))) return
    const assistantId = req.body?.assistantId
    if (typeof assistantId !== 'string') {
      res.status(400).json({ error: 'assistantId is required.' })
      return
    }
    const assistant = await visibleFeedAssistant(req.userId!, assistantId, workspaceId)
    if (!assistant) { res.status(404).json({ error: 'Feed assistant unavailable.' }); return }
    const pending = await options.store.get(workspaceId)
    if (pending && pending.assistantId !== assistantId && !(await memberLink(req.userId!, workspaceId, pending))) {
      res.status(403).json({error: 'Cloud Link unavailable.'}); return
    }
    if (
      pending?.status === 'pending'
      && pending.assistantId === assistantId
      && !!pending.expiresAt
      && pending.expiresAt.getTime() > Date.now()
    ) {
      res.json(publicFeedCloudLink(pending))
      return
    }
    const workspace = await query<{ name: string }>('SELECT name FROM workspaces WHERE id=$1', [workspaceId])
    if (!workspace.rows[0]) { res.status(404).json({ error: 'Workspace not found.' }); return }

    const deviceSecret = randomBytes(32).toString('base64url')
    const installationId = randomUUID()
    let response: globalThis.Response
    try {
      response = await fetchImpl(`${base}/api/self-host-feed/link/device`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          deviceSecretHash: createHash('sha256').update(deviceSecret).digest('hex'),
          localInstallationId: installationId,
          localWorkspaceId: workspaceId,
          localWorkspaceName: workspace.rows[0].name,
          localAssistantId: assistant.id,
          localAssistantName: assistant.name,
          localOrigin,
        }),
        signal: AbortSignal.timeout(10_000),
      })
    } catch (error) {
      console.error('[self-host-feed-cloud] device request failed:', error)
      res.status(502).json({ error: 'Could not reach the Use Brian cloud service.' })
      return
    }
    const body = await response.json().catch(() => ({})) as Record<string, unknown>
    if (!response.ok) {
      res.status(response.status >= 500 ? 502 : response.status).json({
        error: typeof body.error === 'string' ? body.error : 'Cloud Link request failed.',
      })
      return
    }
    if (
      typeof body.deviceCode !== 'string'
      || typeof body.userCode !== 'string'
      || typeof body.verificationUrl !== 'string'
      || typeof body.expiresAt !== 'string'
    ) {
      res.status(502).json({ error: 'Cloud Link service returned an invalid response.' })
      return
    }
    const link = await options.store.savePending({
      workspaceId,
      assistantId,
      installationId,
      cloudBaseUrl: base,
      localOrigin,
      deviceCode: body.deviceCode,
      deviceSecret,
      userCode: body.userCode,
      verificationUrl: body.verificationUrl,
      expiresAt: new Date(body.expiresAt),
      createdBy: req.userId!,
    })
    if (!link) { res.status(403).json({error: 'Cloud Link unavailable.'}); return }
    res.status(201).json(publicFeedCloudLink(link))
  })

  router.post('/:workspaceId/poll', async (req, res) => {
    const { workspaceId } = req.params
    if (!(await requireWorkspaceMember(req.userId, workspaceId, res, true))) return
    const record = await options.store.getWithCredential(workspaceId)
    if (!record?.link.deviceCode || !record.credential.deviceSecret || !(await memberLink(req.userId!, workspaceId, record.link))) {
      res.status(409).json({ error: 'There is no pending Cloud Link request.' })
      return
    }
    let response: globalThis.Response
    try {
      response = await fetchImpl(`${record.link.cloudBaseUrl}/api/self-host-feed/link/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          deviceCode: record.link.deviceCode,
          deviceSecret: record.credential.deviceSecret,
        }),
        signal: AbortSignal.timeout(10_000),
      })
    } catch (error) {
      console.error('[self-host-feed-cloud] token poll failed:', error)
      res.status(502).json({ error: 'Could not reach the Use Brian cloud service.' })
      return
    }
    const body = await response.json().catch(() => ({})) as Record<string, unknown>
    if (response.status === 202) {
      res.status(202).json(publicFeedCloudLink(record.link))
      return
    }
    if (response.status === 402) {
      await options.store.markPlanRequired(workspaceId, typeof body.plan === 'string' ? body.plan : undefined, record.link.installationId)
      res.status(402).json({ error: body.error, code: 'CLOUD_PLAN_REQUIRED' })
      return
    }
    if (!response.ok || !linkedTokenBody(body)) {
      const message = typeof body.error === 'string' ? body.error : 'Cloud Link approval failed.'
      await options.store.markError(workspaceId, message, record.link.installationId)
      res.status(response.status >= 500 ? 502 : response.status).json({ error: message, code: body.code })
      return
    }
    await options.store.markLinked({
      workspaceId,
      installationId: record.link.installationId,
      accessToken: body.accessToken,
      hostedLinkId: body.linkId,
      hostedWorkspaceId: body.hostedWorkspaceId,
      hostedWorkspaceName: body.hostedWorkspaceName,
      hostedAssistantId: body.hostedAssistantId,
      hostedAssistantName: body.hostedAssistantName,
      hostedPlan: body.plan,
      entitlements: body.entitlements,
    })
    res.json(publicFeedCloudLink(await memberLink(req.userId!, workspaceId, await options.store.get(workspaceId))))
  })

  router.delete('/:workspaceId', async (req, res) => {
    const { workspaceId } = req.params
    if (!(await requireWorkspaceMember(req.userId, workspaceId, res, true))) return
    const record = await options.store.getWithCredential(workspaceId)
    const link = await memberLink(req.userId!, workspaceId, record?.link ?? await options.store.get(workspaceId))
    if (!link) { res.json({ ok: true, state: 'unlinked' }); return }
    if (record?.credential.accessToken) {
      try {
        await fetchImpl(`${record.link.cloudBaseUrl}/api/self-host-feed/gateway/link`, {
          method: 'DELETE',
          headers: { authorization: `Bearer ${record.credential.accessToken}` },
          signal: AbortSignal.timeout(5_000),
        })
      } catch (error) {
        console.warn('[self-host-feed-cloud] remote revoke unavailable:', error)
      }
    }
    await options.store.remove(workspaceId, link.installationId)
    res.json({ ok: true, state: 'unlinked' })
  })

  return router
}

export function selfHostFeedManagedDistributionRoutes(
  options: Pick<SelfHostFeedCloudRouteOptions, 'store' | 'fetchImpl'>,
): Router {
  const router = Router()
  const fetchImpl = options.fetchImpl ?? fetch

  router.param('assistantId', async (req, res, next, id: string) => {
    if (!req.userId) { res.sendStatus(401); return }
    const assistant = await visibleFeedAssistant(req.userId, id)
    if (!assistant) { res.status(404).json({error: 'Feed assistant unavailable.'}); return }
    res.locals.feedAssistant = assistant
    next()
  })

  const forward = async (req: Request, res: Response, next: () => void) => {
    if (!req.userId) { res.sendStatus(401); return }
    const workspaceId: string = res.locals.feedAssistant?.workspaceId ?? req.params.workspaceId
    const requiredRole = req.method === 'PUT' ? 'draft' : ['PATCH','DELETE'].includes(req.method)
    if (!(await requireWorkspaceMember(req.userId, workspaceId, res, requiredRole))) return
    const target = await options.store.getWithCredential(workspaceId)
    if (!target) { next(); return }
    if (req.params.workspaceId) {
      if (!(await memberLink(req.userId, workspaceId, target.link))) {
        res.json({purpose: 'member-assistant-profiles', profiles: []}); return
      }
    } else if (target.link.assistantId !== req.params.assistantId) { next(); return }
    if (target.link.status === 'plan_required') {
      res.status(402).json({ error: 'A paid hosted plan is required.', code: 'CLOUD_PLAN_REQUIRED' })
      return
    }
    if (!target.credential.accessToken) { next(); return }
    const headers: Record<string, string> = {
      authorization: `Bearer ${target.credential.accessToken}`,
      accept: 'application/json',
    }
    let body: string | undefined
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      headers['content-type'] = 'application/json'
      body = JSON.stringify(req.body ?? {})
    }
    let response: globalThis.Response
    try {
      response = await fetchImpl(
        `${target.link.cloudBaseUrl}/api/self-host-feed/gateway/distribution${req.url}`,
        { method: req.method, headers, body, signal: AbortSignal.timeout(30_000) },
      )
    } catch (error) {
      console.error('[self-host-feed-cloud] managed request failed:', error)
      res.status(502).json({ error: 'Managed Feed service is unavailable.', code: 'CLOUD_UNAVAILABLE' })
      return
    }
    const responseBody = await response.json().catch(() => ({})) as Record<string, unknown>
    if (response.status === 402) {
      await options.store.markPlanRequired(target.link.workspaceId, typeof responseBody.plan === 'string' ? responseBody.plan : undefined)
    } else if (response.ok) {
      const plan = response.headers.get('x-usebrian-cloud-plan')
      if (plan) {
        await options.store.touchEntitlement({
          workspaceId: target.link.workspaceId,
          plan,
          entitlements: target.link.entitlements,
        })
      }
    }
    if (response.ok && req.params.workspaceId) {
      if (responseBody.purpose !== 'member-assistant-profiles' || !Array.isArray(responseBody.profiles)) {
        res.status(403).json({error:'Managed Feed profiles unavailable.'}); return
      }
      res.json({purpose:'member-assistant-profiles', profiles:responseBody.profiles.filter(profile =>
        profile?.assistantId === target.link.assistantId && profile?.assistant?.id === target.link.assistantId)})
      return
    }
    res.status(response.status).json(responseBody)
  }

  const linkedinActor=(req:Request)=>({userId:req.userId!,assistantId:String(req.params.assistantId),sessionId:String(req.params.sessionId),kind:'user' as const})
  router.get('/:assistantId/draft-sessions/:sessionId/linkedin-deliveries',async(req,res)=>{try{if(!req.userId){res.sendStatus(401);return}res.json(await createLocalLinkedInCloud(options).status(linkedinActor(req)))}catch{res.status(409).json({code:'capability_unavailable'})}})
  router.post('/:assistantId/draft-sessions/:sessionId/linkedin-reconcile',async(req,res)=>{try{if(!req.userId){res.sendStatus(401);return}res.json(await createLocalLinkedInCloud(options).reconcile(linkedinActor(req),req.body))}catch{res.status(409).json({code:'capability_unavailable'})}})
  const manageLinkedIn=async(req:Request,res:Response)=>{if(!req.userId){res.sendStatus(401);return}try{const assistantId=String(req.params.assistantId),assistant=res.locals.feedAssistant;if(!assistant?.workspaceId||!(await requireWorkspaceMember(req.userId,assistant.workspaceId,res,true)))return;res.json(await createLocalLinkedInCloud(options).manage(assistant.workspaceId,assistantId,req.body,req.method==='DELETE'?String(req.params.destinationId):undefined))}catch{res.status(409).json({code:'capability_unavailable'})}}
  router.post('/:assistantId/linkedin/destinations',manageLinkedIn)
  router.delete('/:assistantId/linkedin/destinations/:destinationId',manageLinkedIn)
  router.get('/:assistantId/linkedin/destinations',async(req,res)=>{if(!req.userId){res.sendStatus(401);return}try{const actor={userId:req.userId,assistantId:req.params.assistantId,sessionId:'',kind:'user' as const};const assistant=res.locals.feedAssistant;if(!assistant?.workspaceId||!(await requireWorkspaceMember(req.userId,assistant.workspaceId,res)))return;const data=await createLocalLinkedInCloud(options).targets(actor,{workspaceId:assistant.workspaceId} as never);res.json(data)}catch{res.status(409).json({code:'cloud_unavailable'})}})
  router.get('/team/:workspaceId/profiles', forward)
  router.get('/:assistantId', forward)
  router.patch(['/:assistantId/threads', '/:assistantId/twitter'], forward)
  router.delete(['/:assistantId/threads', '/:assistantId/twitter'], forward)
  router.get('/:assistantId/external-post', forward)
  router.get('/:assistantId/embed-html', forward)
  router.get(['/:assistantId/threads/insights', '/:assistantId/twitter/insights'], forward)
  router.get(['/:assistantId/threads/mentions', '/:assistantId/twitter/mentions'], forward)
  router.get('/:assistantId/twitter/quotes', forward)
  router.get('/:assistantId/twitter/lists', forward)
  router.get(['/:assistantId/threads/inspiration', '/:assistantId/twitter/inspiration'], forward)
  router.put(['/:assistantId/threads/inspiration', '/:assistantId/twitter/inspiration'], forward)
  router.post(['/:assistantId/threads/inspiration/scan', '/:assistantId/twitter/inspiration/scan'], forward)
  return router
}

export function selfHostFeedOAuthRelayRoutes(
  platform: 'threads' | 'twitter' | 'linkedin',
  options: Pick<SelfHostFeedCloudRouteOptions, 'store' | 'fetchImpl'>,
): Router {
  const router = Router()
  const fetchImpl = options.fetchImpl ?? fetch
  router.get('/authorize', async (req, res) => {
    if (!req.userId) { res.status(401).json({ error: 'Unauthorized' }); return }
    const assistantId = typeof req.query.assistantId === 'string' ? req.query.assistantId : ''
    const assistant = await visibleFeedAssistant(req.userId, assistantId)
    if (!assistant?.workspaceId) { res.status(400).json({ error: 'Invalid Feed assistant.' }); return }
    if (!(await requireWorkspaceMember(req.userId, assistant.workspaceId, res, true))) return
    const record = await options.store.getWithCredential(assistant.workspaceId)
    if (!record?.credential.accessToken || record.link.status !== 'linked' || record.link.assistantId !== assistantId) {
      res.status(409).json({ error: 'Connect this Feed to a paid Use Brian workspace first.', code: 'CLOUD_LINK_REQUIRED' })
      return
    }
    const returnTo = typeof req.query.return_to === 'string' ? req.query.return_to : undefined
    const url = new URL(`/api/self-host-feed/gateway/${platform}-oauth/authorize`, record.link.cloudBaseUrl)
    url.searchParams.set('assistantId', assistantId)
    if (returnTo) url.searchParams.set('return_to', returnTo)
    if(platform==='linkedin'){url.searchParams.set('mode',String(req.query.mode??''));url.searchParams.set('consent',String(req.query.consent??''))}
    const response = await fetchImpl(url, {
      headers: { authorization: `Bearer ${record.credential.accessToken}` },
      signal: AbortSignal.timeout(10_000),
    })
    const body = await response.json().catch(() => ({}))
    res.status(response.status).json(body)
  })
  return router
}

/**
 * Managed delivery seam for the open content-planning approval route. Only
 * original, text-only post formats are automatic in v1; every other shape
 * remains honestly available in the manual ready queue.
 */
export function createSelfHostFeedCloudPublisher(options: {
  store: SelfHostFeedCloudLinkStore
  fetchImpl?: CloudFetch
  resolveAssistant?: (userId: string, assistantId: string) => Promise<{workspaceId: string | null} | null>
}) {
  const fetchImpl = options.fetchImpl ?? fetch
  const resolveAssistant = options.resolveAssistant ?? visibleFeedAssistant
  return async (
    draft: SavedContentDraft,
    context?: {userId:string;linkedinPreviewHash?:string},
  ): Promise<{ status: 'posted'; permalink?: string } | { status: 'manual'; reason: string }> => {
    if (draft.platform === 'linkedin' && context?.linkedinPreviewHash) {
      const canonical = draft.formatData.feedCanonical as FeedSavedCanonical | undefined
      if (canonical && feedOutputProjection(canonical.content, 'linkedin').manualArticle) return { status: 'manual', reason: 'format_manual_only' }
      return createLocalLinkedInCloud(options).publish({userId:context.userId,assistantId:draft.assistantId,sessionId:draft.sessionId,kind:'user'},context.linkedinPreviewHash)
    }
    if (draft.platform !== 'threads' && draft.platform !== 'twitter') {
      return { status: 'manual', reason: 'platform_manual_only' }
    }
    if (
      draft.postFormat !== 'post'
      || draft.media.length > 0
      || !!draft.replyExternalId
    ) {
      return { status: 'manual', reason: 'format_manual_only' }
    }
    const actor = context?.userId ?? draft.resolvedBy
    const assistant = actor ? await resolveAssistant(actor, draft.assistantId) : null
    if (!assistant?.workspaceId) return { status: 'manual', reason: 'workspace_missing' }
    const record = await options.store.getWithCredential(assistant.workspaceId)
    if (!record?.credential.accessToken || record.link.status !== 'linked' || record.link.assistantId !== draft.assistantId) {
      return { status: 'manual', reason: 'cloud_link_unavailable' }
    }
    const text = draft.finalText ?? draft.draftText
    const revision = createHash('sha256')
      .update(JSON.stringify({ text, topicTag: draft.topicTag }))
      .digest('hex')
      .slice(0, 24)
    const response = await fetchImpl(
      `${record.link.cloudBaseUrl}/api/self-host-feed/gateway/publish`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${record.credential.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          platform: draft.platform,
          text,
          topicTag: draft.topicTag ?? undefined,
          idempotencyKey: `draft:${draft.id}:${revision}`,
        }),
        signal: AbortSignal.timeout(30_000),
      },
    )
    const body = await response.json().catch(() => ({})) as Record<string, unknown>
    if (response.status === 402) {
      await options.store.markPlanRequired(
        assistant.workspaceId,
        typeof body.plan === 'string' ? body.plan : undefined,
      )
    }
    if (!response.ok) {
      throw new Error(typeof body.error === 'string' ? body.error : 'Managed publish failed.')
    }
    return {
      status: 'posted',
      ...(typeof body.permalink === 'string' ? { permalink: body.permalink } : {}),
    }
  }
}

function linkedTokenBody(body: Record<string, unknown>): body is Record<string, unknown> & {
  accessToken: string
  linkId: string
  hostedWorkspaceId: string
  hostedWorkspaceName: string
  hostedAssistantId: string
  hostedAssistantName: string
  plan: string
  entitlements: Record<string, boolean>
} {
  return [
    body.accessToken,
    body.linkId,
    body.hostedWorkspaceId,
    body.hostedWorkspaceName,
    body.hostedAssistantId,
    body.hostedAssistantName,
    body.plan,
  ].every((value) => typeof value === 'string')
    && !!body.entitlements
    && typeof body.entitlements === 'object'
    && !Array.isArray(body.entitlements)
}

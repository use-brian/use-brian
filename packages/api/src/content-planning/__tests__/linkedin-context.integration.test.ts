import { randomUUID } from 'node:crypto'
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { FeedLinkedInContext } from '@use-brian/shared'
import express from 'express'
import request from 'supertest'
import { getAppPool, getPool } from '../../db/client.js'
import { postWorkingCopiesStore } from '../../db/post-working-copies.js'
import { authSessionStore } from '../../db/auth-session-store.js'
import { createTokens } from '../../auth/jwt.js'
import { requireAuth } from '../../auth/middleware.js'
import { contentPlanningRoutes } from '../../routes/content-planning.js'
import { feedCollaborationRoutes } from '../../routes/feed-collaboration.js'
import { postWorkingCopiesRoutes } from '../../routes/post-working-copies.js'
import { executeFeedCommands, getFeedCollaboration, type FeedActor } from '../../db/feed-collaboration-store.js'
import { confirmFeedPost, listFeedConfirmations } from '../confirmation.js'
import { buildFeedCollaborationTools } from '../collaboration-tools.js'
import { setFeedLinkedInTargetAuthority } from '../linkedin-authority.js'
import { importLegacyFeed, projectFeedLinkedIn, proposeFeedReplacement } from '@use-brian/doc-model'
import { feedOutputProjection } from '../projection.js'
const url = new URL(process.env.DATABASE_URL ?? 'postgresql://invalid/absent')
if (!process.env.BRIAN_ASSURANCE_TOKEN || url.hostname !== '127.0.0.1' || url.pathname !== '/brian_assurance') throw new Error('LinkedIn tests require the disposable loopback fixture')
const pool = getPool(); const workspaces: string[] = []; const users: string[] = []
afterAll(async () => { for (const id of workspaces) await pool.query('DELETE FROM workspaces WHERE id=$1', [id]); for (const id of users) await pool.query('DELETE FROM users WHERE id=$1', [id]); await getAppPool().end(); await pool.end() })
async function fixture() {
  const userId = randomUUID(), workspaceId = randomUUID(), assistantId = randomUUID(), sessionId = randomUUID()
  users.push(userId); workspaces.push(workspaceId)
  await pool.query("INSERT INTO users(id,auth_provider_id,name) VALUES($1::uuid,$1::text,'Writer fixture')", [userId])
  await pool.query("INSERT INTO workspaces(id,name,owner_user_id) VALUES($1,'Orchard fixture',$2)", [workspaceId, userId])
  await pool.query("INSERT INTO workspace_members(workspace_id,user_id,role,can_draft) VALUES($1,$2,'owner',true)", [workspaceId,userId])
  await pool.query("INSERT INTO assistants(id,name,workspace_id,owner_user_id,kind,app_type,clearance) VALUES($1,'Writer fixture',$2,$3,'app','distribution','public')", [assistantId,workspaceId,userId])
  await postWorkingCopiesStore.put(assistantId,sessionId,userId,{ revision:0,mutationId:randomUUID(),create:{platform:'linkedin'},content:{title:'Story',privateBrief:'',text:'An orchard story.',postFormat:'post',threadSegments:[],article:{sourceUrl:'',title:'',description:''},media:[]} })
  const actor: FeedActor = {userId,assistantId,sessionId,kind:'user'}
  await executeFeedCommands(actor,{expectedRevision:1,mutationId:randomUUID(),commands:[{kind:'upgrade'}]})
  return { actor, workspaceId }
}
const metadata: FeedLinkedInContext = {version:1,mode:'post',destinationId:null,authorKind:'person'}
describe('[COMP:feed/linkedin-context] canonical context authority', () => {
  it('creates, replays, reloads and manually completes a LinkedIn article through authenticated HTTP', async () => {
    const { actor } = await fixture()
    const sessionId = randomUUID()
    const secret = 'fictional-linkedin-fixture-signing-key'
    const device = (await authSessionStore.create(actor.userId, { deviceLabel: 'Feed fixture', userAgent: null, ipAddress: null }))!
    const bearer = `Bearer ${createTokens(actor.userId, secret, { id: device.id, authVersion: device.authVersion }).accessToken}`
    const app = express()
    app.use(express.json())
    app.use('/api/distribution', requireAuth(secret), postWorkingCopiesRoutes(), feedCollaborationRoutes(), contentPlanningRoutes())
    const copyPath = `/api/distribution/${actor.assistantId}/post-working-copies/${sessionId}`
    const draftPath = `/api/distribution/${actor.assistantId}/draft-sessions/${sessionId}`
    const content = {
      title: 'Internal working title', privateBrief: 'Private direction', text: 'First paragraph', postFormat: 'article' as const,
      threadSegments: [], article: { sourceUrl: '', title: '', description: '' }, media: [],
    }
    await request(app).put(copyPath).set('Authorization', bearer).send({
      revision: 0, mutationId: randomUUID(), create: { platform: 'linkedin', linkedinMode: 'article' }, content,
    }).expect(200)
    const seed = randomUUID()
    const linkedInArticle: FeedLinkedInContext = { ...metadata, mode: 'article', longForm: { title: 'Independent headline' } }
    const edits = proposeFeedReplacement(importLegacyFeed(content, seed), { kind: 'post' }, 'Edited body after going offline')
    const replay = {
      expectedRevision: 1, mutationId: randomUUID(),
      commands: [{ kind: 'upgrade', seed }, { kind: 'linkedin', metadata: linkedInArticle }, { kind: 'edit', edits }],
    }
    const sendReplay = () => request(app).post(`${draftPath}/commands`).set('Authorization', bearer).send(replay).expect(200)
    expect((await sendReplay()).body.receipt).toMatchObject({ revision: 4, mutationId: replay.mutationId })
    expect((await sendReplay()).body.receipt).toMatchObject({ revision: 4, mutationId: replay.mutationId })
    const reloaded = await request(app).get(copyPath).set('Authorization', bearer).expect(200)
    expect(reloaded.body.copy).toMatchObject({
      revision: 4, content: { schemaVersion: 2, postFormat: 'article', title: content.title, text: 'Edited body after going offline', linkedin: linkedInArticle },
    })
    const projection = await request(app).get(`${draftPath}/projection`).set('Authorization', bearer).expect(200)
    expect(projection.body).toMatchObject({ revision: 4, manualArticle: true, linkedin: { mode: 'article', blockers: [] } })

    await request(app).post(`${draftPath}/save-draft`).set('Authorization', bearer).send({
      expectedRevision: 4, platform: 'linkedin', text: reloaded.body.copy.content.text, postFormat: 'article', article: content.article,
    }).expect(201)
    const [saved] = (await pool.query('SELECT id,status FROM content_planning_drafts WHERE session_id=$1', [sessionId])).rows
    expect(saved?.status).toBe('pending')
    const approved = await request(app).post(`/api/distribution/${actor.assistantId}/approvals/${saved.id}/approve`).set('Authorization', bearer).send({}).expect(200)
    expect(approved.body).toMatchObject({ status: 'ready' })
    const before = await request(app).get(`${draftPath}/linkedin-receipt`).set('Authorization', bearer).expect(200)
    expect(before.body.receipt).toBeNull()
    await request(app).post(`${draftPath}/commands`).set('Authorization', bearer).send({
      expectedRevision: 4, mutationId: randomUUID(), commands: [{ kind: 'release', audience: 'public' }],
    }).expect(200)
    const confirmation = await request(app).post(`${draftPath}/confirmation`).set('Authorization', bearer).send({
      expectedRevision: 4, mutationId: randomUUID(), locale: 'en',
    }).expect(200)
    const publishedUrl = 'https://www.linkedin.com/pulse/fictional-article/'
    const published = await request(app).post(`${draftPath}/linkedin-published`).set('Authorization', bearer).send({
      expectedRevision: 4, mutationId: randomUUID(), confirmationId: confirmation.body.confirmationId, url: publishedUrl,
    }).expect(200)
    expect(published.body.receipt).toMatchObject({ revision: 4, url: publishedUrl, verification: 'operator_confirmed' })
    const after = await request(app).get(`${draftPath}/linkedin-receipt`).set('Authorization', bearer).expect(200)
    expect(after.body.receipt).toEqual(published.body.receipt)
    expect((await pool.query('SELECT status,posted_permalink FROM content_planning_drafts WHERE id=$1', [saved.id])).rows[0])
      .toEqual({ status: 'posted', posted_permalink: publishedUrl })
  })
  it('UI and Brian invoke the same revisioned command and invalidate confirmations', async () => {
    const f = await fixture()
    const confirmation = await confirmFeedPost(f.actor,{expectedRevision:2,mutationId:randomUUID(),locale:'en'})
    await executeFeedCommands(f.actor,{expectedRevision:2,mutationId:randomUUID(),commands:[{kind:'linkedin',metadata}]})
    expect((await listFeedConfirmations(f.actor)).find(c=>c.id===confirmation.confirmation.id)?.current).toBe(false)
    const copy = (await getFeedCollaboration(f.actor)).copy!
    const tools = buildFeedCollaborationTools({snapshot: await getFeedCollaboration(f.actor), selectedQuote:'', actor:{...f.actor,kind:'assistant'},reference:{sessionId:f.actor.sessionId,revision:3}},undefined,undefined,async () => { throw new Error('unused') })
    expect(tools.find(t=>t.name==='applyFeedDraftCommands')?.inputSchema.safeParse({expectedRevision:3,mutationId:randomUUID(),commands:[{kind:'linkedin',metadata}]}).success).toBe(true)
    const tool = tools.find(t=>t.name==='applyFeedDraftCommands')!
    await tool.execute({expectedRevision:3,mutationId:randomUUID(),commands:[{kind:'linkedin',metadata}]},{userId:f.actor.userId,assistantId:f.actor.assistantId,sessionId:f.actor.sessionId,appId:'fixture',channelType:'web',channelId:'fixture',abortSignal:new AbortController().signal})
    expect((await getFeedCollaboration(f.actor)).copy!.content.linkedin).toEqual(copy.content.linkedin)
    expect(copy.content.linkedin).toEqual(metadata)
    expect(feedOutputProjection(copy.content as Parameters<typeof feedOutputProjection>[0],'linkedin').linkedin).toEqual(projectFeedLinkedIn(copy.content.composition!,metadata,copy.content))
    await executeFeedCommands(f.actor,{expectedRevision:4,mutationId:randomUUID(),commands:[{kind:'undo',revision:3}]})
    expect((await getFeedCollaboration(f.actor)).copy!.content.linkedin).toBeUndefined()
  })
  it('rejects unauthorized targets and cover references without changing the revision', async () => {
    const f = await fixture()
    setFeedLinkedInTargetAuthority(async (_actor, scope, target) => { if(scope.workspaceId!==f.workspaceId || target.destinationId) throw new Error('destination_scope_mismatch'); return {authorUrn:'urn:li:person:fixture',displayName:'Fixture'} })
    await expect(executeFeedCommands(f.actor,{expectedRevision:2,mutationId:randomUUID(),commands:[{kind:'linkedin',metadata:{...metadata,destinationId:randomUUID()}}]})).rejects.toThrow('destination_scope_mismatch')
    await expect(executeFeedCommands(f.actor,{expectedRevision:2,mutationId:randomUUID(),commands:[{kind:'linkedin',metadata:{...metadata,mode:'newsletter_edition',newsletter:{name:'Orchard',url:'https://www.linkedin.com/newsletters/123456789',editionTitle:'Story',coverFileId:randomUUID()}}}]})).rejects.toMatchObject({code:'file_not_available_to_draft'})
    await expect(executeFeedCommands(f.actor,{expectedRevision:2,mutationId:randomUUID(),commands:[{kind:'linkedin',metadata:{...metadata,mode:'article',longForm:{title:'Story',coverFileId:randomUUID()}}}]})).rejects.toMatchObject({code:'file_not_available_to_draft'})
    const fileId = randomUUID()
    await pool.query("INSERT INTO workspace_files(id,workspace_id,path,name,mime,storage_uri,sensitivity) VALUES($1,$2,$3,'Document','application/pdf','file:///fixture','public')", [fileId, f.workspaceId, `/${fileId}.pdf`])
    await expect(executeFeedCommands(f.actor,{expectedRevision:2,mutationId:randomUUID(),commands:[{kind:'linkedin',metadata:{...metadata,mode:'article',longForm:{title:'Story',coverFileId:fileId}}}]})).rejects.toMatchObject({code:'linkedin_cover_image_required'})
    expect((await getFeedCollaboration(f.actor)).copy!.revision).toBe(2)
  })
  it('rejects stale metadata undo instead of overwriting a newer author choice', async () => {
    const f = await fixture()
    await executeFeedCommands(f.actor,{expectedRevision:2,mutationId:randomUUID(),commands:[{kind:'linkedin',metadata}]})
    await executeFeedCommands(f.actor,{expectedRevision:3,mutationId:randomUUID(),commands:[{kind:'linkedin',metadata:{...metadata,authorKind:'organization'}}]})
    await expect(executeFeedCommands(f.actor,{expectedRevision:4,mutationId:randomUUID(),commands:[{kind:'undo',revision:3}]})).rejects.toMatchObject({code:'preimage_conflict'})
  })
})

import {completeLinkedInManual,createLinkedInPromotion,readLinkedInManualReceipt} from '../linkedin-newsletter.js'
describe('[COMP:feed/linkedin-context] real manual edition completion',()=>{
 it('approves a standalone article with a connected author through the manual path', async () => {
  const f = await fixture()
  const resolveAuthor = vi.fn(async () => ({ authorUrn: 'urn:li:person:fixture', displayName: 'Writer' }))
  setFeedLinkedInTargetAuthority(resolveAuthor)
  const article: FeedLinkedInContext = { ...metadata, mode: 'article', destinationId: randomUUID(), longForm: { title: 'Standalone story' } }
  await executeFeedCommands(f.actor, { expectedRevision: 2, mutationId: randomUUID(), commands: [{ kind: 'linkedin', metadata: article }] })
  expect(resolveAuthor).toHaveBeenCalledOnce()
  resolveAuthor.mockRejectedValue(new Error('reconnect_required'))
  await executeFeedCommands(f.actor, { expectedRevision: 3, mutationId: randomUUID(), commands: [{ kind: 'linkedin', metadata: { ...article, longForm: { title: 'Latest headline' } } }] })
  await expect(executeFeedCommands(f.actor, { expectedRevision: 4, mutationId: randomUUID(), commands: [{ kind: 'linkedin', metadata: { ...article, mode: 'link_post' } }] })).rejects.toThrow('reconnect_required')
  const { confirmation } = await confirmFeedPost(f.actor, { expectedRevision: 4, mutationId: randomUUID(), locale: 'en' })
  expect(confirmation.projection).toMatchObject({ manualArticle: true, linkedin: { mode: 'article' } })
  expect(confirmation.projection.linkedinPayload).toBeUndefined()
 })
 it('persists a revision-bound operator receipt once and creates a separate unconfirmed promotion',async()=>{
  const f=await fixture()
  await executeFeedCommands(f.actor,{expectedRevision:2,mutationId:randomUUID(),commands:[{kind:'linkedin',metadata:{version:1,mode:'newsletter_edition',destinationId:null,authorKind:'organization',authorDisplay:'Orchard fixture',newsletter:{name:'Field notes',url:'https://www.linkedin.com/newsletters/123',editionTitle:'Edition one',launchCommentary:'Read the edition'}}}]})
  const confirmation=await confirmFeedPost(f.actor,{expectedRevision:3,mutationId:randomUUID(),locale:'en'})
  const input={mutationId:randomUUID(),expectedRevision:3,confirmationId:confirmation.confirmation.id,url:'https://www.linkedin.com/pulse/fictional-edition'}
  await expect(completeLinkedInManual(f.actor,input)).rejects.toMatchObject({code:'public_release_required'})
  await executeFeedCommands(f.actor,{expectedRevision:3,mutationId:randomUUID(),commands:[{kind:'release',audience:'public'}]})
  const receipt=await completeLinkedInManual(f.actor,input)
  expect(await completeLinkedInManual(f.actor,{...input,mutationId:randomUUID()})).toEqual(receipt)
  expect((await readLinkedInManualReceipt(f.actor))?.verification).toBe('operator_confirmed')
  const next=await createLinkedInPromotion(f.actor,3,randomUUID()),copy=(await getFeedCollaboration({...f.actor,sessionId:next.sessionId})).copy!
  expect(next.sessionId).not.toBe(f.actor.sessionId);expect(copy.content.linkedin?.mode).toBe('link_post');expect(copy.content.article?.sourceUrl).toBe(input.url);expect(await listFeedConfirmations({...f.actor,sessionId:next.sessionId})).toEqual([])
 })
})


import {createLocalLinkedInCloud} from '../linkedin-cloud.js'
import {readLinkedInPreview} from '../linkedin-payload.js'
import type {SelfHostFeedCloudLinkStore} from '../../db/self-host-feed-cloud-link-store.js'
describe('[COMP:feed/linkedin-cloud-link] local ambiguous receipt boundary',()=>{
 it('leaves the ready draft unresolved when the cloud create outcome is unknown',async()=>{
  const f=await fixture(),destinationId=randomUUID(),reservationId=randomUUID()
  const target={destinationId,authorUrn:'urn:li:person:fixture',displayName:'Writer',authorKind:'person',canPublishAs:true,capabilities:{post:true,link_post:true,newsletter_edition:false}}
  const fetcher=vi.fn(async(input:Parameters<typeof fetch>[0])=>{const url=String(input);if(url.endsWith('/targets'))return Response.json([target]);if(url.endsWith('/reserve'))return Response.json({reservationId,state:'reserved'});throw new Error('connection reset after create')})
  const store={getWithCredential:async()=>({link:{status:'linked',assistantId:f.actor.assistantId,cloudBaseUrl:'https://cloud.example'},credential:{accessToken:'fixture'}})} as unknown as SelfHostFeedCloudLinkStore
  const cloud=createLocalLinkedInCloud({store,fetchImpl:fetcher})
  setFeedLinkedInTargetAuthority(cloud.authorize)
  await executeFeedCommands(f.actor,{expectedRevision:2,mutationId:randomUUID(),commands:[{kind:'linkedin',metadata:{version:1,mode:'post',destinationId,authorKind:'person'}}]})
  const preview=await readLinkedInPreview(f.actor,3)
  await confirmFeedPost(f.actor,{expectedRevision:3,mutationId:randomUUID(),locale:'en',linkedinPreviewHash:preview.hash})
  await executeFeedCommands(f.actor,{expectedRevision:3,mutationId:randomUUID(),commands:[{kind:'release',audience:'public'}]})
  await pool.query("INSERT INTO content_planning_drafts(assistant_id,session_id,platform,draft_text,status,created_by) VALUES($1,$2,'linkedin','Approved text','ready',$3)",[f.actor.assistantId,f.actor.sessionId,f.actor.userId])
  await expect(cloud.publish(f.actor,preview.hash)).rejects.toMatchObject({code:'delivery_ambiguous'})
  expect((await pool.query('SELECT status,posted_permalink FROM content_planning_drafts WHERE session_id=$1',[f.actor.sessionId])).rows[0]).toEqual({status:'ready',posted_permalink:null})
  expect(fetcher.mock.calls.filter(([url])=>String(url).endsWith('/publish'))).toHaveLength(1)
 })
})

import { randomUUID } from 'node:crypto'
import express from 'express'
import request from 'supertest'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import type { LLMProvider, StreamChunk } from '@use-brian/agent-runtime/providers/types.js'
import { createGetCommentThreadTool } from '@use-brian/core/doc/comment-tools.js'
import { ContextScopeAccumulator, scopeEvidenceFromRows } from '@use-brian/agent-runtime/security/context-scope.js'
import { executionToolContext } from '@use-brian/agent-runtime/security/execution-context.js'
import { getAppPool, getPool, queryWithRLS } from '../../db/client.js'
import { createDbCommentThreadStore } from '../../db/comment-thread-store.js'
import { createDbDocPageStore } from '../../db/doc-page-store.js'
import { addSessionMessage, createPersonalWebSession, readSessionById } from '../../db/sessions.js'
import { authSessionStore } from '../../db/auth-session-store.js'
import { requireAuth } from '../../auth/middleware.js'
import { createTokens } from '../../auth/jwt.js'
import { createDbCapabilityStore } from '../../db/capability-store.js'
import { createPendingApprovalsStore } from '../../db/pending-approvals-store.js'
import { initializeConversationVisibility } from '../../db/conversation-visibility.js'
import { readPrivateChatPresentation } from '../../db/chat-presentation.js'
import { findAssistantById } from '../../db/users.js'
import { createDbMemoryStore } from '../../db/memory-store.js'
import { readAttendedSessionHistory } from '../../routes/attended-session-context.js'
import { gateSessionRead } from '../../session-read-authority.js'
import { resolveSessionTitleAuthority } from '../../routes/session-title-authority.js'
import { chatRoutes } from '../../routes/chat.js'
import { sessionRoutes } from '../../routes/sessions.js'
import { persistentContextFixture } from '../../application-platform/__tests__/fixtures/persistent-context.js'
import { resolveExecutionContextSystem } from '../execution-context.js'
import { createAttendedDeliveryAudienceAuthorizer } from '../attended-audience.js'
import { turnOutputWrite } from '../resolve-turn-scope.js'
import { readOptionalContext } from '../optional-context.js'

const { assertLocalFixture } = await import(new URL('../../../../../scripts/crm/local-fixture.mjs', import.meta.url).href)
await assertLocalFixture()

describe.sequential('[COMP:api/page-thread-audience] current Page input and retained replies', () => {
  let fixture: Awaited<ReturnType<typeof persistentContextFixture>> | undefined
  afterEach(async () => { await fixture?.cleanup(); fixture = undefined })
  afterAll(async () => { await getAppPool().end(); await getPool().end() })

  async function setup(privatePage = false, assistantClearance: 'internal' | 'confidential' = 'internal') {
    fixture = await persistentContextFixture()
    const f = fixture, space = randomUUID(), pageId = randomUUID()
    await f.pool.query('UPDATE assistants SET clearance=$2 WHERE id=$1', [f.assistantId,assistantClearance])
    await f.pool.query("INSERT INTO teamspaces(id,workspace_id,name,sensitivity,created_by) VALUES($1,$2,'Fictional orchard','internal',$3)", [space,f.workspaceId,f.ownerId])
    for (const user of [f.ownerId, f.firstId]) await f.pool.query('INSERT INTO teamspace_members(teamspace_id,user_id) VALUES($1,$2)', [space,user])
    await f.pool.query(`INSERT INTO saved_views(id,workspace_id,created_by,name,entity,view_type,page,state,clearance,teamspace_id)
      VALUES($1,$2,$3,'Fictional orchard plan','tasks','table',$4,'saved','internal',$5)`,
    [pageId,f.workspaceId,f.ownerId,JSON.stringify({ blocks: [{ kind: 'text', id: 'orchard', text: 'Three rows produce twelve crates.' }] }),privatePage ? null : space])
    const thread = await createDbCommentThreadStore().createThread({ userId:f.ownerId,workspaceId:f.workspaceId,
      assistantId:f.assistantId,pageId,anchorKind:'human_range' })
    const session = (await readSessionById(thread.sessionId))!
    const assistant = (await findAssistantById(f.assistantId))!
    const { executionContext: execution } = await resolveExecutionContextSystem({ userId:f.ownerId,workspaceId:f.workspaceId,assistant,
      sharedAudience:true,session,sessionAuthority:session,memberMode:'member',
      identity:{kind:'attended',principal:{kind:'workspace_member',userId:f.ownerId,authenticationKind:'native_session'}},
      ownership:{kind:'workspace',workspaceId:f.workspaceId},lifecycle:{sessionId:session.id,channelType:session.channelType,
        channelId:session.channelId,abortSignal:new AbortController().signal} })
    const accumulator = new ContextScopeAccumulator(), authority = { execution, accumulator }
    const authorize = createAttendedDeliveryAudienceAuthorizer(execution)
    const audience = { workspaceId:f.workspaceId,assistantId:f.assistantId,userId:f.ownerId,
      channelType:session.channelType,channelId:session.channelId,sessionId:session.id,recipientType:'group' as const }
    const envelope = { workspaceId:f.workspaceId,userId:null,assistantId:null,sensitivity:'internal' as const,compartments:[],projectIds:[] }
    return { f,space,pageId,thread,session,execution,accumulator,authority,authorize,audience,envelope }
  }

  it('admits the actual Page, omits private optional context, publishes and reopens the source-backed reply', async () => {
    const t = await setup()
    const input = await addSessionMessage({ sessionId:t.session.id,role:'user',content:'Summarize this Page.',scope:t.envelope })
    t.accumulator.note(scopeEvidenceFromRows([input]))
    const page = await createDbDocPageStore().getVersionedPage(t.f.ownerId,t.pageId,
      { userId:t.f.ownerId,assistantId:t.f.assistantId,appId:'fixture',sessionId:t.session.id,channelType:'web',
        channelId:t.session.channelId,abortSignal:t.execution.lifecycle.abortSignal,executionContext:t.execution,
        scopeAccumulator:t.accumulator,authority:t.execution.security.authority })
    expect(page?.page.blocks).toEqual([{ kind:'text',id:'orchard',text:'Three rows produce twelve crates.' }])
    const privateMemory = await t.f.memory('PRIVATE OPTIONAL ORCHARD MEMORY',t.f.ownerId)
    const privateCandidate = await createDbMemoryStore().getById({ ...t.execution.security.access,sharedAudience:false },privateMemory.id)
    expect(privateCandidate).not.toBeNull()
    expect(scopeEvidenceFromRows([privateCandidate]).sources).toEqual(expect.arrayContaining([expect.objectContaining({ userId:t.f.ownerId })]))
    const optional = await readOptionalContext({ execution:t.execution,accumulator:t.accumulator,
      read:async () => privateCandidate!.summary,evidence:() => scopeEvidenceFromRows([privateCandidate]),fallback:'',
      authorize:evidence => t.authorize({ ...t.audience,scopeEvidence:evidence }) })
    expect(optional).toBe('')
    const decision = await t.authorize({ ...t.audience,scopeEvidence:t.accumulator.evidence })
    expect(decision.allowed,JSON.stringify(decision)).toBe(true)
    if (!decision.allowed) throw new Error('Expected actual Page audience')
    t.accumulator.note(decision.evidence)
    const reply = await addSessionMessage({ sessionId:t.session.id,role:'assistant',senderAssistantId:t.f.assistantId,
      content:[{type:'text',text:'The orchard has three rows and a twelve-crate target.'}],
      ...turnOutputWrite({producer:'fixture:page-reply',accumulator:t.accumulator,envelope:t.envelope}),authority:t.authority })
    const ancestry = (await t.f.pool.query(`SELECT reply_edge.source_kind AS carrier_kind,frame.format,
      page_edge.source_id AS receipt_id,page_edge.source_version,receipt.page_id,view.page_event_revision
      FROM scope_derivations reply
      JOIN scope_derivation_sources reply_edge ON reply_edge.workspace_id=reply.workspace_id AND reply_edge.derivation_id=reply.id
      JOIN native_turn_frames frame ON frame.workspace_id=reply.workspace_id AND frame.id=reply_edge.source_id AND frame.session_id=$3
      JOIN scope_derivations frame_declaration ON frame_declaration.workspace_id=reply.workspace_id
       AND frame_declaration.resource_kind=reply_edge.source_kind AND frame_declaration.resource_id=frame.id
       AND frame_declaration.resource_version=reply_edge.source_version
      JOIN scope_derivation_sources page_edge ON page_edge.workspace_id=reply.workspace_id
       AND page_edge.derivation_id=frame_declaration.id AND page_edge.source_kind='page_event_changed'
      JOIN workflow_page_event_receipts receipt ON receipt.workspace_id=reply.workspace_id AND receipt.revision=page_edge.source_id
      JOIN saved_views view ON view.workspace_id=receipt.workspace_id AND view.id=receipt.page_id
      WHERE reply.workspace_id=$1 AND reply.resource_kind='session_message' AND reply.resource_id=$2`,
    [t.f.workspaceId,reply.id,t.session.id])).rows
    const originalPage = t.accumulator.evidence.sources?.find(source => source.resourceKind === 'page_event_changed')
    expect(originalPage?.resourceId).toBeDefined()
    expect(ancestry).toEqual([{ carrier_kind:'session_context_revision',format:2,receipt_id:originalPage?.resourceId,
      source_version:originalPage?.version,page_id:t.pageId,page_event_revision:originalPage?.resourceId }])
    const history = (await readAttendedSessionHistory(t.authority,t.session.id,null)).messages
    expect(history.some(row => row.id === reply.id)).toBe(true)
    expect(JSON.stringify(history)).not.toContain('PRIVATE OPTIONAL')
    expect(await t.authorize({ ...t.audience,scopeEvidence:t.accumulator.evidence })).toMatchObject({ allowed:true })
    const discussion = new ContextScopeAccumulator()
    const result = await createGetCommentThreadTool({ commentThreadStore:createDbCommentThreadStore() }).execute(
      { threadId:t.thread.id }, { ...executionToolContext(t.execution,{ appId:'fixture' }),scopeAccumulator:discussion })
    expect(result.isError).not.toBe(true)
    expect(JSON.stringify(result.data)).toContain('twelve-crate target')
    expect(discussion.evidence.sources?.length).toBeGreaterThan(0)
    expect(await t.authorize({ ...t.audience,scopeEvidence:discussion.evidence })).toMatchObject({ allowed:true })
  })

  it('gates raw and API transcript reads by the Page and withholds an unrelated Page', async () => {
    const t = await setup()
    expect(await gateSessionRead(t.f.secondId,t.session)).toMatchObject({ status:404 })
    expect((await queryWithRLS(t.f.secondId,'SELECT id FROM sessions WHERE id=$1',[t.session.id])).rows).toEqual([])
    const other = (await t.f.pool.query(`INSERT INTO saved_views(workspace_id,created_by,name,entity,view_type,page,state,clearance,teamspace_id)
      VALUES($1,$2,'Fictional other Page','tasks','table','{"blocks":[]}','saved','internal',$3) RETURNING page_event_revision`,
    [t.f.workspaceId,t.f.ownerId,t.space])).rows[0]
    const source = (await t.f.pool.query("SELECT read_scope_source($1,'page_event_changed',$2) AS source",[t.f.workspaceId,other.page_event_revision])).rows[0].source
    expect(await t.authorize({ ...t.audience,scopeEvidence:{sources:[source]} })).toMatchObject({ allowed:false })
  })

  it('admits an owner-only Page only into its own Page-gated thread and refuses a later audience change', async () => {
    const t = await setup(true)
    const page = await createDbDocPageStore().getVersionedPage(t.f.ownerId,t.pageId,
      { userId:t.f.ownerId,assistantId:t.f.assistantId,appId:'fixture',sessionId:t.session.id,channelType:'web',
        channelId:t.session.channelId,abortSignal:t.execution.lifecycle.abortSignal,executionContext:t.execution,
        scopeAccumulator:t.accumulator,authority:t.execution.security.authority })
    expect(page).not.toBeNull()
    expect(await t.authorize({ ...t.audience,scopeEvidence:t.accumulator.evidence })).toMatchObject({ allowed:true })
    const reply = await addSessionMessage({ sessionId:t.session.id,role:'assistant',senderAssistantId:t.f.assistantId,
      content:[{ type:'text',text:'The owner-only orchard has three rows.' }],
      ...turnOutputWrite({ producer:'fixture:private-page-reply',accumulator:t.accumulator,envelope:t.envelope }),authority:t.authority })
    expect(((await readAttendedSessionHistory(t.authority,t.session.id,null)).messages).some(row => row.id === reply.id)).toBe(true)
    expect(await gateSessionRead(t.f.firstId,t.session)).toMatchObject({ status:404 })
    await t.f.pool.query('UPDATE saved_views SET teamspace_id=$2 WHERE id=$1',[t.pageId,t.space])
    expect(await t.authorize({ ...t.audience,scopeEvidence:t.accumulator.evidence })).toMatchObject({ allowed:false })
    await expect(addSessionMessage({ sessionId:t.session.id,role:'assistant',senderAssistantId:t.f.assistantId,
      content:[{ type:'text',text:'Fictional reply from an expired Page principal' }],
      ...turnOutputWrite({ producer:'fixture:expired-page-principal',accumulator:t.accumulator,envelope:t.envelope }),
      authority:t.authority })).rejects.toThrow(/page_derivation_output_not_integrated|scope_source_changed/)
    expect((await t.f.pool.query('SELECT id FROM session_messages WHERE session_id=$1',[t.session.id])).rows).toEqual([{ id:reply.id }])
  })

  it('refuses copying Page-derived output to another Page thread at the actual publication constraint', async () => {
    const t = await setup()
    await createDbDocPageStore().getVersionedPage(t.f.ownerId,t.pageId,
      { userId:t.f.ownerId,assistantId:t.f.assistantId,appId:'fixture',sessionId:t.session.id,channelType:'web',
        channelId:t.session.channelId,abortSignal:t.execution.lifecycle.abortSignal,executionContext:t.execution,
        scopeAccumulator:t.accumulator,authority:t.execution.security.authority })
    const pageId = (await t.f.pool.query(`INSERT INTO saved_views(workspace_id,created_by,name,entity,view_type,page,state,clearance,teamspace_id)
      VALUES($1,$2,'Fictional destination','tasks','table','{"blocks":[]}','saved','internal',$3) RETURNING id`,
    [t.f.workspaceId,t.f.ownerId,t.space])).rows[0].id
    const thread = await createDbCommentThreadStore().createThread({ userId:t.f.ownerId,workspaceId:t.f.workspaceId,
      assistantId:t.f.assistantId,pageId,anchorKind:'human_range' })
    const destination = (await readSessionById(thread.sessionId))!, execution = await t.f.execution(t.f.ownerId,destination)
    expect(await gateSessionRead(t.f.ownerId,t.session)).toBeNull()
    expect(await gateSessionRead(t.f.ownerId,destination)).toBeNull()
    const reply = await addSessionMessage({ sessionId:t.session.id,role:'assistant',senderAssistantId:t.f.assistantId,
      content:[{type:'text',text:'Fictional same-Page result'}],
      ...turnOutputWrite({producer:'fixture:accepted-page-write',accumulator:t.accumulator,envelope:t.envelope}),
      authority:t.authority })
    const inherited = new ContextScopeAccumulator()
    inherited.note(scopeEvidenceFromRows([reply]))
    expect(inherited.evidence.sources).toEqual([expect.objectContaining({resourceKind:'session_message',resourceId:reply.id})])
    for (const accumulator of [t.accumulator,inherited]) {
      await expect(addSessionMessage({ sessionId:destination.id,role:'assistant',senderAssistantId:t.f.assistantId,
        content:[{type:'text',text:'Fictional forbidden Page copy'}],
        ...turnOutputWrite({producer:'fixture:forbidden-page-copy',accumulator,envelope:t.envelope}),
        authority:{ execution,accumulator } })).rejects.toThrow(/page_derivation_output_not_integrated/)
    }
    expect((await t.f.pool.query('SELECT id FROM session_messages WHERE session_id=$1',[destination.id])).rows).toEqual([])
  })

  it('saves a private reply about multiple readable Pages, rechecks access on append and preserves delivered dialogue', async () => {
    const t = await setup(true)
    const device = (await authSessionStore.create(t.f.ownerId, { deviceLabel:'Fictional private chat', userAgent:null, ipAddress:null }))!
    const claims = { userId:t.f.ownerId, sessionId:device.id, authVersion:device.authVersion }
    const session = await createPersonalWebSession({ assistantId:t.f.assistantId, userId:t.f.ownerId,
      workspaceId:t.f.workspaceId, channelType:'web', channelId:randomUUID(), appOrigin:'chat' },
    { actorUserId:t.f.ownerId, authSessionId:device.id, authVersion:device.authVersion })
    const authority = await resolveSessionTitleAuthority({ claims, sessionId:session.id, readOnly:false })
    const context = { ...executionToolContext(authority.execution, { appId:'fixture' }), scopeAccumulator:authority.accumulator }
    const otherPage = (await t.f.pool.query(`INSERT INTO saved_views(workspace_id,created_by,name,entity,view_type,page,state,clearance,teamspace_id)
      VALUES($1,$2,'Fictional shared harvest','tasks','table','{"blocks":[]}','saved','internal',$3) RETURNING id`,
    [t.f.workspaceId,t.f.firstId,t.space])).rows[0].id
    const store = createDbDocPageStore()
    for (const id of [t.pageId, otherPage]) {
      expect(await store.getVersionedPage(t.f.ownerId, id, context)).not.toBeNull()
    }
    const publish = (text:string) => addSessionMessage({ sessionId:session.id, role:'assistant', senderAssistantId:t.f.assistantId,
      content:[{ type:'text',text }], ...turnOutputWrite({ producer:'fixture:private-page-answer', accumulator:authority.accumulator,
        envelope:{ ...t.envelope, userId:t.f.ownerId } }), authority })
    const accepted = await publish('The two orchard plans are ready.')
    expect(accepted.content).toEqual([{ type:'text', text:'The two orchard plans are ready.' }])
    const inherited = new ContextScopeAccumulator()
    inherited.note(scopeEvidenceFromRows([accepted]))
    await expect(addSessionMessage({ sessionId:t.session.id, role:'assistant', senderAssistantId:t.f.assistantId,
      content:'Fictional mixed Page material.', ...turnOutputWrite({ producer:'fixture:shared-copy',
        accumulator:inherited, envelope:t.envelope }), authority:{ execution:t.execution, accumulator:inherited } }))
      .rejects.toThrow(/page_derivation_output_not_integrated|scope_(source_changed|visibility_incompatible)/)
    await t.f.pool.query('DELETE FROM teamspace_members WHERE teamspace_id=$1 AND user_id=$2', [t.space,t.f.ownerId])
    await expect(publish('A fresh answer about the withdrawn Page.')).rejects.toThrow(/scope_source_changed/)
    const history = await readPrivateChatPresentation({ claims, sessionId:session.id })
    expect(JSON.stringify(history)).toContain('The two orchard plans are ready.')
    expect(JSON.stringify(history)).not.toContain('A fresh answer about the withdrawn Page.')
    expect(await gateSessionRead(t.f.firstId, session)).toMatchObject({ status:403 })
  }, 45_000)

  it('returns and reopens an authorized Page answer through personal web chat', async () => {
    const t = await setup(true, 'confidential')
    const secret = 'fictional-page-chat-integration-secret'
    const credential = async (userId:string) => {
      const device = (await authSessionStore.create(userId, { deviceLabel:'Fictional Page reader', userAgent:null, ipAddress:null }))!
      return createTokens(userId, secret, device).accessToken
    }
    const token = await credential(t.f.ownerId)
    const other = await credential(t.f.firstId)
    await initializeConversationVisibility()
    const capabilities = createDbCapabilityStore()
    for (const capability of ['page','home_app:page:read']) {
      if (!(await capabilities.listActive(t.f.assistantId)).includes(capability)) {
        await capabilities.grant({ assistantId:t.f.assistantId, capability, grantedByUserId:t.f.ownerId })
      }
    }
    const answer = 'The orchard plan calls for twelve crates.'
    const usage = { inputTokens:10, outputTokens:8 }
    function* requestTool(name:string, input:Record<string,string>): Generator<StreamChunk> {
      const id = 'fixture-' + name
      yield { type:'message_start', model:'fixture' }
      yield { type:'tool_use_start', id, name }
      yield { type:'tool_use_delta', id, input:JSON.stringify(input) }
      yield { type:'tool_use_end', id }
      yield { type:'message_end', stopReason:'tool_use', usage }
    }
    let step = 0
    const provider: LLMProvider = { name:'fixture', models:['fixture'],
      async *stream() {
        yield {type:'message_start',model:'fixture'}
        yield {type:'text_delta',text:'{"research":false}'}
        yield {type:'message_end',stopReason:'end_turn',usage}
      },
      createSession(session) { return { async *send(messages,options) {
        await (options?.assertInputAuthority ?? session.assertInputAuthority)?.()
        if (step++ === 0) {
          yield* requestTool('readChatHistory', {})
          return
        }
        if (step === 2) {
          yield* requestTool('getCurrentPage', { pageId:t.pageId,fields:'full' })
          return
        }
        expect(JSON.stringify(messages)).toContain('Three rows produce twelve crates.')
        yield {type:'message_start',model:'fixture'}
        yield {type:'text_delta',text:answer}
        yield {type:'message_end',stopReason:'end_turn',usage}
      } } },
    }
    const app = express()
    app.use(express.json(), requireAuth(secret))
    app.use('/api/chat', chatRoutes({ provider, systemPrompt:'Answer the Page question.', tools:new Map(),
      memoryStore:createDbMemoryStore(), capabilityStore:capabilities, pendingApprovalsStore:createPendingApprovalsStore() }))
    app.use('/api/sessions', sessionRoutes())
    const created = await request(app).post('/api/sessions/personal').set('Authorization','Bearer ' + token).send({
      workspaceId:t.f.workspaceId, assistantId:t.f.assistantId, channelId:randomUUID(),
    }).expect(201)
    const response = await request(app).post('/api/chat').set('Authorization','Bearer ' + token).send({
      workspaceId:t.f.workspaceId, assistantId:t.f.assistantId, sessionId:created.body.session.id, appOrigin:'chat',
      message:'Read my orchard Page and tell me the harvest target.', model:'pro',
    }).expect(200)
    expect(response.text, response.text.slice(-1500)).not.toContain('event: error')
    expect(response.text).toContain('event: assistant_message_saved')
    const sessionId = response.text.match(/"sessionId":"([\w-]+)"/)?.[1]
    expect(sessionId).toBeDefined()
    const history = await request(app).get('/api/sessions/' + sessionId + '/messages').set('Authorization','Bearer ' + token).expect(200)
    expect(JSON.stringify(history.body)).toContain(answer)
    const denied = await request(app).get('/api/sessions/' + sessionId + '/messages').set('Authorization','Bearer ' + other)
    expect([403,404]).toContain(denied.status)
    expect(JSON.stringify(denied.body)).not.toContain(answer)
  }, 45_000)
})

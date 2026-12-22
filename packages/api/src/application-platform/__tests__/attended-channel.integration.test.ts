import {randomUUID} from 'node:crypto'
import {afterAll,afterEach,beforeAll,describe,expect,it,vi} from 'vitest'
import {z} from 'zod'
import type {LLMProvider, Message, StreamChunk} from '@use-brian/agent-runtime/providers/types.js'
import type {ScopeSource} from '@use-brian/agent-runtime/security/derived-scope.js'
import {boundScopeSources} from '@use-brian/agent-runtime/security/source-evidence.js'
import {buildTool} from '@use-brian/agent-runtime/tools/types.js'
import {createTaskTools} from '@use-brian/core/tasks/tools.js'
import type {ToolContext} from '@use-brian/agent-runtime/tools/types.js'
import {createDbTaskStore} from '../../db/tasks-store.js'
import * as attendedAudience from '../../context-scope/attended-audience.js'
import {applyRLSGucs,getAppPool,getPool,queryWithRLS} from '../../db/client.js'
import {conversationAnchorWriteAdmissionActive,initializeConversationVisibility} from '../../db/conversation-visibility.js'
import {findAssistantById} from '../../db/users.js'
import {createDbChannelIntegrationStore,encryptCredentials} from '../../db/channel-integrations.js'
import {createDbCapabilityStore} from '../../db/capability-store.js'
import {createDbMemoryStore} from '../../db/memory-store.js'
import {updateSelfEntityAttributes} from '../../db/entities-store.js'
import {readAdmittedSessionQuery} from '../../db/conversation-store.js'
import { addSessionMessage,findOrCreateSession } from '../../db/sessions.js'
import {ChannelReplyWithheldError,processChannelMessage,type ChannelDeliveryAuthority,type ChannelHooks} from '../../routes/channel-pipeline.js'
import {CHANNEL_INCOMPLETE_TURN_NOTICE,channelUserErrorText} from '../../routes/_channel-error-text.js'
import {AuthorityChangedError} from '../../context-scope/authority-lease.js'
import {persistentContextFixture} from './fixtures/persistent-context.js'
const {assertLocalFixture}=await import(new URL('../../../../../scripts/crm/local-fixture.mjs',import.meta.url).href)
await assertLocalFixture()

describe.sequential('[COMP:api/application-persistence] actual attended channel field publication',()=>{
 let fixture:Awaited<ReturnType<typeof persistentContextFixture>>|undefined
 const guests:string[]=[]
 beforeAll(async()=>{await initializeConversationVisibility();expect(conversationAnchorWriteAdmissionActive()).toBe(true)})
 afterEach(async()=>{await fixture?.cleanup();fixture=undefined
  await getPool().query('DELETE FROM users WHERE id=ANY($1::uuid[])',[guests.splice(0)])})
 afterAll(async()=>{await getAppPool().end();await getPool().end()})
 type FailureCase = 'paired' | 'unpaired-write' | 'unpaired-read' | 'absent' | 'denied' | 'revoked' | 'preflight-refused' | 'ambiguous-delivery'
 async function setup(input:{adaptive?:boolean;withdrawDuringAssessment?:boolean;guest?:boolean;quarantinedHistory?:boolean;failure?:FailureCase;lowerClearanceAssistant?:boolean}={}){
  fixture=await persistentContextFixture();const f=fixture
  const actor=input.guest?randomUUID():f.ownerId
  if(input.guest){guests.push(actor);await f.pool.query('INSERT INTO users(id,auth_provider_id) VALUES($1::uuid,$1::text)',[actor])}
  if(input.quarantinedHistory){
   const prior=await findOrCreateSession({assistantId:f.assistantId,userId:actor,channelType:'telegram',channelId:'15550001111'})
   const scope={...f.envelope,userId:actor}
   await addSessionMessage({sessionId:prior.id,role:'assistant',content:[{type:'text',text:'Fictional previously delivered history.'}],scope})
   const excluded=await addSessionMessage({sessionId:prior.id,role:'assistant',content:[{type:'text',text:'Fictional quarantined history.'}],scope})
   await f.pool.query(`INSERT INTO public.conversation_message_quarantine(session_id,message_id,reason)
    VALUES($1,$2,'missing_stamp')`,[prior.id,excluded.id])
  }
  if(input.adaptive)await f.pool.query("UPDATE workspaces SET plan='pro' WHERE id=$1",[f.workspaceId])
  if(input.lowerClearanceAssistant){
   await f.pool.query('UPDATE workspaces SET department_read_v2=true WHERE id=$1',[f.workspaceId])
   await f.pool.query("UPDATE assistants SET clearance='internal' WHERE id=$1",[f.assistantId])
  }
  const assessmentInputs:string[]=[],assessmentAuthored:boolean[]=[],prompts:unknown[]=[],providerMessages:string[]=[]
  const assistant=await findAssistantById(f.assistantId);if(!assistant)throw new Error('Missing actual fixture assistant')
  const sourceSets:ScopeSource[][]=[],saved:string[]=[],responses:string[]=[],errors:Error[]=[],committed:boolean[]=[]
  const sessionRef:{id?:string}={}
  const recoveryRequests: Array<Parameters<LLMProvider['stream']>[0]> = []
  const configuredBackground = 'fictional-background-only'
  const confirmedReply = 'The fictional change was recorded.'
  const writes = input.failure !== undefined && input.failure !== 'unpaired-read'
  let effects = 0, toolEntered!: () => void
  const entered = new Promise<void>(resolve => { toolEntered = resolve })
  const transportFailure = new Error('Fictional model transport ended after work')
  const tool=buildTool({name:'fixtureReadSession',description:'Read current fixture history',inputSchema:z.object({read:z.literal(true)}),isReadOnly:!writes,isConcurrencySafe:true,
   async execute(_input,context){
    if (input.failure) {
      effects++
      toolEntered()
      return { data: { confirmed: confirmedReply } }
    }
    if(!context.executionContext||!context.scopeAccumulator)throw new Error('Missing actual channel authority')
    const high=(await f.pool.query<{sequence:number}>('SELECT coalesce(max(sequence_num),0)::int AS sequence FROM session_messages WHERE session_id=$1',[context.sessionId])).rows[0].sequence
    const result=await readAdmittedSessionQuery({sessionId:context.sessionId,throughSequence:high,authority:{execution:context.executionContext,accumulator:context.scopeAccumulator}})
    sourceSets.push([...boundScopeSources(result)])
    return{data:{history:result.history.map(row=>({id:row.id,content:row.content}))}}
   }})
  const usage={inputTokens:3,outputTokens:2},scripts:StreamChunk[][]=[[
   {type:'message_start',model:'fixture'},{type:'tool_use_start',id:'fictional-channel-query',name:tool.name},
   {type:'tool_use_delta',id:'fictional-channel-query',input:JSON.stringify({read:input.failure!=='denied'})},{type:'tool_use_end',id:'fictional-channel-query'},
   {type:'message_end',stopReason:'tool_use',usage}],
   [{type:'message_start',model:'fixture'},{type:'text_delta',text:'Fictional admitted channel response'},{type:'message_end',stopReason:'end_turn',usage}]]
  if(input.lowerClearanceAssistant)scripts.splice(0,1)
  else if(input.guest)scripts.shift()
  else scripts.unshift([
    {type:'message_start',model:'fixture'},
    {type:'tool_use_start',id:'fixture-context',name:'readChatHistory'},
    {type:'tool_use_delta',id:'fixture-context',input:JSON.stringify(input.adaptive
      ? {need:'conversation_wide',target:'Compare the fictional options using the retained conversation'}
      : {need:'missing_tool',target:tool.name})},
    {type:'tool_use_end',id:'fixture-context'},
    {type:'message_end',stopReason:'tool_use',usage},
  ])
  let sends=0,backgroundText:string|undefined='Fictional title'
  const provider:LLMProvider={name:'fictional-channel',models:['fixture'],
   async *stream(options){
    const serialized=JSON.stringify(options.messages)
    if (input.failure && serialized.includes('confirmedResults')) {
      recoveryRequests.push(options)
      if (options.model !== configuredBackground) throw new Error('Fixture does not serve this background model')
      if (input.failure==='revoked') await f.pool.query('DELETE FROM workspace_members WHERE workspace_id=$1 AND user_id=$2',[f.workspaceId,f.ownerId])
      yield {type:'text_delta',text:confirmedReply}
      yield {type:'message_end',stopReason:'end_turn',usage}
      return
    }
    if(serialized.includes('recentConversation')){
     assessmentInputs.push(serialized)
     assessmentAuthored.push((await f.pool.query("SELECT id FROM session_messages WHERE session_id=$1 AND role='user'",[sessionRef.id])).rows.length===1)
     if(input.withdrawDuringAssessment)await f.pool.query('DELETE FROM workspace_members WHERE workspace_id=$1 AND user_id=$2',[f.workspaceId,f.ownerId])
     yield{type:'message_start',model:'fixture'};yield{type:'text_delta',text:'{"research":false}'};yield{type:'message_end',stopReason:'end_turn',usage};return
    }
    yield{type:'message_start',model:'fixture'};if(backgroundText)yield{type:'text_delta',text:backgroundText};yield{type:'message_end',stopReason:'end_turn',usage}
   },
   createSession(options){prompts.push(options);return{send(messages:Message[]){return(async function*(){
     providerMessages.push(JSON.stringify(messages))
     const round = sends++
     if (input.failure?.startsWith('unpaired') && round===1) {
       for (const chunk of scripts[round].slice(0,-1)) yield chunk
       await entered
       throw transportFailure
     }
     if (input.failure && (round>1 || input.failure==='absent' && round===1)) throw transportFailure
     for(const chunk of scripts[round]??[])yield chunk
   })()}}}}
  const hooks:ChannelHooks={async onConfirmationRequired(){throw new Error('Unexpected fixture confirmation')},async sendResponse(text){
    if (input.failure==='preflight-refused') throw new ChannelReplyWithheldError(new AuthorityChangedError())
    responses.push(text)
    if (input.failure==='ambiguous-delivery') throw new Error('Unknown delivery outcome')
    return { channelMessageId: 'fictional-channel-receipt' }
   },async sendError(error){errors.push(error)},
   async onAssistantMessageSaved(message){saved.push(message.id);committed.push((await f.pool.query('SELECT id FROM session_messages WHERE id=$1',[message.id])).rows.length===1)}}
  const run=()=>processChannelMessage({userId:actor,ownerId:f.ownerId,assistant,isIdentified:!input.guest,externalGuest:input.guest,channelType:'telegram',channelId:'15550001111',isGroupChat:false,
   senderUserId:actor,messageText:input.adaptive?'Compare the fictional options using several independent sources and explain their current differences.':'Fictional channel input',
   userContentBlocks:[{type:'text',text:input.adaptive?'Compare the fictional options using several independent sources and explain their current differences.':'Fictional channel input'}],modelAlias:undefined,adaptiveResearchEnabled:input.adaptive,
   abortController:new AbortController(),provider,systemPrompt:'Fictional local channel fixture',tools:new Map([[tool.name,tool]]),memoryStore:createDbMemoryStore(),
   capabilityStore:createDbCapabilityStore(),hooks,sessionRef,...(input.failure?{backgroundModel:configuredBackground}:{})})
  return{f,actor,run,sessionRef,sourceSets,saved,responses,errors,committed,prompts,providerMessages,assessmentInputs,assessmentAuthored,disableBackgroundText:()=>{backgroundText=undefined},
   recoveryRequests,confirmedReply,effects:()=>effects}
 }
 it.each(['paired','unpaired-write','unpaired-read','absent','denied','revoked','preflight-refused','ambiguous-delivery'] as const)(
  'recovers a channel provider failure with the actual tool receipt and current recipient (%s)', async failure => {
   const current=await setup({failure});await current.run()
   const {rows:[lease]}=await current.f.pool.query('SELECT status,turn_lease_token FROM sessions WHERE id=$1',[current.sessionRef.id])
   expect(lease).toEqual({status:'failed',turn_lease_token:null})
   expect(current.effects()).toBe(failure==='denied'||failure==='absent'?0:1)
   const paired=failure==='paired'||failure==='revoked'||failure==='preflight-refused'||failure==='ambiguous-delivery'
   expect(current.recoveryRequests).toHaveLength(paired?1:0)
   if (paired) {
    expect(current.recoveryRequests[0]).toMatchObject({model:'fictional-background-only',thinkingLevel:'low'})
    expect(JSON.stringify(current.recoveryRequests[0].messages)).toContain(current.confirmedReply)
   }
   if (failure==='paired'||failure==='ambiguous-delivery') {
    expect(current.responses).toEqual([current.confirmedReply])
    expect(current.errors).toEqual([])
   } else {
    expect(current.responses).toEqual([])
    expect(current.errors).toHaveLength(1)
    const shouldCheck=failure==='unpaired-write'||failure==='revoked'||failure==='preflight-refused'
    expect(channelUserErrorText(current.errors[0])===CHANNEL_INCOMPLETE_TURN_NOTICE).toBe(shouldCheck)
   }
   const {rows:closing}=await current.f.pool.query('SELECT content,channel_message_id FROM session_messages WHERE session_id=$1 AND role=\'assistant\' AND content=$2::jsonb',
    [current.sessionRef.id,JSON.stringify([{type:'text',text:current.confirmedReply}])])
   if (failure==='paired') {
    expect(closing).toEqual([{content:[{type:'text',text:current.confirmedReply}],channel_message_id:'fictional-channel-receipt'}])
    const visible=await queryWithRLS(current.actor,'SELECT content FROM session_messages WHERE session_id=$1 AND channel_message_id=$2',
     [current.sessionRef.id,'fictional-channel-receipt'])
    expect(visible.rows).toEqual([{content:[{type:'text',text:current.confirmedReply}]}])
   }
   else if (failure==='ambiguous-delivery'||failure==='preflight-refused') expect(closing).toEqual([{content:[{type:'text',text:current.confirmedReply}],channel_message_id:null}])
   else expect(closing).toEqual([])
  },30_000)
 it('replies to a linked workspace owner in a private DM with a lower-clearance assistant',async()=>{
  const current=await setup({lowerClearanceAssistant:true})
  await current.run()
  expect(current.errors).toEqual([])
  expect(current.responses).toEqual(['Fictional admitted channel response'])
  expect((await current.f.pool.query('SELECT visibility,cap FROM conversation_envelopes WHERE session_id=$1',[current.sessionRef.id])).rows)
   .toEqual([{visibility:'private_by_kind',cap:'internal'}])
  expect((await current.f.pool.query("SELECT sensitivity FROM session_messages WHERE session_id=$1 AND role='user'",[current.sessionRef.id])).rows)
   .toEqual([{sensitivity:'internal'}])
 })
 it.each(['feishu','custom','slack'] as const)('answers a Confidential %s group as an Internal assistant without loading Confidential history',async channelType=>{
  fixture=await persistentContextFixture()
  const {pool,workspaceId,ownerId,assistantId}=fixture
  const key=Buffer.alloc(32,9),channelId=channelType==='slack'?'C12345':'oc_group_fixture'
  const binding={version:1,channelId,audienceType:'group',clearance:'confidential',compartments:[],projectIds:[],
   recipientUserId:null,expiresAt:null,approvedByUserId:ownerId,approvedAt:new Date().toISOString()}
  const channel=(await pool.query('INSERT INTO channels(workspace_id,channel_type,display_name) VALUES($1,$2,$2) RETURNING id',[workspaceId,channelType])).rows[0].id
  const credentials=encryptCredentials(channelType==='feishu'?{app_id:'fixture',app_secret:'fixture',brand:'feishu'}
   :channelType==='slack'?{bot_token:'fixture',signing_secret:'fixture'}:{bridge_token_hash:'fixture'},key)
  const integration=(await pool.query('INSERT INTO channel_integrations(channel_id,channel_type,credentials,config) VALUES($1,$2,$3,$4) RETURNING id',
   [channel,channelType,credentials,JSON.stringify({deliveryAudienceBindings:[binding]})])).rows[0].id
  await pool.query('INSERT INTO channel_assistants(channel_id,assistant_id) VALUES($1,$2)',[channel,assistantId])
  await pool.query('UPDATE workspaces SET department_read_v2=true WHERE id=$1',[workspaceId])
  const responses:string[]=[],errors:Error[]=[],seen:string[]=[],sessionRef:{id?:string}={}
  const readHistory=vi.fn(async()=> 'Restricted provider history')
  const historyTool=buildTool({name:'readCurrentSlackThread',description:'Read thread',inputSchema:z.object({}),isReadOnly:true,
   execute:async()=>({data:await readHistory()})})
  async function turn(id:string,text:string){
   const assistant=(await findAssistantById(assistantId))!
   async function* stream():AsyncGenerator<StreamChunk>{
    yield{type:'message_start',model:'fixture'};yield{type:'text_delta',text:`Answer ${id}`}
    yield{type:'message_end',stopReason:'end_turn',usage:{inputTokens:3,outputTokens:2}}
   }
   await processChannelMessage({userId:ownerId,ownerId,assistant,isIdentified:true,channelType,channelId,isGroupChat:true,
    channelIntegrationId:integration,channelIntegrationStore:createDbChannelIntegrationStore(key),actorChannelId:'sender',
    incomingChannelMessageId:id,messageText:text,userContentBlocks:[{type:'text',text}],abortController:new AbortController(),
    ...(id==='second'?{readProviderHistory:readHistory,readProviderReplyContext:readHistory,providerHistoryTool:historyTool}:{}),
    provider:{name:'fixture',models:['fixture'],stream,createSession(options){
     seen.push(JSON.stringify(options.tools))
     return {send(messages){seen.push(JSON.stringify(messages));return stream()}}
    }},
    systemPrompt:'Fictional group',tools:new Map(),memoryStore:createDbMemoryStore(),capabilityStore:createDbCapabilityStore(),sessionRef,modelAlias:undefined,
    hooks:{async onConfirmationRequired(){throw new Error('Unexpected confirmation')},async sendError(error){errors.push(error)},
     async sendResponse(answer){responses.push(answer);return{channelMessageId:`reply_${id}`}}}})
  }
  await turn('first','Restricted earlier budget discussion')
  expect(errors).toEqual([])
  await pool.query("UPDATE assistants SET clearance='internal' WHERE id=$1",[assistantId])
  seen.length=0
  await turn('second','New message')
  expect(errors).toEqual([])
  expect(responses).toEqual(['Answer first','Answer second'])
  expect(readHistory).not.toHaveBeenCalled()
  expect(seen.join(' ')).not.toContain('readCurrentSlackThread')
  expect(seen.join(' ')).not.toContain('Restricted earlier budget discussion')
  expect((await pool.query("SELECT sensitivity FROM session_messages WHERE session_id=$1 AND role='user' ORDER BY sequence_num",[sessionRef.id])).rows)
   .toEqual([{sensitivity:'confidential'},{sensitivity:'internal'}])
 },60_000)
 async function linkFeishuMember(f: Awaited<ReturnType<typeof persistentContextFixture>>, actor: string) {
  const {pool,workspaceId,assistantId}=f
  const channel=(await pool.query("INSERT INTO channels(workspace_id,channel_type,display_name) VALUES($1,'feishu','Fixture bot') RETURNING id",[workspaceId])).rows[0].id
  const integration=(await pool.query("INSERT INTO channel_integrations(channel_id,channel_type,credentials) VALUES($1,'feishu',decode('00','hex')) RETURNING id",[channel])).rows[0].id
  await pool.query('INSERT INTO channel_assistants(channel_id,assistant_id) VALUES($1,$2)',[channel,assistantId])
  const sender=`ou_${randomUUID()}`
  const link=(await pool.query(`INSERT INTO linked_identities(user_id,provider,provider_id) VALUES($1,'feishu',$2)
   RETURNING id,extract(epoch FROM linked_at)::text AS generation`,[actor,sender])).rows[0]
  return { actorChannelId: sender, channelIntegrationId: integration, credentialCurrent: async () => true,
   dmPrincipal: { accountLinkId: link.id, linkedAtGeneration: link.generation, linkedAssistantId: null, providerUserId: sender, integrationId: integration } }
 }
 it.each(['member','owner','admin'] as const)('delivers a linked Feishu %s reply at the lower of the department and bot clearances',async role=>{
  fixture=await persistentContextFixture()
  const {pool,workspaceId,ownerId,assistantId,secondId}=fixture
  const actor=role==='owner'?ownerId:secondId
  const department=randomUUID(),compartment=`team:${department}`
  await pool.query('UPDATE workspaces SET department_read_v2=true WHERE id=$1',[workspaceId])
  if(role==='admin')await pool.query("UPDATE workspace_members SET role='admin' WHERE workspace_id=$1 AND user_id=$2",[workspaceId,actor])
  if(role!=='member')await pool.query("UPDATE assistants SET clearance='internal' WHERE id=$1",[assistantId])
  await pool.query("INSERT INTO workspace_groups(id,workspace_id,name,created_by,kind,key,compartment_key) VALUES($1::uuid,$2,'Fixture Department',$3,'team',$1::text,$4)",[department,workspaceId,ownerId,compartment])
  await pool.query("INSERT INTO workspace_compartments(workspace_id,key,label,created_by,managed_by,managed_ref_id) VALUES($1,$2,'Fixture Department',$3,'team',$4)",[workspaceId,compartment,ownerId,department])
  // Workspace owners already receive a Confidential department edge on creation.
  if(role!=='owner')await pool.query("INSERT INTO department_edges(workspace_id,department_id,principal_kind,user_id,clearance,origin) VALUES($1,$2,'user',$3,$4,'store')",[workspaceId,department,actor,role==='member'?'internal':'confidential'])
  const tx=await pool.connect()
  try{
   await tx.query('BEGIN');await applyRLSGucs(tx,actor)
   await tx.query("SELECT department_set_home($1,'user',$2,$3)",[workspaceId,actor,department])
   await tx.query('COMMIT')
  }finally{await tx.query('ROLLBACK');tx.release()}
  const link=await linkFeishuMember(fixture,actor)
  const assistant=(await findAssistantById(assistantId))!,sessionRef:{id?:string}={}
  const responses:string[]=[],errors:Error[]=[]
  const reply='Fictional admitted Feishu reply.'
  async function* stream():AsyncGenerator<StreamChunk>{
   yield{type:'message_start',model:'fixture'};yield{type:'text_delta',text:reply}
   yield{type:'message_end',stopReason:'end_turn',usage:{inputTokens:3,outputTokens:2}}
  }
  await processChannelMessage({userId:actor,ownerId,assistant,isIdentified:true,channelType:'feishu',channelId:'oc_fixture',
   sessionChannelId:'oc_fixture:thread:om_fixture',isGroupChat:false,...link,incomingChannelMessageId:'om_fixture',messageText:'Fictional Feishu input',
   userContentBlocks:[{type:'text',text:'Fictional Feishu input'}],abortController:new AbortController(),
   provider:{name:'fictional-feishu',models:['fixture'],stream,createSession:()=>({send:stream})},systemPrompt:'Fictional Feishu fixture',tools:new Map(),
   memoryStore:createDbMemoryStore(),capabilityStore:createDbCapabilityStore(),sessionRef,modelAlias:undefined,
   hooks:{async onConfirmationRequired(){throw new Error('Unexpected confirmation')},async sendError(error){errors.push(error)},
    async sendResponse(text){responses.push(text);return{channelMessageId:'om_fixture_reply'}}}})
  expect(errors).toEqual([])
  expect(responses).toEqual([reply])
  expect((await pool.query('SELECT visibility,cap FROM conversation_envelopes WHERE session_id=$1',[sessionRef.id])).rows)
   .toEqual([{visibility:'private_by_kind',cap:'internal'}])
  expect((await pool.query('SELECT context_group_id,effective_clearance FROM sessions WHERE id=$1',[sessionRef.id])).rows)
   .toEqual([{context_group_id:department,effective_clearance:'internal'}])
  expect((await pool.query('SELECT role,sensitivity,compartments,channel_message_id FROM session_messages WHERE session_id=$1 ORDER BY sequence_num',[sessionRef.id])).rows)
   .toMatchObject([{role:'user',sensitivity:'internal',compartments:[compartment],channel_message_id:'om_fixture'},
    {role:'assistant',sensitivity:'internal',compartments:[compartment],channel_message_id:'om_fixture_reply'}])
 })
 it.each(['current','held'] as const)('checks an overlapping task read before sending the Feishu reply (%s)', async access => {
  fixture = await persistentContextFixture()
  const {ownerId, workspaceId, assistantId, pool} = fixture
  const link = await linkFeishuMember(fixture, ownerId)
  const store = createDbTaskStore()
  const task = await store.create({userId: ownerId, workspaceId, title: 'Fictional telescope calibration'})
  const capabilities = createDbCapabilityStore()
  for (const capability of ['tasks','home_app:tasks:read']) await capabilities.grant({assistantId, capability, grantedByUserId: ownerId})
  let finishRead!: () => void
  const candidateReady = new Promise<void>(resolve => { finishRead = resolve })
  let markRowsObserved!: () => void
  const rowsObserved = new Promise<void>(resolve => { markRowsObserved = resolve })
  let reading: ToolContext['scopeAccumulator']
  let reads = 0
  let delivery: ChannelDeliveryAuthority
  const {listTasks} = createTaskTools(store, {async onObserved(rows, _access, context) {
   reads++
   reading = context.scopeAccumulator
   markRowsObserved()
   expect(rows.map(row => row.id)).toEqual([task.id])
   await candidateReady
   return {proposals: []}
  }})

  const pin = attendedAudience.pinAttendedOriginalChannelRecipient
  let overlapped = false
  let resultAdmitted: boolean | undefined
  const proof = vi.spyOn(attendedAudience, 'pinAttendedOriginalChannelRecipient').mockImplementation(async (...args) => {
   const check = await pin(...args)
   return async evidence => {
    if (!evidence.sources?.some(source => source.resourceId === task.id)) return check(evidence)
    if (access === 'held') await pool.query('UPDATE tasks SET scope_held=true WHERE id=$1',[task.id])
    try {
     const admitted = await check(evidence)
     resultAdmitted = true
     return admitted
    } catch (error) {
     resultAdmitted = false
     throw error
    }
   }
  })
  const reply = 'The task is fictional telescope calibration.'
  const errors: Error[] = [], delivered: string[] = [], dispatches: string[] = []
  const usage = {inputTokens: 2, outputTokens: 2}
  const provider: LLMProvider = {name: 'fixture', models: ['fixture'],
   async *stream() {yield {type:'text_delta',text:'Fixture title'};yield {type:'message_end',stopReason:'end_turn',usage}},
   createSession() { return {send(messages) {return (async function*(): AsyncGenerator<StreamChunk> {
    const round = dispatches.length
    dispatches.push(JSON.stringify(messages))
    yield {type:'message_start',model:'fixture'}
    if (round < 2) {
     const id = round === 0 ? 'discover' : 'tasks'
     yield {type:'tool_use_start',id,name:round === 0 ? 'readChatHistory' : 'listTasks'}
     yield {type:'tool_use_delta',id,input:'{}'}
     yield {type:'tool_use_end',id}
     yield {type:'message_end',stopReason:'tool_use',usage}
    } else {
     yield {type:'text_delta',text:reply}
     yield {type:'message_end',stopReason:'end_turn',usage}
    }
   })()}}}
  }
  const sessionRef: {id?: string} = {}
  const incoming = 'List my open tasks.'
  try {
   await processChannelMessage({userId:ownerId,ownerId,assistant:(await findAssistantById(assistantId))!,isIdentified:true,
    channelType:'feishu',channelId:'oc_fixture',sessionChannelId:'oc_fixture:thread:om_tasks',isGroupChat:false,...link,
    senderUserId:ownerId,senderLinkedIdentity:true,incomingChannelMessageId:'om_tasks',messageText:incoming,
    userContentBlocks:[{type:'text',text:incoming}],abortController:new AbortController(),provider,systemPrompt:'Fictional task assistant',
    tools:new Map([[listTasks.name,listTasks]]),memoryStore:createDbMemoryStore(),capabilityStore:capabilities,sessionRef,modelAlias:undefined,
    hooks:{async onConfirmationRequired(){throw new Error('Unexpected confirmation')},async sendError(error){errors.push(error)},
     bindDeliveryAuthority(authority){delivery = authority},
     async onToolInput(_id,name) {
      if(name === 'listTasks') {
       await rowsObserved
       // The in-flight tool has observed the rows. Its result joins the reply
       // only after this already-admitted progress event has completed.
       expect(reading?.evidence.sources?.some(source => source.resourceId === task.id)).toBeFalsy()
       await delivery.assertCurrent()
       overlapped = true
       finishRead()
      }
     },
     async sendResponse(text){delivered.push(text);return {channelMessageId:'om_tasks_reply'}}}})
   expect(overlapped).toBe(true)
   expect(proof).toHaveBeenCalledOnce()
   expect(reads).toBe(1)
   const receipts = await pool.query('SELECT role FROM session_messages WHERE session_id=$1 AND channel_message_id=$2',[sessionRef.id,'om_tasks_reply'])
   if (access === 'current') {
    expect(errors).toEqual([])
    expect(resultAdmitted).toBe(true)
    expect(dispatches.at(-1)).toContain(task.title)
    expect(delivered).toEqual([reply])
    expect(receipts.rows).toEqual([{role:'assistant'}])
   } else {
    expect(resultAdmitted).toBe(false)
    expect(errors).toEqual([expect.objectContaining({reason:'delivery_audience_unverified',retrySafe:false})])
    expect(delivered).toEqual([])
    expect(dispatches.join(' ')).not.toContain(task.title)
    expect(receipts.rows).toEqual([])
   }
  } finally { finishRead(); markRowsObserved(); proof.mockRestore() }
 }, 30_000)
 it('receives a new verified guest direct message only at the Public General record floor',async()=>{
  const current=await setup({guest:true});await current.run()
  expect(current.errors).toEqual([])
  expect(current.responses.join(' ')).toContain('Fictional admitted channel response')
  const {rows:[envelope]}=await current.f.pool.query(`SELECT visibility,cap,compartments FROM conversation_envelopes WHERE session_id=$1`,[current.sessionRef.id])
  expect(envelope).toEqual({visibility:'workspace',cap:'public',compartments:[]})
  const visible=await queryWithRLS(current.f.firstId,`SELECT role,content,sensitivity,user_id FROM session_messages WHERE session_id=$1 ORDER BY sequence_num`,[current.sessionRef.id])
  expect(visible.rows).toMatchObject([{role:'user',sensitivity:'public',user_id:null},{role:'assistant',sensitivity:'public',user_id:null}])
 })
 it('assesses the actual channel request only after authored input is stored and admitted',async()=>{
  const current=await setup({adaptive:true});await current.run()
  expect(current.errors).toEqual([]);expect(current.assessmentInputs).toHaveLength(1);expect(current.assessmentAuthored).toEqual([true])
  expect(current.responses.join(' ')).toContain('Fictional admitted channel response')
 })
 it('keeps quarantined dialogue out of the original provider classifier and main turn',async()=>{
  const current=await setup({adaptive:true,quarantinedHistory:true});await current.run()
  expect(current.errors).toEqual([])
  expect(current.assessmentInputs).toHaveLength(1)
  expect(current.assessmentInputs[0]).toContain('Fictional previously delivered history.')
  expect(current.assessmentInputs[0]).not.toContain('Fictional quarantined history.')
  expect(current.providerMessages[0]).toContain('Fictional previously delivered history.')
  expect(current.providerMessages[1]).toContain('Fictional previously delivered history.')
  expect(current.providerMessages.join('\n')).not.toContain('Fictional quarantined history.')
  expect(current.responses.join(' ')).toContain('Fictional admitted channel response')
 })
 it('withholds the next channel model request after actual assessment authority is withdrawn',async()=>{
  const current=await setup({adaptive:true,withdrawDuringAssessment:true})
  await current.run()
  expect(current.errors).toMatchObject([{reason:'authority_changed',retrySafe:false}])
  expect(current.assessmentInputs).toHaveLength(1);expect(current.assessmentAuthored).toEqual([true]);expect(current.providerMessages).toHaveLength(1)
  expect(current.responses).toEqual([]);expect(current.saved).toEqual([])
 })
 it('retains original query field observations and announces only committed channel pairs',async()=>{
  const current=await setup()
  const self=await updateSelfEntityAttributes({userId:current.f.ownerId,workspaceId:current.f.workspaceId,displayName:'Fictional channel identity',attributes:{name:'Fictional channel identity',role:{title:'Fictional planner'},licenses:['Fictional qualification']}})
  await current.run()
  expect(current.errors).toEqual([]);expect(current.responses.join(' ')).toContain('Fictional admitted channel response')
  expect(JSON.stringify(current.prompts[0])).not.toContain('Fictional channel identity')
  expect(JSON.stringify(current.prompts[1])).toContain('Fictional channel identity')
  expect(JSON.stringify(current.prompts[1])).toContain('Fictional planner')
  const lineage=async(ids:string[])=> (await current.f.pool.query<{kind:string;id:string;version:string}>(`WITH RECURSIVE nodes(kind,id,version) AS(
   SELECT 'session_message',id,scope_version::text FROM session_messages WHERE workspace_id=$1 AND id=ANY($2::uuid[])
   UNION SELECT edge.source_kind,edge.source_id,edge.source_version FROM nodes n JOIN scope_derivations d
    ON d.workspace_id=$1 AND d.resource_kind=n.kind AND d.resource_id=n.id AND d.resource_version=n.version
    JOIN scope_derivation_sources edge ON edge.workspace_id=d.workspace_id AND edge.derivation_id=d.id
  ) SELECT * FROM nodes`,[current.f.workspaceId,ids])).rows
  const retained=await lineage(current.saved)
  const profileFields=(await current.f.pool.query('SELECT fields FROM application_field_resources WHERE workspace_id=$1 AND id=ANY($2::uuid[])',
    [current.f.workspaceId,retained.filter(n=>n.kind==='application_field').map(n=>n.id)])).rows
  expect(profileFields.some(row=>row.fields.includes('profile.role')&&row.fields.includes('profile.extra'))).toBe(true)
  expect(retained).toContainEqual(expect.objectContaining({kind:'entity',id:self.id}))
  expect(current.sourceSets).toHaveLength(1);expect(current.sourceSets[0].some(source=>source.resourceKind==='application_field')).toBe(true)
  const pair=(await current.f.pool.query<{id:string}>(`SELECT id FROM session_messages WHERE session_id=$1 AND (content @> '[{"type":"tool_use","name":"fixtureReadSession"}]'::jsonb OR content @> '[{"type":"tool_result","name":"fixtureReadSession"}]'::jsonb)`,[current.sessionRef.id])).rows
  expect(pair).toHaveLength(2)
  for(const row of pair){
   const roots=await lineage([row.id])
   for(const source of current.sourceSets[0].filter(source=>source.resourceKind==='application_field'))
    expect(roots).toContainEqual({kind:'application_field',id:source.resourceId,version:source.version})
  }
  expect(current.committed.length).toBeGreaterThan(0);expect(current.committed).not.toContain(false)
 })
 it('rolls the complete channel batch back on a later result insert without saved-row events',async()=>{
  const current=await setup();current.disableBackgroundText()
  await current.f.pool.query(`ALTER TABLE session_messages ADD CONSTRAINT fixture_channel_pair_failure CHECK(workspace_id<>'${current.f.workspaceId}'::uuid OR NOT content @> '[{"type":"tool_result","name":"fixtureReadSession"}]'::jsonb) NOT VALID`)
  try{
   await current.run().catch(error=>current.errors.push(error))
   expect(current.sourceSets).toHaveLength(1)
   expect(current.errors.length).toBeGreaterThan(0);expect(current.saved).toEqual([]);expect(current.responses).toEqual([])
   expect((await current.f.pool.query(`SELECT id FROM session_messages WHERE session_id=$1 AND role='assistant'`,[current.sessionRef.id])).rows).toEqual([])
  }finally{await current.f.pool.query('ALTER TABLE session_messages DROP CONSTRAINT fixture_channel_pair_failure')}
 })
})

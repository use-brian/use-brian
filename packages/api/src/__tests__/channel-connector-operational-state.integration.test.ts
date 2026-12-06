/** [COMP:api/channel-recording] Operational connector progress must not cancel a
 * retained channel turn. Database admission, archive client, tool injection,
 * preparation, kernel, currentness and recording delivery are real. Only model
 * and archive HTTP transports are synthetic; no production database is used. */
import { standardGemini } from './fixtures/standard-gemini.js'
import {randomBytes,randomUUID} from 'node:crypto'
import {afterAll,beforeAll,describe,expect,it,onTestFinished,vi} from 'vitest'
import {createGeminiProvider} from '@use-brian/agent-runtime/providers/gemini.js'
import {createRoutingProvider} from '@use-brian/agent-runtime/providers/routing.js'
import {wrapProvider} from '@use-brian/agent-runtime/providers/wrappers.js'
import {getAppPool,getPool,query} from '../db/client.js'
import {admitTelegramRecording,changeChannelRecording,confirmChannelRecordingOwner,recordDeliveredTelegramMessage} from '../channel-recording.js'
import {createDbChannelIntegrationStore,encryptCredentials} from '../db/channel-integrations.js'
import {createConnectorInstanceStore,type ConnectorInstance} from '../db/connector-instance-store.js'
import {createConnectorGrantStore} from '../db/connector-grant-store.js'
import {createDbConnectorStore} from '../db/connector-store.js'
import {createDbMcpSettingsStore} from '../db/mcp-settings-store.js'
import {createDbAssistantConnectorStore} from '../db/assistant-connector-store.js'
import {createDbMemoryStore} from '../db/memory-store.js'
import {createDbCapabilityStore} from '../db/capability-store.js'
import {createDbLinkedAccountStore} from '../db/linked-accounts.js'
import {channelLinkBindsHere} from '../db/channel-user-store.js'
import {findAssistantById} from '../db/users.js'
import {readSessionById} from '../db/sessions.js'
import {createDecisionRuntime} from '../decision-runtime.js'
import {createChatArchiveTools} from '../chat-archive/chat-tools.js'
import {MessageStoreClient} from '../chat-archive/message-store-client.js'
import {ensureChannelConnectorInstance} from '../ingest/channel-connector-instance.js'
import {ensureWhatsappConnectorInstance} from '../ingest/whatsapp-connector-instance.js'
import {processChannelMessage,type ChannelPipelineParams} from '../routes/channel-pipeline.js'
import {channelUserErrorText} from '../routes/_channel-error-text.js'

const {assertLocalFixture}=await import(new URL('../../../../scripts/crm/local-fixture.mjs',import.meta.url).href)
await assertLocalFixture()
const [owner,workspace,assistant,channel,integration]=Array.from({length:5},()=>randomUUID())
let topic=17,conversation:string
const bot='987650001',sender='9100001001'
const key=randomBytes(32),instances=createConnectorInstanceStore(key),grants=createConnectorGrantStore()
const connectorStore=createDbConnectorStore(key),settings=createDbMcpSettingsStore()
const assistantConnectors=createDbAssistantConnectorStore(),linkedAccounts=createDbLinkedAccountStore()
const integrationStore=createDbChannelIntegrationStore(key),capabilityStore=createDbCapabilityStore()
const retainedMarker='The fictional observatory visit remains planned for Friday.'
const finalText='I reviewed the retained conversation and found the mailbox search capability.'
const mailboxQueries=['search mailbox emails','search mailbox messages','find email messages','search mailbox emails by subject']
const safeNotice="I can't show the result in this chat. If you asked me to take an action, check whether it went through before asking again."
let sessionId:string,mailbox:ConnectorInstance,history:unknown,bindings:unknown
const historySnapshot=async()=>(await query(`SELECT id,role,content,sequence_num,channel_message_id,sender_user_id,
 sensitivity,compartments,project_ids,scope_version,scope_held FROM session_messages
 WHERE session_id=$1 AND channel_message_id=ANY($2::text[]) ORDER BY sequence_num`,[sessionId,['retained-question','retained-answer']])).rows
const bindingSnapshot=async()=>(await query(`SELECT s.user_id,s.assistant_id,s.visibility,s.effective_clearance,s.context_group_id,
 s.context_project_id,s.context_compartments,s.recording_policy_id,s.recording_revision,s.recording_privacy_held,
 ci.recording_owner_user_id,ci.config->'deliveryAudienceBindings' approval,
 (SELECT jsonb_agg(to_jsonb(g) ORDER BY g.id) FROM connector_grant g WHERE g.connector_instance_id=$3) grants
 FROM sessions s JOIN channel_integrations ci ON ci.id=$2 WHERE s.id=$1`,[sessionId,integration,mailbox.id])).rows
const incoming=(id:string,text:string)=>admitTelegramRecording({integrationId:integration,conversationId:conversation,
 assistantId:assistant,providerMessageId:id,text,senderUserId:owner})
const delivered=(id:string,text:string)=>recordDeliveredTelegramMessage({channelId:conversation,providerMessageId:id,text,
 botId:bot,botUsername:'fictional_operational_bot'})
type ModelRequest={contents?:{parts:{functionResponse?:{id:string;name:string;response:{result:string}}}[]}[];
 tools?:unknown;generationConfig?:{responseMimeType?:string;
 responseJsonSchema?:{properties?:{answers?:{properties?:Record<string,{properties:{value:{enum?:string[]}}}>}}}}}
const modelResponse=(parts:unknown[])=>new Response('data: '+JSON.stringify({candidates:[{content:{role:'model',parts},finishReason:'STOP'}],
 usageMetadata:{promptTokenCount:3,candidatesTokenCount:2}})+'\n\n',{headers:{'content-type':'text/event-stream'}})

describe.sequential('[COMP:api/channel-recording] connector operational progress during retained Telegram turns',()=>{
 beforeAll(async()=>{
  // query()/getPool() intentionally use the fixture owner for system work and
  // seeding. Request RLS must be checked on the real app pool, including table
  // ownership (an owner can bypass RLS even without either role flag).
  const app=await getAppPool().connect()
  try{expect((await app.query(`SELECT current_user,r.rolsuper,r.rolbypassrls,
   EXISTS(SELECT 1 FROM pg_class c WHERE c.relowner=r.oid
    AND c.oid IN ('sessions'::regclass,'session_messages'::regclass)) AS owns_recording_tables
   FROM pg_roles r WHERE r.rolname=current_user`)).rows[0])
   .toEqual({current_user:'app_user',rolsuper:false,rolbypassrls:false,owns_recording_tables:false})}finally{app.release()}
  await query("INSERT INTO users(id,auth_provider,auth_provider_id,name) VALUES($1::uuid,'test',$1::text,'Fictional archive speaker')",[owner])
  await query("INSERT INTO workspaces(id,name,owner_user_id,plan,department_read_v2,project_shared_spaces) VALUES($1,'Fictional operational continuity',$2,'pro',true,false)",[workspace,owner])
  await query("INSERT INTO workspace_members(workspace_id,user_id,role,clearance) VALUES($1,$2,'owner','confidential')",[workspace,owner])
  await query("INSERT INTO assistants(id,name,workspace_id,clearance) VALUES($1,'Fictional continuity assistant',$2,'confidential')",[assistant,workspace])
  await linkedAccounts.upsert({userId:owner,assistantId:assistant,provider:'telegram',providerId:sender})
  await query("INSERT INTO channels(id,workspace_id,channel_type,display_name) VALUES($1,$2,'telegram','Fictional continuity bot')",[channel,workspace])
  const config={requireMentionOverrides:Array.from({length:5},(_,index)=>({chatId:'-1000001001',topicId:17+index})),deliveryAudienceBindings:[{version:1,
   channelId:'-1000001001',clearance:'confidential',expiresAt:null,approvedAt:'2026-10-01T00:00:00Z',projectIds:[],
   audienceType:'group',compartments:[],companyWide:true,recipientUserId:null,approvedByUserId:owner}]}
  await query("INSERT INTO channel_integrations(id,channel_id,channel_type,credentials,bot_user_id,config) VALUES($1,$2,'telegram',$3,$4,$5)",
   [integration,channel,encryptCredentials({bot_token:'fictional-operational-bot',webhook_secret:'fictional-operational-hook'},key),bot,config])
  await query('INSERT INTO channel_assistants(channel_id,assistant_id,external_surface_id) VALUES($1,$2,$3)',[channel,assistant,'-1000001001'])
  await confirmChannelRecordingOwner(integration,owner)
  mailbox=await instances.createUserInstance({userId:owner,createdBy:owner,provider:'imap',label:'Fictional mailbox',custom:false,
   connected:true,credentials:{type:'imap',email:'reader@example.invalid',appPassword:'fictional-password',imapHost:'imap.example.invalid',imapPort:993,smtpHost:'smtp.example.invalid',smtpPort:465},
   config:{mailboxIdle:{status:'connected',since:'2030-01-01T00:00:00Z',lastEventAt:null,lastError:null}}})
  await grants.create({actingUserId:owner,connectorInstanceId:mailbox.id,targetType:'workspace',targetId:workspace,compartments:[],projectIds:[]})
  await assistantConnectors.setEnabled(assistant,'imap',true)
 },30_000)
 afterAll(async()=>{
  vi.unstubAllGlobals()
  // The owned clone is disposed by the maintained fixture runner. Keep immutable
  // recording ancestry intact until that complete database cleanup.
  await getAppPool().end();await getPool().end()
 })

 it('[COMP:api/channel-connector-instance] rotates a paired WhatsApp source exactly once across concurrent provisioning', async () => {
  const channelId = randomUUID()
  await query("INSERT INTO channels(id,workspace_id,channel_type,enabled_capabilities,display_name) VALUES($1,$2,'whatsapp','{ingest}','Fictional source')", [channelId, workspace])
  const pair = (phone: string) => integrationStore.upsert({ channelId, channelType: 'whatsapp', teamId: null,
   teamName: phone, botUserId: null, botUsername: null, credentials: { phone_number: phone }, actingUserId: owner })
  const first = await pair('+1 202 555 0110')
  const provision = (generation: number) => ensureWhatsappConnectorInstance({
   channelIntegrationId: first.id, actingUserId: owner, expectedIdentityGeneration: generation })
  const original = await provision(first.identityGeneration!)
  const refresh = await pair('12025550110')
  expect(refresh).toMatchObject({ connectorInstanceId: original, identityGeneration: first.identityGeneration })
  await integrationStore.setStatusByChannelSystem(channelId, 'whatsapp', 'revoked')
  const reactivated = await pair('12025550110')
  expect(reactivated.connectorInstanceId).toBe(original)
  expect(reactivated.identityGeneration).toBeGreaterThan(refresh.identityGeneration!)
  const replacement = await pair('12025550111')
  expect(replacement.connectorInstanceId).toBeNull()
  expect(await integrationStore.setStatusByChannelSystem(channelId, 'whatsapp', 'revoked',
   { id: first.id, identityGeneration: reactivated.identityGeneration! })).toBe(false)
  expect((await integrationStore.getByChannelForWebhook(channelId, 'whatsapp'))?.connectorInstanceId).toBeNull()
  await expect(provision(reactivated.identityGeneration!)).rejects.toThrow(/identity changed/)
  const provisioned = await Promise.all(Array.from({ length: 4 }, () => provision(replacement.identityGeneration!)))
  expect(new Set(provisioned).size).toBe(1)
  expect(provisioned[0]).not.toBe(original)
  expect((await integrationStore.getByChannelForWebhook(channelId, 'whatsapp'))?.connectorInstanceId).toBe(provisioned[0])
  const existing = await query<{ id: string }>("SELECT id FROM connector_instance WHERE workspace_id=$1 AND config->>'channel_integration_id'=$2", [workspace, first.id])
  expect(existing.rows.map(row => row.id).sort()).toEqual([original, provisioned[0]].sort())
  const unknown = await pair('unknown')
  expect(unknown.connectorInstanceId).toBeNull()
  await expect(provision(unknown.identityGeneration!)).rejects.toThrow(/integration is unavailable/)
 })

 it.each(['slack', 'feishu', 'msteams'] as const)('[COMP:api/channel-connector-instance] rotates the %s source only when its provider identity changes', async provider => {
  const channelId = randomUUID()
  await query("INSERT INTO channels(id,workspace_id,channel_type,display_name) VALUES($1,$2,$3,'Fictional source')", [channelId, workspace, provider])
  const connect = (teamId: string, teamName: string) => integrationStore.upsert({ channelId, channelType: provider, teamId, teamName,
   botUserId: 'fixture-bot', botUsername: null, actingUserId: owner, credentials: {
    slack: { bot_token: 'fixture', signing_secret: 'fixture' },
    feishu: { app_id: teamId, app_secret: 'fixture', brand: 'feishu' as const },
    msteams: { app_id: 'fixture-bot', app_password: 'fixture', tenant_id: teamId },
   }[provider] })
  const first = await connect('initial-team', 'Original label')
  const id = await ensureChannelConnectorInstance({ provider, channelIntegrationId: first.id, fallbackLabel: provider, actingUserId: owner })
  expect((await connect('initial-team', 'Renamed label')).connectorInstanceId).toBe(id)
  expect((await connect('replacement-team', 'Renamed label')).connectorInstanceId).toBeNull()
 })

 it('[COMP:api/channel-connector-instance] rotates a Cloud WhatsApp source by Meta phone ID', async () => {
  const channelId = randomUUID()
  await query("INSERT INTO channels(id,workspace_id,channel_type,display_name) VALUES($1,$2,'whatsapp','Fictional cloud source')", [channelId, workspace])
  const connect = (id: string, label: string) => integrationStore.upsert({ channelId, channelType: 'whatsapp', teamId: '10000001', teamName: label,
   botUserId: id, botUsername: null, credentials: { provider: 'cloud_api', phone_number_id: id, waba_id: '10000001',
    access_token: 'fixture', app_secret: 'fixture', verify_token: 'fixture', display_phone_number: '+12025550109', graph_api_version: 'v21.0' },
   actingUserId: owner })
  const first = await connect('10000002', 'Fictional observatory')
  const id = await ensureChannelConnectorInstance({ provider: 'whatsapp', channelIntegrationId: first.id, fallbackLabel: 'WhatsApp', actingUserId: owner })
  expect((await connect('10000002', 'New label')).connectorInstanceId).toBe(id)
  expect((await connect('10000003', 'New label')).connectorInstanceId).toBeNull()
 })

 async function runTurn(id:string,authorityChange:boolean,credentialCurrent?:()=>Promise<boolean>,hold?:'before-progress'|'before-release'){
  // A source hold invalidates descendants in that conversation even after a
  // later release. Each test starts with an independent recorded topic.
  conversation=`-1000001001:topic:${topic++}`
  const personal=await incoming('initial-personal','Create a recording for this fictional conversation.')
  expect(personal).not.toBeNull()
  await changeChannelRecording({integrationId:integration,actorId:owner,id:personal!.policy.id,revision:personal!.policy.revision,
   enabled:true,destination:'workspace',projectId:null})
  const retained=await incoming('retained-question',retainedMarker)
  sessionId=retained!.session.id
  await delivered('retained-answer','The fictional Friday plan is recorded.')
  history=await historySnapshot();expect(history).toHaveLength(2)
  bindings=await bindingSnapshot()
  const mainRequests:ModelRequest[]=[],sent:string[]=[],errors:Error[]=[],notices:string[]=[]
  const dispatchOrder:Array<{phase:string;at:string;round?:number}>=[]
  const mark=(phase:string,round?:number)=>dispatchOrder.push({phase,at:new Date().toISOString(),...(round===undefined?{}:{round})})
  const holdRetainedMessage=async()=>{
   await query("UPDATE session_messages SET scope_held=true WHERE session_id=$1 AND channel_message_id='retained-question'",[sessionId])
   mark('retained-message-hold-committed')
  }
  const abortController=new AbortController();let pending:Promise<void>|undefined
  onTestFinished(async()=>{abortController.abort();await pending?.catch(()=>undefined);vi.unstubAllGlobals()})
  const provider=createRoutingProvider({gemini:wrapProvider(createGeminiProvider({kind:'ai-studio',
   endpoint:model=>`https://operational-model.example/models/${model}`,headers:async()=>({})}))})
  const archiveFetch=vi.fn(async()=>{throw new Error('Shared turns cannot reach the personal archive')})
  const archive=new MessageStoreClient({baseUrl:'https://archive.example',secret:'fictional-archive-signature',fetchImpl:archiveFetch})
  const messageText='Review the conversation and find the mailbox search capability.'
  const discoveryId=(index:number)=>`discovery-${id}-${index}`
  vi.stubGlobal('fetch',vi.fn(async(raw:unknown,init?:RequestInit)=>{
   const url=new URL(String(raw));expect(url.origin).toBe('https://operational-model.example')
   const request=JSON.parse(String(init?.body)) as ModelRequest
   const main=url.pathname.endsWith(`/${standardGemini.apiModelId}`)&&request.generationConfig?.responseMimeType!=='application/json'
   if(main){
    mainRequests.push(request)
    mark('provider-dispatch',mainRequests.length)
    const contents=JSON.stringify(request.contents)
    const tools=JSON.stringify(request.tools)
    expect(tools).not.toContain('searchChatHistory')
    expect(tools).not.toContain('listChatChannels')
    if(mainRequests.length===1){
     expect(contents).toContain(messageText)
     expect(contents).toContain(retainedMarker)
     expect(contents).toContain('The fictional Friday plan is recorded.')
     expect(tools).toContain('readChatHistory')
     return modelResponse([{functionCall:{id:'operational-context',name:'readChatHistory',
      args:{need:'missing_tool',target:'Find the mailbox search capability'}},thoughtSignature:'fictional-context'}])
    }
    expect(contents).toContain(retainedMarker)
    expect(contents).toContain('operational-context')
    const index=mainRequests.length-2
    if(index>0){
     const response=request.contents?.at(-1)?.parts.find(part=>part.functionResponse?.id===discoveryId(index-1))?.functionResponse
     expect(response?.name).toBe('mcp_search')
     expect(response?.response.result).toContain('imapSearchMessages')
    }
    if(index===mailboxQueries.length-1){
     await instances.setConfigSystem(mailbox.id,authorityChange?{authorityBoundary:'changed'}:
      {mailboxIdle:{status:'reconnecting',since:'2030-01-01T00:05:00Z',lastEventAt:null,lastError:'Fictional connection closed'}})
     mark(authorityChange?'configuration-withdrawal-committed':'operational-status-committed')
     if(hold==='before-progress')await holdRetainedMessage()
    }
    if(index<mailboxQueries.length){
     expect(tools).toContain('mcp_search')
     return modelResponse([{functionCall:{id:discoveryId(index),name:'mcp_search',
      args:{query:mailboxQueries[index],limit:1}},thoughtSignature:`fictional-discovery-${index}`}])
    }
    expect(index).toBe(mailboxQueries.length)
    if(hold==='before-release')await holdRetainedMessage()
    return modelResponse([{text:finalText}])
   }
   const properties=request.generationConfig?.responseJsonSchema?.properties?.answers?.properties
   const text=properties?JSON.stringify({answers:Object.fromEntries(Object.entries(properties).map(([field,value])=>{
    const choices=value.properties.value.enum??[]
    return[field,{value:['ordinary','continue','__new_topic__','none'].find(candidate=>choices.includes(candidate))??choices[0]}]
   }))}):'{"research":false,"operate_site":false,"reason":null,"topic_label":"fictional","state":"continue","confidence":1}'
   return modelResponse([{text}])
  }))
  const recording=await incoming(id,messageText);expect(recording!.session.id).toBe(sessionId)
  const selected=await findAssistantById(assistant),linked=await linkedAccounts.findByProvider('telegram',sender)
  expect(linked!.userId).toBe(owner)
  const senderLinkedIdentity=await channelLinkBindsHere(linked,assistant,owner,workspace);expect(senderLinkedIdentity).toBe(true)
  const publishSessionEvent=vi.fn(),onCleanup=vi.fn(async()=>{}),onToolStart=vi.fn(async(_id:string,_name:string)=>{})
  const onToolProgress:NonNullable<ChannelPipelineParams['hooks']['onToolProgress']>=async(event,dispatch)=>{
   if(event.type!=='tool_start')return
   await dispatch(()=>onToolStart(event.id,event.name))
  }
  pending=processChannelMessage({recording,admittedAnswerContext:{kind:'continue'},assistant:selected!,userId:owner,ownerId:owner,
   isIdentified:true,senderLinkedIdentity,externalGuest:false,channelType:'telegram',channelId:conversation,isGroupChat:true,
   channelIntegrationId:integration,channelIntegrationStore:integrationStore,incomingChannelMessageId:id,messageText,credentialCurrent,
   userContentBlocks:[{type:'text',text:messageText}],abortController,modelAlias:'standard',adaptiveResearchEnabled:false,
   decisionRuntime:createDecisionRuntime({llmProvider:provider,defaultLlmModel:standardGemini.alias}),
   configuredProviders:new Set(['gemini']),provider,systemPrompt:'Review the retained conversation and discover mailbox search.',
   tools:new Map(createChatArchiveTools({client:archive}).map(tool=>[tool.name,tool])),memoryStore:createDbMemoryStore(),capabilityStore,
   connectorStore,mcpSettingsStore:settings,assistantConnectorStore:assistantConnectors,connectorInstanceStore:instances,connectorGrantStore:grants,
   publishSessionEvent,hooks:{onCleanup,onConfirmationRequired:async()=>{throw new Error('Read-only discovery unexpectedly requested confirmation')},
    ...(hold==='before-progress'?{onToolProgress}:{}),
    sendError:async(error:Error)=>{errors.push(error);notices.push(channelUserErrorText(error));mark('safe-terminal-error')},
    sendResponse:async(text:string)=>{sent.push(text);mark('reply-received');await delivered(`reply-${id}`,text);mark('reply-persisted');return{channelMessageId:`reply-${id}`}}}
  } as unknown as ChannelPipelineParams)
  await pending
  mark('pipeline-finished')
  console.info('[connector operational acceptance boundary]',JSON.stringify({id,authorityChange,dispatchOrder,
   mainRequests:mainRequests.length,archiveCalls:archiveFetch.mock.calls.length,replyCount:sent.length,notices,
   errors:errors.map(error=>({name:error.name,reason:(error as Error&{reason?:string}).reason})),
   persistedReplies:(await query('SELECT count(*)::int count FROM session_messages WHERE session_id=$1 AND channel_message_id=$2',[sessionId,`reply-${id}`])).rows[0].count,
   session:(await query('SELECT status,turn_end_reason,turn_lease_token IS NULL AS lease_released FROM sessions WHERE id=$1',[sessionId])).rows[0],
   retainedHistoryUnchanged:JSON.stringify(await historySnapshot())===JSON.stringify(history),bindingsUnchanged:JSON.stringify(await bindingSnapshot())===JSON.stringify(bindings)}))
  expect(archiveFetch).not.toHaveBeenCalled()
  return{mainRequests,sent,errors,notices,publishSessionEvent,onCleanup,onToolStart}
 }

 it('delivers after retained history and MCP discovery despite ordinary mailbox status progress',async()=>{
  const result=await runTurn('operational-positive',false)
  expect(result.errors).toEqual([]);expect(result.notices).toEqual([])
  expect(result.mainRequests).toHaveLength(6)
  expect(result.sent).toEqual([finalText]);expect(result.onCleanup).toHaveBeenCalledOnce()
  const reply=(await query('SELECT role,content FROM session_messages WHERE session_id=$1 AND channel_message_id=$2',[sessionId,'reply-operational-positive'])).rows
  expect(reply).toEqual([{role:'assistant',content:[{type:'text',text:finalText}]}])
  const turnId=(await readSessionById(sessionId))?.turnId
  expect(turnId).toMatch(/^[a-f0-9]{64}$/)
  expect(result.publishSessionEvent).toHaveBeenCalledWith({kind:'turn_completed',sessionId,payload:{senderUserId:owner,turnId}})
  expect(await historySnapshot()).toEqual(history);expect(await bindingSnapshot()).toEqual(bindings)
  expect((await query('SELECT status,turn_lease_token FROM sessions WHERE id=$1',[sessionId])).rows[0]).toEqual({status:'idle',turn_lease_token:null})
 },90_000)
 it('refuses a genuine connector configuration change and sends a fixed safe terminal notice',async()=>{
  const result=await runTurn('authority-negative',true)
  expect(result.mainRequests).toHaveLength(5)
  expect(result.sent).toEqual([]);expect(result.errors).toHaveLength(1);expect(result.onCleanup).toHaveBeenCalledOnce()
  expect(result.errors[0].name).toBe('AuthorityChangedError');expect(result.notices).toEqual([safeNotice])
  expect((await query('SELECT id FROM session_messages WHERE session_id=$1 AND channel_message_id=$2',[sessionId,'reply-authority-negative'])).rows).toEqual([])
  expect(await historySnapshot()).toEqual(history);expect(await bindingSnapshot()).toEqual(bindings)
  expect((await query('SELECT status,turn_lease_token,turn_end_reason FROM sessions WHERE id=$1',[sessionId])).rows[0]).toEqual({status:'failed',turn_lease_token:null,turn_end_reason:'failed'})
 },90_000)
 it('rechecks the original channel credential after native evidence and withholds first dispatch',async()=>{
  const app=getAppPool(),original=app.query.bind(app)
  let current=true,nativeCaptures=0
  const checks:boolean[]=[]
  const observed=vi.spyOn(app,'query').mockImplementation((async(sql:string,values?:unknown[])=>{
   const result=await original(sql,values)
   if(typeof sql==='string'&&sql.includes('SELECT capture_conversation_evidence($1,$2) AS value FROM context')&&result.rows[0]?.value?.admitted===true){
    nativeCaptures++;current=false
   }
   return result
  }) as typeof app.query)
  try{
   const result=await runTurn('channel-credential-withdrawn',false,async()=>{checks.push(current);return current})
   expect(nativeCaptures).toBe(1)
   expect(checks[0]).toBe(true);expect(checks.at(-1)).toBe(false)
   expect(result.mainRequests).toHaveLength(0)
   expect(result.sent).toEqual([])
   expect(result.errors).toHaveLength(1)
   expect(result.errors[0]).toMatchObject({code:'source_unavailable',reason:'authority_changed',retrySafe:false})
   expect(result.notices).toEqual(['Could not verify the source needed for this reply.'])
   expect(result.onCleanup).toHaveBeenCalledOnce()
   expect((await query('SELECT id FROM session_messages WHERE session_id=$1 AND channel_message_id=$2',[sessionId,'reply-channel-credential-withdrawn'])).rows).toEqual([])
   expect(await historySnapshot()).toEqual(history);expect(await bindingSnapshot()).toEqual(bindings)
  }finally{observed.mockRestore()}
 },90_000)
 it('withholds an adapter-owned tool progress write when a retained source is held',async()=>{
  try{
   const result=await runTurn('held-before-tool-progress',false,undefined,'before-progress')
   expect(result.onToolStart).toHaveBeenCalledWith('discovery-held-before-tool-progress-2','mcp_search')
   expect(result.onToolStart).not.toHaveBeenCalledWith('discovery-held-before-tool-progress-3','mcp_search')
   expect(result.mainRequests).toHaveLength(5)
   expect(result.sent).toEqual([])
   expect(result.notices).toEqual([safeNotice])
   expect(result.errors[0]).toMatchObject({name:'AuthorityChangedError',reason:'authority_changed',retrySafe:false})
  }finally{await query("UPDATE session_messages SET scope_held=false WHERE session_id=$1 AND channel_message_id='retained-question'",[sessionId])}
 },90_000)
 it('withholds and stores no final recorder reply when a source is held after the last model request',async()=>{
  try{
   const result=await runTurn('held-before-final-release',false,undefined,'before-release')
   expect(result.mainRequests).toHaveLength(6)
   expect(result.sent).toEqual([]);expect(result.notices).toEqual([safeNotice])
   expect(result.errors[0]).toMatchObject({name:'AuthorityChangedError',reason:'authority_changed',retrySafe:false})
   expect((await query('SELECT id FROM session_messages WHERE session_id=$1 AND channel_message_id=$2',[sessionId,'reply-held-before-final-release'])).rows).toEqual([])
   expect((await query('SELECT scope_held FROM session_messages WHERE session_id=$1 AND channel_message_id=$2',[sessionId,'retained-question'])).rows).toEqual([{scope_held:true}])
  }finally{await query("UPDATE session_messages SET scope_held=false WHERE session_id=$1 AND channel_message_id='retained-question'",[sessionId])}
 },90_000)
})

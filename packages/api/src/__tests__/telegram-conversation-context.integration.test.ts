import * as dbClient from '../db/client.js'
/** [COMP:api/telegram-conversation-context] Durable approved topic history,
 * actual provider requests/delivery, privacy holds and executed stop guards. */
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { configureTelegramTextDeliveryObserver, createTelegramAdapter } from '@use-brian/channels'
import type { LLMProvider } from '@use-brian/agent-runtime/providers/types.js'
import { applyRLSGucs, getAppPool, getPool } from '../db/client.js'
import { getSessionMessages } from '../db/sessions.js'
import { findAssistantById } from '../db/users.js'
import { createDbCapabilityStore } from '../db/capability-store.js'
import { createDbLinkedAccountStore } from '../db/linked-accounts.js'
import { channelLinkBindsHere } from '../db/channel-user-store.js'
import { createDbMemoryStore } from '../db/memory-store.js'
import { createDbChannelIntegrationStore, encryptCredentials } from '../db/channel-integrations.js'
import { findTelegramConversationContext, assertTelegramConversationCurrent, recordDeliveredTelegramConversation } from '../telegram-conversation-context.js'
import { configureChannelRooms, postToChannelRoom, roomInputScope, renewChannelConversationGeneration } from '../channel-room/room.js'
import { appendChannelRoomMessage } from '../channel-room/messages.js'
import { sessionKindSql } from '../session-kind.js'
import { processChannelMessage } from '../routes/channel-pipeline.js'
import { confirmChannelRecordingOwner, admitTelegramRecording, changeChannelRecording } from '../channel-recording.js'
import { persistentContextFixture } from '../application-platform/__tests__/fixtures/persistent-context.js'
import { conversationAnchorWriteAdmissionActive,initializeConversationVisibility } from '../db/conversation-visibility.js'
import { readVerifiedChannelEnvelope, readVerifiedChannelRecordIds } from '../db/verified-channel-record.js'

const enabled = Boolean(process.env.TELEGRAM_CONTEXT_TEST_DATABASE_URL)
const { assertLocalFixture } = await import(new URL('../../../../scripts/crm/local-fixture.mjs',import.meta.url).href)
if (enabled) await assertLocalFixture()
const run = enabled ? describe.sequential : describe.skip
run('[COMP:api/telegram-conversation-context] normal topic continuity', () => {
  let fixture: Awaited<ReturnType<typeof persistentContextFixture>> | undefined
  beforeAll(async()=>{await initializeConversationVisibility();expect(conversationAnchorWriteAdmissionActive()).toBe(true)})
  afterEach(async () => { configureTelegramTextDeliveryObserver(); vi.restoreAllMocks(); await fixture?.cleanup(); fixture=undefined })
  afterAll(async () => { await getAppPool().end(); await getPool().end() })
  async function setup() {
    fixture = await persistentContextFixture()
    const f=fixture, channelId=randomUUID(), integrationId=randomUUID(), botId='987650001'
    const conversationId='-1000000019:topic:7', key=Buffer.alloc(32,7)
    const binding={version:1,channelId:'-1000000019',audienceType:'group',clearance:'confidential',companyWide:true,
      compartments:[],projectIds:[],recipientUserId:null,expiresAt:null,approvedByUserId:f.ownerId,approvedAt:'2026-10-01T00:00:00Z'}
    await f.pool.query("UPDATE workspaces SET department_read_v2=true,plan='pro' WHERE id=$1",[f.workspaceId])
    await f.pool.query("INSERT INTO channels(id,workspace_id,channel_type,display_name) VALUES($1,$2,'telegram','Fictional topic bot')",[channelId,f.workspaceId])
    await f.pool.query('INSERT INTO channel_assistants(channel_id,assistant_id) VALUES($1,$2)',[channelId,f.assistantId])
    await f.pool.query("INSERT INTO channel_integrations(id,channel_id,channel_type,credentials,bot_user_id,config) VALUES($1,$2,'telegram',$3,$4,$5)",
      [integrationId,channelId,encryptCredentials({bot_token:botId+':fictional',webhook_secret:'fictional'},key),botId,JSON.stringify({deliveryAudienceBindings:[binding]})])
    const input={integrationId,workspaceId:f.workspaceId,assistantId:f.assistantId,conversationId,userId:f.ownerId}
    return {f,channelId,integrationId,botId,conversationId,key,binding,input}
  }

  async function enableInternalText(s: Awaited<ReturnType<typeof setup>>) {
    const binding = {...s.binding,inputClearance:'internal',approvedAt:new Date(Date.now()-60_000).toISOString()}
    await s.f.pool.query("UPDATE channel_integrations SET config=jsonb_set(config,'{deliveryAudienceBindings}',$2::jsonb) WHERE id=$1",
      [s.integrationId,JSON.stringify([binding])])
    await s.f.pool.query("UPDATE assistants SET clearance='internal' WHERE id=$1",[s.f.assistantId])
  }

  async function recoverLegacyTopic(s: Awaited<ReturnType<typeof setup>>) {
    const db = await s.f.pool.connect()
    try {
      await db.query('BEGIN')
      const cutoff = (await db.query<{ applied_at: Date }>(
        "SELECT applied_at FROM public._migrations WHERE name='772_channel_media_receipts.sql'")).rows[0]!.applied_at.getTime()
      const approved = new Date(cutoff - 86_400_000), sent = new Date(cutoff - 60_000)
      const binding = { ...s.binding, approvedAt: approved.toISOString() }
      await db.query("UPDATE assistants SET clearance='internal' WHERE id=$1", [s.f.assistantId])
      await db.query("UPDATE channels SET enabled_capabilities=ARRAY['chat'] WHERE id=$1",[s.channelId])
      await db.query("UPDATE channel_integrations SET created_at=$2, config=jsonb_set(config,'{deliveryAudienceBindings}',$3) WHERE id=$1",
        [s.integrationId, approved, JSON.stringify([binding])])
      await db.query('UPDATE channel_assistants SET created_at=$2 WHERE channel_id=$1', [s.channelId, approved])
      const legacy = (await db.query<{id: string}>(`INSERT INTO sessions(assistant_id,user_id,workspace_id,channel_type,channel_id,
        visibility,anchor_kind,anchor_ref,effective_clearance,clearance_source,room_capture,created_at)
        VALUES($1,$2,$3,'telegram',$4,'workspace','channel',$4,'internal','assistant',true,$5) RETURNING id`,
      [s.f.assistantId,s.f.ownerId,s.f.workspaceId,s.conversationId,sent])).rows[0]!
      // Simulate the writer predating the privacy hold, inside this isolated
      // transaction. All contemporary admission/hold triggers run in the turn.
      await db.query('ALTER TABLE session_messages DISABLE TRIGGER aaab_recording_privacy_message')
      await db.query(`INSERT INTO session_messages(session_id,workspace_id,role,sequence_num,channel_message_id,
        sender_user_id,content,sensitivity,compartments,project_ids,scope_version,scope_held,created_at)
        VALUES($1,$2,'user',1,'7',$3,'[{"type":"text","text":"Earlier held text"}]','internal','{}','{}',1,false,$4),
              ($1,$2,'assistant',2,'8',NULL,'[{"type":"text","text":"Earlier held answer"}]','internal','{}','{}',1,false,$4)`,
      [legacy.id,s.f.workspaceId,s.f.ownerId,sent])
      await db.query('ALTER TABLE session_messages ENABLE TRIGGER aaab_recording_privacy_message')
      // Replay the immutable migration's data step against the pre-upgrade
      // exchange. The ordinary migration runner already installed its DDL.
      const migration = await readFile(new URL('../../migrations/8373_telegram_group_input_continuity.sql',import.meta.url),'utf8')
      await db.query(migration.slice(migration.indexOf('CREATE FUNCTION pg_temp.'),migration.indexOf('WITH legacy AS (')))
      const upgrade = migration.slice(migration.indexOf('WITH legacy AS ('),migration.lastIndexOf('COMMIT;'))
      for (const ineligible of [
        [{...binding,approvedAt:'2026-99-99T00:00:00Z'}], {malformed:true}, [{...binding,inputClearance:'confidential'}],
        [binding,{...binding,channelId:s.conversationId,inputClearance:'confidential'}],
      ]) {
        await db.query("UPDATE channel_integrations SET config=jsonb_set(config,'{deliveryAudienceBindings}',$2) WHERE id=$1",
          [s.integrationId,JSON.stringify(ineligible)])
        await db.query(upgrade)
        expect((await db.query('SELECT 1 FROM telegram_group_input_continuity WHERE workspace_id=$1',[s.f.workspaceId])).rowCount).toBe(0)
      }
      await db.query("UPDATE channel_integrations SET config=jsonb_set(config,'{deliveryAudienceBindings}',$2) WHERE id=$1",
        [s.integrationId,JSON.stringify([binding])])
      await db.query(upgrade)
      const recovered = await db.query('SELECT conversation_id FROM telegram_group_input_continuity WHERE workspace_id=$1',[s.f.workspaceId])
      expect(recovered.rows).toEqual([{conversation_id:s.conversationId}])
      expect((await db.query('SELECT recording_privacy_held FROM sessions WHERE id=$1',[legacy.id])).rows[0].recording_privacy_held).toBe(true)
      await db.query('COMMIT')
    } catch (error) {
      await db.query('ROLLBACK')
      throw error
    } finally { db.release() }
  }

  async function linkedSender(f: Awaited<ReturnType<typeof persistentContextFixture>>, userId: string) {
    const store = createDbLinkedAccountStore()
    const actorChannelId = userId === f.ownerId ? '91000082731' : '91000082732'
    await store.upsert({ userId, assistantId: f.assistantId, provider: 'telegram', providerId: actorChannelId })
    const linked = await store.findByProvider('telegram', actorChannelId)
    const senderLinkedIdentity = await channelLinkBindsHere(linked, f.assistantId, f.ownerId, f.workspaceId)
    expect(linked?.userId).toBe(userId)
    expect(senderLinkedIdentity).toBe(true)
    return { userId, actorChannelId, isIdentified: true, senderLinkedIdentity }
  }

  it('executes ordinary-owner migration and retains all canonical guards',async()=>{
    const role=(await getPool().query('SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user')).rows[0]
    expect(role).toEqual({rolsuper:false,rolbypassrls:false})
    for(const name of ['native_turn_helpers_current','native_turn_publication_contract','application_native_worklist_helpers_current']) {
      expect((await getPool().query(`SELECT public.${name}() ok`)).rows[0].ok).toBe(true)
    }
  })

  it('shares one room across senders, isolates topics, and leaves historical holds intact',async()=>{
    const s=await setup()
    const held=(await s.f.pool.query(`INSERT INTO sessions(assistant_id,user_id,workspace_id,channel_type,channel_id,visibility,anchor_kind,anchor_ref)
      VALUES($1,$2,$3,'telegram',$4,'workspace','channel',$4) RETURNING id,recording_privacy_held`,
    [s.f.assistantId,s.f.ownerId,s.f.workspaceId,s.conversationId])).rows[0]
    expect(held.recording_privacy_held).toBe(true)
    const first=await findTelegramConversationContext(s.input)
    const second=await findTelegramConversationContext({...s.input,userId:s.f.secondId})
    expect(first?.id).toBe(second?.id)
    expect(first).toMatchObject({visibility:'workspace',roomCapture:false,providerConversationContext:true})
    expect(first?.id).not.toBe(held.id)
    const other=await findTelegramConversationContext({...s.input,conversationId:'-1000000019:topic:8'})
    expect(other?.id).not.toBe(first?.id)
    expect((await s.f.pool.query('SELECT recording_privacy_held FROM sessions WHERE id=$1',[held.id])).rows[0].recording_privacy_held).toBe(true)
    await expect(s.f.pool.query('UPDATE sessions SET recording_privacy_held=false WHERE id=$1',[held.id])).rejects.toThrow('recording_privacy_review_required')
    await expect(s.f.pool.query('UPDATE sessions SET provider_conversation_context=true WHERE id=$1',[held.id])).rejects.toThrow('provider_context_identity_immutable')
    expect((await s.f.pool.query('SELECT recording_owner_user_id FROM channel_integrations WHERE id=$1',[s.integrationId])).rows[0].recording_owner_user_id).toBeNull()
  })

  it('intersects dense and sparse record selections with the same live topic and holds', async () => {
    const s = await setup()
    const topic = (await findTelegramConversationContext(s.input))!
    const sibling = (await findTelegramConversationContext({...s.input, conversationId:'-1000000019:topic:8'}))!
    const append = async (room: typeof topic, sequence: number) => (await appendChannelRoomMessage({
      sessionId: room.id, role: 'user', content: [{type:'text', text:`Fictional topic message ${sequence}`}],
      channelMessageId: String(sequence), senderUserId: s.f.ownerId, scope: roomInputScope(room, s.f.workspaceId),
      providerContext: {identity: room.providerContextIdentity!, generation: room.providerContextGeneration!},
    })).message.id
    const ids: string[] = []
    for (let sequence = 1; sequence <= 7; sequence++) ids.push(await append(topic, sequence))
    const siblingId = await append(sibling, 1)
    const heldId = ids[1]
    await s.f.pool.query('UPDATE session_messages SET scope_held=true WHERE id=$1', [heldId])
    const address = {session:topic, workspaceId:s.f.workspaceId, assistantId:s.f.assistantId,
      userId:s.f.secondId, member:true, room:true, integrationId:s.integrationId}
    const envelope = await readVerifiedChannelEnvelope(address)
    expect(envelope).toBeDefined()
    const version = envelope!.version
    await expect(readVerifiedChannelRecordIds(address, version, [...ids, siblingId, ids[0]]))
      .resolves.toEqual(new Set(ids.filter(id => id !== heldId)))
    await expect(readVerifiedChannelRecordIds(address, version, [ids[0], heldId, ids[4], ids[5], siblingId]))
      .resolves.toEqual(new Set([ids[0], ids[4], ids[5]]))
    await expect(readVerifiedChannelRecordIds(address, version, [])).resolves.toEqual(new Set())
    await expect(readVerifiedChannelRecordIds(address, String(BigInt(version) + 1n), [ids[0]])).resolves.toBeNull()
    await s.f.pool.query('DELETE FROM workspace_members WHERE workspace_id=$1 AND user_id=$2', [s.f.workspaceId, s.f.secondId])
    await expect(readVerifiedChannelRecordIds(address, version, [ids[0]])).resolves.toBeNull()
    await expect(readVerifiedChannelRecordIds(address, version, [])).resolves.toBeNull()
  })

  it.each(['legacy', 'split', 'recovered'] as const)('sends only readable topic messages to the provider and delivers the reply after reconstruction (%s)',async(policy)=>{
    const s=await setup(), room=await findTelegramConversationContext(s.input)
    expect(room).not.toBeNull()
    if (policy !== 'legacy') {
      await appendChannelRoomMessage({
        sessionId: room!.id, role: 'user', content: [{type:'text',text:'Restricted earlier budget discussion'}],
        channelMessageId:'41', senderUserId:s.f.ownerId, scope:roomInputScope(room!,s.f.workspaceId),
        providerContext:{identity:room!.providerContextIdentity!,generation:room!.providerContextGeneration!},
      })
      if (policy === 'recovered') await recoverLegacyTopic(s)
      else await enableInternalText(s)
    }
    const sibling=(await findTelegramConversationContext({...s.input,conversationId:'-1000000019:topic:8'}))!
    const siblingRow=await appendChannelRoomMessage({
      sessionId:sibling.id,role:'user',content:[{type:'text',text:'Do not include this sibling topic'}],
      channelMessageId:'52',senderUserId:s.f.ownerId,scope:roomInputScope(sibling,s.f.workspaceId),
      providerContext:{identity:sibling.providerContextIdentity!,generation:sibling.providerContextGeneration!},
    })
    expect(siblingRow.created).toBe(true)
    await s.f.memory('Private fixture fact must never reach the group',s.f.ownerId)
    const capture=vi.fn();configureChannelRooms({capturePost:capture})
    const assistant=(await findAssistantById(s.f.assistantId))!
    const requests:string[]=[], errors:Error[]=[], deliveries:Array<Record<string,unknown>>=[]
    let reply='Four sessions leave about one rest day between runs.',messageId=100
    vi.spyOn(globalThis,'fetch').mockImplementation(async(_url,init)=>{
      const body=JSON.parse(String(init?.body)) as Record<string,unknown>;deliveries.push(body)
      return new Response(JSON.stringify({ok:true,result:{message_id:messageId++,text:reply}}),{status:200})
    })
    configureTelegramTextDeliveryObserver(recordDeliveredTelegramConversation)
    const usage={inputTokens:5,outputTokens:5}
    let checkedSibling=false
    const provider:LLMProvider={name:'fictional-topic-context',models:['fixture'],
      async *stream(){throw new Error('A bounded text read must not start enrichment')},
      createSession(options){return {send(turn){return (async function*(){
        requests.push(JSON.stringify({options,turn}))
      if(!checkedSibling && policy === 'legacy'){
        const bounds=(await s.f.pool.query(`SELECT t.turn_lease_token token,e.version::text version,m.channel_message_id incoming
          FROM sessions t JOIN conversation_envelopes e ON e.session_id=t.id
          JOIN session_messages m ON m.session_id=t.id AND m.role='user' AND m.sender_user_id=$2
          WHERE t.id=$1 ORDER BY m.sequence_num DESC LIMIT 1`,[room!.id,s.f.ownerId])).rows[0]
        const signature='SELECT public.capture_verified_telegram_conversation_evidence($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) AS proof'
        const sql=async(actorEpoch:number,source:unknown)=>{
          const client=await getAppPool().connect()
          try {
            await client.query('BEGIN')
            await applyRLSGucs(client,s.f.ownerId,s.f.assistantId)
            await client.query("SELECT set_config('app.agent_shared_audience','true',true)")
            return (await client.query(signature,[s.f.workspaceId,room!.id,s.f.ownerId,s.f.assistantId,
              s.conversationId,s.integrationId,s.botId,actorEpoch,bounds.version,bounds.token,'91000082731',
              bounds.incoming,JSON.stringify([source])])).rows[0]?.proof
          } finally { await client.query('ROLLBACK'); client.release() }
        }
        const foreign={kind:'session_message',id:siblingRow.message.id,version:'1'}
        expect(await sql(room!.providerContextGeneration!,foreign)).toBeNull()
        await expect(sql(room!.providerContextGeneration!+1,foreign)).rejects.toThrow('provider_context_unavailable')
        checkedSibling=true
      }
      yield {type:'message_start' as const,model:'fixture'}
      yield {type:'text_delta' as const,text:reply}
      yield {type:'message_end' as const,stopReason:'end_turn' as const,usage}
    })()}}}}
    const turn=async(text:string,userId=s.f.ownerId,image=false)=>{
      const context=await findTelegramConversationContext({...s.input,userId})
      if(!context)throw Error('Expected approved topic context')
      const adapter=createTelegramAdapter({token:s.botId+':fictional',botUsername:'fictional_bot',config:{requireMention:false},deliveryOrigin:{integrationId:s.integrationId,generation:context.providerContextGeneration!}})
      const linked=await linkedSender(s.f,userId)
      const providerMessageId=String(messageId++)
      const message = {message_id:Number(providerMessageId),date:Math.ceil(Date.now()/1000),
        chat:{id:-1000000019,type:'supergroup',is_forum:true},from:{id:Number(linked.actorChannelId),is_bot:false},
        message_thread_id:7,is_topic_message:true,text}
      const incomingMessage = adapter.parseIncoming({update_id:Number(providerMessageId),message})!
      expect(incomingMessage.channelId).toBe(s.conversationId)
      await processChannelMessage({...linked,ownerId:s.f.ownerId,assistant,conversationContext:context,incomingMessage,
        channelType:'telegram',channelId:s.conversationId,channelIntegrationId:s.integrationId,
        telegramProviderIdentity:context.providerContextIdentity!,
        channelIntegrationStore:createDbChannelIntegrationStore(s.key),isGroupChat:true,incomingChannelMessageId:providerMessageId,
        messageText:text,userContentBlocks:[{type:'text',text},...(image?[{type:'image' as const,mimeType:'image/png',data:'RklDVElPTkFMX0lNQUdF'}]:[])],
        modelAlias:'standard',adaptiveResearchEnabled:false,abortController:new AbortController(),provider,systemPrompt:'Private fixture instructions',
        tools:new Map(),memoryStore:createDbMemoryStore(),capabilityStore:createDbCapabilityStore(),hooks:{
          async onConfirmationRequired(){throw Error('Unexpected confirmation')},async sendError(error){errors.push(error)},
          async sendResponse(text,_documents,_question,_actions,telegramDispatch){
            await assertTelegramConversationCurrent(context)
            return {channelMessageId:await adapter.sendMessage(s.conversationId,{text,format:'markdown',telegramDispatch})}
          },
        }})
    }
    await turn('I run four times a week. How many rest days are there?')
    expect(errors).toEqual([])
    expect(requests).toHaveLength(1)
    const reopenCode=`const input=JSON.parse(await new Promise(r=>{let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>r(s))}));
      const {findTelegramConversationContext}=await import(${JSON.stringify(new URL('../telegram-conversation-context.ts',import.meta.url).href)});
      const {getSessionMessages}=await import(${JSON.stringify(new URL('../db/sessions.ts',import.meta.url).href)});
      const {getPool,getAppPool}=await import(${JSON.stringify(new URL('../db/client.ts',import.meta.url).href)});
      const room=await findTelegramConversationContext(input);const messages=await getSessionMessages(room.id,{excludeHeld:true});
      console.log('REOPEN_RESULT '+JSON.stringify({id:room.id,roles:messages.map(m=>m.role)}));await getPool().end();await getAppPool().end();`
    const reopened=spawnSync(process.execPath,['--import','tsx','--input-type=module','-e',reopenCode],{
      cwd:new URL('../..',import.meta.url),env:process.env,input:JSON.stringify(s.input),encoding:'utf8',timeout:30_000,
    })
    expect(reopened.status,reopened.stderr).toBe(0)
    const restored=JSON.parse(reopened.stdout.split('REOPEN_RESULT ')[1].trim())
    expect(restored).toEqual({id:room!.id,roles:policy !== 'legacy' ? ['user','user','assistant'] : ['user','assistant']})
    if (policy !== 'recovered') await s.f.pool.query('UPDATE channel_integrations SET identity_generation=identity_generation+1 WHERE id=$1',[s.integrationId])
    reply='Yes, that schedule makes sense.'
    await turn('Does this make sense?',s.f.secondId,policy === 'legacy')
    expect(errors).toEqual([])
    expect(requests).toHaveLength(2)
    expect(requests[1]).toContain('Does this make sense?')
    if (policy === 'legacy') expect(requests[1]).toContain('RklDVElPTkFMX0lNQUdF')
    expect(requests.join(' ')).not.toContain('Restricted earlier budget discussion')
    expect(requests.join(' ')).not.toContain('Earlier held')
    expect(requests[1]).toContain('I run four times a week')
    if (policy === 'legacy') expect(requests[1]).toContain('Four sessions leave about one rest day')
    expect(requests[1]).not.toContain('Private fixture fact')
    expect(requests[1]).not.toContain('Private fixture instructions')
    expect(deliveries).toHaveLength(2)
    if (policy === 'legacy') expect(checkedSibling).toBe(true)
    expect(requests[1]).not.toContain('Do not include this sibling topic')
    expect(capture).not.toHaveBeenCalled()
    expect((await s.f.pool.query(`SELECT id FROM sessions s WHERE s.id=$1 AND ${sessionKindSql.surfacesBeyondAnchor('s')}`,[room!.id])).rows).toHaveLength(0)
    const messages=await getSessionMessages(room!.id,{excludeHeld:true})
    const turns = policy !== 'legacy' ? messages.slice(1) : messages
    expect(turns.map(m=>m.role)).toEqual(['user','assistant','user','assistant'])
    expect(turns[2].senderUserId).toBe(s.f.secondId)
    expect(JSON.stringify(turns[2].content)).not.toContain('RklDVElPTkFMX0lNQUdF')
    if (policy !== 'legacy') {
      const rows = await s.f.pool.query("SELECT sensitivity FROM session_messages WHERE session_id=$1 AND role='user' ORDER BY sequence_num",[room!.id])
      expect(rows.rows.map(row=>row.sensitivity)).toEqual(['confidential','internal','internal'])
    }
    if (policy === 'recovered') {
      const integrationStore = createDbChannelIntegrationStore(s.key)
      const { createDeliveryAudienceEnvelopeResolver } = await import('../context-scope/delivery-authority.js')
      const resolve = createDeliveryAudienceEnvelopeResolver({integrationStore})
      const input = {workspaceId:s.f.workspaceId,assistantId:s.f.assistantId,userId:s.f.ownerId,channelType:'telegram',
        channelId:s.conversationId,channelIntegrationId:s.integrationId,recipientType:'group' as const}
      expect(await resolve({...input,channelId:sibling.channelId})).not.toHaveProperty('inputCeiling')
      expect(await resolve({...input,channelId:'-1000000019'})).not.toHaveProperty('inputCeiling')
      const recovered = await resolve(input)
      expect(recovered).toMatchObject({inputCeiling:{clearance:'internal'}})
      if (!recovered.allowed || !recovered.inputApprovedAt) throw new Error('Expected the recovered approval time')
      const adapter = createTelegramAdapter({token:s.botId+':fictional',botUsername:'fictional_bot',config:{requireMention:false}})
      const update = {message_id:300,date:Math.floor(recovered.inputApprovedAt/1000)-1,chat:{id:-1000000019,type:'supergroup'},
        from:{id:91000082731,is_bot:false},message_thread_id:7,is_topic_message:true,text:'Delayed'}
      const { telegramRoomInput } = await import('../channel-room/turn.js')
      for (const message of [update,{...update,date:Math.ceil(Date.now()/1000),forward_date:update.date}]) {
        const incoming = adapter.parseIncoming({update_id:300,message})!
        expect(telegramRoomInput(recovered,incoming)).toMatchObject({ceiling:{clearance:'confidential'}})
      }
      await s.f.pool.query("UPDATE channels SET enabled_capabilities='{}' WHERE id=$1",[s.channelId])
      expect(await resolve(input)).not.toHaveProperty('inputCeiling')
      await s.f.pool.query("UPDATE channels SET enabled_capabilities=ARRAY['chat'] WHERE id=$1",[s.channelId])
      await s.f.pool.query('INSERT INTO channel_assistants(channel_id,assistant_id,external_surface_id) VALUES ($1,$2,$3)',[s.channelId,s.f.assistantId,s.conversationId])
      expect(await resolve(input)).not.toHaveProperty('inputCeiling')
      await s.f.pool.query('DELETE FROM channel_assistants WHERE channel_id=$1 AND external_surface_id=$2',[s.channelId,s.conversationId])
      expect(await resolve(input)).toMatchObject({inputCeiling:{clearance:'internal'}})
      const original = (await s.f.pool.query('SELECT config FROM channel_integrations WHERE id=$1',[s.integrationId])).rows[0].config
      await s.f.pool.query("UPDATE channel_integrations SET config=jsonb_set(config,'{deliveryAudienceBindings,0,approvedAt}',to_jsonb(now())) WHERE id=$1",[s.integrationId])
      expect(await resolve(input)).not.toHaveProperty('inputCeiling')
      await s.f.pool.query('UPDATE channel_integrations SET config=$2,identity_generation=identity_generation+1 WHERE id=$1',[s.integrationId,original])
      expect(await resolve(input)).not.toHaveProperty('inputCeiling')
    }
    expect((await s.f.pool.query("SELECT 1 FROM memories WHERE workspace_id=$1 AND summary<>'Private fixture fact must never reach the group'",[s.f.workspaceId])).rows).toHaveLength(0)
  },90_000)

  it('renews read authority without changing activity or the stored row version',async()=>{
    const s=await setup(),room=(await findTelegramConversationContext(s.input))!
    const before=(await s.f.pool.query('SELECT xmin::text,last_active_at FROM sessions WHERE id=$1',[room.id])).rows[0]
    await assertTelegramConversationCurrent(room)
    expect((await s.f.pool.query('SELECT xmin::text,last_active_at FROM sessions WHERE id=$1',[room.id])).rows[0]).toEqual(before)
  })

  it.each(['stop recording','hold projected row','keep projected row'] as const)('checks the classified history again before using it in the reply (%s)',async(change)=>{
    const s=await setup(),room=(await findTelegramConversationContext(s.input))!
    const retainedText = 'The earlier calibration schedule used a five-minute interval.'
    const providerContext = {identity: room.providerContextIdentity!, generation: room.providerContextGeneration!}
    const roomScope = roomInputScope(room, s.f.workspaceId)
    if (change !== 'stop recording') {
      await appendChannelRoomMessage({ sessionId:room.id,role:'user',content:[{type:'text',text:'Restricted instrument calibration notes'}],
        channelMessageId:'719529',senderUserId:s.f.ownerId,scope:roomScope,providerContext })
      await enableInternalText(s)
    }
    const {message: prior} = await appendChannelRoomMessage({
      sessionId: room.id, role: 'user', content: [{type:'text', text:change === 'stop recording' ? retainedText
        : retainedText+'\n<attached_file name="sample.txt">Private file bytes</attached_file>'}],
      channelMessageId:'719530',senderUserId:s.f.ownerId,
      scope:change === 'stop recording' ? roomScope : {...roomScope,sensitivity:'internal'},providerContext,
    })
    const changeDuringClassification = async () => {
      if (change === 'keep projected row') return
      if (change === 'hold projected row') {
        await s.f.pool.query('UPDATE session_messages SET scope_held=true WHERE id=$1',[prior.id])
        return
      }
      await confirmChannelRecordingOwner(s.integrationId,s.f.ownerId)
      const recording=(await admitTelegramRecording({integrationId:s.integrationId,conversationId:s.conversationId,
        assistantId:s.f.assistantId,senderUserId:s.f.ownerId,providerMessageId:'future-consent-seed',text:'Future recording mirror'}))!
      await changeChannelRecording({integrationId:s.integrationId,actorId:s.f.ownerId,id:recording.policy.id,
        revision:recording.policy.revision,destination:'personal',projectId:null,enabled:false})
    }
    let stop: Promise<void> | undefined
    const requests: string[] = []
    const classifierRequests: string[] = []
    const deliver = vi.fn()
    const errors:unknown[]=[]
    const usage={inputTokens:2,outputTokens:2}
    const provider:LLMProvider={name:'fictional-context-stop',models:['fixture'],async *stream(request){
      expect(requests).toHaveLength(1)
      classifierRequests.push(JSON.stringify(request.messages))
      stop ??= changeDuringClassification()
      await stop
      yield {type:'message_start',model:'fixture'}
      yield {type:'text_delta',text:'{"topic_label":"Fixture","state":"continue","confidence":0.9}'}
      yield {type:'message_end',stopReason:'end_turn',usage}
    },createSession(options){return {send(turn){return (async function*(){
      requests.push(JSON.stringify(turn))
      yield {type:'message_start' as const,model:'fixture'}
      if (requests.length === 1) {
        expect(options.tools?.find(tool => tool.name === 'readChatHistory')).toBeDefined()
        yield {type:'tool_use_start' as const,id:'fictional-consent-history',name:'readChatHistory'}
        yield {type:'tool_use_delta' as const,id:'fictional-consent-history',input:JSON.stringify({
          need:'conversation_wide',target:'Summarize prior decisions from the calibration discussion',
        })}
        yield {type:'tool_use_end' as const,id:'fictional-consent-history'}
        yield {type:'message_end' as const,stopReason:'tool_use' as const,usage}
        return
      }
      yield {type:'text_delta' as const,text:'The calibration interval was five minutes.'}
      yield {type:'message_end' as const,stopReason:'end_turn' as const,usage}
    })()}}}}
    const linked=await linkedSender(s.f,s.f.ownerId)
    const messageText = 'Summarize how we decided on the calibration schedule across the whole conversation.'
    const adapter = createTelegramAdapter({token:s.botId+':fictional',config:{requireMention:false}})
    const incomingMessage = adapter.parseIncoming({message:{message_id:719531,date:Math.floor(Date.now()/1000),
      chat:{id:-1000000019,type:'supergroup',is_forum:true},from:{id:Number(linked.actorChannelId),is_bot:false},
      message_thread_id:7,is_topic_message:true,text:messageText}})!
    try{await processChannelMessage({...linked,ownerId:s.f.ownerId,assistant:(await findAssistantById(s.f.assistantId))!,incomingMessage,
      conversationContext:room,channelType:'telegram',channelId:s.conversationId,channelIntegrationId:s.integrationId,
      telegramProviderIdentity:room.providerContextIdentity!,
      channelIntegrationStore:createDbChannelIntegrationStore(s.key),isGroupChat:true,incomingChannelMessageId:'719531',
      messageText,userContentBlocks:[{type:'text',text:messageText}],modelAlias:'standard',adaptiveResearchEnabled:false,
      abortController:new AbortController(),provider,systemPrompt:'Fixture',tools:new Map(),memoryStore:createDbMemoryStore(),
      capabilityStore:createDbCapabilityStore(),hooks:{async onConfirmationRequired(){throw Error('Unexpected confirmation')},
        async sendError(error){errors.push(error)},sendResponse:deliver}})
    }catch(error){errors.push(error)}
    expect(stop).toBeDefined()
    await stop
    if (change === 'stop recording') await expect(assertTelegramConversationCurrent(room)).rejects.toThrow('provider_context_unavailable')
    const allModelInput = [...requests,...classifierRequests].join(' ')
    expect(allModelInput).not.toContain('Restricted instrument calibration notes')
    expect(allModelInput).not.toContain('Private file bytes')
    expect(classifierRequests).toContainEqual(expect.stringContaining(retainedText))
    if (change === 'keep projected row') {
      expect(errors).toEqual([])
      expect(requests.slice(1).join(' ')).toContain(retainedText)
      expect(deliver.mock.calls.map(call=>call[0])).toContain('The calibration interval was five minutes.')
      return
    }
    expect(requests).toHaveLength(1)
    expect(requests[0]).toContain(messageText)
    expect(requests[0]).toContain(retainedText) // Consent was current for this first request.
    expect(deliver).not.toHaveBeenCalled()
    expect(errors.length).toBeGreaterThan(0)
  },60_000)

  it('normalizes the actual PostgreSQL bigint before the real store-to-context handoff',async()=>{
    const s=await setup(),store=createDbChannelIntegrationStore(s.key)
    const integration=(await store.getByChannelForWebhook(s.channelId,'telegram'))!
    expect(typeof integration.identityGeneration).toBe('number')
    const outbound=(await store.getCredentialsForAssistantSystem(s.f.assistantId,'telegram'))!
    const scoped=(await store.getCredentialsForAssistantIntegrationSystem(s.f.workspaceId,s.f.assistantId,s.integrationId,'telegram',s.conversationId))!
    expect(outbound.identityGeneration).toBe(integration.identityGeneration)
    expect(scoped.identityGeneration).toBe(integration.identityGeneration)
    const context=await findTelegramConversationContext({...s.input,expectedIdentity:{integrationId:integration.id,
      botId:integration.botUserId!,generation:integration.identityGeneration!}})
    expect(context?.providerContextGeneration).toBe(integration.identityGeneration)
  })

  it('accepts simultaneous same-generation renewal and rejects stale passive appends under the parent lock',async()=>{
    const s=await setup(),previous=(await findTelegramConversationContext(s.input))!
    await s.f.pool.query('UPDATE channel_integrations SET identity_generation=identity_generation+1 WHERE id=$1',[s.integrationId])
    const generation=previous.providerContextGeneration!+1
    const current=await Promise.all([renewChannelConversationGeneration(previous,generation),renewChannelConversationGeneration(previous,generation)])
    expect(current.map(room=>[room.id,room.providerContextGeneration])).toEqual([[previous.id,generation],[previous.id,generation]])
    await expect(postToChannelRoom({room:previous,workspaceId:s.f.workspaceId,senderUserId:s.f.ownerId,senderName:'Fictional sender',
      text:'Stale passive input',channelMessageId:'stale-passive'})).rejects.toThrow('provider_context_unavailable')
    await expect(appendChannelRoomMessage({sessionId:previous.id,role:'user',content:[{type:'text',text:'Uncorrelated input'}],
      channelMessageId:'missing-provenance',scope:roomInputScope(current[0],s.f.workspaceId)})).rejects.toThrow('provider_context_unavailable')
    expect(await getSessionMessages(previous.id)).toHaveLength(0)
  })

  it('never appends an old receipt when renewal occurs after its initial lookup',async()=>{
    const s=await setup(),previous=(await findTelegramConversationContext(s.input))!
    let announce!:()=>void,release!:()=>void
    const reached=new Promise<void>(resolve=>{announce=resolve}),resume=new Promise<void>(resolve=>{release=resolve})
    const original=dbClient.query;let paused=false
    const spy=vi.spyOn(dbClient,'query').mockImplementation((async(...args:Parameters<typeof dbClient.query>)=>{
      const result=await original(...args)
      if(!paused && String(args[0]).includes("s.provider_context_identity->>'integrationId'=$2")){
        paused=true;announce();await resume
      }
      return result
    }) as typeof dbClient.query)
    const pending=recordDeliveredTelegramConversation({channelId:s.conversationId,botId:s.botId,providerMessageId:'raced-receipt',
      text:'Old in-flight response',origin:{integrationId:s.integrationId,generation:previous.providerContextGeneration!}})
    try{
      await reached
      await s.f.pool.query('UPDATE channel_integrations SET identity_generation=identity_generation+1 WHERE id=$1',[s.integrationId])
      const current=(await findTelegramConversationContext(s.input))!
      expect(current.id).toBe(previous.id)
      release()
      await expect(pending).rejects.toThrow('provider_context_unavailable')
      expect(await getSessionMessages(previous.id)).toHaveLength(0)
    }finally{release();spy.mockRestore();await pending.catch(()=>{})}
  })

  it('renews the same bot generation without losing history and rejects stale or uncorrelated receipts',async()=>{
    const s=await setup(),room=(await findTelegramConversationContext(s.input))!
    const receipt={channelId:s.conversationId,botId:s.botId,providerMessageId:'visible-1',text:'Earlier visible reply',
      origin:{integrationId:s.integrationId,generation:room.providerContextGeneration!}}
    await recordDeliveredTelegramConversation(receipt)
    await recordDeliveredTelegramConversation({...receipt,providerMessageId:'unscoped',origin:undefined})
    await recordDeliveredTelegramConversation({...receipt,providerMessageId:'wrong-installation',origin:{...receipt.origin,integrationId:randomUUID()}})
    expect(await getSessionMessages(room.id)).toHaveLength(1)
    const store = createDbChannelIntegrationStore(s.key)
    const previousEpoch = { id: s.integrationId, identityGeneration: room.providerContextGeneration! }
    expect(await store.setStatusByChannelSystem(s.channelId,'telegram','revoked',previousEpoch)).toBe(true)
    expect(await store.setStatusByChannelSystem(s.channelId,'telegram','active',previousEpoch)).toBe(true)
    expect(await store.setStatusByChannelSystem(s.channelId,'telegram','revoked',previousEpoch)).toBe(false)
    await expect(recordDeliveredTelegramConversation({...receipt,providerMessageId:'stale-before-renewal'})).rejects.toThrow('provider_context_unavailable')
    await expect(findTelegramConversationContext({...s.input,expectedIdentity:room.providerContextIdentity!})).rejects.toThrow('provider_context_unavailable')
    const renewed=(await findTelegramConversationContext(s.input))!
    expect(renewed.id).toBe(room.id)
    expect(renewed.providerContextGeneration).toBe(room.providerContextGeneration!+1)
    expect(renewed.providerContextIdentity).toEqual(room.providerContextIdentity)
    await expect(assertTelegramConversationCurrent(room)).rejects.toThrow('provider_context_unavailable')
    await recordDeliveredTelegramConversation({...receipt,providerMessageId:'stale-after-renewal'})
    const current={...receipt,providerMessageId:'visible-2',text:'Current visible reply',origin:{...receipt.origin,generation:renewed.providerContextGeneration!}}
    await recordDeliveredTelegramConversation(current)
    await recordDeliveredTelegramConversation(current)
    expect((await getSessionMessages(room.id)).map(m=>m.channelMessageId)).toEqual(['visible-1','visible-2'])
  })

  it('attributes the same bot destination to the exact originating workspace integration',async()=>{
    const first=await setup(),firstRoom=(await findTelegramConversationContext(first.input))!
    try {
      const second=await setup(),secondRoom=(await findTelegramConversationContext(second.input))!
      await recordDeliveredTelegramConversation({channelId:second.conversationId,botId:second.botId,providerMessageId:'exact-origin',
        text:'Visible in the originating conversation',origin:{integrationId:second.integrationId,generation:secondRoom.providerContextGeneration!}})
      expect(await getSessionMessages(firstRoom.id)).toHaveLength(0)
      expect(await getSessionMessages(secondRoom.id)).toHaveLength(1)
    } finally {await first.f.cleanup()}
  })

  it('enforces the selected workspace audience through the genuine application role',async()=>{
    const s=await setup(),room=(await findTelegramConversationContext(s.input))!
    const read=async(userId:string)=>{
      const db=await getAppPool().connect()
      try{await db.query('BEGIN');await applyRLSGucs(db,userId)
        const rows=(await db.query('SELECT id FROM sessions WHERE id=$1',[room.id])).rows
        await db.query('COMMIT');return rows
      }catch(error){await db.query('ROLLBACK');throw error}finally{db.release()}
    }
    expect(await read(s.f.secondId)).toHaveLength(1)
    expect(await read(s.f.firstId)).toHaveLength(0)
    await s.f.pool.query('DELETE FROM workspace_members WHERE workspace_id=$1 AND user_id=$2',[s.f.workspaceId,s.f.secondId])
    expect(await read(s.f.secondId)).toHaveLength(0)
  })

  it('keeps context identity when a recorder appears, and enforces later stop and audience revocation',async()=>{
    const s=await setup(), room=(await findTelegramConversationContext(s.input))!
    await confirmChannelRecordingOwner(s.integrationId,s.f.ownerId)
    const recording=await admitTelegramRecording({integrationId:s.integrationId,conversationId:s.conversationId,assistantId:s.f.assistantId,
      senderUserId:s.f.ownerId,providerMessageId:'future-recording-1',text:'Future-only mirror'})
    expect(recording?.session.id).not.toBe(room.id)
    expect((await findTelegramConversationContext(s.input))?.id).toBe(room.id)
    await changeChannelRecording({integrationId:s.integrationId,actorId:s.f.ownerId,id:recording!.policy.id,revision:recording!.policy.revision,
      destination:'personal',projectId:null,enabled:false})
    expect(await findTelegramConversationContext(s.input)).toBeNull()
    await expect(assertTelegramConversationCurrent(room)).rejects.toThrow('provider_context_unavailable')
    await expect(recordDeliveredTelegramConversation({channelId:s.conversationId,botId:s.botId,providerMessageId:'blocked-send',text:'Must not retain',botUsername:'fictional_bot',origin:{integrationId:s.integrationId,generation:room.providerContextIdentity!.generation}})).rejects.toThrow('provider_context_unavailable')
    await s.f.pool.query("UPDATE channel_integrations SET config='{}' WHERE id=$1",[s.integrationId])
    expect(await findTelegramConversationContext(s.input)).toBeNull()
    expect((await s.f.pool.query('SELECT room_capture,provider_conversation_context FROM sessions WHERE id=$1',[room.id])).rows[0]).toEqual({room_capture:false,provider_conversation_context:true})
  })
})

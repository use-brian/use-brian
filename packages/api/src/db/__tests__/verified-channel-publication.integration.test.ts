/** A live provider append holds its record before the ordinary-role writer. [COMP:api/conversation-visibility] */
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { PoolClient } from 'pg'
import { afterAll,beforeAll,describe,expect,it } from 'vitest'
import { persistentContextFixture } from '../../application-platform/__tests__/fixtures/persistent-context.js'
import { applyRLSGucs,getAppPool,getPool,queryWithRLS,rollbackAndRelease,withRLSTransaction } from '../client.js'
import { initializeConversationVisibility,verifiedChannelPublicationActive } from '../conversation-visibility.js'
import { claimTurnLease,findOrCreateSession } from '../sessions.js'
import { pinVerifiedChannelPublication,type ChannelRecordPublication } from '../verified-channel-record.js'

const {assertLocalFixture}=await import(new URL('../../../../../scripts/crm/local-fixture.mjs',import.meta.url).href)
await assertLocalFixture()

describe('[COMP:api/conversation-visibility] verified provider publication pin',()=>{
  beforeAll(async()=>{await initializeConversationVisibility();expect(verifiedChannelPublicationActive()).toBe(true)})
  afterAll(async()=>{await getAppPool().end();await getPool().end()})

  it('projects only admitted text from exact current provider messages on the ordinary connection',async()=>{
    const f=await persistentContextFixture()
    try {
      const session=await findOrCreateSession({assistantId:f.assistantId,userId:f.ownerId,channelType:'telegram',channelId:'15550001333'})
      const contents=[
        [{type:'text',text:'First public line',providerSignature:'private signature'},
          {type:'text',text:{private:'not dialogue'}},{type:'image',data:'private bytes'},
          {type:'text',text:'Second public line'}],
        'Before <attached_file name="A">file quotes </attached_file> inside its own text</attached_file>after',
        'Visible<attached_file name="unfinished"',
        '<attached_file>private body without closing tag',
        [{type:'image',data:'private bytes'}],
        [{type:'text',text:'Private to the original speaker'}],
        [{type:'text',text:'hidden'},{type:'tool_result',content:'tool bytes'}],
        [{type:'text',text:'hidden'},{type:'host_observation',text:'host bytes'}],
      ]
      const {rows}=await f.pool.query<{id:string;sequence:number;digest:string}>(`
        INSERT INTO session_messages(session_id,role,content,sequence_num,workspace_id,user_id,
          sensitivity,compartments,project_ids,scope_version,scope_held)
        SELECT $1,'assistant',content,ord,$2,CASE WHEN ord=6 THEN $3::uuid END,'internal','{}','{}',1,false
        FROM jsonb_array_elements($4::jsonb) WITH ORDINALITY input(content,ord)
        RETURNING id,sequence_num AS sequence,encode(sha256(convert_to(content::text,'UTF8')),'hex') AS digest`,
      [session.id,f.workspaceId,f.ownerId,JSON.stringify(contents)])
      rows.sort((a,b)=>a.sequence-b.sequence)
      const ids=rows.map(row=>row.id),sequences=rows.map(row=>row.sequence),digests=rows.map(row=>row.digest)
      const sql='SELECT * FROM public.read_conversation_dialogue_text($1,$2,$3,$4,$5) ORDER BY sequence'
      const params=[f.workspaceId,session.id,ids,sequences,digests]
      const expected=['First public line\nSecond public line','Before','Visible',null,null,'Private to the original speaker']
        .map((body,index)=>({id:ids[index],role:'assistant',sequence:sequences[index],body}))
      expect((await queryWithRLS(f.ownerId,sql,params)).rows).toEqual(expected)
      expect((await queryWithRLS(f.ownerId,'SELECT content FROM session_messages WHERE id=$1',[ids[0]])).rows).toEqual([])
      await withRLSTransaction(f.ownerId,async client=>{
        await client.query("SELECT set_config('app.agent_shared_audience','true',true)")
        expect((await client.query(sql,params)).rows).toEqual(expected.slice(0,-1))
      })
      expect((await queryWithRLS(f.firstId,sql,params)).rows).toEqual([])
      for(const [requestedSequences,requestedDigests] of [
        [[sequences[1]],[digests[0]]],[[0],[digests[0]]],[[-2147483648],[digests[0]]],
        [[sequences[0]],['0'.repeat(64)]],[[],[digests[0]]],
      ]) {
        expect((await queryWithRLS(f.ownerId,sql,[f.workspaceId,session.id,[ids[0]],requestedSequences,requestedDigests])).rows).toEqual([])
      }
    } finally {await f.cleanup()}
  })

  it('checks an exact private recipient without carrying recipient grants into the reply write',async()=>{
    const f=await persistentContextFixture()
    try {
      await f.pool.query('UPDATE workspaces SET department_read_v2=true WHERE id=$1',[f.workspaceId])
      // Keep coverage for an existing Confidential DM after the bot's clearance drops.
      const address={assistantId:f.assistantId,userId:f.ownerId,channelType:'telegram',channelId:'15550001332'}
      const original=await findOrCreateSession(address)
      await f.pool.query("UPDATE assistants SET clearance='internal' WHERE id=$1",[f.assistantId])
      const session=await findOrCreateSession(address)
      expect(session.id).toBe(original.id)
      const token=(await claimTurnLease(session.id,f.assistantId))!
      const {version,cap}=(await f.pool.query<{version:string;cap:string}>(
        'SELECT version::text,cap FROM public.conversation_envelopes WHERE session_id=$1',[session.id])).rows[0]
      expect(cap).toBe('confidential')
      const binding:ChannelRecordPublication={address:{session,workspaceId:f.workspaceId,assistantId:f.assistantId,userId:f.ownerId,
        member:true,room:false},version,visibility:'private_by_kind'}
      const appTransaction=async<T>(actor:string,run:(tx:PoolClient)=>Promise<T>)=>{
        const tx=await getAppPool().connect()
        try {
          await tx.query('BEGIN');await applyRLSGucs(tx,actor,f.assistantId)
          await tx.query("SELECT set_config('app.v2_cap','internal',true)")
          return await run(tx)
        } finally { await rollbackAndRelease(tx) }
      }
      await appTransaction(f.ownerId,async tx=>{
        expect(await pinVerifiedChannelPublication(tx,binding,token,'native_reply')).toMatchObject({version,cap})
        expect((await tx.query(`SELECT current_setting('app.v2_assistant_id') AS assistant,
          current_setting('app.v2_cap') AS cap`)).rows[0]).toEqual({assistant:f.assistantId,cap:'internal'})
      })
      await expect(appTransaction(f.firstId,tx=>pinVerifiedChannelPublication(tx,binding,token,'native_reply')))
        .rejects.toMatchObject({code:'scope_source_changed'})
      await expect(appTransaction(f.ownerId,tx=>pinVerifiedChannelPublication(tx,binding,randomUUID(),'native_reply')))
        .rejects.toMatchObject({code:'scope_source_changed'})
      await expect(appTransaction(f.ownerId,tx=>pinVerifiedChannelPublication(tx,{...binding,version:String(BigInt(version)+1n)},token,'native_reply')))
        .rejects.toMatchObject({code:'scope_source_changed'})
    } finally { await f.cleanup() }
  })

  it('binds the exact current member, verified address and original lease through an app-role append and a later hold',async()=>{
    const f=await persistentContextFixture()
    const session=await findOrCreateSession({assistantId:f.assistantId,userId:f.ownerId,channelType:'telegram',channelId:'15550001331'})
    const token=(await claimTurnLease(session.id,f.assistantId))!
    const version=(await f.pool.query<{version:string}>('SELECT version::text AS version FROM public.conversation_envelopes WHERE session_id=$1',[session.id])).rows[0].version
    const binding:ChannelRecordPublication={address:{session,workspaceId:f.workspaceId,assistantId:f.assistantId,userId:f.ownerId,
      member:true,room:false},version}
    const signature='public.pin_verified_channel_conversation_append(uuid,uuid,uuid,uuid,text,text,boolean,boolean,bigint,uuid,uuid)'
    const sql=`SELECT ${signature.split('(')[0]}($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`
    const original=[f.workspaceId,session.id,f.ownerId,f.assistantId,'telegram',session.channelId,true,false,version,token,null]
    const tx=await getAppPool().connect(),revocation=await getPool().connect()
    let hold:Promise<unknown>|undefined
    try {
      await expect(queryWithRLS(f.firstId,sql,original)).rejects.toMatchObject({code:'42501',message:'conversation_access_denied'})
      await expect(queryWithRLS(f.ownerId,sql,[...original.slice(0,9),randomUUID(),null])).rejects.toMatchObject({code:'42501'})
      await tx.query('BEGIN');await applyRLSGucs(tx,f.ownerId,f.assistantId)
      expect(await pinVerifiedChannelPublication(tx,binding,token)).toMatchObject({version,visibility:'private_by_kind'})
      const blocked=(await revocation.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid
      hold=revocation.query('UPDATE public.sessions SET recording_privacy_held=true WHERE id=$1',[session.id])
      let waiting=false
      for(let attempt=0;attempt<40&&!waiting;attempt++) {
        waiting=(await tx.query<{blocked:boolean}>('SELECT pg_backend_pid()=ANY(pg_blocking_pids($1)) AS blocked',[blocked])).rows[0].blocked
        if(!waiting)await delay(20)
      }
      expect(waiting).toBe(true)
      await tx.query(`INSERT INTO public.session_messages(session_id,role,sender_user_id,content,sequence_num,workspace_id,user_id,
        sensitivity,compartments,project_ids,scope_version,scope_held) VALUES
        ($1,'user',$2,'[{"type":"text","text":"Fictional pinned channel input"}]',1,$3,$2,'internal','{}','{}',1,false)`,
      [session.id,f.ownerId,f.workspaceId])
      await tx.query('COMMIT')
      await hold
      await expect(queryWithRLS(f.ownerId,sql,original)).rejects.toMatchObject({code:'42501'})
      const ordinary=await queryWithRLS(f.ownerId,'SELECT content FROM public.session_messages WHERE session_id=$1',[session.id])
      expect(ordinary.rows).toEqual([])
      expect((await f.pool.query('SELECT id FROM public.session_messages WHERE session_id=$1',[session.id])).rowCount).toBe(1)
    } finally {
      await rollbackAndRelease(tx)
      await hold?.catch(()=>undefined)
      revocation.release()
      await f.cleanup()
    }
  })
})

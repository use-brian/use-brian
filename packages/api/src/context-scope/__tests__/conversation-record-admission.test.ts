/** [COMP:api/conversation-visibility] Optional capture requires the exact host
 * read owner, not merely a native credential snapshot. No database is used. */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {randomUUID} from 'node:crypto'
import {createExecutionContext} from '@use-brian/agent-runtime/security/execution-context.js'
import {ContextScopeAccumulator} from '@use-brian/agent-runtime/security/context-scope.js'
import type {AccessCeiling} from '@use-brian/agent-runtime/security/access-ceiling.js'
import {bindSessionTurnAuthority,createSessionAuthorityLease,supportsSessionAuthorityCapture,withCurrentReadAuthority} from '../authority-lease.js'
import {admitAttendedAudienceEvidence} from '../attended-audience.js'
import {tryReadTurnConversationRecord} from '../conversation-record-admission.js'
import {captureTurnHistory,configureTurnHistoryReaders} from '../../turn/history.js'

const port=vi.hoisted(()=>({query:vi.fn(),facts:vi.fn(),resolve:vi.fn()}))
vi.mock('../../db/client.js',async original=>({...await original<typeof import('../../db/client.js')>(),
 getAppPool:()=>({query:port.query}),runWithAgentAccess:async (_:unknown,read:()=>Promise<unknown>)=>read()}))
vi.mock('../session-authority-facts.js',async original=>({...await original<typeof import('../session-authority-facts.js')>(),
 readSessionAuthorityFacts:port.facts,decodeSessionAuthorityFacts:(_:unknown,raw:unknown)=>raw}))
vi.mock('../resolve-turn-scope.js',async original=>({...await original<typeof import('../resolve-turn-scope.js')>(),
 resolveLiveAccessCeilingSystem:port.resolve}))

const workspace=randomUUID(),user=randomUUID(),assistant=randomUUID(),sessionId=randomUUID()
const starting:AccessCeiling={workspaceId:workspace,userId:user,clearance:'internal',
 compartments:[],mutationCompartments:[],projectIds:[],visibilityAssistantIds:[assistant]}
const session={id:sessionId,assistantId:assistant,userId:user,contextGroupId:null,contextProjectId:null,
 contextLockedAt:new Date('2026-01-01T00:00:00Z'),visibility:'workspace' as const}
const facts={session,assistant:{id:assistant,workspaceId:workspace},credentialCurrent:true,member:null}
function fixture(opaque?:'maximum'|'credential'){
 let allowed=true
 const callback=vi.fn(async()=>allowed)
 const authority=createSessionAuthorityLease({starting,session,nativeSessionCredential:{userId:user,sessionId:randomUUID(),authVersion:1},
  ...(opaque==='maximum'?{maximumAccessCurrent:async()=>await callback()?starting:null}:{}),
  ...(opaque==='credential'?{credentialCurrent:callback}:{})})
 const execution=createExecutionContext({identity:{kind:'attended',principal:{kind:'workspace_member',userId:user,authenticationKind:'native_session'}},
  ownership:{kind:'workspace',workspaceId:workspace},access:{...starting,assistantId:assistant,assistantKind:'standard'},
  authority,writeDefaults:{compartments:[],projectIds:[]},lifecycle:{sessionId,channelType:'web',channelId:'office',abortSignal:new AbortController().signal}})
 return{authority,execution,callback,revoke:()=>{allowed=false}}
}
beforeEach(()=>{vi.clearAllMocks();port.facts.mockResolvedValue(facts);port.resolve.mockResolvedValue(starting)
 port.query.mockResolvedValue({rows:[{installed:true}]})})
afterEach(()=>configureTurnHistoryReaders(null))

describe('native record capture capability',()=>{
 it('identifies an unavailable checkout while acquiring new conversation evidence for the recipient',async()=>{
  const f=fixture(),unbind=bindSessionTurnAuthority(f.authority,{sessionId,assistantId:assistant,token:randomUUID()})
  const source={workspaceId:workspace,userId:null,assistantId:null,resourceKind:'conversation_record' as const,
   resourceId:sessionId,version:'1',sensitivity:'internal' as const,compartments:[],projectIds:[]}
  try{
   port.query.mockRejectedValueOnce(new Error('timeout exceeded when trying to connect'))
   await expect(admitAttendedAudienceEvidence(f.execution,{sources:[source]},starting,{turnDestinationSessionId:sessionId}))
    .rejects.toMatchObject({diagnostic:'verification_error',verificationPhase:'pool_checkout'})
   expect(port.query).toHaveBeenCalledOnce()
  }finally{unbind()}
 })

 for(const opaque of ['maximum','credential'] as const){
  it(`keeps attended native ${opaque} callback leases on the existing bounded/classified reader`,async()=>{
   const f=fixture(opaque),native={execution:f.execution,accumulator:new ContextScopeAccumulator()}
   expect(f.authority.snapshotNativeSessionCredential!()).toMatchObject({userId:user})
   expect(supportsSessionAuthorityCapture(f.authority)).toBe(false)
   // Unsupported leases must not be bound to the atomic SQL owner.
   expect(()=>bindSessionTurnAuthority(f.authority,{sessionId,assistantId:assistant,token:randomUUID()})).not.toThrow()
   const read=vi.fn(async()=>({messages:[],frame:{} as never,readTurnCount:async()=>0}))
   configureTurnHistoryReaders({native:read,stored:vi.fn(async()=>[])})
   const classified={readHistory:vi.fn(read)}
   const result=await captureTurnHistory(sessionId,{native,fromSequence:7,throughSequence:12,classified})()
   expect(result.source).toBe('native')
   expect(classified.readHistory).toHaveBeenCalledExactlyOnceWith(native,7)
   classified.readHistory.mockClear();read.mockClear()
   await captureTurnHistory(sessionId,{native,fromSequence:7,throughSequence:12})()
   expect(read).toHaveBeenCalledExactlyOnceWith(native,sessionId,7,12)
   expect(port.query).not.toHaveBeenCalled()
  })
  it(`retains fresh ${opaque} callback fences and sticky denial around opaque reads`,async()=>{
   const f=fixture(opaque)
   expect(await tryReadTurnConversationRecord(f.execution)).toBeNull()
   const read=vi.fn(async()=>{f.revoke();return 'must not escape'})
   await expect(withCurrentReadAuthority(f.authority,read)).rejects.toMatchObject({reason:'authority_changed'})
   expect(read).toHaveBeenCalledOnce()
   expect(f.callback).toHaveBeenCalledTimes(2)
   const later=vi.fn(async()=> 'must not read')
   await expect(withCurrentReadAuthority(f.authority,later)).rejects.toMatchObject({reason:'authority_changed'})
   expect(later).not.toHaveBeenCalled()
  })
 }
 it('fails closed without fallback when an activated owner is replaced, even after method restoration',async()=>{
  const f=fixture(),authority=f.authority
  expect(supportsSessionAuthorityCapture(authority)).toBe(true)
  expect(supportsSessionAuthorityCapture({...authority})).toBe(false)
  const original=authority.assertCurrent
  authority.assertCurrent=async()=>undefined
  expect(()=>supportsSessionAuthorityCapture(authority)).toThrow(/Access changed/)
  const read=vi.fn(async()=>({messages:[],frame:{} as never,readTurnCount:async()=>0}))
  configureTurnHistoryReaders({native:read,stored:vi.fn(async()=>[])})
  await expect(captureTurnHistory(sessionId,{native:{execution:f.execution,accumulator:new ContextScopeAccumulator()}})()).rejects.toMatchObject({reason:'authority_changed'})
  expect(read).not.toHaveBeenCalled()
  authority.assertCurrent=original
  expect(()=>supportsSessionAuthorityCapture(authority)).toThrow(/Access changed/)
  await expect(original()).rejects.toMatchObject({reason:'authority_changed'})
 })
 it('keeps exact capable capture, verifies live facts, and refuses revoked facts without fallback',async()=>{
  const f=fixture(),token=randomUUID()
  const unbind=bindSessionTurnAuthority(f.authority,{sessionId,assistantId:assistant,token})
  const record={source:{workspaceId:workspace,userId:null,assistantId:null,resourceKind:'conversation_record',resourceId:randomUUID(),
   version:'1',sensitivity:'internal',compartments:[],projectIds:[]},generation:'1',dataRevision:'1',rows:[],annotations:[],
   manifest:{afterSequence:6,throughSequence:12,topicThroughSequence:12,modelRecipe:'dialogue_text_v1',rowCount:0,annotationCount:0,
    payloadDigest:'a'.repeat(64),rowIdentityDigest:'b'.repeat(64),annotationIdentityDigest:'c'.repeat(64)}}
  const response=(authority:unknown)=>({rows:[{value:{authority,destination:{sensitivity:'internal',compartments:[],projectIds:[],generation:'1'},record}}]})
  port.query.mockResolvedValueOnce({rows:[{installed:true}]}).mockResolvedValueOnce(response(facts))
  const read=vi.fn(async()=>({messages:[],frame:{} as never,readTurnCount:async()=>0}))
  configureTurnHistoryReaders({native:read,stored:vi.fn(async()=>[])})
  try{
   const native={execution:f.execution,accumulator:new ContextScopeAccumulator()}
   const result=await captureTurnHistory(sessionId,{native,fromSequence:7,throughSequence:12,evidence:native.accumulator})()
   expect(result.source).toBe('record')
   expect(native.accumulator.evidence.sources).toEqual([record.source])
   expect(port.query.mock.calls[1][1].slice(9,13)).toEqual([token,6,12,null])
   expect(port.facts).not.toHaveBeenCalled() // verifies the acquisition's facts, not another snapshot
   const invalid=response(facts)
   invalid.rows[0].value.record={...record,manifest:{...record.manifest,afterSequence:5}}
   port.query.mockResolvedValueOnce({rows:[{installed:true}]}).mockResolvedValueOnce(invalid)
   await expect(captureTurnHistory(sessionId,{native,fromSequence:7,throughSequence:12})()).rejects.toMatchObject({code:'scope_source_changed'})
   expect(read).not.toHaveBeenCalled()
   port.query.mockResolvedValueOnce({rows:[{installed:true}]}).mockResolvedValueOnce(response({...facts,credentialCurrent:false}))
   await expect(captureTurnHistory(sessionId,{native,fromSequence:7,throughSequence:12})()).rejects.toMatchObject({reason:'authority_changed'})
   expect(read).not.toHaveBeenCalled()
  }finally{unbind()}
 })
 it('propagates activated capture failure without invoking fallback',async()=>{
  const f=fixture(),unbind=bindSessionTurnAuthority(f.authority,{sessionId,assistantId:assistant,token:randomUUID()})
  const failure=new Error('capture refused')
  port.query.mockResolvedValueOnce({rows:[{installed:true}]}).mockRejectedValueOnce(failure)
  const read=vi.fn(async()=>({messages:[],frame:{} as never,readTurnCount:async()=>0}))
  configureTurnHistoryReaders({native:read,stored:vi.fn(async()=>[])})
  try{
   await expect(captureTurnHistory(sessionId,{native:{execution:f.execution,accumulator:new ContextScopeAccumulator()}})()).rejects.toBe(failure)
   expect(read).not.toHaveBeenCalled()
   expect(port.query).toHaveBeenCalledTimes(2)
  }finally{unbind()}
 })
 it('does not turn a capable but unbound capture into optional fallback',async()=>{
  const f=fixture()
  await expect(tryReadTurnConversationRecord(f.execution)).rejects.toMatchObject({code:'scope_source_changed'})
  expect(port.query).toHaveBeenCalledTimes(1)
 })
})

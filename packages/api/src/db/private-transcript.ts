/** Same-owner conversation evidence, independent of upstream facts. [COMP:api/private-transcript] */
import {z} from 'zod'
import type {SessionContextAuthority} from '@use-brian/core/memory/session-state-types.js'
import {DerivedScopeError, type ScopeSource} from '@use-brian/agent-runtime/security/derived-scope.js'
import type {ExecutionContext} from '@use-brian/agent-runtime/security/execution-context.js'
import {bindScopeSources} from '@use-brian/agent-runtime/security/source-evidence.js'
import {applyRLSGucs,getAppPool,runWithAgentAccess,rollbackAndRelease} from './client.js'
import {readTurnContext} from '../context-scope/authority-lease.js'
import {contextVerificationUnavailable} from '../context-scope/delivery-failure.js'
import {privateHistoryText} from './session-legacy-history.js'
import type {SessionMessage} from './sessions.js'

export const PRIVATE_TRANSCRIPT_INSTRUCTION = 'Prior conversation turns record what you and the user said. Remember those choices, requests and statements. An earlier answer is not a fresh verification of external facts; check current sources when the present task needs current information. Preserve this distinction when summarizing.'

const capture=z.object({source:z.object({workspaceId:z.string().uuid(),userId:z.string().uuid(),assistantId:z.null(),
 resourceKind:z.literal('private_transcript'),resourceId:z.string().uuid(),version:z.literal('1'),
 sensitivity:z.enum(['public','internal','confidential']),compartments:z.array(z.string()),projectIds:z.array(z.string().uuid())}).strict(),
 rows:z.array(z.object({id:z.string().uuid(),sequence:z.number().int(),role:z.enum(['user','assistant']),timestamp:z.string(),
 available:z.literal(true),content:z.unknown()}))})

const privateResponderTurns=new WeakSet<ExecutionContext>()

/** This personal turn uses the private transcript owner's reader floor. */
export function bindPrivateResponderTranscript(execution:ExecutionContext):void{
 privateResponderTurns.add(execution)
}

export function usesPrivateResponderTranscript(execution:ExecutionContext):boolean{
 return privateResponderTurns.has(execution)
}

const nativeCredentials=new WeakMap<ExecutionContext,{userId:string;sessionId:string;authVersion:number}>()
/** Called by the canonical execution-context factory with middleware credentials. */
export function bindPrivateTranscriptCredential(execution:ExecutionContext,credential:{userId:string;sessionId:string;authVersion:number}):void{
 if(credential.userId!==execution.security.access.userId)throw new DerivedScopeError('scope_source_changed')
 nativeCredentials.set(execution,Object.freeze({...credential}))
}

/** Preserve the native credential when a trusted host wraps an execution's
 * lease/deadline. Do not manufacture transcript authority from queued claims.
 * The wrapper must retain the exact original access, identity and session;
 * readPrivateTranscript still checks its live (restricted) authority and SQL
 * revalidates the native credential before selecting any dialogue bytes. */
export function inheritPrivateTranscriptCredential(original:ExecutionContext,restricted:ExecutionContext):void{
 const credential=nativeCredentials.get(original)
 if(!credential)return
 const {abortSignal:originalSignal,...originalLifecycle}=original.lifecycle
 const {abortSignal:restrictedSignal,...restrictedLifecycle}=restricted.lifecycle
 if(restricted.identity!==original.identity||restricted.ownership!==original.ownership
  ||restricted.assistant!==original.assistant||restricted.surface!==original.surface
  ||restricted.security.access!==original.security.access||restricted.security.ceiling!==original.security.ceiling
  ||restricted.security.provenance!==original.security.provenance
  ||JSON.stringify(restrictedLifecycle)!==JSON.stringify(originalLifecycle))throw new DerivedScopeError('scope_source_changed')
 nativeCredentials.set(restricted,credential)
}

/** Automatic repair for a native owner's next turn in a frozen legacy chat. */
export async function resumePrivateLegacySession(workspaceId:string,sessionId:string,credential:{userId:string;sessionId:string;authVersion:number}):Promise<boolean>{
 const client=await getAppPool().connect()
 try{
  await client.query('BEGIN')
  await applyRLSGucs(client,credential.userId)
  const resumed=(await client.query<{resumed:boolean}>('SELECT resume_private_legacy_session($1,$2,$3,$4) AS resumed',
   [workspaceId,sessionId,credential.sessionId,credential.authVersion])).rows[0]?.resumed===true
  await client.query('COMMIT')
  return resumed
 }catch(error){await client.query('ROLLBACK');throw error}
 finally{await rollbackAndRelease(client)}
}

/** Upload identity is part of the dialogue; file bodies require a fresh read. */
export function privateTranscriptText(content: unknown, role: 'user'|'assistant'): string|null {
 if(role!=='user')return privateHistoryText(content,role)
 const blocks=typeof content==='string'?[{type:'text',text:content}]:Array.isArray(content)?content:[]
 if(blocks.some(block=>block?.type==='tool_result'||block?.type==='host_observation'))return null
 const text=blocks.flatMap(block=>block?.type==='text'&&typeof block.text==='string'?[block.text]:[]).join('\n')
 const headers=text.replace(/<attached_file\b([^>]*)>[\s\S]*?(?:<\/attached_file>|$)/gi,(_match,attrs:string)=>{
  const field=(name:string)=>JSON.stringify((new RegExp(`\\b${name}="([^"]*)"`,'i').exec(attrs)?.[1]??'').slice(0,1024))
  return `[Attached file: ${field('name')}; fileId: ${field('id')}; type: ${field('type')}]`
 }).replace(/<attached_file\b[^>]*$/gi,'')
 return privateHistoryText(headers,role)
}

/** Only a host native session lease can select this purpose; never a client flag. */
export async function readPrivateTranscript(authority:SessionContextAuthority,sessionId:string,throughSequence:number,
 window?:{fromSequence:number}):Promise<SessionMessage[]|null>{
 const {execution,accumulator}=authority,{identity,security,lifecycle}=execution
 const credential=nativeCredentials.get(execution)
 if(identity.kind!=='attended'||identity.principal.kind!=='workspace_member'||identity.principal.authenticationKind!=='native_session'
  ||lifecycle.sessionId!==sessionId||lifecycle.channelType!=='web'||security.access.sharedAudience||security.access.applicationBound
  ||security.access.systemRead||execution.surface.systemRead||execution.surface.clientSelfMemory
  ||!credential||credential.userId!==security.access.userId)return null
 const workspaceId=security.access.workspaceId
 if(window&&(!Number.isSafeInteger(window.fromSequence)||window.fromSequence<1||window.fromSequence>throughSequence))
  throw new DerivedScopeError('scope_evidence_missing')
 const parameters=[workspaceId,sessionId,credential.sessionId,credential.authVersion,throughSequence]
 const statement=window?'SELECT capture_private_transcript($1,$2,$3,$4,$5,$6) AS value'
  :'SELECT capture_private_transcript($1,$2,$3,$4,$5) AS value'
 if(window)parameters.push(window.fromSequence-1)
 await security.authority.assertCurrent()
 const captured=await readTurnContext(execution,()=>runWithAgentAccess(security.access,async()=>{
  const client=await getAppPool().connect().catch(error=>{throw contextVerificationUnavailable(error,'pool_checkout')??error})
  try{
   await client.query('BEGIN')
   await applyRLSGucs(client,security.access.userId)
   await client.query("SELECT set_config('app.v2_assistant_id',$1,true)",[execution.assistant.id])
   const raw=(await client.query<{value:unknown}>(statement,parameters)
    .catch(error=>{throw contextVerificationUnavailable(error,'conversation_history_capture')??error})).rows[0]?.value
   if(raw===null){await client.query('ROLLBACK');return null}
   const parsed=capture.parse(raw),source:ScopeSource=parsed.source
   if(source.workspaceId!==workspaceId||source.userId!==security.access.userId)throw new DerivedScopeError('scope_source_changed')
   const rows=parsed.rows.flatMap(row=>{
    if(window&&(row.sequence<window.fromSequence||row.sequence>throughSequence))throw new DerivedScopeError('scope_source_changed')
    const text=privateTranscriptText(row.content,row.role)
    return text?[bindScopeSources<SessionMessage>({id:row.id,sessionId,role:row.role,content:[{type:'text',text}],
     sequenceNum:row.sequence,createdAt:new Date(row.timestamp),replyToText:null,topicLabel:null,topicConfidence:null,
     channelMessageId:null,senderUserId:row.role==='user'?source.userId:null,senderAssistantId:null,attachments:[]},[source])]:[]
   })
   await client.query('COMMIT')
   return {source,rows}
  }finally{await rollbackAndRelease(client)}
 }))
 if(!captured)return null
 // Release transcript locks before checking live authority or adding evidence.
 await security.authority.assertCurrent()
 accumulator.note({sources:[captured.source]})
 return bindScopeSources(captured.rows,[captured.source])
}

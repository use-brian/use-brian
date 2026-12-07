/** Attended native read adapter for exact-instance protected MCP dispatch. [COMP:api/external-source-access] */
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { McpServerConfig, McpToolInfo } from '@use-brian/agent-runtime/mcp/types.js'
import { ContextScopeAccumulator } from '@use-brian/agent-runtime/security/context-scope.js'
import type { ExecutionContext } from '@use-brian/agent-runtime/security/execution-context.js'
import { SourceProtocolError } from '@use-brian/brian-app/connector'
import type { ConnectorInstanceStore } from '../db/connector-instance-store.js'
import { getAppPool, getPool, applyRLSGucs, runWithAgentAccess } from '../db/client.js'
import { getWorkspaceRoleSystem } from '../db/workspace-store.js'
import { createConnectorRuntimeAuthority } from './connector-runtime-authority.js'
import type { createConnectorActorKeyStore } from './connector-actor-keys.js'
import { createSourceAccessClient, type SourceAccessProfile, type SourceAccessClient } from './source-access.js'
import { createRetainedSourceAuthorityCoordinator } from './retained-source-authority.js'
import { applyApplicationRLSContext,releaseApplicationTransactionBinding } from './execution-context.js'
import { getSourceServiceExecutionBinding,assertSourceServiceRequest,assertSourceServiceScope,sourceServiceSubject,getSourceServiceReleaseIntent,type SourceServiceReleaseIntent } from './source-service-binding.js'
import { bindTrustedSourceRead } from './source-store.js'
import { mergeValidatedHeaders } from '../mcp/auth-headers.js'
import { mcpToolDisplayResult } from '../mcp/client.js'
import { attendedSourceActionsInput, attendedActionCatalog, executeAttendedSourceAction } from './attended-source-actions.js'

export type ConnectorSourceRuntime = {
  execution: ExecutionContext
  accumulator: ContextScopeAccumulator
  discover: (name: string) => Promise<McpServerConfig>
  call: (tool: string, input: Record<string, unknown>, overrides?: Record<string, string>, expected?: McpToolInfo) => Promise<unknown>
  assertCurrent: () => Promise<void>
  read?: (tool: string, input: Record<string, unknown>, retentionMode?: 'governed' | 'released_snapshot') => Promise<{ result: import('@modelcontextprotocol/sdk/types.js').CallToolResult; sources: import('@use-brian/agent-runtime/security/derived-scope.js').ScopeSource[] }>
  /** Host-only operation proof; never exposed as a model-callable tool or serialized catalog. */
  authorize: SourceAccessClient['authorize']
  authorizeRelease?: (request:import('@use-brian/brian-app/connector').SourceAuthorizationRequest,intent:SourceServiceReleaseIntent)=>Promise<import('./source-access.js').SourceOperationProof>
}
export type ConnectorSourceRuntimeFactory = (input: { workspaceId: string; instanceId: string;
  execution?: ExecutionContext; accumulator?: ContextScopeAccumulator; headers: Record<string, string>;
  /** Host registers the absence lease so introducing protected trust invalidates legacy dispatch. */
  onLegacyAdmission?: (assertCurrent: () => Promise<void>) => void }) => Promise<ConnectorSourceRuntime | null>
type SourceDeployment={issuer:string;keys?:ReturnType<typeof createConnectorActorKeyStore>;instances:ConnectorInstanceStore}
const deployments=new WeakMap<ConnectorSourceRuntimeFactory,SourceDeployment>()
export function getSharedSourceDeployment(){return sharedFactory?deployments.get(sharedFactory):undefined}
let sharedFactory: ConnectorSourceRuntimeFactory | undefined
let sharedInstances:ConnectorInstanceStore|undefined
export function getSharedSourceInstances(){return sharedInstances}
let sharedRetainedAuthority: { factory: ConnectorSourceRuntimeFactory; coordinator: ReturnType<typeof createRetainedSourceAuthorityCoordinator> } | undefined
/** Boot-owned composition port. This carries no positive authorization decision. */
export function configureConnectorSourceRuntimeFactory(factory: ConnectorSourceRuntimeFactory | undefined, options?: { instances: ConnectorInstanceStore }) {
  sharedFactory = factory
  sharedInstances = factory?options?.instances:undefined
  sharedRetainedAuthority = factory && options ? { factory,coordinator: createRetainedSourceAuthorityCoordinator({ factory,instances: options.instances }) } : undefined
}
export function getSharedConnectorSourceRuntimeFactory() { return sharedFactory }
export function getSharedRetainedSourceAuthority() { return sharedRetainedAuthority }
type ProfileRow = { attended_profile:string|null; attended_actions:unknown; source_effect_binding:'command_v1'|null; scoped_app_id:string|null; id: string; revision: string; status: string; issuer: string; audience: string; tenant: string;
  source_base_url: string; mcp_url: string; http_read_path: string | null }
function unavailable(): never { throw new SourceProtocolError('source_unavailable') }
const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

/** No key generation or global readiness override. Scoped attended setup owns its separate reviewed profile. */
export function createConnectorSourceRuntimeFactory(options: { issuer: string; keys?: ReturnType<typeof createConnectorActorKeyStore>;
  instances: ConnectorInstanceStore }): ConnectorSourceRuntimeFactory {
  const factory:ConnectorSourceRuntimeFactory=async input => {
    input = { ...input, headers: { ...input.headers } }
    const rows = (await getPool().query<ProfileRow>(`SELECT attended_profile,attended_actions,source_effect_binding,scoped_app_id,id,revision::text,status,issuer,audience,tenant,source_base_url,mcp_url,http_read_path
      FROM connector_source_profiles WHERE workspace_id=$1 AND original_connector_instance_id=$2 ORDER BY created_at,id`, [input.workspaceId,input.instanceId])).rows
    if (rows.length === 0) {
      let invalid = false
      input.onLegacyAdmission?.(async () => {
        if (invalid) unavailable()
        try {
          if ((await getPool().query(`SELECT 1 FROM connector_source_profiles WHERE workspace_id=$1 AND original_connector_instance_id=$2 LIMIT 1`,
            [input.workspaceId,input.instanceId])).rowCount) unavailable()
        } catch (error) { invalid = true; throw error }
      })
      return null
    }
    const live = rows.filter(row => row.status !== 'revoked'), profile = live[0]
    if (live.length !== 1 || profile.status !== 'qualified' || profile.issuer !== options.issuer) unavailable()
    const keys = options.keys
    if (!keys) unavailable()
    const execution = input.execution, accumulator = input.accumulator
    if (!execution || !(accumulator instanceof ContextScopeAccumulator) || execution.security.access.workspaceId !== input.workspaceId
      || execution.ownership.kind !== 'workspace' || execution.ownership.workspaceId !== input.workspaceId) unavailable()
    const service = getSourceServiceExecutionBinding(execution)
    if(profile.attended_profile && (!['attended_governed_read_v1','attended_governed_actions_v1'].includes(profile.attended_profile)||service||execution.security.access.sharedAudience))unavailable()
    const actionConfig=profile.attended_profile==='attended_governed_actions_v1'?attendedSourceActionsInput.parse(profile.attended_actions):undefined
    if(!actionConfig&&profile.attended_actions!=null)unavailable()
    if(profile.scoped_app_id&&(!service||service.row.appId!==profile.scoped_app_id))unavailable()
    const attended = execution.identity.kind === 'attended' && execution.identity.principal.kind === 'workspace_member' ? execution.identity.principal : undefined
    if (!service && (!attended || await getWorkspaceRoleSystem(execution.security.access.userId,input.workspaceId,true)===null)) unavailable()
    if (service && (service.row.profileId!==profile.id || service.row.workspaceId!==input.workspaceId)) unavailable()
    const authenticationKind = attended?.authenticationKind
    if (!service && authenticationKind !== 'native_session' && authenticationKind !== 'verified_channel') unavailable()
    const native = service ? {assertCurrent:async()=>{await service.assertCurrent();await execution.security.authority.assertCurrent()},
      allows:(binding:{compartments:string[];projectIds:string[]})=>binding.compartments.every(v=>execution.security.ceiling.compartments?.includes(v))
        &&binding.projectIds.every(v=>execution.security.ceiling.projectIds?.includes(v))}
      : await runWithAgentAccess(execution.security.access,()=>createConnectorRuntimeAuthority({
        workspaceId:input.workspaceId,initiatingUserId:execution.security.access.userId,assistantId:execution.assistant.id,
        contextScope:{effectiveCompartments:execution.security.ceiling.compartments,effectiveProjectIds:execution.security.ceiling.projectIds,
          access:execution.security.access}}))
    const initialInstance = await options.instances.getSystem(input.instanceId), credentials = await options.instances.getAuthCredentialsSystem(input.instanceId)
    if (!initialInstance || initialInstance.url !== profile.mcp_url || !initialInstance.connected || initialInstance.healthStatus === 'auth_failed'
      || !credentials || !['bearer','custom_header'].includes(credentials.type)) unavailable()
    const instanceState = (row: NonNullable<typeof initialInstance>) => fingerprint([row.id,row.workspaceId,row.userId,row.scope,row.url,row.config,
      row.connected,row.healthStatus === 'auth_failed',row.sensitivity,row.compartments,row.projectIds])
    const initialState = instanceState(initialInstance), credentialState = fingerprint(credentials), initialProfile = fingerprint(profile)
    const readExposure = async (instance: NonNullable<typeof initialInstance>) => {
      if (instance.scope === 'workspace') return instance.workspaceId === input.workspaceId
        ? { id: instance.id, compartments: instance.compartments, projectIds: instance.projectIds } : null
      return (await getPool().query<{ id: string; compartments: string[]; projectIds: string[]; grantedBy: string }>(`SELECT id,compartments,project_ids AS "projectIds",granted_by_user_id AS "grantedBy" FROM connector_grant
        WHERE connector_instance_id=$1 AND target_type='workspace' AND target_id=$2`, [input.instanceId,input.workspaceId])).rows[0] ?? null
    }
    const initialExposure = await readExposure(initialInstance), exposureState = fingerprint(initialExposure)
    if (!initialExposure || !native.allows(initialExposure)) unavailable()
    if(service)await assertSourceServiceScope(execution,{sensitivity:initialInstance.sensitivity,compartments:initialExposure.compartments,projectIds:initialExposure.projectIds})
    let invalid = false
    const assertCurrent = async () => {
      if (invalid) unavailable()
      try {
        await execution.security.authority.assertCurrent(); await native.assertCurrent()
        const current = (await getPool().query<ProfileRow>(`SELECT attended_profile,attended_actions,source_effect_binding,scoped_app_id,id,revision::text,status,issuer,audience,tenant,source_base_url,mcp_url,http_read_path
          FROM connector_source_profiles WHERE id=$1 AND workspace_id=$2 AND connector_instance_id=$3`, [profile.id,input.workspaceId,input.instanceId])).rows[0]
        const instance = await options.instances.getSystem(input.instanceId), auth = await options.instances.getAuthCredentialsSystem(input.instanceId)
        if (!current || fingerprint(current) !== initialProfile || !instance || instanceState(instance) !== initialState || fingerprint(auth) !== credentialState
          || execution.lifecycle.abortSignal.aborted) unavailable()
        // The current exposure carries target labels; personal-instance source labels do not replace that release.
        const binding = await readExposure(instance)
        if (!binding || fingerprint(binding) !== exposureState || !native.allows(binding)) unavailable()
      } catch { invalid = true; unavailable() }
    }
    await assertCurrent()
    const binding: SourceAccessProfile = { issuer: profile.issuer, audience: profile.audience, workspaceId: input.workspaceId,
      connectorInstanceId: input.instanceId, sourceBaseUrl: profile.source_base_url, mcpUrl: profile.mcp_url,
      ...(profile.http_read_path ? { httpReadPath: profile.http_read_path } : {}), tenant: profile.tenant, bindingRevision: profile.revision,
      subject: sourceServiceSubject(execution) ?? { kind: 'human', id: execution.security.access.userId, executingAssistantId: execution.assistant.id } }
    const ports = { ...keys, admit: async () => { await assertCurrent(); return { bindingRevision: profile.revision,
      actor: service ? {kind:'service' as const,serviceUserId:execution.security.access.userId} : {kind:'human' as const,userId:execution.security.access.userId,authenticationKind:authenticationKind as 'native_session'|'verified_channel'} } } }
    function projectTool(tool: McpToolInfo): McpToolInfo | undefined {
      if (tool.readOnlyHint === true) return tool
      if (actionConfig?.tools.includes(tool.name)) return attendedActionCatalog(tool)
    }
    function verifyPreparedTool(current: McpToolInfo | undefined, expected?: McpToolInfo): asserts current is McpToolInfo {
      if (!current || expected && (current.name !== expected.name || current.readOnlyHint !== expected.readOnlyHint
        || !isDeepStrictEqual(current.inputSchema, expected.inputSchema))) unavailable()
    }
    const client = (overrides?: Record<string, string>, release = false, expected?: McpToolInfo) =>
      createSourceAccessClient(execution, binding, ports, {
        headers: mergeValidatedHeaders(input.headers, overrides) ?? {},
        authorizeRequest: service && !release ? request => assertSourceServiceRequest(execution, request) : undefined,
        verifyTool: current => verifyPreparedTool(current && projectTool(current), expected),
      })
    const discover = async (name: string, overrides?: Record<string, string>) => {
      await assertCurrent()
      if(service?.row.status==='pending')unavailable()
      const catalog = await client(overrides).discoverMcp(name)
      await assertCurrent()
      return { ...catalog, tools: catalog.tools.map(projectTool).filter((tool): tool is McpToolInfo => !!tool) }
    }
    const currentAction = async (tool: string, overrides?: Record<string, string>, expected?: McpToolInfo) => {
      if (!actionConfig?.tools.includes(tool) || expected?.readOnlyHint === true) return false
      // A reservation or receipt reconciliation also requires the original
      // actor's current action. Refuse a changed contract before touching either.
      const selected = (await discover('Protected source', overrides)).tools.find(candidate => candidate.name === tool)
      verifyPreparedTool(selected, expected)
      return selected.readOnlyHint !== true
    }
    const read = async (tool: string, args: Record<string, unknown>,
      retentionMode: 'governed' | 'released_snapshot' = 'governed', expected?: McpToolInfo) => {
        if (service?.row.status === 'pending') unavailable()
        const value = await client(undefined, false, expected).readMcp(tool, args, retentionMode)
        await assertCurrent()
        const transaction=await getAppPool().connect()
        try{await transaction.query('BEGIN');const bound=await runWithAgentAccess(execution.security.access,async()=>{await applyRLSGucs(transaction,execution.security.access.userId);await applyApplicationRLSContext(transaction,execution);return bindTrustedSourceRead(transaction,execution,value,accumulator)})
          await assertCurrent();await transaction.query('COMMIT');await assertCurrent();return bound
        }catch(error){await transaction.query('ROLLBACK').catch(()=>{});throw error}finally{releaseApplicationTransactionBinding(transaction);transaction.release()}
      }
    return { execution, accumulator, assertCurrent, discover,read,
      async authorizeRelease(request,intent){
        if(!service)unavailable();const review=getSourceServiceReleaseIntent(intent,execution,request);if(!review)unavailable()
        await review.assertCurrent();const access=client(undefined,true);await access.capabilities();const proof=await access.authorize(request);await review.assertCurrent();return proof
      },
      async authorize(request) {
        await assertCurrent()
        if(service?.row.status==='pending')unavailable()
        const access = client(), capabilities = await access.capabilities()
        if (request.items.some(item => item.retentionMode === 'ephemeral' || !capabilities.retentionModes.includes(item.retentionMode))) unavailable()
        const proof = await access.authorize(request)
        await assertCurrent()
        return proof
      },
      async call(tool, args, overrides, expected) {
        if (service) {
          if (overrides && Object.keys(overrides).length) unavailable()
          return mcpToolDisplayResult((await read(tool, args, 'governed', expected)).result)
        }
        const access = client(overrides, false, expected)
        if (actionConfig && await currentAction(tool, overrides, expected)) {
          const { read: protectedRead, ...receipt } = await executeAttendedSourceAction({
            execution, profileId: profile.id, config: actionConfig, tool, raw: args, client: access, assertCurrent,
          })
          if(!protectedRead)return receipt
          const transaction=await getAppPool().connect()
          try{
            await transaction.query('BEGIN')
            const bound=await runWithAgentAccess(execution.security.access,async()=>{await applyRLSGucs(transaction,execution.security.access.userId);await applyApplicationRLSContext(transaction,execution);return bindTrustedSourceRead(transaction,execution,protectedRead,accumulator)})
            await assertCurrent();await transaction.query('COMMIT');await assertCurrent()
            return {...receipt,result:mcpToolDisplayResult(bound.result)}
          }catch{
            await transaction.query('ROLLBACK');await assertCurrent()
            return {...receipt,resultUnavailable:true}
          }finally{releaseApplicationTransactionBinding(transaction);transaction.release()}
        }
        const nativeRead = await access.readMcp(tool, args)
        await assertCurrent()
        const transaction = await getAppPool().connect()
        try {
          await transaction.query('BEGIN')
          const bound = await runWithAgentAccess(execution.security.access, async () => {
            await applyRLSGucs(transaction, execution.security.access.userId)
            return bindTrustedSourceRead(transaction, execution, nativeRead, accumulator)
          })
          await assertCurrent(); await transaction.query('COMMIT'); await assertCurrent()
          return mcpToolDisplayResult(bound.result)
        } catch (error) { await transaction.query('ROLLBACK').catch(() => {}); throw error }
        finally { transaction.release() }
      },
    }
  }
  deployments.set(factory,options);return factory
}

/** Fresh authenticated sidecar checks. No provider ACL vocabulary and no positive cache. [COMP:api/external-source-access] */
import { connectorReadLimit } from '../context-scope/connector-read-limit.js'
import { randomUUID } from 'node:crypto'
import type { McpServerConfig, McpToolInfo } from '@use-brian/agent-runtime/mcp/types.js'
import type { ExecutionContext } from '@use-brian/agent-runtime/security/execution-context.js'
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { SOURCE_PROTOCOL_VERSION, SOURCE_TIMEOUT_MS, SourceProtocolError,
  parseSourceEnvelope, parseSourceCapabilities, parseSourceAuthorizationRequest, requireSourceAuthorization,
  parseSourceReconcileRequest, parseSourceReconcileResponse, sourceSubjectKey, sourceAuthorizationDigest,
  parseSourceReadIntent, sourceReadLabelsFit, type SourceReadIntent,
  type SourceEnvelope, type SourceAuthorizationRequest, type SourceAuthorizationResponse, type SourceCapabilities,
  type SourceReconcileRequest, type SourceReconcileResponse, type SourceRetentionMode, type SourceSubject } from '@use-brian/brian-app/connector'
import type { ConnectorActorBinding, ConnectorActorMintingPorts } from './connector-actor-context.js'
import { createConnectorActorFetch } from './connector-actor-transport.js'
import { callRemoteMcpToolEnvelope, discoverMcpServer } from '../mcp/client.js'

export type SourceAccessProfile = ConnectorActorBinding & {
  /** Existing connector URL validation pins these host-owned destinations before constructing this client. */
  mcpUrl: string
  sourceBaseUrl: string
  /** Adapter-owned HTTP read destination. Never accepted from tool text or source metadata. */
  httpReadPath?: string
  tenant: string
  bindingRevision: string
  subject: SourceSubject
}
export type SourceOperationProof = { request: SourceAuthorizationRequest; response: SourceAuthorizationResponse; requestDigest: string }
export type SourceAccessClient = {
  capabilities: () => Promise<SourceCapabilities>
  discoverMcp: (name: string, actionMetadataKey?: string) => Promise<McpServerConfig & { reconcileOnly?: true }>
  authorize: (request: SourceAuthorizationRequest) => Promise<SourceOperationProof>
  reconcile: (request: SourceReconcileRequest) => Promise<SourceReconcileResponse>
  readMcp: (tool: string, input: Record<string, unknown>, retentionMode?: SourceRetentionMode) => Promise<TrustedSourceRead>
  readHttp: (input: Record<string, unknown>, retentionMode?: SourceRetentionMode) => Promise<TrustedSourceRead>
  /** Attended source-owned commands only; service runtimes never receive this sender. */
  actionMcp: (tool: string, input: Record<string, unknown>, metadataKey: string, idempotencyKey: string) => Promise<TrustedSourceRead | undefined>
}
export type TrustedSourceRead = { result: CallToolResult }
const sourceReads = new WeakMap<TrustedSourceRead, { execution: ExecutionContext; envelope: SourceEnvelope; proof: SourceOperationProof;
  reauthorize: () => Promise<void> }>()
const sourceProofs = new WeakMap<SourceOperationProof, { execution: ExecutionContext; profile: SourceAccessProfile; proof: SourceOperationProof; assertCurrent: () => Promise<void> }>()
/** Only the exact authenticated operation object can be pinned into a host transaction. */
export function trustedSourceOperationProof(proof: SourceOperationProof, execution: ExecutionContext) {
  const binding = sourceProofs.get(proof)
  return binding?.execution === execution ? { ...structuredClone({ profile: binding.profile, proof: binding.proof }), assertCurrent: binding.assertCurrent } : undefined
}
/** JSON fields cannot create this binding. Persistence adapters resolve observations before any display conversion. */
export function trustedSourceEnvelope(read: TrustedSourceRead): SourceEnvelope | undefined {
  const binding = sourceReads.get(read); return binding ? structuredClone(binding.envelope) : undefined
}
export function trustedSourceReadBinding(read: TrustedSourceRead, execution: ExecutionContext) {
  const binding = sourceReads.get(read)
  return binding?.execution === execution ? { envelope: structuredClone(binding.envelope), proof: binding.proof, reauthorize: binding.reauthorize } : undefined
}
function denied(): never { throw new SourceProtocolError('source_access_denied') }
function unavailable(): never { throw new SourceProtocolError('source_unavailable') }

export function createSourceAccessClient(execution: ExecutionContext, rawProfile: SourceAccessProfile,
  ports: ConnectorActorMintingPorts, options: { headers: Record<string, string>; mcpSigningSecret?: string; fetch?: FetchLike; now?: () => number;
    authorizeRequest?: (request: SourceAuthorizationRequest) => Promise<void>; verifyTool?: (descriptor?: McpToolInfo) => void }): SourceAccessClient {
  const profile = structuredClone(rawProfile), headers = { ...options.headers }, now = options.now ?? Date.now
  const { mcpSigningSecret } = options
  const destination = connectorReadLimit(execution)
  const base = new URL(profile.sourceBaseUrl), mcp = new URL(profile.mcpUrl)
  const protectedTransport = (url: URL) => url.protocol === 'https:' || url.protocol === 'http:' && ['127.0.0.1','[::1]'].includes(url.hostname)
  if (!protectedTransport(base) || !protectedTransport(mcp) || base.username || base.password || base.hash || base.search
    || mcp.username || mcp.password || mcp.hash
    || base.origin !== mcp.origin || base.pathname !== '/' && base.pathname.endsWith('/') || !/^[1-9][0-9]*$/.test(profile.bindingRevision)) unavailable()
  if (profile.httpReadPath !== undefined && (!profile.httpReadPath.startsWith('/') || profile.httpReadPath.startsWith('//')
    || /[?#\s\\]/.test(profile.httpReadPath) || new URL(profile.httpReadPath, base).origin !== base.origin)) unavailable()
  sourceSubjectKey(profile.subject)
  if (profile.subject.id !== execution.security.access.userId || profile.subject.executingAssistantId !== execution.assistant.id) denied()
  const minting: ConnectorActorMintingPorts = { ...ports, admit: async (context, binding) => {
    const admission = await ports.admit(context, binding)
    if (!admission || admission.bindingRevision !== profile.bindingRevision) return null
    const actual: SourceSubject = { kind: admission.actor.kind, id: admission.actor.kind === 'human' ? admission.actor.userId : admission.actor.serviceUserId,
      executingAssistantId: context.assistant.id }
    return sourceSubjectKey(actual) === sourceSubjectKey(profile.subject) ? admission : null
  } }
  async function boundary<T>(protocol: 'mcp' | 'source', url: string, operation: (send: FetchLike) => Promise<T>): Promise<T> {
    await execution.security.authority.assertCurrent()
    if (execution.lifecycle.abortSignal.aborted) denied()
    const timeout = new AbortController(), timer = setTimeout(() => timeout.abort(), SOURCE_TIMEOUT_MS)
    const wire: FetchLike = async (target, init = {}) => {
      const signals = [timeout.signal,execution.lifecycle.abortSignal,...(init.signal ? [init.signal] : [])]
      return await (options.fetch ?? globalThis.fetch)(target, { ...init, signal: AbortSignal.any(signals) })
    }
    try {
      const value = await operation(createConnectorActorFetch(execution, url, profile, minting, { fetch: wire, protocol, mcpSigningSecret }))
      await execution.security.authority.assertCurrent()
      // Re-admit after reading/parsing the complete response body as well as after header receipt.
      if (timeout.signal.aborted) unavailable()
      if (execution.lifecycle.abortSignal.aborted || !await minting.admit(execution, profile)) denied()
      return value
    } catch (error) {
      if (error instanceof SourceProtocolError) throw error
      return unavailable()
    } finally { clearTimeout(timer) }
  }
  async function postJson(url: string, body: unknown): Promise<unknown> {
    return boundary('source', url, async send => {
      const response = await send(url, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      if (!response.ok) { await response.body?.cancel().catch(() => {}); return response.status === 403 ? denied() : unavailable() }
      // Bound actual bytes; Content-Length alone is not authority for streamed responses.
      const reader = response.body?.getReader(); if (!reader) return unavailable()
      const chunks: Uint8Array[] = []; let length = 0
      try {
        while (true) { const { value, done } = await reader.read(); if (done) break; length += value.byteLength
          if (length > 8 * 1024 * 1024) { await reader.cancel(); return unavailable() }; chunks.push(value) }
        return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
      } finally { reader.releaseLock() }
    })
  }
  const post = (endpoint: 'capabilities' | 'authorize' | 'reconcile', body: unknown) => postJson(`${base.href.replace(/\/$/,'')}/usebrian/source/${endpoint}`, body)
  function readIntent(capabilities: SourceCapabilities, retentionMode: SourceRetentionMode): SourceReadIntent {
    if (!capabilities.retentionModes.includes(retentionMode) || destination && capabilities.boundedReads !== 'labels_v1') denied()
    return parseSourceReadIntent({ intent: 'read', ...(destination && { bound: {
      ...destination,
      operationId: randomUUID(), retentionMode,
    } }) })
  }
  async function admittedRead(result: CallToolResult, metadata: unknown, retentionMode: SourceRetentionMode, intent?: SourceReadIntent): Promise<TrustedSourceRead> {
    const envelope = parseSourceEnvelope(metadata)
    const bound = intent?.bound
    if (envelope.tenant !== profile.tenant || envelope.readOperationId !== bound?.operationId) denied()
    const releaseStillLive = () => envelope.resources.every(resource =>
      resource.retention.mode !== 'released_snapshot' || resource.retention.expiresAt > now())
    if (!releaseStillLive()) denied()
    for (const resource of envelope.resources) {
      if (!resource.subjects.some(subject => sourceSubjectKey(subject) === sourceSubjectKey(profile.subject))
        || !resource.actions.includes('read') || !resource.actions.includes('context') || !resource.export.model
        || resource.retention.mode !== retentionMode
        || bound && !sourceReadLabelsFit(resource.labels, bound)) denied()
    }
    const authorize = () => client.authorize({ version: SOURCE_PROTOCOL_VERSION, operationId: randomUUID(),
      items: envelope.resources.map(item => ({ itemId: randomUUID(), resource: item.resource, fields: item.fields, action: 'context', retentionMode,
        ...(item.retention.mode === 'released_snapshot' ? { release: { id: item.retention.releaseId, expiresAt: item.retention.expiresAt } } : {}) })),
      recipients: [{ recipientId: randomUUID(), subject: profile.subject }] })
    const proof = await authorize()
    const display = structuredClone(result); delete display._meta
    const read: TrustedSourceRead = { result: display }
    sourceReads.set(read, { execution, envelope, proof, reauthorize: async () => {
      if (!releaseStillLive()) denied()
      await authorize()
      if (!releaseStillLive()) denied()
    } })
    return read
  }
  function intentFetch(send:FetchLike,intent:Record<string,unknown>,metadata?:Record<string,string>):FetchLike {
    return async(url,init={})=>{
      if (init.body != null) {
        // Do not send a representation in which a call could escape the
        // host-owned intent. The MCP SDK emits single JSON-RPC messages here.
        if (typeof init.body !== 'string') unavailable()
        const body=JSON.parse(init.body)
        if (!body || typeof body !== 'object' || Array.isArray(body)) unavailable()
        if(body.method==='tools/call'){
          body.params={...body.params,_meta:{...body.params?._meta,[SOURCE_PROTOCOL_VERSION]:intent,...metadata}}
          return send(url,{...init,body:JSON.stringify(body)})
        }
      }
      return send(url,init)
    }
  }
  const mcpBoundary = <T>(operation: (send: FetchLike) => Promise<T>) => boundary('mcp', profile.mcpUrl, operation)
  const listTools = (name: string) => mcpBoundary(send => discoverMcpServer(profile.mcpUrl, name, headers, send))
  async function verifySelectedTool(name: string, readOnly: boolean) {
    const catalog = await listTools('Protected source operation')
    const selected = catalog.tools.find(candidate => candidate.name === name)
    options.verifyTool?.(selected)
    if (!selected || (selected.readOnlyHint === true) !== readOnly) denied()
  }
  const client: SourceAccessClient = {
    async capabilities() {
      const value = parseSourceCapabilities(await post('capabilities', { version: SOURCE_PROTOCOL_VERSION }))
      if (value.tenant !== profile.tenant) denied()
      return value
    },
    async discoverMcp(name, actionMetadataKey) {
      const capabilities = await client.capabilities()
      if (!destination) return listTools(name)
      const reads = capabilities.boundedReads === 'labels_v1' && capabilities.retentionModes.includes('governed')
      const actions = !!actionMetadataKey && capabilities.reconciliation
        && capabilities.attendedActions?.idempotencyMetadataKey === actionMetadataKey
      if (!reads && !actions) denied()
      const catalog = await listTools(name)
      return { ...catalog, tools: catalog.tools.filter(tool => tool.readOnlyHint === true ? reads : actions),
        ...(actions && !capabilities.attendedActions?.receiptOnly && { reconcileOnly: true as const }) }
    },
    async authorize(raw) {
      const request = parseSourceAuthorizationRequest(raw)
      await options.authorizeRequest?.(request)
      const rawResponse = await post('authorize', request)
      const response = requireSourceAuthorization(rawResponse as SourceAuthorizationResponse, request, profile.tenant, now())
      const proof = { request, response, requestDigest: sourceAuthorizationDigest(request) }
      const saved = structuredClone(proof)
      sourceProofs.set(proof, { execution, profile, proof: saved, assertCurrent: async () => {
        await execution.security.authority.assertCurrent()
        await options.authorizeRequest?.(saved.request)
        if (execution.lifecycle.abortSignal.aborted || !await minting.admit(execution, profile)) denied()
        requireSourceAuthorization(saved.response, saved.request, profile.tenant, now())
      } })
      return proof
    },
    async reconcile(raw) {
      const request = parseSourceReconcileRequest(raw)
      try {
        const result=parseSourceReconcileResponse(await post('reconcile', request), profile.tenant)
        if(request.effectDigest && result.state==='applied' && result.effectDigest!==request.effectDigest)throw new SourceProtocolError('source_effect_uncertain')
        return result
      }
      catch (error) { if (error instanceof SourceProtocolError && error.code === 'source_access_denied') throw error; throw new SourceProtocolError('source_effect_uncertain') }
    },
    async readMcp(tool, input, retentionMode = 'governed') {
      const intent = readIntent(await client.capabilities(), retentionMode)
      await verifySelectedTool(tool, true)
      const result = await mcpBoundary(send => callRemoteMcpToolEnvelope(profile.mcpUrl, tool, input, headers, intentFetch(send,intent)))
      if (result.isError) unavailable()
      // Reserved evidence stays out of display/model input. The trusted binding survives only object identity.
      return admittedRead(result, result._meta?.[SOURCE_PROTOCOL_VERSION], retentionMode, intent)
    },
    async actionMcp(tool, input, metadataKey, idempotencyKey) {
      const identity = execution.identity
      if (identity.kind !== 'attended' || identity.principal.kind !== 'workspace_member'
        || !['native_session','verified_channel'].includes(identity.principal.authenticationKind ?? '') || execution.surface.readOnly || execution.security.access.sharedAudience
        || !/^[a-z][a-z0-9_.-]{0,63}\/[a-z][a-z0-9_.-]{0,63}$/.test(metadataKey)) denied()
      const capabilities = await client.capabilities()
      if (!capabilities.reconciliation || capabilities.attendedActions?.idempotencyMetadataKey !== metadataKey
        || destination && !capabilities.attendedActions.receiptOnly) denied()
      await verifySelectedTool(tool, false)
      const result = await mcpBoundary(send => callRemoteMcpToolEnvelope(profile.mcpUrl, tool, input, headers,
        intentFetch(send,{intent:'attended_action', ...(destination && {receiptOnly: true})},{[metadataKey]:idempotencyKey})))
      if (result.isError) throw new SourceProtocolError('source_effect_uncertain')
      if (destination) return undefined
      // An acknowledgement without evidence can describe only the command receipt.
      return result._meta?.[SOURCE_PROTOCOL_VERSION] === undefined ? undefined : admittedRead(result,result._meta[SOURCE_PROTOCOL_VERSION],'governed')
    },
    async readHttp(input, retentionMode = 'governed') {
      if (!profile.httpReadPath) denied()
      const intent = readIntent(await client.capabilities(), retentionMode)
      const body = intent.bound ? { input, _meta: { [SOURCE_PROTOCOL_VERSION]: intent } } : input
      const raw = await postJson(new URL(profile.httpReadPath, base).href, body)
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(key => !['data','envelope'].includes(key))) unavailable()
      const { data, envelope } = raw as { data: unknown; envelope: unknown }
      if (!data || typeof data !== 'object' || Array.isArray(data)) unavailable()
      return admittedRead({ content: [], structuredContent: data as Record<string, unknown> }, envelope, retentionMode, intent)
    },
  }
  return client
}

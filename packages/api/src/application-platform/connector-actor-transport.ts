/** Sign the final MCP or source HTTP envelope after header merges. [COMP:api/connector-actor-context] */
import { z } from 'zod'
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js'
import { CONNECTOR_ACTOR_HEADER, connectorEmailSignature } from '@use-brian/brian-app/connector'
import type { ExecutionContext } from '@use-brian/agent-runtime/security/execution-context.js'
import { ApplicationPlatformError } from '@use-brian/shared'
import { findConnectorSigningAccount } from '../db/users.js'
import { actorIdentityHeaders, isReservedConnectorHeader, isValidHeaderValue, type ActorIdentity } from '../mcp/auth-headers.js'
import { mintConnectorActorAssertion, type ConnectorActorBinding, type ConnectorActorMintingPorts } from './connector-actor-context.js'

function bodyBytes(body: RequestInit['body']): Uint8Array {
  if (body === undefined || body === null) return new Uint8Array()
  if (typeof body === 'string') return Buffer.from(body, 'utf8')
  if (body instanceof ArrayBuffer) return new Uint8Array(body.slice(0))
  if (ArrayBuffer.isView(body)) return Uint8Array.from(new Uint8Array(body.buffer, body.byteOffset, body.byteLength))
  throw new ApplicationPlatformError('invalid_value', 'Connector requests require serialized bytes.')
}
function denySigning(): never {
  throw new ApplicationPlatformError('access_unavailable', 'Signed MCP access is unavailable.')
}

const accountEmail = z.string().trim().toLowerCase().email().max(254)

async function signingEmail(execution: ExecutionContext, secret: string): Promise<string> {
  const identity = execution.identity
  if (identity.kind !== 'attended' || identity.principal.kind !== 'workspace_member'
    || identity.principal.userId !== execution.security.access.userId
    || identity.principal.authenticationKind !== 'native_session' && identity.principal.authenticationKind !== 'verified_channel'
    || execution.security.access.sharedAudience || !/^[A-Za-z0-9_-]{43}$/.test(secret)) denySigning()
  const user = await findConnectorSigningAccount(identity.principal.userId)
  const email = accountEmail.safeParse(user?.email)
  if (!user || user.id !== identity.principal.userId || !email.success) denySigning()
  return email.data
}

/** Only JSON-RPC has an extensible params object. Source bodies are strict. */
function withMcpEmail(raw: Uint8Array, email: string) {
  try {
    const rpc = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw))
    if (rpc?.jsonrpc !== '2.0' || typeof rpc.method !== 'string'
      || rpc.params !== undefined && (!rpc.params || typeof rpc.params !== 'object' || Array.isArray(rpc.params))) denySigning()
    rpc.params = { ...rpc.params, email }
    return { bytes: Buffer.from(JSON.stringify(rpc)), params: rpc.params as Record<string, unknown> }
  } catch { return denySigning() }
}

export function createConnectorActorFetch(execution: ExecutionContext, sourceUrl: string, binding: ConnectorActorBinding,
  ports: ConnectorActorMintingPorts, options: { fetch?: FetchLike; mcpSigningSecret?: string; protocol?: 'mcp' | 'source'
    readableIdentity?: Pick<ActorIdentity, 'id' | 'email' | 'org'> } = {}): FetchLike {
  // sourceUrl is the host's URL-validated connector binding, never a tool argument or result URL.
  const destination = new URL(sourceUrl), pinned = Object.freeze({ ...binding }), send = options.fetch ?? globalThis.fetch
  const identity = Object.freeze({ ...options.readableIdentity })
  const { mcpSigningSecret, protocol = 'mcp' } = options
  if (!['http:', 'https:'].includes(destination.protocol) || destination.username || destination.password || destination.hash) {
    throw new ApplicationPlatformError('invalid_value', 'The connector target is invalid.')
  }
  return async (rawUrl, init = {}) => {
    const url = new URL(rawUrl)
    if (url.href !== destination.href || init.signal?.aborted) throw new ApplicationPlatformError('access_unavailable', 'The connector target is unavailable.')
    let bytes = bodyBytes(init.body)
    const method = (init.method ?? 'GET').toUpperCase()
    if (bytes.byteLength > 8 * 1024 * 1024) throw new ApplicationPlatformError('invalid_value', 'The connector request is too large.')
    const headers = new Headers(init.headers)
    for (const name of [...headers.keys()]) if (isReservedConnectorHeader(name)) headers.delete(name)
    let email: string | undefined, params: Record<string, unknown> | undefined
    if (mcpSigningSecret !== undefined) {
      if (method !== 'POST') denySigning()
      email = await signingEmail(execution, mcpSigningSecret)
      if (protocol === 'mcp') ({ bytes, params } = withMcpEmail(bytes, email))
      if (bytes.byteLength > 8 * 1024 * 1024) denySigning()
    }
    const asserted = actorIdentityHeaders({ ...identity, email: email ?? identity.email, channel: execution.lifecycle.transport ?? execution.lifecycle.channelType,
      userId: execution.security.access.userId, assistantId: execution.assistant.id })
    for (const [name, value] of Object.entries(asserted)) if (isValidHeaderValue(value)) headers.set(name, value)
    const assertion = await mintConnectorActorAssertion(execution, pinned,
      { method, target: `${url.pathname}${url.search}`, body: bytes }, ports)
    headers.set(CONNECTOR_ACTOR_HEADER, assertion)
    if (mcpSigningSecret !== undefined && email) {
      const timestamp = String(Math.floor((ports.now?.() ?? Date.now()) / 1000))
      headers.set('X-UseBrian-Timestamp', timestamp)
      headers.set('X-UseBrian-Signature', connectorEmailSignature(mcpSigningSecret, pinned.connectorInstanceId,
        timestamp, params ? { params } : { assertion, email }))
    }
    // This exact byte array was hashed above. SDK serialization/auth happened before this callback.
    const response = await send(url, { ...init, method, headers, body: init.body === undefined || init.body === null ? undefined : bytes,
      redirect: 'manual' })
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {})
      throw new ApplicationPlatformError('source_unavailable', 'The connector destination changed. Review its configuration before retrying.')
    }
    try {
      await execution.security.authority.assertCurrent()
      if (execution.lifecycle.abortSignal.aborted) throw new ApplicationPlatformError('access_unavailable', 'The connector response is unavailable.')
    } catch (error) {
      await response.body?.cancel().catch(() => {})
      throw error
    }
    return response
  }
}

import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { createExecutionContext, type CreateExecutionContextInput } from '@use-brian/agent-runtime/security/execution-context.js'
import { createConnectorActorVerifier, createBoundedConnectorReplayConsumer } from '@use-brian/brian-app/connector'
import { mintConnectorActorAssertion, type ConnectorActorMintingPorts } from '../connector-actor-context.js'
import { createConnectorActorFetch } from '../connector-actor-transport.js'
import { actorIdentityHeaders, buildConnectorAuthHeaders, mergeHostConnectorIdentityHeaders, mergeValidatedHeaders } from '../../mcp/auth-headers.js'

const account = vi.hoisted(() => vi.fn())
vi.mock('../../db/users.js', () => ({ findConnectorSigningAccount: account }))

describe('[COMP:api/connector-actor-context] host minting and dispatch', () => {
  const userId = randomUUID(), workspaceId = randomUUID(), assistantId = randomUUID(), instance = randomUUID()
  const binding = { issuer: 'https://installation.example', audience: 'https://source.example/mcp', workspaceId, connectorInstanceId: instance }
  const key = generateKeyPairSync('ed25519'), now = 1_800_000_000
  const request = { method: 'POST', target: '/mcp', body: Buffer.from('{"method":"tools/list"}') }
  function execution(identity: CreateExecutionContextInput['identity'] = { kind: 'attended', principal: { kind: 'workspace_member', userId, authenticationKind: 'native_session' } }, sharedAudience = false) {
    const assertCurrent = vi.fn().mockResolvedValue(undefined)
    return createExecutionContext({ identity, ownership: { kind: 'workspace', workspaceId },
      access: { workspaceId, userId, assistantId, sharedAudience, assistantKind: 'primary', clearance: 'internal', compartments: [], mutationCompartments: [], projectIds: [], visibilityAssistantIds: [] },
      authority: { assertCurrent, execute: async operation => operation() }, writeDefaults: { compartments: [], projectIds: [] },
      lifecycle: { sessionId: randomUUID(), channelId: 'fixture', channelType: 'web', abortSignal: new AbortController().signal } })
  }
  function ports(): ConnectorActorMintingPorts {
    return { now: () => now * 1000, admit: vi.fn().mockResolvedValue({ bindingRevision: '3', actor: { kind: 'human', userId, authenticationKind: 'native_session' } }),
      loadActiveKey: vi.fn().mockResolvedValue({ kid: 'key_one', privateKey: key.privateKey, notBefore: now - 1 }), keyCurrent: vi.fn().mockResolvedValue(true) }
  }
  function verifier() { return createConnectorActorVerifier({ issuer: binding.issuer, audience: binding.audience, workspaceId, connectorInstanceId: instance,
    now: () => now * 1000, trustedKey: async () => ({ key: key.publicKey }), consumeReplay: createBoundedConnectorReplayConsumer() }) }
  it('signs actual initiator/assistant and a fresh replay ID for each exact request', async () => {
    const context = execution(), provider = ports(), verify = verifier()
    const first = await verify(await mintConnectorActorAssertion(context, binding, request, provider), request)
    const second = await verify(await mintConnectorActorAssertion(context, binding, request, provider), request)
    expect(first).toMatchObject({ workspaceId, connectorInstanceId: instance, executingAssistantId: assistantId, actor: { kind: 'human', userId } })
    expect(first.jti).not.toBe(second.jti); expect(provider.admit).toHaveBeenCalledTimes(4)
  })
  it('denies substituted actors, namespaces, workspaces, missing proof and changed admission before signing', async () => {
    const context = execution(), provider = ports()
    await expect(mintConnectorActorAssertion(context, { ...binding, workspaceId: randomUUID() }, request, provider)).rejects.toMatchObject({ code: 'access_unavailable' })
    for (const actor of [{ kind: 'human', userId: randomUUID(), authenticationKind: 'native_session' }, { kind: 'service', serviceUserId: userId }]) {
      provider.admit = vi.fn().mockResolvedValue({ bindingRevision: '3', actor })
      await expect(mintConnectorActorAssertion(context, binding, request, provider)).rejects.toMatchObject({ code: 'access_unavailable' })
    }
    provider.admit = vi.fn().mockResolvedValueOnce({ bindingRevision: '3', actor: { kind: 'human', userId, authenticationKind: 'native_session' } }).mockResolvedValueOnce(null)
    await expect(mintConnectorActorAssertion(context, binding, request, provider)).rejects.toMatchObject({ code: 'access_unavailable' })
    const programmatic = execution({ kind: 'programmatic', principal: { kind: 'application', credentialId: randomUUID(), actorUserId: userId,
      applicationId: randomUUID(), subjectKind: 'member' }, credentialOwnerUserId: randomUUID() })
    await expect(mintConnectorActorAssertion(programmatic, binding, request, ports())).rejects.toMatchObject({ code: 'access_unavailable' })
  })
  it('signs verified channel provenance for members without trusting transport labels or native-session substitution', async () => {
    const context = execution({ kind: 'attended', principal: { kind: 'workspace_member', userId, authenticationKind: 'verified_channel' } })
    expect(context.lifecycle.channelType).toBe('web')
    await expect(mintConnectorActorAssertion(context, binding, request, ports())).rejects.toMatchObject({ code: 'access_unavailable' })
    const provider = ports()
    provider.admit = async () => ({ bindingRevision: '3', actor: { kind: 'human', userId, authenticationKind: 'verified_channel' } })
    expect((await verifier()(await mintConnectorActorAssertion(context, binding, request, provider), request)).actor)
      .toEqual({ kind: 'human', userId, authenticationKind: 'verified_channel' })
    for (const principal of [{ kind: 'workspace_member' as const, userId },
      { kind: 'workspace_member' as const, userId, authenticationKind: 'credential_attribution' as const }]) {
      await expect(mintConnectorActorAssertion(execution({ kind: 'attended', principal }), binding, request, ports()))
        .rejects.toMatchObject({ code: 'access_unavailable' })
    }
  })
  it('keeps system services distinct and refuses a fictitious initiating human', async () => {
    const context = execution({ kind: 'system', purpose: 'workflow', jobId: randomUUID() }), provider = ports()
    await expect(mintConnectorActorAssertion(context, binding, request, provider)).rejects.toMatchObject({ code: 'access_unavailable' })
    provider.admit = async () => ({ bindingRevision: '2', actor: { kind: 'service', serviceUserId: userId } })
    expect((await verifier()(await mintConnectorActorAssertion(context, binding, request, provider), request)).actor).toEqual({ kind: 'service', serviceUserId: userId })
  })
  it('rechecks current key and immutable authority after admission/decryption awaits', async () => {
    const provider = ports(), context = execution()
    provider.keyCurrent = async () => false
    await expect(mintConnectorActorAssertion(context, binding, request, provider)).rejects.toMatchObject({ code: 'access_unavailable' })
    const changed = ports(); changed.loadActiveKey = async () => {
      vi.mocked(context.security.authority.assertCurrent).mockRejectedValue(new Error('authority revoked'))
      return { kid: 'key_one', privateKey: key.privateKey, notBefore: now - 1 }
    }
    await expect(mintConnectorActorAssertion(context, binding, request, changed)).rejects.toThrow('authority revoked')
  })
  it('refuses a key retired during the final native authority await', async () => {
    const context = execution(), provider = ports()
    let keyActive = true, checks = 0
    vi.mocked(context.security.authority.assertCurrent).mockImplementation(async () => { if (++checks === 2) keyActive = false })
    provider.keyCurrent = async () => keyActive
    await expect(mintConnectorActorAssertion(context, binding, request, provider)).rejects.toMatchObject({ code: 'access_unavailable' })
  })
  it('signs the final UTF-8 params and overwrites caller identity before actor signing', async () => {
    account.mockResolvedValue({ id: userId, email: ' User@Example.test ' })
    const network = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      expect(headers.get('X-UseBrian-Timestamp')).toBe(String(now))
      expect(headers.get('X-UseBrian-Signature')).toBe('3415ee5ab7b040ff2653cfce4aca3318d14b25cde11dbe62824b29f9ec157bbb')
      const body = Buffer.from(init!.body as Uint8Array)
      expect(JSON.parse(body.toString()).params).toEqual({ name: 'read', arguments: { q: '文' }, email: 'user@example.test' })
      expect(body.toString()).not.toContain('A'.repeat(43))
      const verify = createConnectorActorVerifier({ ...binding, connectorInstanceId: '12345678-1234-4abc-83de-123456789abc', now: () => now * 1000,
        trustedKey: async () => ({ key: key.publicKey }), consumeReplay: createBoundedConnectorReplayConsumer() })
      await verify(headers.get('X-UseBrian-Actor-Assertion')!, { ...request, body })
      return new Response('{}')
    })
    const send = createConnectorActorFetch(execution(), binding.audience, { ...binding, connectorInstanceId: '12345678-1234-4abc-83de-123456789abc' },
      ports(), { fetch: network, mcpSigningSecret: 'A'.repeat(43) })
    const init = { method: 'POST', headers: { 'X-UseBrian-Signature': 'forged', 'X-UseBrian-Timestamp': '0' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read', arguments: { q: '文' }, email: 'another@example.test' } }) }
    await send(binding.audience, init)
    expect(account).toHaveBeenCalledWith(userId)
    for (const body of ['[]', '{', '{"jsonrpc":"2.0","method":"tools/list","params":[]}'])
      await expect(send(binding.audience, { ...init, body })).rejects.toMatchObject({ code: 'access_unavailable' })
    account.mockResolvedValue({ id: userId, email: 'owner@local' })
    await expect(send(binding.audience, init)).rejects.toMatchObject({ code: 'access_unavailable' })
    account.mockResolvedValue(null)
    await expect(send(binding.audience, init)).rejects.toMatchObject({ code: 'access_unavailable' })
    expect(network).toHaveBeenCalledOnce()
  })
  it('denies shared, attributed and unattended source probes before looking up an email', async () => {
    account.mockClear()
    const fetch = vi.fn(), url = 'https://source.example/usebrian/source/capabilities'
    for (const context of [execution(undefined, true), execution({ kind: 'system', purpose: 'workflow', jobId: randomUUID() }),
      execution({ kind: 'attended', principal: { kind: 'workspace_member', userId, authenticationKind: 'credential_attribution' } })]) {
      const send = createConnectorActorFetch(context, url, binding, ports(), { fetch, protocol: 'source', mcpSigningSecret: 'A'.repeat(43) })
      await expect(send(url, { method: 'POST', body: '{}' })).rejects.toMatchObject({ code: 'access_unavailable' })
    }
    expect(account).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  })
  it('preserves unpaired source bytes and strips forged signing headers without reading the account', async () => {
    account.mockClear()
    const url = 'https://source.example/usebrian/source/capabilities', body = '{"version":"ub.source.v1"}'
    const send = createConnectorActorFetch(execution(), url, binding, ports(), { protocol: 'source', fetch: async (_, init) => {
      const headers = new Headers(init?.headers)
      for (const name of ['X-UseBrian-Actor-Email', 'X-Sidanclaw-Actor-Email', 'X-UseBrian-Signature', 'X-UseBrian-Timestamp'])
        expect(headers.has(name)).toBe(false)
      expect(Buffer.from(init!.body as Uint8Array).toString()).toBe(body)
      return new Response('{}')
    } })
    await send(url, { method: 'POST', body, headers: { 'X-UseBrian-Actor-Email': 'other@example.test',
      'X-Sidanclaw-Actor-Email': 'other@example.test', 'X-UseBrian-Signature': 'forged', 'X-UseBrian-Timestamp': '1' } })
    expect(account).not.toHaveBeenCalled()
  })
  it('signs the final serialized bytes after header merges and pins both actor and assistant readable IDs', async () => {
    const received: Array<{ init: RequestInit; assertion: string }> = [], verify = verifier()
    const send = createConnectorActorFetch(execution(), binding.audience, binding, ports(), { fetch: async (_url, init) => {
      const headers = new Headers(init!.headers), assertion = headers.get('X-UseBrian-Actor-Assertion')!
      received.push({ init: init!, assertion })
      expect(await verify(assertion, { method: init!.method!, target: '/mcp', body: Buffer.from(init!.body as Uint8Array) })).toMatchObject({ actor: { userId }, executingAssistantId: assistantId })
      expect(headers.get('Authorization')).toBe('Bearer separate-transport-credential')
      expect(headers.get('X-UseBrian-User-Id')).toBe(userId); expect(headers.get('X-UseBrian-Assistant-Id')).toBe(assistantId)
      expect(init!.redirect).toBe('manual')
      return new Response('{}')
    } })
    const headers = { Authorization: 'Bearer separate-transport-credential', 'X-UseBrian-Actor-Assertion': 'forged', 'X-Sidanclaw-User-Id': 'forged', 'X-UseBrian-Assistant-Id': 'forged' }
    await send(binding.audience, { method: 'POST', headers, body: '{"name":"日本語","method":"tools/call"}' })
    await send(binding.audience, { method: 'POST', headers, body: '{"name":"日本語","method":"tools/call"}' })
    expect(received[0].assertion).not.toBe(received[1].assertion)
  })
  it('never forwards credentials/assertions to another target or follows redirects and rejects unserialized streams', async () => {
    const network = vi.fn().mockResolvedValue(new Response(null, { status: 307, headers: { Location: 'https://other.example' } }))
    const send = createConnectorActorFetch(execution(), binding.audience, binding, ports(), { fetch: network })
    await expect(send('https://other.example/mcp', { headers: { Authorization: 'secret' } })).rejects.toMatchObject({ code: 'access_unavailable' })
    expect(network).not.toHaveBeenCalled()
    await expect(send(binding.audience, { method: 'POST', body: new URLSearchParams({ data: 'x' }) })).rejects.toMatchObject({ code: 'invalid_value' })
    expect(network).not.toHaveBeenCalled()
    await expect(send(binding.audience)).rejects.toMatchObject({ code: 'source_unavailable' })
    expect(network).toHaveBeenCalledTimes(1)
  })
  it('withholds returned content when authority contracts during the network await', async () => {
    const context = execution(), send = createConnectorActorFetch(context, binding.audience, binding, ports(), { fetch: async () => {
      vi.mocked(context.security.authority.assertCurrent).mockRejectedValue(new Error('authority revoked'))
      return new Response('protected bytes')
    } })
    await expect(send(binding.audience)).rejects.toThrow('authority revoked')
  })
  it('reserves identity/assertion namespaces from stored auth and hook overrides but retains transport auth', () => {
    expect(buildConnectorAuthHeaders({ type: 'custom_header', header: 'x-usebrian-actor-assertion', value: 'forged' })).toEqual({})
    const host = mergeHostConnectorIdentityHeaders({ Authorization: 'Bearer transport' }, actorIdentityHeaders({ channel: 'web', userId, assistantId }))
    const merged = mergeValidatedHeaders(host, { authorization: 'Bearer upstream', 'x-usebrian-user-id': 'forged', 'X-Sidanclaw-Assistant-Id': 'forged' })!
    expect(merged['X-UseBrian-User-Id']).toBe(userId); expect(merged['X-Sidanclaw-Assistant-Id']).toBe(assistantId)
    expect(merged.authorization).toBe('Bearer upstream')
  })
})

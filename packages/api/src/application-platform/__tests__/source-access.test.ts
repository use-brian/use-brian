import { createHmac, generateKeyPairSync, randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { createExecutionContext, type CreateExecutionContextInput } from '@use-brian/agent-runtime/security/execution-context.js'
import { CONNECTOR_ACTOR_HEADER, createBoundedConnectorReplayConsumer, createConnectorActorVerifier, SOURCE_PROTOCOL_VERSION,
  sourceEffectDigest, type SourceAuthorizationRequest, type SourceEnvelope } from '@use-brian/brian-app/connector'
import { createSourceAccessClient, trustedSourceOperationProof, trustedSourceReadBinding, type SourceAccessProfile } from '../source-access.js'
import { connectorFloorFits } from '../../context-scope/connector-read-limit.js'
import type { ConnectorActorMintingPorts } from '../connector-actor-context.js'

const account = vi.hoisted(() => vi.fn())
vi.mock('../../db/users.js', () => ({ findConnectorSigningAccount: account }))

describe('[COMP:api/external-source-access] authenticated sidecar coordinator', () => {
  const key = generateKeyPairSync('ed25519'), userId = randomUUID(), workspaceId = randomUUID(), assistantId = randomUUID(), instanceId = randomUUID()
  const now = 1_800_000_000_000
  function fixture(destination?: CreateExecutionContextInput['destination'], actorCompartments: string[] = [], departmentRead?: CreateExecutionContextInput['access']['departmentRead'],
    authenticationKind: 'native_session' | 'verified_channel' = 'native_session') {
    const assertCurrent = vi.fn(async () => {}), controller = new AbortController()
    const execution = createExecutionContext({ identity: { kind: 'attended', principal: { kind: 'workspace_member', userId, authenticationKind } },
      ownership: { kind: 'workspace', workspaceId }, access: { workspaceId, userId, assistantId, assistantKind: 'primary', clearance: 'internal',
        departmentRead, compartments: actorCompartments, mutationCompartments: [], projectIds: [], visibilityAssistantIds: [] },
      authority: { assertCurrent, execute: async operation => operation() }, writeDefaults: { compartments: [], projectIds: [] },
      destination,
      lifecycle: { sessionId: randomUUID(), channelId: 'fixture', channelType: authenticationKind === 'verified_channel' ? 'feishu' : 'web', abortSignal: controller.signal } })
    const profile: SourceAccessProfile = { issuer: 'https://brain.example', audience: 'https://source.example', workspaceId,
      connectorInstanceId: instanceId, mcpUrl: 'https://source.example/mcp', sourceBaseUrl: 'https://source.example', tenant: 'synthetic-tenant',
      bindingRevision: '3', subject: { kind: 'human', id: userId, executingAssistantId: assistantId } }
    const ports: ConnectorActorMintingPorts = { now: () => now, admit: vi.fn(async () => ({ bindingRevision: '3',
      actor: { kind: 'human' as const, userId, authenticationKind } })), loadActiveKey: async () => ({
      kid: 'source_key', privateKey: key.privateKey, notBefore: now / 1000 - 1 }), keyCurrent: async () => true }
    const verify = createConnectorActorVerifier({ issuer: profile.issuer, audience: profile.audience, workspaceId, connectorInstanceId: instanceId,
      now: () => now, consumeReplay: createBoundedConnectorReplayConsumer(), trustedKey: async () => ({ key: key.publicKey }) })
    const received: string[] = []
    const respond = vi.fn<(request: SourceAuthorizationRequest) => unknown>(request => ({ version: SOURCE_PROTOCOL_VERSION, tenant: profile.tenant,
      operationId: request.operationId, decisions: request.items.flatMap(item => request.recipients.map(recipient => ({ itemId: item.itemId,
        recipientId: recipient.recipientId, allowed: true, receipt: { id: randomUUID(), issuedAt: now, expiresAt: now + 5_000 } }))) }))
    const fetch = vi.fn(async (target: string | URL, init?: RequestInit) => {
      const url = new URL(target), headers = new Headers(init?.headers), bytes = Buffer.from(init?.body as Uint8Array)
      const actor = await verify(headers.get(CONNECTOR_ACTOR_HEADER)!, { method: init!.method!, target: `${url.pathname}${url.search}`, body: bytes })
      expect(actor.actor).toMatchObject({ userId, authenticationKind }); expect(actor.executingAssistantId).toBe(assistantId)
      expect(headers.get('authorization')).toBe('Bearer synthetic-transport'); expect(init?.redirect).toBe('manual')
      received.push(actor.jti)
      const response = respond(JSON.parse(bytes.toString()) as SourceAuthorizationRequest)
      return response === null ? new Response(null, { status: 202 })
        : new Response(JSON.stringify(response), { headers: { 'Content-Type': 'application/json' } })
    })
    const options = { headers: { Authorization: 'Bearer synthetic-transport' }, fetch, now: () => now }
    return { execution, profile, ports, received, fetch, respond, assertCurrent, controller, client: createSourceAccessClient(execution, profile, ports, options), options }
  }
  function request(): SourceAuthorizationRequest {
    return { version: SOURCE_PROTOCOL_VERSION, operationId: randomUUID(), items: [{ itemId: randomUUID(), resource: { type: 'case', id: 'fixture-1',
      contentVersion: '5', policyVersion: '2' }, fields: ['description'], action: 'context', retentionMode: 'governed' }],
      recipients: [{ recipientId: randomUUID(), subject: { kind: 'human', id: userId, executingAssistantId: assistantId } }] }
  }
  it('admits a Department at its own tier when General has a lower clearance', () => {
    const team = randomUUID(), label = `team:${team}`
    const f = fixture({ clearance: 'confidential', compartments: [label], projectIds: [] }, [], {
      workspaceId, userId, assistantId, base: 'public', cap: null,
      departments: { [team]: 'confidential' }, contextDepartment: null, binding: null,
    })
    expect(connectorFloorFits(f.execution, { sensitivity: 'confidential', compartments: [label], projectIds: [] })).toBe(true)
    expect(connectorFloorFits(f.execution, { sensitivity: 'internal', compartments: [], projectIds: [] })).toBe(false)
  })
  it.each(['native_session', 'verified_channel'] as const)('reaches tools/list and reauthorizes reads at an email-gated source for %s', async authenticationKind => {
    const team = `team:${randomUUID()}`, f = fixture({ clearance: 'confidential', compartments: [team, `team:${randomUUID()}`], projectIds: [] }, [team], undefined, authenticationKind)
    const secret = 'A'.repeat(43), email = 'member@example.test', received: string[] = []
    account.mockResolvedValue({ id: userId, email: ' Member@EXAMPLE.test ' })
    const upstream = f.fetch.getMockImplementation()!
    f.fetch.mockImplementation(async (url, init) => {
      const headers = new Headers(init?.headers), path = new URL(url).pathname
      const body = JSON.parse(Buffer.from(init!.body as Uint8Array).toString())
      const timestamp = headers.get('X-UseBrian-Timestamp'), assertion = headers.get(CONNECTOR_ACTOR_HEADER)
      const payload = path === '/mcp' ? [instanceId, JSON.stringify(body.params), timestamp] : [instanceId, assertion, email, timestamp]
      const signature = createHmac('sha256', secret).update(JSON.stringify(payload)).digest('hex')
      if (headers.get('X-UseBrian-Actor-Email') !== email || timestamp !== String(now / 1000)
        || headers.get('X-UseBrian-Signature') !== signature) return new Response(null, { status: 403 })
      expect(headers.get('X-UseBrian-Actor-Channel')).toBe(authenticationKind === 'native_session' ? 'web' : 'feishu')
      if (path === '/mcp') expect(body.params.email).toBe(email)
      else expect(JSON.stringify(body)).not.toContain(email)
      received.push(body.method ?? path)
      return upstream(url, init)
    })
    const client = createSourceAccessClient(f.execution, f.profile, f.ports, { ...f.options, mcpSigningSecret: secret,
      headers: { ...f.options.headers, 'x-usebrian-actor-email': 'forged@example.test', 'X-UseBrian-Signature': 'forged' } })
    const capabilities = { version: SOURCE_PROTOCOL_VERSION, tenant: f.profile.tenant, retentionModes: ['governed'], fieldEvidence: true, reconciliation: true }
    const authorize = f.respond.getMockImplementation()!
    f.respond.mockReturnValue(capabilities)
    await expect(client.capabilities()).resolves.toEqual(capabilities)
    f.fetch.mockClear()
    await expect(client.readMcp('readRecord', { id: 'fixture-1' })).rejects.toMatchObject({ code: 'source_access_denied' })
    expect(f.fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(['/usebrian/source/capabilities'])
    f.fetch.mockClear()
    await expect(client.discoverMcp('Fixture')).rejects.toMatchObject({ code: 'source_access_denied' })
    expect(f.fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(['/usebrian/source/capabilities'])
    const requests: Array<{ method: string; params: Record<string, unknown> }> = []
    f.respond.mockImplementation((value: SourceAuthorizationRequest) => {
      const body = value as unknown as { jsonrpc: string; id: number; method: string; params: Record<string, unknown> }
      if (!body.method) return Object.hasOwn(value, 'recipients') ? authorize(value) : { ...capabilities, boundedReads: 'labels_v1' }
      requests.push(body)
      if (body.method === 'notifications/initialized') return null
      let result: unknown
      if (body.method === 'initialize') result = { protocolVersion: body.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'Fixture', version: '1' } }
      if (body.method === 'tools/list') result = { tools: [{ name: 'readRecord', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }] }
      if (body.method === 'tools/call') {
        const meta = body.params._meta as Record<string, { bound: { operationId: string } }>
        const envelope: SourceEnvelope = { version: SOURCE_PROTOCOL_VERSION, tenant: f.profile.tenant,
          readOperationId: meta[SOURCE_PROTOCOL_VERSION].bound.operationId,
          resources: [{ resource: request().items[0].resource, fields: ['description'], labels: { sensitivity: 'internal', compartments: [team], projectIds: [] },
            subjects: [f.profile.subject], actions: ['read','context'], retention: { mode: 'governed' }, export: { model: true, destinations: [] } }] }
        result = { content: [{ type: 'text', text: 'Allowed detail' }], _meta: { [SOURCE_PROTOCOL_VERSION]: envelope } }
      }
      return { jsonrpc: '2.0', id: body.id, result }
    })
    const argumentsFromModel = { id: 'fixture-1', clearance: 'confidential', compartments: null }
    expect((await client.discoverMcp('Fixture')).tools.map(tool => tool.name)).toEqual(['readRecord'])
    const read = await client.readMcp('readRecord', argumentsFromModel)
    expect(read.result).toEqual({ content: [{ type: 'text', text: 'Allowed detail' }] })
    expect(requests.filter(call => call.method === 'tools/call')).toMatchObject([{ params: { arguments: argumentsFromModel,
      _meta: { [SOURCE_PROTOCOL_VERSION]: { intent: 'read', bound: { clearance: 'internal', compartments: [team], projectIds: [], retentionMode: 'governed' } } } } }])
    const before = f.received.length
    await trustedSourceReadBinding(read, f.execution)!.reauthorize()
    expect(f.received).toHaveLength(before + 1)
    f.respond.mockReturnValue({ version: SOURCE_PROTOCOL_VERSION, tenant: f.profile.tenant, state: 'not_applied' })
    await client.reconcile({ version: SOURCE_PROTOCOL_VERSION, idempotencyKey: 'fixture-key' })
    expect(received).toContain('tools/list')
    expect(received.slice(-4)).toEqual(['tools/call', '/usebrian/source/authorize', '/usebrian/source/authorize', '/usebrian/source/reconcile'])
    const count = f.fetch.mock.calls.length
    account.mockResolvedValueOnce({ id: userId, email: 'denied@example.test' })
    await expect(client.discoverMcp('Fixture')).rejects.toMatchObject({ code: 'source_access_denied' })
    expect(f.fetch).toHaveBeenCalledTimes(count + 1)
    account.mockResolvedValue(null)
    await expect(client.discoverMcp('Fixture')).rejects.toMatchObject({ code: 'source_unavailable' })
    expect(f.fetch).toHaveBeenCalledTimes(count + 1)
  })
  it.each(['mixed labels', 'wrong operation', 'missing operation', 'unknown retention'] as const)(
    'withholds the entire protected HTTP batch for %s before admitting any observations', async defect => {
      const f = fixture({ clearance: 'internal', compartments: [], projectIds: [] })
      const client = createSourceAccessClient(f.execution, { ...f.profile, httpReadPath: '/http/read' }, f.ports, f.options)
      f.respond.mockImplementation(value => {
        const body = value as unknown as { input?: unknown; _meta?: Record<string, { bound: { operationId: string } }> }
        if (!body.input) return { version: SOURCE_PROTOCOL_VERSION, tenant: f.profile.tenant, retentionModes: ['governed'],
          fieldEvidence: true, reconciliation: true, boundedReads: 'labels_v1' }
        const id = body._meta?.[SOURCE_PROTOCOL_VERSION].bound.operationId
        const observation: SourceEnvelope['resources'][number] = { resource: request().items[0].resource, fields: ['description'],
          labels: { sensitivity: 'internal', compartments: [], projectIds: [] }, subjects: [f.profile.subject],
          actions: ['read','context'], retention: { mode: 'governed' }, export: { model: true, destinations: [] } }
        const second = structuredClone(observation)
        second.resource.id = 'fixture-2'
        if (defect === 'mixed labels') second.labels.compartments.push(`team:${randomUUID()}`)
        if (defect === 'unknown retention') second.retention.mode = 'ephemeral'
        return { data: { description: 'Synthetic detail' }, envelope: { version: SOURCE_PROTOCOL_VERSION, tenant: f.profile.tenant,
          resources: [observation, second], ...(defect !== 'missing operation' && { readOperationId: defect === 'wrong operation' ? randomUUID() : id }) } }
      })
      await expect(client.readHttp({ id: 'fixture-1' })).rejects.toMatchObject({ code: 'source_access_denied' })
      expect(f.fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(['/usebrian/source/capabilities', '/http/read'])
    },
  )
  it('checks each protected boundary with fresh bound assertions and nonserializable proof authority', async () => {
    const f = fixture(), input = request(), first = await f.client.authorize(input), second = await f.client.authorize(input)
    expect(f.received).toHaveLength(2); expect(f.received[0]).not.toBe(f.received[1])
    expect(first.requestDigest).toBe(second.requestDigest)
    expect(trustedSourceOperationProof(first, f.execution)?.proof).toEqual(first)
    expect(trustedSourceOperationProof(structuredClone(first), f.execution)).toBeUndefined()
    first.request.items[0].fields.push('hidden')
    expect(trustedSourceOperationProof(first, f.execution)?.proof.request.items[0].fields).toEqual(['description'])
    expect(f.fetch.mock.calls.every(([url]) => String(url) === 'https://source.example/usebrian/source/authorize')).toBe(true)
  })
  it('refuses tenant/operation/field authority mismatches, missing decisions and observed binding changes', async () => {
    const f = fixture(), input = request()
    f.respond.mockImplementation(body => ({ version: SOURCE_PROTOCOL_VERSION, tenant: f.profile.tenant, operationId: body.operationId, decisions: [] }))
    await expect(f.client.authorize(input)).rejects.toMatchObject({ code: 'source_access_denied' })
    f.respond.mockImplementation(body => ({ version: SOURCE_PROTOCOL_VERSION, tenant: 'foreign', operationId: body.operationId, decisions: [] }))
    await expect(f.client.authorize(input)).rejects.toMatchObject({ code: 'source_protocol_invalid' })
    vi.mocked(f.ports.admit).mockResolvedValue({ bindingRevision: '4', actor: { kind: 'human', userId, authenticationKind: 'native_session' } })
    const count = f.fetch.mock.calls.length
    await expect(f.client.authorize(input)).rejects.toMatchObject({ code: 'source_unavailable' })
    expect(f.fetch).toHaveBeenCalledTimes(count)
  })
  it('withholds after local authority contracts while the authenticated response body is arriving', async () => {
    const f = fixture()
    f.respond.mockImplementation(() => { f.assertCurrent.mockRejectedValue(new Error('revoked')); return {} })
    await expect(f.client.authorize(request())).rejects.toMatchObject({ code: 'source_unavailable' })
  })
  it('pins sidecar origin/path before network and does not forward transport or assertions through redirects', async () => {
    const f = fixture()
    expect(() => createSourceAccessClient(f.execution, { ...f.profile, sourceBaseUrl: 'https://other.example' }, f.ports, f.options)).toThrow('source_unavailable')
    expect(() => createSourceAccessClient(f.execution, { ...f.profile, sourceBaseUrl: 'https://source.example?redirect=foreign' }, f.ports, f.options)).toThrow('source_unavailable')
    expect(() => createSourceAccessClient(f.execution, { ...f.profile, sourceBaseUrl: 'http://source.example', mcpUrl: 'http://source.example/mcp' }, f.ports, f.options)).toThrow('source_unavailable')
    f.fetch.mockImplementation(async () => new Response(null, { status: 307, headers: { Location: 'https://other.example' } }))
    await expect(f.client.authorize(request())).rejects.toMatchObject({ code: 'source_unavailable' })
    expect(f.fetch).toHaveBeenCalledTimes(1)
  })
  it('keeps unknown effect outcomes explicit without retrying the command', async () => {
    const f = fixture(); f.fetch.mockRejectedValue(new Error('network unavailable'))
    await expect(f.client.reconcile({ version: SOURCE_PROTOCOL_VERSION, idempotencyKey: 'effect-1' })).rejects.toMatchObject({ code: 'source_effect_uncertain' })
    expect(f.fetch).toHaveBeenCalledTimes(1)
  })
  it('refuses to send an older attended command that cannot limit its acknowledgement', async () => {
    const f = fixture({ clearance: 'internal', compartments: [], projectIds: [] })
    f.respond.mockReturnValue({ version: SOURCE_PROTOCOL_VERSION, tenant: f.profile.tenant, retentionModes: ['governed'],
      fieldEvidence: true, reconciliation: true, attendedActions: { idempotencyMetadataKey: 'source/operation-key' } })
    await expect(f.client.actionMcp('updateRecord', { value: 'Fictional change' }, 'source/operation-key', randomUUID()))
      .rejects.toMatchObject({ code: 'source_access_denied' })
    expect(f.fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(['/usebrian/source/capabilities'])
  })
  it('keeps base and exact-digest reconciliation independent of attended command dispatch', async () => {
    const f=fixture();expect(Object.hasOwn(f.client,'commandMcp')).toBe(false)
    f.respond.mockReturnValue({version:SOURCE_PROTOCOL_VERSION,tenant:f.profile.tenant,state:'applied',receipt:'base-receipt'})
    expect(await f.client.reconcile({version:SOURCE_PROTOCOL_VERSION,idempotencyKey:'base-key'})).toMatchObject({state:'applied',receipt:'base-receipt'})
    const authorization=request();authorization.items[0].action='mutate';authorization.effect={tool:'updateRecord',input:{id:'fixture-1',idempotencyKey:'exact-key'},idempotencyKey:'exact-key'}
    const effectDigest=sourceEffectDigest(authorization.effect),input={version:SOURCE_PROTOCOL_VERSION as typeof SOURCE_PROTOCOL_VERSION,idempotencyKey:'exact-key',effectDigest,authorization}
    f.respond.mockReturnValue({version:SOURCE_PROTOCOL_VERSION,tenant:f.profile.tenant,state:'applied',receipt:'exact-receipt',effectDigest})
    expect(await f.client.reconcile(input)).toMatchObject({state:'applied',receipt:'exact-receipt',effectDigest})
    expect(f.fetch.mock.calls.every(([url])=>String(url).endsWith('/usebrian/source/reconcile'))).toBe(true)
    f.respond.mockReturnValue({version:SOURCE_PROTOCOL_VERSION,tenant:f.profile.tenant,state:'applied',receipt:'wrong-receipt',effectDigest:sourceEffectDigest({...authorization.effect,input:{...authorization.effect.input,id:'other'}})})
    await expect(f.client.reconcile(input)).rejects.toMatchObject({code:'source_effect_uncertain'})
    const calls=f.fetch.mock.calls.length
    await expect(f.client.reconcile({...input,authorization:{...authorization,effect:{...authorization.effect,input:{...authorization.effect.input,id:'other'}}}})).rejects.toMatchObject({code:'source_protocol_invalid'})
    expect(f.fetch).toHaveBeenCalledTimes(calls)
  })

})

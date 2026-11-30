import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import { customConnectorRoutes } from '../custom-connectors.js'
import type { ConnectorStore } from '../../db/connector-store.js'

const discover = vi.hoisted(() => vi.fn())
vi.mock('../../mcp/client.js', () => ({ discoverMcpServer: discover }))

const USER = 'user-cloudflare'
const ID = 'custom-cloudflare'
const PATH = '/api/connectors/custom'
const base = { name: 'Protected MCP', url: 'https://mcp.example.test/mcp' }
const pair = { cloudflareClientId: 'fixture-client.access', cloudflareClientSecret: 'fixture-cloudflare-secret' }
const credentials = {
  type: 'cloudflare_service_token' as const,
  clientId: pair.cloudflareClientId,
  clientSecret: pair.cloudflareClientSecret,
}
const auth = { authType: credentials.type, ...pair }

// The store owns encryption and response projection. This suite checks the HTTP
// boundary passes secrets only through `credentials`, never config/display data.
function fixture(credentialsType = credentials.type as string) {
  const row = {
    id: 'instance-cloudflare', connectorId: ID, ...base,
    custom: true, connected: false, credentialsType,
  }
  const store = {
    list: vi.fn().mockResolvedValue([row]),
    getConfig: vi.fn().mockResolvedValue({}),
    setConfig: vi.fn().mockResolvedValue(undefined),
    upsert: vi.fn().mockResolvedValue(row),
    getAuthCredentials: vi.fn().mockResolvedValue(credentials),
    setConnected: vi.fn().mockResolvedValue(row),
  }
  const server = express()
  server.use(express.json())
  server.use((req, _res, next) => { req.userId = USER; next() })
  server.use('/api/connectors', customConnectorRoutes({ connectorStore: store as unknown as ConnectorStore }))
  const http = request(server)
  return {
    store, http,
    patch: (body: Record<string, unknown>) => http.patch(`${PATH}/${ID}`).send({ ...base, ...body }),
    probe: () => http.post(`${PATH}/${ID}/test`),
  }
}

function expectNoSecrets(text: string, values = Object.values(pair)) {
  for (const value of values) expect(text).not.toContain(value)
  for (const field of ['cloudflareClientId', 'cloudflareClientSecret', 'clientId', 'clientSecret', 'credentials']) {
    expect(text).not.toContain(`"${field}":`)
  }
}

beforeEach(() => {
  discover.mockReset().mockResolvedValue({ tools: [{ name: 'lookup' }] })
})

describe('[COMP:api/custom-connectors-route] Cloudflare service token', () => {
  it('creates with the encrypted-credential input union, not plaintext config or response fields', async () => {
    const { http, store } = fixture()
    const response = await http.post(PATH).send({ ...base, ...auth }).expect(200)
    expect(store.upsert).toHaveBeenCalledExactlyOnceWith(USER, {
      connectorId: expect.any(String), ...base, custom: true, connected: false, credentials,
    })
    expect(store.setConfig).not.toHaveBeenCalled()
    expect(response.body).toMatchObject({ id: ID, connectorInstanceId: 'instance-cloudflare', connector: { credentialsType: credentials.type } })
    expectNoSecrets(response.text)
    expect(discover).not.toHaveBeenCalled()
  })

  it('probes an unconnected connector with exactly the two Cloudflare Access headers', async () => {
    const { probe, store } = fixture()
    const response = await probe().expect(200)
    expect(store.getAuthCredentials).toHaveBeenCalledExactlyOnceWith(USER, ID)
    expect(discover).toHaveBeenCalledExactlyOnceWith(base.url, base.name, {
      'CF-Access-Client-Id': pair.cloudflareClientId,
      'CF-Access-Client-Secret': pair.cloudflareClientSecret,
    })
    expect(store.setConnected).toHaveBeenCalledExactlyOnceWith(USER, ID, true)
    expect(response.body).toEqual({ ok: true, toolCount: 1, connected: true })
    expectNoSecrets(response.text)
  })

  it.each([
    { authType: credentials.type, cloudflareClientId: '', cloudflareClientSecret: '' },
    { authType: credentials.type },
  ])('preserves the stored pair on same-type blank or omitted PATCH: %j', async body => {
    const { patch, store } = fixture()
    const response = await patch(body).expect(200)
    expect(store.upsert).toHaveBeenCalledExactlyOnceWith(USER, {
      connectorId: ID, ...base, custom: true, credentials: undefined, clearCredentials: undefined,
    })
    expect(store.setConfig).not.toHaveBeenCalled()
    expectNoSecrets(response.text)
  })

  const incomplete = [
    {},
    { cloudflareClientId: '', cloudflareClientSecret: '' },
    { cloudflareClientId: pair.cloudflareClientId },
    { cloudflareClientSecret: pair.cloudflareClientSecret },
    { cloudflareClientId: pair.cloudflareClientId, cloudflareClientSecret: '' },
    { cloudflareClientId: '', cloudflareClientSecret: pair.cloudflareClientSecret },
  ]
  it.each(incomplete)('requires a full pair on create: %j', async fields => {
    const { http, store } = fixture()
    const response = await http.post(PATH).send({ ...base, authType: credentials.type, ...fields }).expect(400)
    expectNoSecrets(response.text)
    expect(store.upsert).not.toHaveBeenCalled()
    expect(store.setConfig).not.toHaveBeenCalled()
  })

  it.each(incomplete.slice(2))('rejects partial same-type rotation: %j', async fields => {
    const { patch, store } = fixture()
    const response = await patch({ authType: credentials.type, ...fields }).expect(400)
    expectNoSecrets(response.text)
    expect(store.upsert).not.toHaveBeenCalled()
    expect(store.setConfig).not.toHaveBeenCalled()
  })

  it('rotates both fields together without leaking either', async () => {
    const { patch, store } = fixture()
    const rotated = { cloudflareClientId: 'rotated-client.access', cloudflareClientSecret: 'rotated-secret' }
    const response = await patch({ authType: credentials.type, ...rotated }).expect(200)
    expect(store.upsert).toHaveBeenCalledExactlyOnceWith(USER, {
      connectorId: ID, ...base, custom: true, clearCredentials: undefined,
      credentials: { type: credentials.type, clientId: rotated.cloudflareClientId, clientSecret: rotated.cloudflareClientSecret },
    })
    expect(store.setConfig).not.toHaveBeenCalled()
    expectNoSecrets(response.text, Object.values(rotated))
  })

  it.each(incomplete)('requires a full pair when changing from bearer: %j', async fields => {
    const { patch, store } = fixture('bearer')
    await patch({ authType: credentials.type, ...fields }).expect(400)
    expect(store.upsert).not.toHaveBeenCalled()
    expect(store.setConfig).not.toHaveBeenCalled()
  })

  it('changes from bearer to Cloudflare with a complete pair', async () => {
    const { patch, store } = fixture('bearer')
    const response = await patch(auth).expect(200)
    expect(store.upsert).toHaveBeenCalledExactlyOnceWith(USER, {
      connectorId: ID, ...base, custom: true, credentials, clearCredentials: undefined,
    })
    expect(store.setConfig).not.toHaveBeenCalled()
    expectNoSecrets(response.text)
  })

  it('clears credentials when changing to none, without copying submitted secrets into config', async () => {
    const { patch, store } = fixture()
    const response = await patch({ ...pair, authType: 'none' }).expect(200)
    expect(store.upsert).toHaveBeenCalledExactlyOnceWith(USER, {
      connectorId: ID, ...base, custom: true, credentials: undefined, clearCredentials: true,
    })
    expect(store.setConfig).toHaveBeenCalledExactlyOnceWith(USER, ID, { authHeaderName: null })
    expectNoSecrets(response.text)
  })

  const malformed = ['cloudflareClientId', 'cloudflareClientSecret'].flatMap(field =>
    ['injected\rheader', 'injected\nheader', 'x'.repeat(8193)].map(value => ({ field, value })),
  )
  it.each(malformed)('safely rejects malformed $field on create and PATCH', async ({ field, value }) => {
    const { http, patch, store } = fixture()
    const body = { ...auth, [field]: value }
    const created = await http.post(PATH).send({ ...base, ...body }).expect(400)
    const updated = await patch(body).expect(400)
    for (const response of [created, updated]) {
      expect(response.body).toEqual({ error: 'Invalid request body' })
      expectNoSecrets(response.text)
      expect(response.text).not.toContain(value)
    }
    expect(store.upsert).not.toHaveBeenCalled()
    expect(store.setConfig).not.toHaveBeenCalled()
    expect(discover).not.toHaveBeenCalled()
  })

  it('accepts the 8192-character boundary for both fields', async () => {
    const { http, store } = fixture()
    const clientId = 'i'.repeat(8192)
    const clientSecret = 's'.repeat(8192)
    const response = await http.post(PATH).send({ ...base, authType: credentials.type, cloudflareClientId: clientId, cloudflareClientSecret: clientSecret }).expect(200)
    expect(store.upsert.mock.calls[0]?.[1].credentials).toEqual({ type: credentials.type, clientId, clientSecret })
    expectNoSecrets(response.text, [clientId, clientSecret])
  })

  it.each([
    { code: 403, expected: 'Server returned HTTP 403' },
    { code: undefined, expected: 'Could not reach the MCP server' },
  ])('does not echo upstream probe error bodies (code=$code)', async ({ code, expected }) => {
    const { probe, store } = fixture()
    const upstreamBody = `private upstream response ${pair.cloudflareClientId} ${pair.cloudflareClientSecret}`
    discover.mockRejectedValue(Object.assign(new Error(upstreamBody), { code }))
    const response = await probe().expect(200)
    expect(response.body).toEqual({ ok: false, error: expected, connected: false })
    expect(response.text).not.toContain(upstreamBody)
    expectNoSecrets(response.text)
    expect(store.setConnected).toHaveBeenCalledExactlyOnceWith(USER, ID, false)
  })
})

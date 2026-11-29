import { randomBytes } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { createDbConnectorStore, normalizeStoredCredentials, credsTypeOf } from '../connector-store.js'
import { decryptCredentials } from '../credential-crypto.js'
import { queryWithRLS } from '../client.js'

vi.mock('../client.js', () => ({ queryWithRLS: vi.fn(), query: vi.fn() }))

const credentials = { type: 'cloudflare_service_token' as const, clientId: 'fixture.access', clientSecret: 'fixture-secret' }

describe('Cloudflare service token storage', () => {
  it('normalizes the complete pair only and retains its auth type', () => {
    expect(normalizeStoredCredentials(credentials)).toEqual(credentials)
    expect(credsTypeOf(credentials)).toBe('cloudflare_service_token')
    for (const value of [{ type: credentials.type }, { ...credentials, clientId: null }, { ...credentials, clientSecret: 42 }]) {
      expect(normalizeStoredCredentials(value)).toBeNull()
    }
  })

  it('encrypts both fields in the existing credential blob and reads them back without a connected filter', async () => {
    const key = randomBytes(32)
    const store = createDbConnectorStore(key)
    const db = vi.mocked(queryWithRLS)
    db.mockResolvedValueOnce({ rows: [] } as never)
    db.mockResolvedValueOnce({ rows: [{ id: 'ci', credentialsType: credentials.type }] } as never)
    await store.upsert('user', { connectorId: 'custom', name: 'Cloudflare', custom: true, credentials })
    const params = db.mock.calls.at(-1)![2]!
    const encrypted = params[5] as Buffer
    expect(Buffer.isBuffer(encrypted)).toBe(true)
    expect(encrypted.includes(Buffer.from(credentials.clientId))).toBe(false)
    expect(encrypted.includes(Buffer.from(credentials.clientSecret))).toBe(false)
    expect(decryptCredentials(encrypted, key)).toEqual(credentials)
    expect(params[6]).toBe(credentials.type)
    db.mockResolvedValueOnce({ rows: [{ credentials: encrypted }] } as never)
    expect(await store.getAuthCredentials('user', 'custom')).toEqual(credentials)
    expect(db.mock.calls.at(-1)![1]).not.toContain('connected = true')
  })

  it('fails closed without an encryption key', async () => {
    await expect(createDbConnectorStore(null).upsert('user', { connectorId: 'custom', name: 'Cloudflare', credentials }))
      .rejects.toThrow('CHANNEL_CREDENTIAL_KEY')
  })
})

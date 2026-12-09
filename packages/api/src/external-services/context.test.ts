import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { hashSecret, verifySecret } from '../db/api-key-store.js'
import { resolveDepartmentReadGrant } from '../context-scope/department-resolver.js'
import { createExternalServiceRequestAuthenticator } from './context.js'

const { getGrant, query } = vi.hoisted(() => ({ getGrant: vi.fn(), query: vi.fn() }))
vi.mock('../db/client.js', () => ({ query }))
vi.mock('../db/oauth-authorization-store.js', async importOriginal => ({
  ...await importOriginal<typeof import('../db/oauth-authorization-store.js')>(),
  createDbOAuthAuthorizationStore: () => ({ getByIdSystem: getGrant }),
}))
vi.mock('../db/api-key-store.js', async importOriginal => {
  const original = await importOriginal<typeof import('../db/api-key-store.js')>()
  return { ...original, verifySecret: vi.fn(original.verifySecret) }
})
vi.mock('../context-scope/department-resolver.js', () => ({
  decodeDepartmentSnapshot: () => ({}),
  resolveDepartmentReadGrant: vi.fn(),
}))

const id = '10000000-0000-4000-8000-000000000001'
const serviceId = '10000000-0000-4000-8000-000000000002'
const userId = '10000000-0000-4000-8000-000000000003'
const workspaceId = '10000000-0000-4000-8000-000000000004'
const token = (secret: string) => `oat_${id}_${secret}`
const originalSecret = 'a'.repeat(43), rotatedSecret = 'b'.repeat(43)
let originalHash: string, rotatedHash: string, rehashedOriginal: string

function grant(accessTokenHash = originalHash) {
  return { id, userId, workspaceId, scope: 'read_write', revokedAt: null, accessTokenHash,
    accessTokenExpiresAt: new Date(Date.now() + 60_000) }
}

describe('[COMP:api/external-services] request-local bearer proof', () => {
  beforeAll(async () => {
    [originalHash, rotatedHash, rehashedOriginal] = await Promise.all([
      hashSecret(originalSecret), hashSecret(rotatedSecret), hashSecret(originalSecret),
    ])
  })

  beforeEach(() => {
    vi.clearAllMocks()
    getGrant.mockReset().mockResolvedValue(grant())
    query.mockReset().mockResolvedValue({ rows: [{role: 'member', shared: true, name: null, snapshot: {},
      departments: [], projects: [], compartments: [], mutationCompartments: [], legacyProjectIds: null}] })
    vi.mocked(resolveDepartmentReadGrant).mockImplementation(() => ({ workspaceId, userId, assistantId: null,
      base: 'internal', departments: {}, contextDepartment: null, binding: null, cap: null }))
  })

  it('verifies a fixed bearer once per request and freshly resolves current permissions', async () => {
    const authenticate = createExternalServiceRequestAuthenticator(token(originalSecret), serviceId)
    const original = await authenticate()
    expect(original).toMatchObject({ scope: 'read_write', clearance: 'internal' })
    expect(await authenticate()).toEqual(original)
    getGrant.mockResolvedValue({ ...grant(), scope: 'read' })
    vi.mocked(resolveDepartmentReadGrant).mockImplementation(() => ({ workspaceId, userId, assistantId: null,
      base: 'public', departments: {}, contextDepartment: null, binding: null, cap: null }))
    const reduced = await authenticate()
    expect(reduced).toMatchObject({ scope: 'read', clearance: 'public' })
    expect(reduced?.revision).not.toBe(original?.revision)
    expect(verifySecret).toHaveBeenCalledTimes(1)
    expect(getGrant).toHaveBeenCalledTimes(6)
    expect(query).toHaveBeenCalledTimes(3)
    expect(resolveDepartmentReadGrant).toHaveBeenCalledTimes(3)

    const anotherRequest = createExternalServiceRequestAuthenticator(token(originalSecret), serviceId)
    expect(await anotherRequest()).toEqual(reduced)
    const wrongBearer = createExternalServiceRequestAuthenticator(token(rotatedSecret), serviceId)
    expect(await wrongBearer()).toBeNull()
    expect(verifySecret).toHaveBeenCalledTimes(3)
  })

  it('checks a changed stored hash again and refuses a rotated secret', async () => {
    const authenticate = createExternalServiceRequestAuthenticator(token(originalSecret), serviceId)
    expect(await authenticate()).not.toBeNull()
    getGrant.mockResolvedValue(grant(rehashedOriginal))
    expect(await authenticate()).not.toBeNull()
    getGrant.mockResolvedValue(grant(rotatedHash))
    expect(await authenticate()).toBeNull()
    expect(verifySecret).toHaveBeenNthCalledWith(2, originalSecret, rehashedOriginal)
    expect(verifySecret).toHaveBeenNthCalledWith(3, originalSecret, rotatedHash)
    expect(resolveDepartmentReadGrant).toHaveBeenCalledTimes(2)
  })

  it('checks the pinned credential separately before reacquiring the current principal', async () => {
    const authenticate = createExternalServiceRequestAuthenticator(token(originalSecret), serviceId)
    const context = (await authenticate())!
    expect(await authenticate.credentialCurrent(context)).toBe(true)
    expect(getGrant).toHaveBeenCalledTimes(3)
    expect(query).toHaveBeenCalledTimes(1)
    getGrant.mockResolvedValueOnce({...grant(), scope: 'read'})
    expect(await authenticate.credentialCurrent(context)).toBe(false)
    getGrant.mockResolvedValueOnce(grant(rotatedHash))
    expect(await authenticate.credentialCurrent(context)).toBe(false)
    query.mockResolvedValueOnce({rows: []})
    expect(await authenticate()).toBeNull()
  })

  it('refuses malformed bearer tokens and service IDs before reading the grant', async () => {
    expect(await createExternalServiceRequestAuthenticator(token(originalSecret), 'invalid')()).toBeNull()
    expect(await createExternalServiceRequestAuthenticator(token('invalid'), serviceId)()).toBeNull()
    expect(getGrant).not.toHaveBeenCalled()
    expect(query).not.toHaveBeenCalled()
  })

  it('refuses late expiry, revocation, deleted binding and membership loss', async () => {
    const authenticate = createExternalServiceRequestAuthenticator(token(originalSecret), serviceId)
    expect(await authenticate()).not.toBeNull()
    for (const later of [{ ...grant(), revokedAt: new Date() }, { ...grant(), accessTokenExpiresAt: new Date(0) },
      { ...grant(), scope: 'read' }, grant(rotatedHash), null]) {
      getGrant.mockResolvedValueOnce(grant()).mockResolvedValueOnce(later)
      expect(await authenticate()).toBeNull()
    }
    query.mockResolvedValueOnce({ rows: [] })
    expect(await authenticate()).toBeNull()
    expect(verifySecret).toHaveBeenCalledTimes(1)
  })
})

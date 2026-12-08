import { createHash } from 'node:crypto'
import express from 'express'
import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { verifyAccessToken, verifyRefreshToken } from '../../auth/jwt.js'
import type { User } from '../../db/users.js'
import { authRoutes, type OidcAuthDeps } from '../auth.js'

const JWT_SECRET = 'jwt-secret-for-oidc-tests'
const BRIDGE_SECRET = 'bridge-secret-that-is-at-least-32-chars'
const ISSUER = 'https://id.example.com/tenant'
const WORKSPACE_ONE = '11111111-1111-4111-8111-111111111111'
const WORKSPACE_TWO = '22222222-2222-4222-8222-222222222222'
const sessions = {
  create: vi.fn().mockResolvedValue({ id: '00000000-0000-4000-a000-0000000000a4', authVersion: 0 }),
  validateAccess: vi.fn().mockResolvedValue(true),
  validateRefresh: vi.fn().mockResolvedValue({ id: '00000000-0000-4000-a000-0000000000a4', authVersion: 0 }),
  listForUser: vi.fn().mockResolvedValue([]),
  revokeForUser: vi.fn().mockResolvedValue(true),
  revokeAllForUser: vi.fn().mockResolvedValue(true),
}

const findOrCreateUser = vi.fn()
const findUserByEmail = vi.fn()
const findUserByAuthProvider = vi.fn()
const bindUserSubject = vi.fn()
const promoteChannelUser = vi.fn()
const updateUserTimezone = vi.fn()
const backfillUserProfileFromProvider = vi.fn()

vi.mock('../../db/client.js', () => ({ query: vi.fn(), getPool: vi.fn() }))
vi.mock('../../db/users.js', () => ({
  findOrCreateUser: (...args: unknown[]) => findOrCreateUser(...args),
  findUserByEmail: (...args: unknown[]) => findUserByEmail(...args),
  findUserByAuthProvider: (...args: unknown[]) => findUserByAuthProvider(...args),
  promoteChannelUser: (...args: unknown[]) => promoteChannelUser(...args),
  updateUserTimezone: (...args: unknown[]) => updateUserTimezone(...args),
  backfillUserProfileFromProvider: (...args: unknown[]) => backfillUserProfileFromProvider(...args),
  findUserById: vi.fn(),
}))

function user(overrides: Partial<User> = {}): User {
  return {
    id: 'user-1',
    email: 'member@example.com',
    name: null,
    handle: null,
    avatarUrl: null,
    avatarSource: null,
    avatarStorageKey: null,
    avatarStorageWorkspaceId: null,
    avatarStorageUri: null,
    authProvider: 'email',
    authProviderId: 'member@example.com',
    stripeCustomerId: null,
    timezone: 'UTC',
    lastSeenTz: null,
    lastSeenTzAt: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  }
}

function identity(overrides: Record<string, unknown> = {}) {
  return {
    issuer: ISSUER,
    subject: 'subject-123',
    email: ' Member@Example.com ',
    emailVerified: true,
    name: 'Member Name',
    avatarUrl: 'https://images.example.com/avatar.png',
    timezone: 'Asia/Tokyo',
    ...overrides,
  }
}

function makeApp(overrides: Partial<OidcAuthDeps> = {}, allowedEmailDomains?: ReadonlySet<string>) {
  const deps: OidcAuthDeps = {
    config: { issuer: ISSUER, bridgeSecret: BRIDGE_SECRET, subjectIdentityEnabled: false, enrollment: { mode: 'invite_only' } },
    canSignInEmail: vi.fn(async () => true),
    findUserBySubject: (providerId) => findUserByAuthProvider('oidc', providerId),
    bindUserSubject,
    ensureWorkspaceMembership: vi.fn(async () => undefined),
    ...overrides,
  }
  const app = express()
  app.use(express.json())
  app.use('/auth', authRoutes(JWT_SECRET, undefined, undefined, undefined, undefined, undefined, deps, sessions, undefined, allowedEmailDomains))
  return app
}

function post(app: ReturnType<typeof makeApp>, body = identity(), secret = BRIDGE_SECRET) {
  return request(app).post('/auth/oidc/session').set('X-Outpost-Auth-Bridge', secret).send(body)
}

beforeEach(() => {
  findOrCreateUser.mockReset()
  findUserByEmail.mockReset()
  findUserByAuthProvider.mockReset()
  findUserByAuthProvider.mockResolvedValue(null)
  bindUserSubject.mockReset()
  bindUserSubject.mockResolvedValue(undefined)
  promoteChannelUser.mockReset()
  updateUserTimezone.mockReset()
  updateUserTimezone.mockResolvedValue(undefined)
  backfillUserProfileFromProvider.mockReset()
})

describe('[COMP:api/auth] POST /auth/oidc/session', () => {
  it('gates linked subjects, missing mailboxes and mapped identities on the proven mailbox domain', async () => {
    const findUserBySubject = vi.fn(async () => user())
    const app = makeApp({
      config: { issuer: ISSUER, bridgeSecret: BRIDGE_SECRET, subjectIdentityEnabled: true,
        enrollment: { mode: 'mapped', rules: [{ emailDomain: 'other.example', workspaceId: WORKSPACE_ONE }], additionalScopes: [] } },
      findUserBySubject,
    }, new Set(['example.com']))
    for (const claims of [{ email: 'member@other.example' }, { email: undefined, emailVerified: undefined }]) {
      expect((await post(app, identity(claims))).status).toBe(403)
    }
    expect(findUserBySubject).not.toHaveBeenCalled()
    expect((await post(app)).status).toBe(200)
  })

  it('is unavailable without enabled Outpost OIDC dependencies', async () => {
    const app = express()
    app.use(express.json())
    app.use('/auth', authRoutes(JWT_SECRET, undefined, undefined, undefined, undefined, undefined, undefined, sessions))
    expect((await request(app).post('/auth/oidc/session').send(identity())).status).toBe(404)
  })

  it('rejects wrong or prefix-only bridge secrets', async () => {
    expect((await post(makeApp(), identity(), 'wrong')).status).toBe(401)
    expect((await post(makeApp(), identity(), BRIDGE_SECRET.slice(0, -1))).status).toBe(401)
    expect(findUserByEmail).not.toHaveBeenCalled()
  })

  it('rejects issuer mismatch, unverified email, and unrecognized fields', async () => {
    expect((await post(makeApp(), identity({ issuer: `${ISSUER}/other` }))).body.error).toBe('invalid_oidc_issuer')
    expect((await post(makeApp(), identity({ emailVerified: false }))).body.error).toBe('oidc_email_unverified')
    expect((await post(makeApp(), identity({ email: 123, emailVerified: undefined }))).status).toBe(400)
    expect((await post(makeApp(), identity({ nextPath: '/brain' }))).status).toBe(400)
    expect((await post(makeApp(), identity({ idToken: 'provider-token' }))).status).toBe(400)
  })

  it('normalizes email and rejects users outside Outpost admission', async () => {
    const canSignInEmail = vi.fn(async () => false)
    const response = await post(makeApp({ canSignInEmail }))
    expect(response.status).toBe(403)
    expect(response.body.error).toBe('email_enrollment_required')
    expect(canSignInEmail).toHaveBeenCalledWith('member@example.com')
    expect(findUserByEmail).not.toHaveBeenCalled()
  })

  it('reuses an existing real user and backfills profile and timezone', async () => {
    findUserByEmail.mockResolvedValue(user())
    const response = await post(makeApp())
    expect(response.status).toBe(200)
    expect(response.body.user).toMatchObject({ id: 'user-1', name: 'Member Name' })
    expect(response.body.isNew).toBe(false)
    expect(backfillUserProfileFromProvider).toHaveBeenCalledWith('user-1', {
      name: 'Member Name',
      avatarUrl: 'https://images.example.com/avatar.png',
    })
    expect(updateUserTimezone).toHaveBeenCalledWith('user-1', 'Asia/Tokyo')
    expect(bindUserSubject).toHaveBeenCalledWith(
      'user-1',
      createHash('sha256').update(ISSUER).update('\x00').update('subject-123').digest('base64url'),
    )
    expect(findOrCreateUser).not.toHaveBeenCalled()
  })

  it('rejects a recycled email when the existing OIDC subject differs', async () => {
    findUserByEmail.mockResolvedValue(user({ authProvider: 'oidc', authProviderId: 'another-subject' }))
    const response = await post(makeApp())
    expect(response.status).toBe(401)
    expect(response.body.error).toBe('invalid_oidc_identity')
    expect(backfillUserProfileFromProvider).not.toHaveBeenCalled()
    expect(findOrCreateUser).not.toHaveBeenCalled()
  })

  it('promotes a channel shadow to the OIDC identity', async () => {
    findUserByEmail.mockResolvedValue(user({ authProvider: 'channel', authProviderId: 'telegram:1' }))
    const response = await post(makeApp())
    const providerId = createHash('sha256').update(ISSUER).update('\x00').update('subject-123').digest('base64url')
    expect(response.status).toBe(200)
    expect(promoteChannelUser).toHaveBeenCalledWith('user-1', {
      authProvider: 'oidc',
      authProviderId: providerId,
      name: 'Member Name',
      avatarUrl: 'https://images.example.com/avatar.png',
    })
    expect(findOrCreateUser).not.toHaveBeenCalled()
  })

  it('creates a fresh OIDC user with a stable provider ID and Brian JWTs', async () => {
    findUserByEmail.mockResolvedValue(null)
    const created = user({ id: 'fresh-user', authProvider: 'oidc', email: 'member@example.com' })
    findOrCreateUser.mockResolvedValue({ user: created, isNew: true })

    const first = await post(makeApp())
    const expectedProviderId = createHash('sha256').update(ISSUER).update('\x00').update('subject-123').digest('base64url')
    expect(first.status).toBe(200)
    expect(first.body.isNew).toBe(true)
    expect(findOrCreateUser).toHaveBeenCalledWith({
      authProvider: 'oidc',
      authProviderId: expectedProviderId,
      email: 'member@example.com',
      name: 'Member Name',
      avatarUrl: 'https://images.example.com/avatar.png',
      timezone: 'Asia/Tokyo',
    })
    expect(verifyAccessToken(first.body.accessToken, JWT_SECRET)).toBe('fresh-user')
    expect(verifyRefreshToken(first.body.refreshToken, JWT_SECRET)).toBe('fresh-user')

    findOrCreateUser.mockClear()
    await post(makeApp())
    expect(findOrCreateUser.mock.calls[0][0].authProviderId).toBe(expectedProviderId)
  })

  it('admits mapped domains and groups and enrolls the user in each matched workspace', async () => {
    findUserByEmail.mockResolvedValue(null)
    findOrCreateUser.mockResolvedValue({ user: user({ id: 'mapped-user', authProvider: 'oidc' }), isNew: true })
    const canSignInEmail = vi.fn(async () => false)
    const ensureWorkspaceMembership = vi.fn(async () => undefined)
    const app = makeApp({
      config: {
        issuer: ISSUER,
        bridgeSecret: BRIDGE_SECRET,
        subjectIdentityEnabled: false,
        enrollment: {
          mode: 'mapped',
          groupClaim: 'groups',
          additionalScopes: ['groups'],
          rules: [
            { emailDomain: 'example.com', workspaceId: WORKSPACE_ONE },
            { group: 'engineering', workspaceId: WORKSPACE_TWO },
            { group: 'engineering', workspaceId: WORKSPACE_ONE },
          ],
        },
      },
      canSignInEmail,
      ensureWorkspaceMembership,
    })

    const response = await post(app, identity({ groups: ['engineering', 'other'], groupClaim: 'groups' }))
    expect(response.status).toBe(200)
    expect(canSignInEmail).not.toHaveBeenCalled()
    expect(ensureWorkspaceMembership).toHaveBeenCalledWith('mapped-user', [WORKSPACE_ONE, WORKSPACE_TWO])
  })

  it('rejects group evidence bound to a different configured claim', async () => {
    const response = await post(makeApp({
      config: {
        issuer: ISSUER,
        bridgeSecret: BRIDGE_SECRET,
        subjectIdentityEnabled: false,
        enrollment: {
          mode: 'mapped',
          groupClaim: 'groups',
          additionalScopes: [],
          rules: [{ group: 'engineering', workspaceId: WORKSPACE_ONE }],
        },
      },
    }), identity({ groups: ['engineering'], groupClaim: 'roles' }))
    expect(response.status).toBe(401)
    expect(response.body.error).toBe('invalid_oidc_groups')
  })

  it('resumes an established OIDC subject even when its asserted email is not newly admitted', async () => {
    const expectedProviderId = createHash('sha256').update(ISSUER).update('\x00').update('subject-123').digest('base64url')
    findUserByAuthProvider.mockResolvedValue(user({ authProvider: 'oidc', authProviderId: expectedProviderId }))
    const canSignInEmail = vi.fn(async () => false)
    const response = await post(makeApp({ canSignInEmail }), identity({ email: 'changed@example.net' }))
    expect(response.status).toBe(200)
    expect(canSignInEmail).not.toHaveBeenCalled()
    expect(findUserByEmail).not.toHaveBeenCalled()
  })

  it('creates and resumes an email-less user by issuer and subject only when enabled', async () => {
    const expectedProviderId = createHash('sha256').update(ISSUER).update('\x00').update('subject-123').digest('base64url')
    const withoutEmail = identity({ email: undefined, emailVerified: undefined })
    expect((await post(makeApp(), withoutEmail)).body.error).toBe('oidc_email_required')

    const created = user({ id: 'subject-user', authProvider: 'oidc', authProviderId: expectedProviderId, email: null })
    findOrCreateUser.mockResolvedValue({ user: created, isNew: true })
    const enabled = makeApp({ config: { issuer: ISSUER, bridgeSecret: BRIDGE_SECRET, subjectIdentityEnabled: true, enrollment: { mode: 'invite_only' } } })
    const first = await post(enabled, withoutEmail)
    expect(first.status).toBe(200)
    expect(first.body.user).toMatchObject({ id: 'subject-user', email: null })
    expect(findOrCreateUser).toHaveBeenCalledWith(expect.objectContaining({
      authProvider: 'oidc',
      authProviderId: expectedProviderId,
    }))
    expect(findOrCreateUser.mock.calls[0][0]).not.toHaveProperty('email')

    findOrCreateUser.mockClear()
    findUserByAuthProvider.mockResolvedValue(created)
    const resumed = await post(enabled, withoutEmail)
    expect(resumed.status).toBe(200)
    expect(resumed.body.isNew).toBe(false)
    expect(findUserByAuthProvider).toHaveBeenCalledWith('oidc', expectedProviderId)
    expect(findUserByEmail).not.toHaveBeenCalled()
    expect(bindUserSubject).not.toHaveBeenCalled()
    expect(findOrCreateUser).not.toHaveBeenCalled()
  })
})

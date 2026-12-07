import { describe, it, expect, vi, beforeEach } from 'vitest'
import express from 'express'
import request from 'supertest'
import { authRoutes, type EmailAuthDeps, type NotifyTelegramLinked } from '../auth.js'
import { signTgLinkToken } from '../../auth/tg-link-token.js'
import type { LinkedAccount, LinkedAccountStore } from '../../db/linked-accounts.js'
import type { MagicLinkStore } from '../../db/magic-link-store.js'
import type { SmtpClient } from '../../email/smtp-client.js'

const JWT_SECRET = 'test-jwt-secret'
const sessions = {
  create: vi.fn().mockResolvedValue({ id: '00000000-0000-4000-a000-0000000000a2', authVersion: 0 }),
  validateAccess: vi.fn().mockResolvedValue(true),
  validateRefresh: vi.fn().mockResolvedValue({ id: '00000000-0000-4000-a000-0000000000a2', authVersion: 0 }),
  listForUser: vi.fn().mockResolvedValue([]),
  revokeForUser: vi.fn().mockResolvedValue(true),
  revokeAllForUser: vi.fn().mockResolvedValue(true),
}

const queryMock = vi.fn()
vi.mock('../../db/client.js', () => ({
  query: (...args: unknown[]) => queryMock(...args),
  queryWithRLS: vi.fn(),
  getPool: vi.fn(() => ({
    connect: async () => ({
      query: async () => ({ rows: [{ id: 'ws_1' }, { id: 'a_1' }] }),
      release: () => undefined,
    }),
  })),
}))

const findUserByEmailMock = vi.fn()
const findOrCreateUserMock = vi.fn()
const promoteChannelUserMock = vi.fn()
const updateUserTimezoneMock = vi.fn()
const findUserByIdMock = vi.fn()
const getDefaultAssistantMock = vi.fn()

vi.mock('../../db/users.js', () => ({
  findUserByEmail: (...a: unknown[]) => findUserByEmailMock(...a),
  findOrCreateUser: (...a: unknown[]) => findOrCreateUserMock(...a),
  promoteChannelUser: (...a: unknown[]) => promoteChannelUserMock(...a),
  updateUserTimezone: (...a: unknown[]) => updateUserTimezoneMock(...a),
  findUserById: (...a: unknown[]) => findUserByIdMock(...a),
  getDefaultAssistant: (...a: unknown[]) => getDefaultAssistantMock(...a),
}))

function makeStore(overrides?: Partial<MagicLinkStore>): MagicLinkStore {
  return {
    create: async () => ({ token: 'fresh-token', code: '123456', expiresAt: new Date(Date.now() + 900_000) }),
    consumeByToken: async () => null,
    consumeByCode: async () => ({ status: 'invalid' }),
    countRecentForEmail: async () => 0,
    countRecentForIp: async () => 0,
    ...overrides,
  }
}

function makeSmtp(): {
  client: SmtpClient
  sent: Array<{ to: string; link: string; locale?: string; code?: string }>
} {
  const sent: Array<{ to: string; link: string; locale?: string; code?: string }> = []
  return {
    sent,
    client: {
      async sendMagicLink(to, link, locale, code) {
        sent.push({ to, link, locale, code })
      },
      async sendWorkspaceInvitation() {
        // Not exercised by the magic-link auth tests.
      },
    },
  }
}

function makeApp(
  emailAuth?: EmailAuthDeps,
  tgDeps?: {
    linkedAccountStore?: LinkedAccountStore
    notifyTelegramLinked?: NotifyTelegramLinked
  },
  allowedEmailDomains?: ReadonlySet<string>,
) {
  const app = express()
  app.use(express.json())
  app.use(
    '/auth',
    authRoutes(
      JWT_SECRET,
      undefined,
      tgDeps?.linkedAccountStore,
      tgDeps?.notifyTelegramLinked,
      emailAuth,
      undefined,
      undefined,
      sessions,
      undefined,
      allowedEmailDomains,
    ),
  )
  return app
}

describe('[COMP:app/outpost-auth] email domain restriction', () => {
  it('enforces the domain at delivery and at both redemptions during application onboarding', async () => {
    const onboarding = await import('../../application-platform/onboarding.js')
    const spy = vi.spyOn(onboarding, 'applicationOnboardingFromNextPath').mockResolvedValue('application')
    try {
      const email = 'user@other.example'
      const smtp = makeSmtp()
      const create = vi.fn(makeStore().create)
      const store = makeStore({ create, consumeByToken: async () => ({ email, nextPath: null, locale: 'en' }),
        consumeByCode: async () => ({ status: 'ok', email, nextPath: null, locale: 'en' }) })
      const app = makeApp({ magicLinkStore: store, smtpClient: smtp.client, appUrl: 'https://auth.example',
        canSignInEmail: async () => true }, undefined, new Set(['team.example']))
      expect((await request(app).post('/auth/email/request-link').send({ email })).body).toEqual({ ok: true })
      expect(create).not.toHaveBeenCalled()
      expect(smtp.sent).toHaveLength(0)
      expect((await request(app).post('/auth/email/verify').send({ token: 'valid' })).status).toBe(403)
      expect((await request(app).post('/auth/email/verify-code').send({ email, code: '123456' })).status).toBe(403)
      expect(findUserByEmailMock).not.toHaveBeenCalled()
      expect(findOrCreateUserMock).not.toHaveBeenCalled()
    } finally { spy.mockRestore() }
  })

  it('preserves invitation checks for requests inside an allowed domain', async () => {
    const smtp = makeSmtp()
    const canSignInEmail = vi.fn(async (email: string) => email === 'invited@team.example')
    const app = makeApp({ magicLinkStore: makeStore(), smtpClient: smtp.client, appUrl: 'https://auth.example',
      canSignInEmail }, undefined, new Set(['team.example']))
    for (const email of ['unknown@team.example', 'invited@team.example']) {
      expect((await request(app).post('/auth/email/request-link').send({ email })).body).toEqual({ ok: true })
    }
    expect(smtp.sent.map((mail) => mail.to)).toEqual(['invited@team.example'])
  })
})

function stubLinkedAccountStore(overrides?: Partial<LinkedAccountStore>): LinkedAccountStore {
  return {
    findByProvider: async () => null,
    upsert: async (p) => ({
      id: 'la-1',
      userId: p.userId,
      assistantId: p.assistantId,
      provider: p.provider,
      providerId: p.providerId,
      providerMetadata: p.providerMetadata ?? null,
      linkedAt: new Date(),
    }),
    findByAssistant: async () => null,
    listForUser: async () => [],
    deleteForUser: async () => false,
    ...overrides,
  }
}

beforeEach(() => {
  queryMock.mockReset()
  findUserByEmailMock.mockReset()
  findOrCreateUserMock.mockReset()
  promoteChannelUserMock.mockReset()
  updateUserTimezoneMock.mockReset()
  findUserByIdMock.mockReset()
  getDefaultAssistantMock.mockReset()
})

describe('[COMP:api/auth-email-request] POST /auth/email/request-link', () => {
  it('returns 503 when the email auth deps are not configured', async () => {
    const app = makeApp(undefined)
    const res = await request(app)
      .post('/auth/email/request-link')
      .send({ email: 'a@b.com' })
    expect(res.status).toBe(503)
  })

  it('returns 200 and sends an email on the happy path', async () => {
    const store = makeStore()
    const smtp = makeSmtp()
    const app = makeApp({ magicLinkStore: store, smtpClient: smtp.client, appUrl: 'https://usebrian.ai' })

    const res = await request(app)
      .post('/auth/email/request-link')
      .send({ email: 'a@b.com' })

    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true })
    // SMTP send is fire-and-forget — wait a tick.
    await new Promise((r) => setTimeout(r, 10))
    expect(smtp.sent).toHaveLength(1)
    expect(smtp.sent[0].to).toBe('a@b.com')
    // The link lands on the confirm page (no consume-on-GET), carries the
    // locale, and the OTP is passed alongside for the email body.
    expect(smtp.sent[0].link).toContain('https://usebrian.ai/login/verify?token=')
    expect(smtp.sent[0].link).toContain('&lang=en')
    expect(smtp.sent[0].code).toBe('123456')
  })

  it('returns 200 even for an invalid email (no enumeration)', async () => {
    const store = makeStore()
    const smtp = makeSmtp()
    const app = makeApp({ magicLinkStore: store, smtpClient: smtp.client, appUrl: 'https://usebrian.ai' })

    const res = await request(app)
      .post('/auth/email/request-link')
      .send({ email: 'not-an-email' })

    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true })
    await new Promise((r) => setTimeout(r, 10))
    expect(smtp.sent).toHaveLength(0)
  })

  it('silently sends nothing when Outpost enrollment rejects the email', async () => {
    const store = makeStore()
    const smtp = makeSmtp()
    const canSignInEmail = vi.fn(async () => false)
    const app = makeApp({ magicLinkStore: store, smtpClient: smtp.client, appUrl: 'https://auth.example', canSignInEmail })

    const res = await request(app).post('/auth/email/request-link').send({ email: 'unknown@example.com' })

    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true })
    expect(canSignInEmail).toHaveBeenCalledWith('unknown@example.com')
    expect(smtp.sent).toHaveLength(0)
  })

  it('rate-limits at 3 requests per email per hour', async () => {
    const store = makeStore({ countRecentForEmail: async () => 3 })
    const smtp = makeSmtp()
    const app = makeApp({ magicLinkStore: store, smtpClient: smtp.client, appUrl: 'https://usebrian.ai' })

    const res = await request(app)
      .post('/auth/email/request-link')
      .send({ email: 'a@b.com' })

    expect(res.status).toBe(200) // still 200, never reveals
    await new Promise((r) => setTimeout(r, 10))
    expect(smtp.sent).toHaveLength(0) // but email NOT sent
  })

  it('rate-limits at 10 requests per IP per hour', async () => {
    const store = makeStore({ countRecentForIp: async () => 10 })
    const smtp = makeSmtp()
    const app = makeApp({ magicLinkStore: store, smtpClient: smtp.client, appUrl: 'https://usebrian.ai' })

    const res = await request(app)
      .post('/auth/email/request-link')
      .send({ email: 'a@b.com' })

    expect(res.status).toBe(200)
    await new Promise((r) => setTimeout(r, 10))
    expect(smtp.sent).toHaveLength(0)
  })

  it('captures locale from Accept-Language header when not in body', async () => {
    const calls: Array<Parameters<MagicLinkStore['create']>[0]> = []
    const store = makeStore({
      create: async (input) => {
        calls.push(input)
        return { token: 't', code: '123456', expiresAt: new Date() }
      },
    })
    const smtp = makeSmtp()
    const app = makeApp({ magicLinkStore: store, smtpClient: smtp.client, appUrl: 'https://usebrian.ai' })

    await request(app)
      .post('/auth/email/request-link')
      .set('Accept-Language', 'ja-JP,en;q=0.9')
      .send({ email: 'a@b.com' })

    expect(calls[0]?.locale).toBe('ja')
  })

  it('honors explicit locale in the request body', async () => {
    const calls: Array<Parameters<MagicLinkStore['create']>[0]> = []
    const store = makeStore({
      create: async (input) => {
        calls.push(input)
        return { token: 't', code: '123456', expiresAt: new Date() }
      },
    })
    const smtp = makeSmtp()
    const app = makeApp({ magicLinkStore: store, smtpClient: smtp.client, appUrl: 'https://usebrian.ai' })

    await request(app)
      .post('/auth/email/request-link')
      .set('Accept-Language', 'ja-JP')
      .send({ email: 'a@b.com', locale: 'zh' })

    expect(calls[0]?.locale).toBe('zh')
  })

  it('accepts zh-CN as an explicit locale and negotiates it from Accept-Language', async () => {
    const calls: Array<Parameters<MagicLinkStore['create']>[0]> = []
    const store = makeStore({
      create: async (input) => {
        calls.push(input)
        return { token: 't', code: '123456', expiresAt: new Date() }
      },
    })
    const smtp = makeSmtp()
    const app = makeApp({ magicLinkStore: store, smtpClient: smtp.client, appUrl: 'https://usebrian.ai' })

    await request(app)
      .post('/auth/email/request-link')
      .send({ email: 'a@b.com', locale: 'zh-CN' })
    expect(calls[0]?.locale).toBe('zh-CN')

    await request(app)
      .post('/auth/email/request-link')
      .set('Accept-Language', 'zh-CN,zh;q=0.9')
      .send({ email: 'b@b.com' })
    expect(calls[1]?.locale).toBe('zh-CN')

    await request(app)
      .post('/auth/email/request-link')
      .set('Accept-Language', 'zh-TW,zh;q=0.9')
      .send({ email: 'c@b.com' })
    expect(calls[2]?.locale).toBe('zh')
  })

  it('rejects an unallowlisted nextPath silently (no error response)', async () => {
    const calls: Array<Parameters<MagicLinkStore['create']>[0]> = []
    const store = makeStore({
      create: async (input) => {
        calls.push(input)
        return { token: 't', code: '123456', expiresAt: new Date() }
      },
    })
    const smtp = makeSmtp()
    const app = makeApp({ magicLinkStore: store, smtpClient: smtp.client, appUrl: 'https://usebrian.ai' })

    const res = await request(app)
      .post('/auth/email/request-link')
      .send({ email: 'a@b.com', nextPath: 'https://evil.com/x' })

    expect(res.status).toBe(200)
    expect(calls[0]?.nextPath).toBeUndefined()
  })

  it('accepts an allowlisted nextPath', async () => {
    const calls: Array<Parameters<MagicLinkStore['create']>[0]> = []
    const store = makeStore({
      create: async (input) => {
        calls.push(input)
        return { token: 't', code: '123456', expiresAt: new Date() }
      },
    })
    const smtp = makeSmtp()
    const app = makeApp({ magicLinkStore: store, smtpClient: smtp.client, appUrl: 'https://usebrian.ai' })

    await request(app)
      .post('/auth/email/request-link')
      .send({ email: 'a@b.com', nextPath: '/brain?foo=bar' })

    expect(calls[0]?.nextPath).toBe('/brain?foo=bar')
  })

  it('accepts a workspace-invite accept nextPath', async () => {
    const calls: Array<Parameters<MagicLinkStore['create']>[0]> = []
    const store = makeStore({
      create: async (input) => {
        calls.push(input)
        return { token: 't', code: '123456', expiresAt: new Date() }
      },
    })
    const smtp = makeSmtp()
    const app = makeApp({ magicLinkStore: store, smtpClient: smtp.client, appUrl: 'https://usebrian.ai' })

    // The invite page sends signed-out invitees to /login?next=/invite?token=…
    // — without this prefix the resume is dropped and a brand-new user has to
    // click the emailed invite link a second time after signing up.
    await request(app)
      .post('/auth/email/request-link')
      .send({ email: 'a@b.com', nextPath: '/invite?token=abc123' })

    expect(calls[0]?.nextPath).toBe('/invite?token=abc123')
  })

  it('accepts the desktop bridge continuation (cross-host only) and the claim resume', async () => {
    const calls: Array<Parameters<MagicLinkStore['create']>[0]> = []
    const store = makeStore({
      create: async (input) => {
        calls.push(input)
        return { token: 't', code: '123456', expiresAt: new Date() }
      },
    })
    const smtp = makeSmtp()
    const app = makeApp({ magicLinkStore: store, smtpClient: smtp.client, appUrl: 'https://usebrian.ai' })

    // Relative /desktop is no longer allowlisted — the desktop bridge only
    // travels as an absolute app-origin URL (see ALLOWED_NEXT_HOSTS).
    await request(app)
      .post('/auth/email/request-link')
      .send({ email: 'a@b.com', nextPath: '/desktop/auth?challenge=abc' })
    expect(calls[0]?.nextPath).toBeUndefined()

    // Absolute URL on the doc host (prod: the bridge lives on app.usebrian.ai).
    const abs = 'https://app.usebrian.ai/desktop/auth?challenge=abc&redirect=http://127.0.0.1:5000/cb'
    await request(app)
      .post('/auth/email/request-link')
      .send({ email: 'a@b.com', nextPath: abs })
    expect(calls[1]?.nextPath).toBe(abs)

    // Relative /invite (workspace-invitation resume) is allowlisted.
    await request(app)
      .post('/auth/email/request-link')
      .send({ email: 'a@b.com', nextPath: '/invite?token=xyz' })
    expect(calls[2]?.nextPath).toBe('/invite?token=xyz')
  })

  it('accepts an exact customer app origin configured by Outpost', async () => {
    const calls: Array<Parameters<MagicLinkStore['create']>[0]> = []
    const store = makeStore({
      create: async (input) => {
        calls.push(input)
        return { token: 't', code: '123456', expiresAt: new Date() }
      },
    })
    const app = makeApp({
      magicLinkStore: store,
      smtpClient: makeSmtp().client,
      appUrl: 'https://auth.customer.example',
      allowedReturnOrigins: ['https://app.customer.example'],
    })

    await request(app).post('/auth/email/request-link').send({
      email: 'a@b.com',
      nextPath: 'https://app.customer.example/desktop/auth?state=abc',
    })

    expect(calls[0]?.nextPath).toBe('https://app.customer.example/desktop/auth?state=abc')
  })

  it('does NOT thread addAccount into the verify link by default', async () => {
    const store = makeStore()
    const smtp = makeSmtp()
    const app = makeApp({ magicLinkStore: store, smtpClient: smtp.client, appUrl: 'https://usebrian.ai' })

    await request(app).post('/auth/email/request-link').send({ email: 'a@b.com' })

    await new Promise((r) => setTimeout(r, 10))
    expect(smtp.sent).toHaveLength(1)
    expect(smtp.sent[0].link).not.toContain('addAccount')
  })

  it('appends &addAccount=1 to the verify link when addAccount is requested', async () => {
    const store = makeStore()
    const smtp = makeSmtp()
    const app = makeApp({ magicLinkStore: store, smtpClient: smtp.client, appUrl: 'https://usebrian.ai' })

    await request(app)
      .post('/auth/email/request-link')
      .send({ email: 'a@b.com', addAccount: true })

    await new Promise((r) => setTimeout(r, 10))
    expect(smtp.sent).toHaveLength(1)
    expect(smtp.sent[0].link).toContain('/login/verify?token=')
    expect(smtp.sent[0].link).toContain('&addAccount=1')
  })

  it('accepts addAccount as the string "1" (query-form coercion)', async () => {
    const store = makeStore()
    const smtp = makeSmtp()
    const app = makeApp({ magicLinkStore: store, smtpClient: smtp.client, appUrl: 'https://usebrian.ai' })

    await request(app)
      .post('/auth/email/request-link')
      .send({ email: 'a@b.com', addAccount: '1' })

    await new Promise((r) => setTimeout(r, 10))
    expect(smtp.sent[0].link).toContain('&addAccount=1')
  })
})

describe('[COMP:api/auth-email-verify] POST /auth/email/verify', () => {
  const FAKE_USER = {
    id: 'u_1',
    email: 'a@b.com',
    name: 'Alice',
    handle: 'alice',
    avatarUrl: null,
    authProvider: 'email',
    authProviderId: 'a@b.com',
    plan: 'free',
    stripeCustomerId: null,
    stripeSubscriptionId: null,
    stripePriceId: null,
    subscriptionStatus: null,
    currentPeriodEnd: null,
    cancelAtPeriodEnd: false,
    paymentFailedAt: null,
    trialUsedAt: null,
    timezone: 'UTC',
    lastSeenTz: null,
    lastSeenTzAt: null,
    createdAt: new Date(),
  }

  it('returns 503 when not configured', async () => {
    const app = makeApp(undefined)
    const res = await request(app)
      .post('/auth/email/verify')
      .send({ token: 'x' })
    expect(res.status).toBe(503)
  })

  it('returns 400 on a missing or empty token', async () => {
    const store = makeStore()
    const smtp = makeSmtp()
    const app = makeApp({ magicLinkStore: store, smtpClient: smtp.client, appUrl: 'https://usebrian.ai' })

    const r1 = await request(app).post('/auth/email/verify').send({})
    expect(r1.status).toBe(400)
    const r2 = await request(app).post('/auth/email/verify').send({ token: '' })
    expect(r2.status).toBe(400)
  })

  it('returns 401 when the token is expired, used, or unknown', async () => {
    const store = makeStore({ consumeByToken: async () => null })
    const smtp = makeSmtp()
    const app = makeApp({ magicLinkStore: store, smtpClient: smtp.client, appUrl: 'https://usebrian.ai' })

    const res = await request(app)
      .post('/auth/email/verify')
      .send({ token: 'whatever' })

    expect(res.status).toBe(401)
    expect(res.body.error).toBe('expired_or_used')
  })

  it('creates a new user when the email is unknown and mints tokens', async () => {
    const store = makeStore({
      consumeByToken: async () => ({ email: 'new@example.com', nextPath: null, locale: 'en' }),
    })
    findUserByEmailMock.mockResolvedValueOnce(null)
    findOrCreateUserMock.mockResolvedValueOnce({ user: { ...FAKE_USER, email: 'new@example.com' }, isNew: true })

    const smtp = makeSmtp()
    const app = makeApp({ magicLinkStore: store, smtpClient: smtp.client, appUrl: 'https://usebrian.ai' })

    const res = await request(app)
      .post('/auth/email/verify')
      .send({ token: 'good-token' })

    expect(res.status).toBe(200)
    expect(res.body.isNew).toBe(true)
    expect(res.body.user.email).toBe('new@example.com')
    expect(res.body.accessToken).toBeTruthy()
    expect(res.body.refreshToken).toBeTruthy()
    // findOrCreateUser called with email provider
    const callArgs = findOrCreateUserMock.mock.calls[0][0]
    expect(callArgs.authProvider).toBe('email')
    expect(callArgs.authProviderId).toBe('new@example.com')
  })

  it('rejects a consumed link when Outpost enrollment no longer admits the email', async () => {
    const store = makeStore({ consumeByToken: async () => ({ email: 'removed@example.com', nextPath: null, locale: 'en' }) })
    const app = makeApp({ magicLinkStore: store, smtpClient: makeSmtp().client, appUrl: 'https://auth.example', canSignInEmail: async () => false })

    const res = await request(app).post('/auth/email/verify').send({ token: 'good-token' })

    expect(res.status).toBe(403)
    expect(res.body.error).toBe('email_enrollment_required')
    expect(findOrCreateUserMock).not.toHaveBeenCalled()
  })

  it('signs into an existing Google user without changing auth_provider', async () => {
    const store = makeStore({
      consumeByToken: async () => ({ email: 'a@b.com', nextPath: '/brain', locale: 'en' }),
    })
    findUserByEmailMock.mockResolvedValueOnce({
      ...FAKE_USER,
      authProvider: 'google',
      authProviderId: 'google-sub-xxx',
    })

    const smtp = makeSmtp()
    const app = makeApp({ magicLinkStore: store, smtpClient: smtp.client, appUrl: 'https://usebrian.ai' })

    const res = await request(app)
      .post('/auth/email/verify')
      .send({ token: 'good-token' })

    expect(res.status).toBe(200)
    expect(res.body.isNew).toBe(false)
    // promoteChannelUser MUST NOT be called for a real Google user
    expect(promoteChannelUserMock).not.toHaveBeenCalled()
    // findOrCreateUser MUST NOT be called — we use the existing row
    expect(findOrCreateUserMock).not.toHaveBeenCalled()
    expect(res.body.nextPath).toBe('/brain')
  })

  it('promotes a channel-shadow user to email-native on first magic-link', async () => {
    const store = makeStore({
      consumeByToken: async () => ({ email: 'tg-user@example.com', nextPath: null, locale: 'en' }),
    })
    findUserByEmailMock.mockResolvedValueOnce({
      ...FAKE_USER,
      email: 'tg-user@example.com',
      authProvider: 'channel',
      authProviderId: 'telegram:12345',
    })
    promoteChannelUserMock.mockResolvedValueOnce(undefined)

    const smtp = makeSmtp()
    const app = makeApp({ magicLinkStore: store, smtpClient: smtp.client, appUrl: 'https://usebrian.ai' })

    const res = await request(app)
      .post('/auth/email/verify')
      .send({ token: 'good-token' })

    expect(res.status).toBe(200)
    expect(promoteChannelUserMock).toHaveBeenCalledOnce()
    const promoteArgs = promoteChannelUserMock.mock.calls[0]
    expect(promoteArgs[0]).toBe(FAKE_USER.id)
    expect(promoteArgs[1]).toMatchObject({ authProvider: 'email', authProviderId: 'tg-user@example.com' })
  })

  it('returns nextPath from the consumed token', async () => {
    const store = makeStore({
      consumeByToken: async () => ({ email: 'a@b.com', nextPath: '/brain/foo', locale: 'en' }),
    })
    findUserByEmailMock.mockResolvedValueOnce(FAKE_USER)

    const smtp = makeSmtp()
    const app = makeApp({ magicLinkStore: store, smtpClient: smtp.client, appUrl: 'https://usebrian.ai' })

    const res = await request(app)
      .post('/auth/email/verify')
      .send({ token: 'good-token' })

    expect(res.body.nextPath).toBe('/brain/foo')
  })
})

describe('[COMP:api/auth-email-verify-code] POST /auth/email/verify-code', () => {
  it('returns 503 when not configured', async () => {
    const app = makeApp(undefined)
    const res = await request(app)
      .post('/auth/email/verify-code')
      .send({ email: 'a@b.com', code: '123456' })
    expect(res.status).toBe(503)
  })

  it('returns 400 on a malformed code or email (never reaches the store)', async () => {
    const consumeByCode = vi.fn(async () => ({ status: 'invalid' as const }))
    const store = makeStore({ consumeByCode })
    const smtp = makeSmtp()
    const app = makeApp({ magicLinkStore: store, smtpClient: smtp.client, appUrl: 'https://usebrian.ai' })

    const badCode = await request(app).post('/auth/email/verify-code').send({ email: 'a@b.com', code: '12ab56' })
    expect(badCode.status).toBe(400)
    const shortCode = await request(app).post('/auth/email/verify-code').send({ email: 'a@b.com', code: '123' })
    expect(shortCode.status).toBe(400)
    const badEmail = await request(app).post('/auth/email/verify-code').send({ email: 'nope', code: '123456' })
    expect(badEmail.status).toBe(400)

    expect(consumeByCode).not.toHaveBeenCalled()
  })

  it('returns 429 too_many_attempts when the store reports the lockout', async () => {
    const store = makeStore({ consumeByCode: async () => ({ status: 'locked' }) })
    const smtp = makeSmtp()
    const app = makeApp({ magicLinkStore: store, smtpClient: smtp.client, appUrl: 'https://usebrian.ai' })

    const res = await request(app)
      .post('/auth/email/verify-code')
      .send({ email: 'a@b.com', code: '123456' })

    expect(res.status).toBe(429)
    expect(res.body.error).toBe('too_many_attempts')
  })

  it('returns 401 expired_or_used for a wrong / expired / unknown code', async () => {
    const store = makeStore({ consumeByCode: async () => ({ status: 'invalid' }) })
    const smtp = makeSmtp()
    const app = makeApp({ magicLinkStore: store, smtpClient: smtp.client, appUrl: 'https://usebrian.ai' })

    const res = await request(app)
      .post('/auth/email/verify-code')
      .send({ email: 'a@b.com', code: '000000' })

    expect(res.status).toBe(401)
    expect(res.body.error).toBe('expired_or_used')
  })

  it('mints the JWT pair on a valid code, resolving the email to a user', async () => {
    const store = makeStore({
      consumeByCode: async () => ({ status: 'ok', email: 'new@example.com', nextPath: '/brain', locale: 'en' }),
    })
    findUserByEmailMock.mockResolvedValueOnce(null)
    findOrCreateUserMock.mockResolvedValueOnce({
      user: { id: 'u_code', email: 'new@example.com', name: null, avatarUrl: null, createdAt: new Date('2026-09-20T08:00:00.000Z') },
      isNew: true,
    })

    const smtp = makeSmtp()
    const app = makeApp({ magicLinkStore: store, smtpClient: smtp.client, appUrl: 'https://usebrian.ai' })

    const res = await request(app)
      .post('/auth/email/verify-code')
      .send({ email: 'new@example.com', code: '123456' })

    expect(res.status).toBe(200)
    expect(res.body.isNew).toBe(true)
    expect(res.body.user.email).toBe('new@example.com')
    expect(res.body.accessToken).toBeTruthy()
    expect(res.body.refreshToken).toBeTruthy()
    expect(res.body.nextPath).toBe('/brain')
  })

  it('rejects a valid code when Outpost enrollment no longer admits the email', async () => {
    const store = makeStore({ consumeByCode: async () => ({ status: 'ok', email: 'removed@example.com', nextPath: null, locale: 'en' }) })
    const app = makeApp({ magicLinkStore: store, smtpClient: makeSmtp().client, appUrl: 'https://auth.example', canSignInEmail: async () => false })

    const res = await request(app).post('/auth/email/verify-code').send({ email: 'removed@example.com', code: '123456' })

    expect(res.status).toBe(403)
    expect(res.body.error).toBe('email_enrollment_required')
    expect(findOrCreateUserMock).not.toHaveBeenCalled()
  })

  it('binds the Telegram identity when a valid tgLinkToken rides with the code', async () => {
    const store = makeStore({
      consumeByCode: async () => ({ status: 'ok', email: 'tg@example.com', nextPath: null, locale: 'en' }),
    })
    findUserByEmailMock.mockResolvedValueOnce({
      id: 'u_tg',
      email: 'tg@example.com',
      name: null,
      avatarUrl: null,
      authProvider: 'email',
      authProviderId: 'tg@example.com',
      timezone: 'Asia/Hong_Kong',
      createdAt: new Date('2026-09-20T08:00:00.000Z'),
    })
    // tryLinkTelegram resolves the bind target via getDefaultAssistant (the
    // user's Personal-workspace primary), not a raw owner_user_id lookup —
    // that column is NULL for workspace-owned assistants. Remaining query()
    // calls (mergeShadowUser) get the empty fallback.
    getDefaultAssistantMock.mockResolvedValueOnce({ id: 'assistant-1' })
    queryMock.mockResolvedValue({ rows: [] })

    let captured: Parameters<LinkedAccountStore['upsert']>[0] | null = null
    const linkedAccountStore = stubLinkedAccountStore({
      upsert: async (p): Promise<LinkedAccount> => {
        captured = p
        return {
          id: 'la-1',
          userId: p.userId,
          assistantId: p.assistantId,
          provider: p.provider,
          providerId: p.providerId,
          providerMetadata: p.providerMetadata ?? null,
          linkedAt: new Date(),
        }
      },
    })
    const notify = vi.fn(async () => {})

    const smtp = makeSmtp()
    const app = makeApp(
      { magicLinkStore: store, smtpClient: smtp.client, appUrl: 'https://usebrian.ai' },
      { linkedAccountStore, notifyTelegramLinked: notify },
    )

    const tgLinkToken = signTgLinkToken(
      { tgUserId: '424242', firstName: 'Hinson', chatId: '424242' },
      JWT_SECRET,
    )
    const res = await request(app)
      .post('/auth/email/verify-code')
      .send({ email: 'tg@example.com', code: '123456', tgLinkToken })

    expect(res.status).toBe(200)
    expect(res.body.accessToken).toBeTruthy()
    expect(res.body.linkWarning).toBeUndefined()
    expect(captured).not.toBeNull()
    expect(captured!.userId).toBe('u_tg')
    expect(captured!.assistantId).toBe('assistant-1')
    expect(captured!.provider).toBe('telegram')
    expect(captured!.providerId).toBe('424242')
    // The post-link bot push is fire-and-forget — wait a tick.
    await new Promise((r) => setTimeout(r, 10))
    expect(notify).toHaveBeenCalledWith('424242', 'Hinson')
  })

  it('still signs in with a linkWarning when the tgLinkToken is invalid', async () => {
    const store = makeStore({
      consumeByCode: async () => ({ status: 'ok', email: 'tg2@example.com', nextPath: null, locale: 'en' }),
    })
    findUserByEmailMock.mockResolvedValueOnce({
      id: 'u_tg2',
      email: 'tg2@example.com',
      name: null,
      avatarUrl: null,
      authProvider: 'email',
      authProviderId: 'tg2@example.com',
      timezone: 'Asia/Hong_Kong',
      createdAt: new Date('2026-09-20T08:00:00.000Z'),
    })

    const upsert = vi.fn()
    const linkedAccountStore = stubLinkedAccountStore({ upsert })

    const smtp = makeSmtp()
    const app = makeApp(
      { magicLinkStore: store, smtpClient: smtp.client, appUrl: 'https://usebrian.ai' },
      { linkedAccountStore },
    )

    const res = await request(app)
      .post('/auth/email/verify-code')
      .send({ email: 'tg2@example.com', code: '123456', tgLinkToken: 'not-a-real-token' })

    expect(res.status).toBe(200)
    expect(res.body.accessToken).toBeTruthy()
    expect(res.body.linkWarning).toContain('invalid or expired')
    expect(upsert).not.toHaveBeenCalled()
  })
})

describe('[COMP:api/outpost-owner-adoption] native email verification boundary', () => {
  const adoptedUser = {
    id: '10000000-0000-4000-a000-000000000001', email: 'owner@example.com', name: 'Example Owner',
    avatarUrl: null, createdAt: new Date('2026-01-01T00:00:00Z'),
  } as import('../../db/users.js').User

  it.each(['verify', 'verify-code'])('adopts only the consumed recipient in /email/%s', async (path) => {
    const resolveVerifiedEmailUser = vi.fn(async () => adoptedUser)
    const store = makeStore({
      consumeByToken: async () => ({ email: adoptedUser.email!, nextPath: null, locale: null }),
      consumeByCode: async () => ({ status: 'ok', email: adoptedUser.email!, nextPath: null, locale: null }),
    })
    const app = makeApp({ magicLinkStore: store, appUrl: 'https://auth.example.com', canSignInEmail: async () => true, resolveVerifiedEmailUser })
    const response = await request(app).post(`/auth/email/${path}`).send(
      path === 'verify' ? { token: 'verified-token', email: 'attacker@example.com' } : { email: adoptedUser.email, code: '123456' },
    )
    expect(response.status).toBe(200)
    expect(response.body.user.id).toBe(adoptedUser.id)
    expect(response.body.isNew).toBe(false)
    expect(resolveVerifiedEmailUser).toHaveBeenCalledExactlyOnceWith(adoptedUser.email)
    expect(findOrCreateUserMock).not.toHaveBeenCalled()
    expect(findUserByEmailMock).not.toHaveBeenCalled()
  })

  it('cannot adopt on an unverified request or after enrollment denial', async () => {
    const resolveVerifiedEmailUser = vi.fn(async () => adoptedUser)
    const app = makeApp({ magicLinkStore: makeStore(), smtpClient: makeSmtp().client,
      appUrl: 'https://auth.example.com', resolveVerifiedEmailUser })
    await request(app).post('/auth/email/request-link').send({ email: adoptedUser.email })
    expect((await request(app).post('/auth/email/verify').send({ token: 'invalid' })).status).toBe(401)
    expect((await request(app).post('/auth/email/verify-code').send({ email: adoptedUser.email, code: '123456' })).status).toBe(401)
    const denied = makeApp({ magicLinkStore: makeStore({ consumeByToken: async () => ({ email: adoptedUser.email!, nextPath: null, locale: null }) }),
      appUrl: 'https://auth.example.com', canSignInEmail: async () => false, resolveVerifiedEmailUser })
    expect((await request(denied).post('/auth/email/verify').send({ token: 'valid' })).status).toBe(403)
    expect(resolveVerifiedEmailUser).not.toHaveBeenCalled()
  })

  it('does not create a new account when the configured owner conversion refuses', async () => {
    const resolveVerifiedEmailUser = vi.fn(async () => { throw new Error('outpost_owner_adoption_source_changed') })
    const app = makeApp({ magicLinkStore: makeStore({ consumeByToken: async () => ({ email: adoptedUser.email!, nextPath: null, locale: null }) }),
      appUrl: 'https://auth.example.com', resolveVerifiedEmailUser })
    expect((await request(app).post('/auth/email/verify').send({ token: 'valid' })).status).toBe(500)
    expect(findOrCreateUserMock).not.toHaveBeenCalled()
    expect(findUserByEmailMock).not.toHaveBeenCalled()
  })

  it('does not adopt during application-only onboarding', async () => {
    const onboarding = await import('../../application-platform/onboarding.js')
    const spy = vi.spyOn(onboarding, 'applicationOnboardingFromNextPath').mockResolvedValue('application')
    try {
      const resolveVerifiedEmailUser = vi.fn(async () => adoptedUser)
      findUserByEmailMock.mockResolvedValue(adoptedUser)
      const app = makeApp({ magicLinkStore: makeStore({ consumeByToken: async () => ({ email: adoptedUser.email!, nextPath: null, locale: null }) }),
        appUrl: 'https://auth.example.com', resolveVerifiedEmailUser })
      expect((await request(app).post('/auth/email/verify').send({ token: 'valid' })).status).toBe(200)
      expect(resolveVerifiedEmailUser).not.toHaveBeenCalled()
    } finally { spy.mockRestore() }
  })
})

import { Router, type Request, type Response } from 'express'
import { createTokens, verifyRefreshTokenClaims } from '../auth/jwt.js'
import { requireAuth } from '../auth/middleware.js'
import { verifyTgLinkToken } from '../auth/tg-link-token.js'
import { isValidTimezone } from '../auth/client-timezone.js'
import { applicationOnboardingFromNextPath, applicationOnboardingRequestValid } from '../application-platform/onboarding.js'
import { backfillUserProfileFromProvider, findOrCreateUser, findUserById, findUserByEmail, getDefaultAssistant, getUserAssistant, promoteChannelUser, updateUserTimezone, type User } from '../db/users.js'
import { query } from '../db/client.js'
import { mergeShadowUser, type LinkedAccountStore } from '../db/linked-accounts.js'
import type { MagicLinkConsumed, MagicLinkLocale, MagicLinkStore } from '../db/magic-link-store.js'
import { isMobileClient, isS256Challenge, type MobileAuthStore } from '../db/mobile-auth-store.js'
import type { DesktopAuthStore } from '../db/desktop-auth-store.js'
import type { SmtpClient } from '../email/smtp-client.js'
import { createHash, timingSafeEqual } from 'node:crypto'
import { isOutpostEmailDomainAllowed, matchedOidcWorkspaceIds, type OidcEnrollmentConfig } from '../auth/outpost-auth-config.js'
import {
  authSessionClientInfo,
  authSessionStore,
  type AuthSessionStore,
} from '../db/auth-session-store.js'

/**
 * Fire-and-forget hook invoked after a Telegram identity is successfully
 * bound to a user via the Mini App onramp. The apps/api wiring supplies
 * an implementation that sends a Telegram "you're linked" confirmation
 * so the mobile flow (which completes OAuth in the system browser and
 * leaves the user with no in-Telegram success signal) gets closure.
 */
export type NotifyTelegramLinked = (
  chatId: string,
  firstName: string | null,
) => Promise<void>

/**
 * Optional dependencies for the email magic-link sign-in path. Both must be
 * provided for the `/email/*` routes to be functional; if either is missing
 * the routes still mount but return 503, which the web layer surfaces as
 * "Email sign-in is temporarily unavailable" without breaking the page.
 *
 * See docs/architecture/platform/auth.md → "Email magic-link flow".
 */
export type EmailAuthDeps = {
  /** Optional Outpost owner adoption, invoked only after native email verification. */
  resolveVerifiedEmailUser?: (email: string) => Promise<User | null>
  /** An edition-owned account continuation. It runs only for a verified email. */
  verifiedContinuation?: {
    matches(nextPath: string): boolean
    resolve(params: { email: string; nextPath: string; timezone?: string }): Promise<{ user: User; isNew: boolean } | null | undefined>
  }
  magicLinkStore?: MagicLinkStore
  smtpClient?: SmtpClient
  /** Used to build the verify URL embedded in the email — e.g. `https://usebrian.ai`. */
  appUrl: string
  /** Outpost enrollment gate. Omitted in hosted/OSS, which keep their policy. */
  canSignInEmail?: (email: string) => Promise<boolean>
  /** Exact customer-owned auth/app origins accepted for absolute continuations. */
  allowedReturnOrigins?: string[]
}

export type OidcAuthDeps = {
  config: {
    issuer: string
    bridgeSecret: string
    subjectIdentityEnabled: boolean
    enrollment: OidcEnrollmentConfig
  }
  canSignInEmail: (email: string) => Promise<boolean>
  findUserBySubject: (providerId: string) => Promise<User | null>
  bindUserSubject: (userId: string, providerId: string) => Promise<void>
  ensureWorkspaceMembership: (userId: string, workspaceIds: string[]) => Promise<void>
}

/**
 * Auth routes:
 *   POST /auth/google              — Exchange Google OAuth token for JWT
 *   POST /auth/email/request-link  — Send a single-use magic-link email
 *                                    (see docs/architecture/platform/auth.md → "Email magic-link flow")
 *   POST /auth/email/verify        — Consume a magic-link token, mint JWT
 *   POST /auth/refresh             — Exchange refresh token for new access token
 *   POST /auth/logout              — Revoke the session identified by a refresh token
 */
export function authRoutes(
  jwtSecret: string,
  googleClientId?: string,
  linkedAccountStore?: LinkedAccountStore,
  notifyTelegramLinked?: NotifyTelegramLinked,
  emailAuth?: EmailAuthDeps,
  desktopAuthStore?: DesktopAuthStore,
  oidcAuth?: OidcAuthDeps,
  sessions: AuthSessionStore = authSessionStore,
  mobileAuthStore?: MobileAuthStore,
  allowedEmailDomains?: ReadonlySet<string>,
): Router {
  const router = Router()

  /**
   * Google OAuth: client sends Google ID token, we verify and issue JWT.
   *
   * Optional `tgLinkToken` (see docs/architecture/channels/telegram-mini-app.md)
   * binds a Telegram identity to the resulting user in the same request:
   *   1. Client obtains tgLinkToken from POST /api/telegram/mini-app/verify
   *      after Telegram's initData is validated.
   *   2. Client passes it as `state` through Google OAuth, back to the
   *      web callback, which forwards it here alongside the idToken.
   *   3. We bind Telegram → user via linkedAccountStore.upsert + mergeShadowUser.
   */
  router.post('/google', async (req, res) => {
    if (allowedEmailDomains && !googleClientId) {
      res.status(404).json({ error: 'google_signin_unavailable' })
      return
    }
    const { idToken, tgLinkToken, timezone: bodyTimezone, applicationRequest } = req.body as {
      idToken?: string
      tgLinkToken?: string
      timezone?: string
      applicationRequest?: unknown
    }
    if (!idToken) {
      res.status(400).json({ error: 'Missing idToken' })
      return
    }

    // Capture the browser's IANA timezone at sign-up so telegram-only users
    // don't stay stuck at the 'UTC' default forever. Prefer the validated
    // `X-Client-Timezone` header (attachClientTimezone middleware has already
    // rejected malformed values); fall back to the request body field so the
    // OAuth callback path — which threads tz through the Google `state`
    // parameter — can still seed new accounts. Validate here too because
    // body values bypass the middleware's validator.
    const headerTz = req.clientTimezone
    const rawBodyTz = typeof bodyTimezone === 'string' ? bodyTimezone.trim() : ''
    const captureTz = headerTz
      ? headerTz
      : rawBodyTz && rawBodyTz.length > 0 && rawBodyTz.length < 80 && isValidTimezone(rawBodyTz)
        ? rawBodyTz
        : undefined

    try {
      const applicationOnly = applicationRequest !== undefined
      if (applicationOnly && !await applicationOnboardingRequestValid(applicationRequest, jwtSecret)) {
        res.status(400).json({ error: 'application_signin_unavailable' }); return
      }
      // Verify Google ID token via Google's tokeninfo endpoint
      const googleRes = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`)
      if (!googleRes.ok) {
        res.status(401).json({ error: 'Invalid Google token' })
        return
      }

      const googleData = await googleRes.json() as {
        sub: string
        email: string
        email_verified?: string | boolean
        name?: string
        picture?: string
        aud: string
      }

      // Verify audience matches our client ID (if configured)
      if (googleClientId && googleData.aud !== googleClientId) {
        res.status(401).json({ error: 'Token audience mismatch' })
        return
      }

      // Email-first account resolution — the verified email is the account
      // anchor, mirroring the magic-link flow's findOrCreateEmailUser. See
      // docs/architecture/platform/auth.md → "Account resolution (Google
      // side)". Both email-match branches key an existing account off the
      // email, so they require tokeninfo's email_verified claim; an
      // unverified match must return cleanly rather than fall through to
      // findOrCreateUser, whose INSERT hits idx_users_email (the 2026-07-17
      // duplicate-key 500 behind login's `auth_failed`).
      const emailVerified = String(googleData.email_verified) === 'true'
      if (!isOutpostEmailDomainAllowed(allowedEmailDomains, emailVerified ? googleData.email : undefined)) {
        res.status(403).json({ error: 'email_enrollment_required' })
        return
      }
      if (applicationOnly && !emailVerified) { res.status(401).json({ error: 'google_email_unverified' }); return }
      let user: User
      let isNew = false
      const existingShadow = await findUserByEmail(googleData.email)
      const isThisGoogleIdentity =
        existingShadow?.authProvider === 'google' &&
        existingShadow.authProviderId === googleData.sub
      if (existingShadow && !isThisGoogleIdentity && !emailVerified) {
        res.status(401).json({ error: 'google_email_unverified' })
        return
      }
      if (existingShadow && existingShadow.authProvider === 'channel') {
        await promoteChannelUser(existingShadow.id, {
          authProvider: 'google',
          authProviderId: googleData.sub,
          name: googleData.name,
          avatarUrl: googleData.picture,
        })
        // Backfill the promoted shadow user's timezone from the sign-up
        // signal when they were still on the column default. Channel-
        // originated shadows have `users.timezone = 'UTC'` because the
        // telegram/whatsapp webhook has no browser timezone to capture.
        if (
          captureTz &&
          (!existingShadow.timezone || existingShadow.timezone === 'UTC')
        ) {
          await updateUserTimezone(existingShadow.id, captureTz).catch((err) =>
            console.error('[auth/google] shadow promotion tz backfill failed:', err),
          )
          existingShadow.timezone = captureTz
        }
        user = { ...existingShadow, authProvider: 'google', authProviderId: googleData.sub }
      } else if (existingShadow && !isThisGoogleIdentity) {
        // Cross-provider sign-in: the row was created by another method
        // (email magic-link, or a google row whose stored sub differs).
        // Sign into it as-is — auth_provider is NOT changed, matching the
        // email flow's "alternate authentication method, not a provider
        // switch" policy — and backfill profile fields it lacks.
        await backfillUserProfileFromProvider(existingShadow.id, {
          name: googleData.name,
          avatarUrl: googleData.picture,
        })
        if (
          captureTz &&
          (!existingShadow.timezone || existingShadow.timezone === 'UTC')
        ) {
          await updateUserTimezone(existingShadow.id, captureTz).catch((err) =>
            console.error('[auth/google] cross-provider tz backfill failed:', err),
          )
          existingShadow.timezone = captureTz
        }
        user = {
          ...existingShadow,
          name: existingShadow.name ?? googleData.name ?? null,
          avatarUrl: existingShadow.avatarUrl ?? googleData.picture ?? null,
        }
      } else {
        const result = await findOrCreateUser({
          authProvider: 'google',
          authProviderId: googleData.sub,
          email: googleData.email,
          name: googleData.name,
          avatarUrl: googleData.picture,
          timezone: captureTz,
          ...(applicationOnly ? { onboarding: 'application' as const } : {}),
        })
        user = result.user
        isNew = result.isNew
      }

      // Optional: bind a Telegram identity to this user (Mini App onramp).
      let linkWarning: string | undefined
      if (tgLinkToken) {
        linkWarning = await tryLinkTelegram(
          user.id,
          tgLinkToken,
          jwtSecret,
          linkedAccountStore,
          notifyTelegramLinked,
        )
      }

      // Issue tokens
      const tokens = await createSessionTokens(user.id, jwtSecret, req, sessions, emailVerified ? googleData.email : undefined)

      res.json({
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          avatarUrl: user.avatarUrl,
          createdAt: user.createdAt.toISOString(),
        },
        isNew,
        ...(linkWarning ? { linkWarning } : {}),
        ...tokens,
      })
    } catch (err) {
      console.error('Google auth error:', err)
      res.status(500).json({ error: 'Authentication failed' })
    }
  })

  router.post('/oidc/session', async (req, res) => {
    if (!oidcAuth) {
      res.status(404).json({ error: 'oidc_signin_unavailable' })
      return
    }

    const suppliedSecret = req.headers['x-outpost-auth-bridge']
    if (typeof suppliedSecret !== 'string' || !secretsEqual(suppliedSecret, oidcAuth.config.bridgeSecret)) {
      res.status(401).json({ error: 'invalid_bridge_secret' })
      return
    }

    const parsed = parseOidcSessionBody(req.body)
    if (!parsed.ok) {
      res.status(400).json({ error: 'invalid_oidc_session' })
      return
    }
    const identity = parsed.value
    if (identity.issuer !== oidcAuth.config.issuer) {
      res.status(401).json({ error: 'invalid_oidc_issuer' })
      return
    }
    if (identity.email && !identity.emailVerified) {
      res.status(401).json({ error: 'oidc_email_unverified' })
      return
    }
    if (!isOutpostEmailDomainAllowed(allowedEmailDomains, identity.email)) {
      res.status(403).json({ error: 'email_enrollment_required' })
      return
    }
    if (!identity.email && !oidcAuth.config.subjectIdentityEnabled) {
      res.status(401).json({ error: 'oidc_email_required' })
      return
    }
    if (identity.groups && (oidcAuth.config.enrollment.mode !== 'mapped' || identity.groupClaim !== oidcAuth.config.enrollment.groupClaim)) {
      res.status(401).json({ error: 'invalid_oidc_groups' })
      return
    }
    const providerId = createHash('sha256')
      .update(identity.issuer)
      .update('\x00')
      .update(identity.subject)
      .digest('base64url')
    const applicationRequest = req.headers['x-usebrian-application-request']
    const applicationOnly = applicationRequest !== undefined
    if (applicationOnly && !await applicationOnboardingRequestValid(applicationRequest, jwtSecret)) {
      res.status(400).json({ error: 'application_signin_unavailable' }); return
    }
    const providerUser = await oidcAuth.findUserBySubject(providerId)
    const mappedWorkspaceIds = applicationOnly ? [] : matchedOidcWorkspaceIds(oidcAuth.config.enrollment, identity)
    if (!applicationOnly && identity.email && !providerUser && mappedWorkspaceIds.length === 0 && !(await oidcAuth.canSignInEmail(identity.email))) {
      res.status(403).json({ error: 'email_enrollment_required' })
      return
    }

    try {
      const existing = providerUser ?? (identity.email ? await findUserByEmail(identity.email) : null)
      if (existing?.authProvider === 'oidc' && existing.authProviderId !== providerId) {
        res.status(401).json({ error: 'invalid_oidc_identity' })
        return
      }
      let user: User
      let isNew = false

      if (existing?.authProvider === 'channel') {
        await promoteChannelUser(existing.id, {
          authProvider: 'oidc',
          authProviderId: providerId,
          name: identity.name,
          avatarUrl: identity.avatarUrl,
        })
        await backfillOidcTimezone(existing, identity.timezone, '[auth/oidc] shadow tz backfill failed:')
        user = {
          ...existing,
          authProvider: 'oidc',
          authProviderId: providerId,
          name: existing.name ?? identity.name ?? null,
          avatarUrl: existing.avatarUrl ?? identity.avatarUrl ?? null,
        }
      } else if (existing) {
        await backfillUserProfileFromProvider(existing.id, {
          name: identity.name,
          avatarUrl: identity.avatarUrl,
        })
        await backfillOidcTimezone(existing, identity.timezone, '[auth/oidc] existing tz backfill failed:')
        user = {
          ...existing,
          name: existing.name ?? identity.name ?? null,
          avatarUrl: existing.avatarUrl ?? identity.avatarUrl ?? null,
        }
      } else {
        const result = await findOrCreateUser({
          authProvider: 'oidc',
          authProviderId: providerId,
          ...(identity.email ? { email: identity.email } : {}),
          name: identity.name,
          avatarUrl: identity.avatarUrl,
          timezone: identity.timezone,
          ...(applicationOnly ? { onboarding: 'application' as const } : {}),
        })
        user = result.user
        isNew = result.isNew
      }

      if (user.authProvider !== 'oidc') {
        await oidcAuth.bindUserSubject(user.id, providerId)
      }

      if (mappedWorkspaceIds.length > 0) {
        await oidcAuth.ensureWorkspaceMembership(user.id, mappedWorkspaceIds)
      }

      res.json({
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          avatarUrl: user.avatarUrl,
        },
        isNew,
        ...(await createSessionTokens(user.id, jwtSecret, req, sessions, identity.emailVerified ? identity.email : undefined)),
      })
    } catch (err) {
      console.error('[auth/oidc] session mint error:', err)
      res.status(500).json({ error: 'Authentication failed' })
    }
  })

  // ── Email magic-link sign-in ───────────────────────────────────
  //
  // Two halves: request-link (mints a token, emails the user) and verify
  // (consumes the token, mints the JWT pair). The pair shares the same
  // JWT mint + refresh + cookie path as Google OAuth — only the entry
  // point differs. See docs/architecture/platform/auth.md → "Email
  // magic-link flow".

  /**
   * Mint a magic-link token and email it to the recipient.
   *
   * **Response is unconditionally 200.** Whether the request was
   * rate-limited, the email was malformed, or the mail was sent, the
   * shape and timing of the response are identical. This is what
   * prevents email enumeration — an attacker probing this endpoint can't
   * tell which addresses are accepted.
   *
   * Rate limits (DB-counted so they survive Cloud Run instance rotation):
   *   - 3 requests / email / rolling hour
   *   - 10 requests / IP / rolling hour
   *
   * The locale is captured from the `Accept-Language` request header (or
   * the body's `locale` field as fallback) and stored alongside the
   * token. The verify route reads it back when the user clicks the link
   * so the post-sign-in landing matches.
   */
  router.post('/email/request-link', async (req, res) => {
    if (!emailAuth || !emailAuth.magicLinkStore || !emailAuth.smtpClient) {
      console.warn('[auth/email] request-link hit but emailAuth not configured (SMTP credentials or EMAIL_FROM_ADDRESS missing)')
      res.status(503).json({ error: 'email_signin_unavailable' })
      return
    }
    const { magicLinkStore, smtpClient, appUrl, canSignInEmail } = emailAuth

    const body = req.body as {
      email?: unknown
      nextPath?: unknown
      locale?: unknown
      addAccount?: unknown
    }

    // Multi-account "add" intent, threaded from `/login?addAccount=1`. We
    // can't validate a session here (the request originates from the login
    // page, before the new account exists), so we carry it as a flag in the
    // verify link's query string. The web verify route honours it only when
    // a current session cookie is actually present, so a tampered flag can
    // at worst stash the clicker's *own* session — it leaks nothing. See
    // docs/architecture/platform/auth.md → "Multi-account switching".
    const addAccount = body.addAccount === true || body.addAccount === '1'

    // Validate inputs — but on any validation failure we still return
    // 200 with the same shape, so the response surface doesn't leak
    // whether the email was acceptable.
    const requestStartedAt = Date.now()
    const ok200 = async () => {
      const remainingMs = 250 - (Date.now() - requestStartedAt)
      if (remainingMs > 0) await new Promise((r) => setTimeout(r, remainingMs))
      res.status(200).json({ ok: true })
    }

    const emailRaw = typeof body.email === 'string' ? body.email.trim().toLowerCase() : ''
    if (!isValidEmail(emailRaw) || !isOutpostEmailDomainAllowed(allowedEmailDomains, emailRaw)) {
      await ok200()
      return
    }

    const nextPath =
      typeof body.nextPath === 'string' && (isAllowedNextPath(body.nextPath, emailAuth.allowedReturnOrigins)
        || emailAuth.verifiedContinuation?.matches(body.nextPath))
        ? body.nextPath
        : undefined

    const locale: MagicLinkLocale = isMagicLinkLocale(body.locale)
      ? body.locale
      : pickLocaleFromHeader(req.headers['accept-language'])

    const ip = extractClientIp(req)
    const userAgent = typeof req.headers['user-agent'] === 'string'
      ? req.headers['user-agent']
      : undefined

    try {
      const now = new Date()
      const windowStart = new Date(now.getTime() - 60 * 60 * 1000)
      const onboarding = await applicationOnboardingFromNextPath(nextPath ?? null, jwtSecret)
      const [admitted, emailCount, ipCount] = await Promise.all([
        onboarding === 'invalid' ? Promise.resolve(false) : onboarding === 'application' || !canSignInEmail ? Promise.resolve(true) : canSignInEmail(emailRaw),
        magicLinkStore.countRecentForEmail(emailRaw, windowStart),
        ip ? magicLinkStore.countRecentForIp(ip, windowStart) : Promise.resolve(0),
      ])
      if (!admitted) {
        await ok200()
        return
      }
      if (emailCount >= 3 || ipCount >= 10) {
        console.warn(`[auth/email] rate-limited: email=${emailRaw} count=${emailCount} ip=${ip ?? 'none'} ipCount=${ipCount} — silently 200ing`)
        await ok200()
        return
      }

      const { token, code } = await magicLinkStore.create({
        email: emailRaw,
        nextPath,
        locale,
        ip,
        userAgent,
      })

      // The verify URL is on the web app, not the API — Next.js renders a
      // **confirm page** at `/login/verify` (a bare GET that does NOT consume
      // the token, so email link-scanners / prefetchers can't burn it), and
      // the "Sign in" button POSTs to `/api/auth/email/verify` to consume it.
      // The API never receives the token directly from the user's browser;
      // only the web layer does. `addAccount=1` rides along so the confirm POST
      // stashes the current session instead of replacing it when the link is
      // opened in the same browser. `lang` carries the locale so the confirm
      // page renders correctly on a device with no locale cookie (cross-device
      // copy-paste). See docs/architecture/platform/auth.md → "Email
      // magic-link flow".
      const link =
        `${appUrl.replace(/\/$/, '')}/login/verify?token=${encodeURIComponent(token)}&lang=${locale}` +
        (nextPath && !emailAuth.verifiedContinuation?.matches(nextPath) ? `&next=${encodeURIComponent(nextPath)}` : '') +
        (addAccount ? '&addAccount=1' : '')

      // Fire-and-forget: we don't block the response on SMTP. If sending
      // fails, the user simply doesn't get the email — but the response
      // is still 200 to keep the timing shape stable. The `code` is the OTP
      // the user can type on any device instead of opening the link.
      smtpClient.sendMagicLink(emailRaw, link, locale, code)
        .catch((err) => {
          console.error('[auth/email] SMTP send failed:', err)
        })

      await ok200()
    } catch (err) {
      console.error('[auth/email] request-link error:', err)
      // Still 200 — see docstring. The error is logged for ops.
      await ok200()
    }
  })

  /**
   * Exchange a magic-link token for the standard JWT pair.
   *
   * Consume is atomic via `magicLinkStore.consumeByToken` — a parallel
   * second click on the same link will land on the `null` branch.
   *
   * If the email already maps to an existing user (any auth_provider),
   * the user is signed into that existing row. Only fresh emails create
   * a new user with `auth_provider='email'`. This lets a user who
   * originally signed up with Google later sign in via email magic link
   * without producing a duplicate account.
   */
  router.post('/email/verify', async (req, res) => {
    if (!emailAuth || !emailAuth.magicLinkStore) {
      res.status(503).json({ error: 'email_signin_unavailable' })
      return
    }
    const { magicLinkStore } = emailAuth

    const { token, timezone: bodyTimezone } = req.body as {
      token?: unknown
      timezone?: unknown
    }
    if (typeof token !== 'string' || token.length === 0 || token.length > 256) {
      res.status(400).json({ error: 'invalid_token' })
      return
    }

    const consumed = await magicLinkStore.consumeByToken(token)
    if (!consumed) {
      res.status(401).json({ error: 'expired_or_used' })
      return
    }
    const onboarding = await applicationOnboardingFromNextPath(consumed.nextPath, jwtSecret)
    if (onboarding === 'invalid') { res.status(400).json({ error: 'application_signin_unavailable' }); return }
    if (!isOutpostEmailDomainAllowed(allowedEmailDomains, consumed.email) ||
        (onboarding !== 'application' && emailAuth.canSignInEmail && !(await emailAuth.canSignInEmail(consumed.email)))) {
      res.status(403).json({ error: 'email_enrollment_required' })
      return
    }

    await respondWithEmailSession(
      req,
      res,
      jwtSecret,
      consumed,
      resolveCaptureTz(req.clientTimezone, bodyTimezone),
      sessions,
      undefined,
      emailAuth.resolveVerifiedEmailUser,
      emailAuth.verifiedContinuation,
    )
  })

  /**
   * Exchange an emailed 6-digit passcode for the standard JWT pair — the OTP
   * sign-in path a user can complete on any device by typing the code, without
   * opening the link. Same account-resolution + JWT mint as `/email/verify`.
   *
   * Consume is atomic (`consumeByCode`); brute force of the code space is bounded
   * by the store's per-email attempt lockout (`locked` → 429) on top of
   * request-link's 3-codes/email/hour cap. A wrong / expired / unknown code is a
   * generic 401 `expired_or_used` — indistinguishable from a code for an email
   * that never requested one, so this endpoint doesn't leak which emails exist.
   * Unlike the link path there is no `addAccount` here: a code is typed on the
   * target device, which is the normal cross-device sign-in, never same-browser
   * account stashing. See docs/architecture/platform/auth.md → "Email
   * magic-link flow".
   *
   * Optional `tgLinkToken` (Telegram Mini App email onramp): after the code is
   * consumed and the user resolved, the Telegram identity in the token is bound
   * via the same `tryLinkTelegram` the Google path uses, and any bind failure
   * surfaces as `linkWarning` on an otherwise-successful sign-in. Only this
   * code path carries it — the emailed magic *link* opens outside the Telegram
   * WebView, where the token (held in the Mini App page's state) is absent. See
   * docs/architecture/channels/telegram-mini-app.md → "Email code sign-in".
   */
  router.post('/email/verify-code', async (req, res) => {
    if (!emailAuth || !emailAuth.magicLinkStore) {
      res.status(503).json({ error: 'email_signin_unavailable' })
      return
    }
    const { magicLinkStore } = emailAuth

    const { email, code, timezone: bodyTimezone, tgLinkToken } = req.body as {
      email?: unknown
      code?: unknown
      timezone?: unknown
      tgLinkToken?: unknown
    }
    const emailRaw = typeof email === 'string' ? email.trim().toLowerCase() : ''
    const codeRaw = typeof code === 'string' ? code.trim() : ''
    if (!isValidEmail(emailRaw) || !/^\d{6}$/.test(codeRaw)) {
      res.status(400).json({ error: 'invalid_code' })
      return
    }

    const result = await magicLinkStore.consumeByCode(emailRaw, codeRaw)
    if (result.status === 'locked') {
      res.status(429).json({ error: 'too_many_attempts' })
      return
    }
    if (result.status !== 'ok') {
      res.status(401).json({ error: 'expired_or_used' })
      return
    }
    const onboarding = await applicationOnboardingFromNextPath(result.nextPath, jwtSecret)
    if (onboarding === 'invalid') { res.status(400).json({ error: 'application_signin_unavailable' }); return }
    if (!isOutpostEmailDomainAllowed(allowedEmailDomains, result.email) ||
        (onboarding !== 'application' && emailAuth.canSignInEmail && !(await emailAuth.canSignInEmail(result.email)))) {
      res.status(403).json({ error: 'email_enrollment_required' })
      return
    }

    const tgLink =
      typeof tgLinkToken === 'string' && tgLinkToken.length > 0 && tgLinkToken.length <= 2048
        ? { token: tgLinkToken, linkedAccountStore, notifyTelegramLinked }
        : undefined

    await respondWithEmailSession(
      req,
      res,
      jwtSecret,
      result,
      resolveCaptureTz(req.clientTimezone, bodyTimezone),
      sessions,
      tgLink,
      emailAuth.resolveVerifiedEmailUser,
      emailAuth.verifiedContinuation,
    )
  })

  /**
   * Read the authed user's current Telegram linked-assistant binding.
   * Consumed by the Mini App `/tg-link/manage` page to highlight the
   * currently-bound assistant. Returns `{ assistantId: null }` for a
   * user with no linked Telegram (e.g., they opened `/manage` without
   * ever running /start in the bot).
   */
  router.get('/telegram-link', requireAuth(jwtSecret, sessions), async (req, res) => {
    const userId = req.userId
    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' })
      return
    }
    // Post-Stage-6: user_linked_accounts dropped. Compose the legacy
    // shape from linked_identities + channel_routes.
    const result = await query<{ assistantId: string | null }>(
      `SELECT cr.assistant_id AS "assistantId"
       FROM linked_identities li
       LEFT JOIN channel_routes cr
         ON cr.provider = li.provider AND cr.provider_id = li.provider_id
        AND public.assistant_visible_to_member($1, cr.assistant_id)
       WHERE li.user_id = $1 AND li.provider = 'telegram'
       LIMIT 1`,
      [userId],
    )
    res.json({ assistantId: result.rows[0]?.assistantId ?? null })
  })

  /**
   * Update which assistant the authed user's linked Telegram routes to on the
   * official bot. Consumed by the Mini App `/tg-link/manage` page when a user
   * taps "switch to this assistant". See docs/architecture/channels/telegram-mini-app.md.
   *
   * Preconditions: the user must be able to ACCESS the target assistant, and
   * they must have an existing `linked_accounts` row for `telegram` (i.e., they
   * must have done the initial link via Mini App or 6-char code). A missing link
   * means the user hit `/manage` without ever linking — 404 and direct them
   * to /start.
   *
   * The gate is access, NOT `assistants.owner_user_id`. After the migration-089
   * ownership XOR flip that column is NULL for every workspace-owned assistant,
   * so an `owner_user_id = $userId` predicate is unsatisfiable by any human for
   * exactly the team assistants users most want on Telegram — it 403'd every
   * Switch onto a workspace assistant while the picker happily listed them.
   * `getUserAssistant` is the same `direct OR workspace` predicate the picker
   * (`listAccessibleAssistants`) and the chat route already use; keep them
   * aligned. Binding your own Telegram identity to an assistant you can already
   * chat with on the web grants no new data access, so this is self-service for
   * any member — provisioning the assistant is the admin-gated act, not this.
   * See docs/architecture/channels/telegram-mini-app.md.
   */
  router.post('/telegram-link-update', requireAuth(jwtSecret, sessions), async (req, res) => {
    const userId = req.userId
    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' })
      return
    }
    if (!linkedAccountStore) {
      res.status(503).json({ error: 'Telegram linking not configured' })
      return
    }

    const { assistantId } = req.body as { assistantId?: unknown }
    if (typeof assistantId !== 'string' || assistantId.length === 0) {
      res.status(400).json({ error: 'Missing assistantId' })
      return
    }

    const assistant = await getUserAssistant(userId, assistantId)
    if (!assistant) {
      res.status(403).json({ error: 'No access to that assistant' })
      return
    }

    // Post-Stage-6: read the identity half of the split. provider_metadata
    // → metadata in linked_identities.
    const existing = await query<{ provider_id: string; provider_metadata: Record<string, unknown> | null }>(
      `SELECT provider_id, metadata AS provider_metadata
       FROM linked_identities
       WHERE user_id = $1 AND provider = 'telegram'
       LIMIT 1`,
      [userId],
    )
    if (existing.rows.length === 0) {
      res.status(404).json({ error: 'No linked Telegram account — run /start in the bot first.' })
      return
    }

    try {
      await linkedAccountStore.upsert({
        userId,
        assistantId,
        provider: 'telegram',
        providerId: existing.rows[0].provider_id,
        providerMetadata: existing.rows[0].provider_metadata ?? undefined,
      })
    } catch (err) {
      console.error('[auth] telegram-link-update failed:', err)
      res.status(500).json({ error: 'Failed to update Telegram link' })
      return
    }

    res.json({
      ok: true,
      assistant: { id: assistant.id, name: assistant.name },
    })
  })

  /**
   * Logout uses the signed refresh token, not access-token admission: an expired
   * access token or an already-revoked session must not prevent logout.
   * Legacy tokens have no session ID, so logout invalidates ALL user sessions
   * by bumping auth_version. Check admission first so legacy replay is a no-op;
   * the conditional version bump also protects against concurrent replays.
   */
  router.post('/logout', async (req, res) => {
    const refreshToken: unknown = req.body?.refreshToken
    if (typeof refreshToken !== 'string' || !refreshToken.trim()) {
      res.status(400).json({ error: 'Missing or malformed refreshToken' })
      return
    }

    const claims = verifyRefreshTokenClaims(refreshToken, jwtSecret)
    if (!claims) {
      res.status(401).json({ error: 'Invalid or expired refresh token' })
      return
    }

    try {
      if (claims.sessionId) {
        // Ownership is enforced by the update. No live-session admission and
        // no requirement that an update occurred: repeated logout is success.
        await sessions.revokeForUser(claims.userId, claims.sessionId)
      } else if (await sessions.validateAccess(claims)) {
        await sessions.revokeAllForUser(claims.userId, claims.authVersion ?? 0)
      }
      res.json({ ok: true })
    } catch (error) {
      console.error('[auth] logout failed:', error)
      res.status(503).json({ error: 'Authentication temporarily unavailable' })
    }
  })

  /**
   * Refresh: exchange refresh token for new access + refresh tokens.
   */
  router.post('/refresh', async (req, res) => {
    const { refreshToken } = req.body as { refreshToken?: string }
    if (!refreshToken) {
      res.status(400).json({ error: 'Missing refreshToken' })
      return
    }

    const claims = verifyRefreshTokenClaims(refreshToken, jwtSecret)
    if (!claims) {
      res.status(401).json({ error: 'Invalid or expired refresh token' })
      return
    }

    const session = await sessions.validateRefresh(claims, authSessionClientInfo(req))
    if (!session) {
      res.status(401).json({ error: 'Invalid or revoked refresh token' })
      return
    }
    const userId = claims.userId
    const tokens = createTokens(userId, jwtSecret, session)

    // Return fresh user data so the frontend can update the stale `user` cookie.
    // Without this, the plan badge stays on "free" after a Stripe upgrade.
    const user = await findUserById(userId)

    res.json({
      ...tokens,
      ...(user && {
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          avatarUrl: user.avatarUrl,
        },
      }),
    })
  })

  // Mobile is deliberately separate from the legacy desktop protocol.
  // Bearer-only human admission: browser cookies are never accepted by the API.
  router.get('/mobile/account', requireAuth(jwtSecret, sessions), async (req, res) => {
    res.set('Cache-Control', 'no-store')
    const user = await findUserById(req.userId!)
    if (!user) { res.status(401).json({ error: 'Unauthorized' }); return }
    res.json({ user: { id: user.id, email: user.email, name: user.name } })
  })

  router.post('/mobile/code', requireAuth(jwtSecret, sessions), async (req, res) => {
    res.set('Cache-Control', 'no-store')
    if (!mobileAuthStore) { res.status(503).json({ error: 'mobile_signin_unavailable' }); return }
    const { clientId, redirectUri, challenge } = req.body ?? {}
    if (!isMobileClient(clientId, redirectUri) || !isS256Challenge(challenge)) {
      res.status(400).json({ error: 'invalid_mobile_request' }); return
    }
    try {
      const { code, expiresAt } = await mobileAuthStore.create({ userId: req.userId!, clientId, redirectUri, challenge })
      res.json({ code, expiresAt: expiresAt.toISOString() })
    } catch {
      res.status(503).json({ error: 'mobile_signin_unavailable' })
    }
  })

  router.post('/mobile/exchange', async (req, res) => {
    res.set('Cache-Control', 'no-store')
    if (!mobileAuthStore) { res.status(503).json({ error: 'mobile_signin_unavailable' }); return }
    const { code, verifier, clientId, redirectUri } = req.body ?? {}
    if (!isMobileClient(clientId, redirectUri) || typeof code !== 'string' ||
        !/^[A-Za-z0-9_-]{43}$/.test(code) || typeof verifier !== 'string' ||
        !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) {
      res.status(400).json({ error: 'invalid_mobile_request' }); return
    }
    try {
      const consumed = await mobileAuthStore.consume({ code, verifier, clientId, redirectUri })
      if (!consumed) { res.status(400).json({ error: 'invalid_mobile_code' }); return }
      const user = await findUserById(consumed.userId)
      if (!user) { res.status(400).json({ error: 'invalid_mobile_code' }); return }
      const tokens = await createSessionTokens(user.id, jwtSecret, req, sessions)
      res.json({ ...tokens, user: { id: user.id, email: user.email, name: user.name, avatarUrl: user.avatarUrl } })
    } catch {
      res.status(503).json({ error: 'mobile_signin_unavailable' })
    }
  })

  // ── Desktop app sign-in (RFC 8252 + PKCE handoff) ──────────────
  //
  // The Electron shell completes Google OAuth in the system browser, then the
  // browser-side `/desktop/auth` bridge mints a single-use code here (for the
  // already-authenticated user) and 302s to `usebrian://auth?code=…`. The app
  // exchanges that code for the JWT pair over TLS. A PKCE verifier binds the
  // code to the app instance so a local app that hijacks the `usebrian://`
  // scheme can't redeem a stolen code (it lacks the verifier). RFC 8252 + 7636.
  // See docs/architecture/platform/auth.md → "Desktop app sign-in (PKCE handoff)".
  const B64URL_RE = /^[A-Za-z0-9_-]+$/

  /** Mint a single-use code for the authenticated user, bound to a PKCE challenge. */
  router.post('/desktop/code', requireAuth(jwtSecret, sessions), async (req, res) => {
    if (!desktopAuthStore) {
      res.status(503).json({ error: 'Desktop sign-in is not configured' })
      return
    }
    const userId = req.userId
    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' })
      return
    }
    const { challenge } = req.body as { challenge?: string }
    if (
      typeof challenge !== 'string' ||
      challenge.length < 16 ||
      challenge.length > 256 ||
      !B64URL_RE.test(challenge)
    ) {
      res.status(400).json({ error: 'Invalid PKCE challenge' })
      return
    }
    try {
      const { code, expiresAt } = await desktopAuthStore.create({
        userId,
        challenge,
        ip: req.ip,
      })
      res.json({ code, expiresAt: expiresAt.toISOString() })
    } catch (err) {
      console.error('[auth] desktop code mint failed:', err)
      res.status(500).json({ error: 'Failed to mint desktop code' })
    }
  })

  /** Exchange a single-use code + PKCE verifier for the standard JWT pair. */
  router.post('/desktop/exchange', async (req, res) => {
    if (!desktopAuthStore) {
      res.status(503).json({ error: 'Desktop sign-in is not configured' })
      return
    }
    const { code, verifier } = req.body as { code?: string; verifier?: string }
    if (
      typeof code !== 'string' ||
      code.length < 16 ||
      code.length > 512 ||
      !B64URL_RE.test(code) ||
      typeof verifier !== 'string' ||
      verifier.length < 16 ||
      verifier.length > 256 ||
      !B64URL_RE.test(verifier)
    ) {
      res.status(400).json({ error: 'Invalid code or verifier' })
      return
    }
    try {
      const consumed = await desktopAuthStore.consume(code)
      if (!consumed) {
        res.status(400).json({ error: 'Code is invalid, expired, or already used' })
        return
      }
      // PKCE check: the app proves it started the flow by presenting the
      // verifier whose sha256 matches the challenge bound at mint time.
      const expected = createHash('sha256').update(verifier).digest('base64url')
      if (expected !== consumed.challenge) {
        res.status(400).json({ error: 'PKCE verification failed' })
        return
      }
      const tokens = await createSessionTokens(consumed.userId, jwtSecret, req, sessions)
      const user = await findUserById(consumed.userId)
      res.json({
        ...tokens,
        ...(user && {
          user: {
            id: user.id,
            email: user.email,
            name: user.name,
            avatarUrl: user.avatarUrl,
          },
        }),
      })
    } catch (err) {
      console.error('[auth] desktop exchange failed:', err)
      res.status(500).json({ error: 'Exchange failed' })
    }
  })

  return router
}

/**
 * Bind a verified Telegram identity to a user account by creating/updating
 * a row in user_linked_accounts and merging any orphan shadow user.
 *
 * Returns a human-readable warning string if the binding failed — the
 * caller treats this as non-fatal (OAuth sign-in still succeeds).
 */
async function tryLinkTelegram(
  userId: string,
  tgLinkToken: string,
  jwtSecret: string,
  linkedAccountStore: LinkedAccountStore | undefined,
  notifyTelegramLinked: NotifyTelegramLinked | undefined,
): Promise<string | undefined> {
  if (!linkedAccountStore) {
    return 'Telegram link skipped: linking not configured on server'
  }

  const payload = verifyTgLinkToken(tgLinkToken, jwtSecret)
  if (!payload) {
    return 'Telegram link token invalid or expired; please retry from Telegram'
  }

  // First-time link targets the user's Personal-workspace primary, resolved by
  // `getDefaultAssistant` (workspace-anchored, with an `assistant_members`
  // fallback). This used to be `SELECT id FROM assistants WHERE owner_user_id =
  // $1 ORDER BY created_at ASC` — the same post-089 trap as the /switch commit
  // gate: `owner_user_id` is NULL for every workspace-owned assistant, so a user
  // whose personal primary predates the column being populated got "user has no
  // assistant" and silently failed to link at all.
  const defaultAssistant = await getDefaultAssistant(userId)
  const assistantId = defaultAssistant?.id
  if (!assistantId) {
    return 'Telegram link skipped: user has no assistant'
  }

  try {
    await linkedAccountStore.upsert({
      userId,
      assistantId,
      provider: 'telegram',
      providerId: payload.tgUserId,
      providerMetadata: { firstName: payload.firstName, chatId: payload.chatId },
    })
  } catch (err) {
    console.error('[auth] tg-link upsert failed:', err)
    return 'Telegram link failed; please retry from Telegram'
  }

  // Fire-and-forget — mirrors the pattern in routes/telegram.ts Step A.
  mergeShadowUser(userId, payload.tgUserId, 'telegram', {
    reason: 'oauth-signup',
    evidence: { chatId: payload.chatId, source: 'tg-link' },
  }).catch((err) => {
    console.error('[auth] tg-link mergeShadowUser failed:', err)
  })

  // Closure signal for the user. On mobile the OAuth round-trip finishes
  // in the system browser, so the in-Telegram WebView never updates — a
  // push from the bot is the only way the user sees "you're linked"
  // without sending a message first.
  if (notifyTelegramLinked) {
    notifyTelegramLinked(payload.chatId, payload.firstName).catch((err) => {
      console.warn('[auth] tg-link notify failed:', err)
    })
  }

  return undefined
}

// ── Email magic-link helpers ──────────────────────────────────

// RFC 5322 super-loose check — we send to whatever passes, then let SMTP
// + the user's mail provider be the real validator. The point is to reject
// obvious garbage early so we don't insert junk rows in the DB.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

function isValidEmail(s: string): boolean {
  return s.length >= 3 && s.length <= 320 && EMAIL_RE.test(s)
}

type OidcSessionIdentity = {
  issuer: string
  subject: string
  email?: string
  emailVerified?: boolean
  name?: string
  avatarUrl?: string
  timezone?: string
  groups?: string[]
  groupClaim?: string
}

const OIDC_SESSION_FIELDS = new Set([
  'issuer',
  'subject',
  'email',
  'emailVerified',
  'name',
  'avatarUrl',
  'timezone',
  'groups',
  'groupClaim',
])

function parseOidcSessionBody(body: unknown):
  | { ok: true; value: OidcSessionIdentity }
  | { ok: false } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false }
  const value = body as Record<string, unknown>
  if (Object.keys(value).some((key) => !OIDC_SESSION_FIELDS.has(key))) return { ok: false }
  if (value.email !== undefined && typeof value.email !== 'string') return { ok: false }

  const issuer = boundedString(value.issuer, 2048)
  const subject = boundedString(value.subject, 512)
  const email = typeof value.email === 'string' ? value.email.trim().toLowerCase() : undefined
  if (!issuer || !subject || /[\x00-\x1f\x7f]/.test(issuer) || /[\x00-\x1f\x7f]/.test(subject)) return { ok: false }
  if (email !== undefined && (!isValidEmail(email) || /[\x00-\x1f\x7f]/.test(email))) return { ok: false }
  if (email !== undefined && typeof value.emailVerified !== 'boolean') return { ok: false }
  if (email === undefined && value.emailVerified !== undefined) return { ok: false }

  const name = optionalBoundedString(value.name, 200)
  if (name === null || (name && /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(name))) return { ok: false }
  const avatarUrl = optionalBoundedString(value.avatarUrl, 2048)
  if (avatarUrl === null || (avatarUrl && !isHttpUrl(avatarUrl))) return { ok: false }
  const timezone = optionalBoundedString(value.timezone, 79)
  if (timezone === null || (timezone && !isValidTimezone(timezone))) return { ok: false }
  const groups = parseOidcGroups(value.groups)
  if (groups === null) return { ok: false }
  const groupClaim = optionalBoundedString(value.groupClaim, 200)
  if (groupClaim === null || (groupClaim && /[\x00-\x1f\x7f]/.test(groupClaim))) return { ok: false }
  if ((groups === undefined) !== (groupClaim === undefined)) return { ok: false }

  return {
    ok: true,
    value: {
      issuer,
      subject,
      ...(email !== undefined ? { email, emailVerified: value.emailVerified as boolean } : {}),
      ...(name ? { name } : {}),
      ...(avatarUrl ? { avatarUrl } : {}),
      ...(timezone ? { timezone } : {}),
      ...(groups !== undefined ? { groups } : {}),
      ...(groupClaim ? { groupClaim } : {}),
    },
  }
}

function parseOidcGroups(value: unknown): string[] | undefined | null {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > 64) return null
  const groups: string[] = []
  for (const group of value) {
    if (typeof group !== 'string' || group.length < 1 || group.length > 200 || /[\x00-\x1f\x7f]/.test(group)) return null
    if (!groups.includes(group)) groups.push(group)
  }
  return groups
}

function boundedString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 && trimmed.length <= maxLength ? trimmed : undefined
}

function optionalBoundedString(value: unknown, maxLength: number): string | undefined | null {
  if (value === undefined) return undefined
  return boundedString(value, maxLength) ?? null
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password
  } catch {
    return false
  }
}

function secretsEqual(supplied: string, expected: string): boolean {
  if (supplied.length > 1024) return false
  const suppliedHash = createHash('sha256').update(supplied).digest()
  const expectedHash = createHash('sha256').update(expected).digest()
  return timingSafeEqual(suppliedHash, expectedHash)
}

async function backfillOidcTimezone(user: User, timezone: string | undefined, errorLabel: string): Promise<void> {
  if (!timezone || timezone === 'UTC' || (user.timezone && user.timezone !== 'UTC')) return
  await updateUserTimezone(user.id, timezone).catch((err) => console.error(errorLabel, err))
  user.timezone = timezone
}

// `/invite` carries the workspace-invitation accept page (`?token=` resume).
// The desktop sign-in bridge travels as an absolute app-origin URL through
// ALLOWED_NEXT_HOSTS below, not this list. Keep in sync with the web verify
// route and the Google OAuth callback.
const ALLOWED_NEXT_PREFIXES = ['/brain', '/studio', '/workflow', '/chat', '/onboarding', '/invite', '/oauth/authorize']

// Sidan-owned hosts an absolute `nextPath` may target. Lets a magic-link
// sign-in carry a cross-app return (e.g. the desktop bridge at
// `https://app.usebrian.ai/desktop/auth?…`) the same way the Google OAuth
// callback does. Mirrors the web `ALLOWED_RETURN_HOSTS` allowlists; keep in sync.
const ALLOWED_NEXT_HOSTS = new Set<string>([
  'usebrian.ai',
  'feed.usebrian.ai',
  'app.usebrian.ai',
  // Legacy domain, kept through the rebrand transition; drop once sidan.ai retires.
  'sidan.ai',
  'feed.sidan.ai',
  'app.sidan.ai',
  'localhost:3000',
  'localhost:3001',
  'localhost:3003',
])

function isAllowedNextPath(s: string, allowedReturnOrigins: string[] = []): boolean {
  if (typeof s !== 'string') return false
  if (s.length > 8192) return false
  if (s.startsWith('//')) return false
  if (s.startsWith('/')) {
    return ALLOWED_NEXT_PREFIXES.some(
      (p) => s === p || s.startsWith(`${p}/`) || s.startsWith(`${p}?`),
    )
  }
  // Absolute URL: only http(s) on a sidan-owned host (cross-app return, e.g.
  // the desktop sign-in bridge). The host check is the open-redirect guard.
  try {
    const u = new URL(s)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false
    return ALLOWED_NEXT_HOSTS.has(u.host) || allowedReturnOrigins.some((origin) => {
      try { return new URL(origin).origin === u.origin } catch { return false }
    })
  } catch {
    return false
  }
}

function isMagicLinkLocale(x: unknown): x is MagicLinkLocale {
  return x === 'en' || x === 'ja' || x === 'zh' || x === 'zh-CN'
}

function pickLocaleFromHeader(h: string | string[] | undefined): MagicLinkLocale {
  const raw = Array.isArray(h) ? h[0] : h
  if (!raw) return 'en'
  // First language tag, lowercased
  const tag = raw.split(',')[0]?.trim().toLowerCase() ?? ''
  if (tag.startsWith('ja')) return 'ja'
  if (tag.startsWith('zh-cn') || tag.startsWith('zh-sg') || tag.startsWith('zh-hans')) return 'zh-CN'
  if (tag.startsWith('zh')) return 'zh'
  return 'en'
}

function extractClientIp(req: { headers: Record<string, unknown>; socket?: { remoteAddress?: string } }): string | undefined {
  // Cloud Run sets X-Forwarded-For. Take the first entry (the original
  // client) before any proxy hops we trust.
  const fwd = req.headers['x-forwarded-for']
  const fwdRaw = Array.isArray(fwd) ? fwd[0] : (typeof fwd === 'string' ? fwd : undefined)
  if (fwdRaw) {
    const first = fwdRaw.split(',')[0]?.trim()
    if (first && first.length < 64) return first
  }
  const remote = req.socket?.remoteAddress
  return remote && remote.length < 64 ? remote : undefined
}

/**
 * Timezone capture — same shape as the Google OAuth route. The validated
 * `X-Client-Timezone` header (attachClientTimezone middleware) takes
 * precedence; the request body field is the fallback when a caller runs
 * server-side without a browser context.
 */
function resolveCaptureTz(headerTz: string | undefined, bodyTimezone: unknown): string | undefined {
  if (headerTz) return headerTz
  const rawBodyTz = typeof bodyTimezone === 'string' ? bodyTimezone.trim() : ''
  return rawBodyTz && rawBodyTz.length > 0 && rawBodyTz.length < 80 && isValidTimezone(rawBodyTz)
    ? rawBodyTz
    : undefined
}

async function createSessionTokens(
  userId: string,
  jwtSecret: string,
  req: Request,
  sessions: AuthSessionStore,
  verifiedMailbox?: string,
) {
  const session = await sessions.create(userId, { ...authSessionClientInfo(req), ...(verifiedMailbox ? { verifiedMailbox } : {}) })
  if (!session) throw new Error('auth_session_user_missing')
  return createTokens(userId, jwtSecret, session)
}

/**
 * Resolve the email → user, mint the JWT pair, and write the standard sign-in
 * response. Shared by the link (`/email/verify`) and passcode
 * (`/email/verify-code`) paths so both produce byte-identical response bodies
 * and can't drift.
 *
 * `tgLink` (passcode path only) binds the Telegram identity carried by a
 * Mini-App-minted `tgLinkToken` to the resolved user, mirroring the
 * `POST /auth/google` behaviour: a bind failure never fails the sign-in, it
 * rides back as `linkWarning`.
 */
async function respondWithEmailSession(
  req: Request,
  res: Response,
  jwtSecret: string,
  consumed: MagicLinkConsumed,
  captureTz: string | undefined,
  sessions: AuthSessionStore,
  tgLink?: {
    token: string
    linkedAccountStore: LinkedAccountStore | undefined
    notifyTelegramLinked: NotifyTelegramLinked | undefined
  },
  resolveVerifiedEmailUser?: (email: string) => Promise<User | null>,
  verifiedContinuation?: EmailAuthDeps['verifiedContinuation'],
): Promise<void> {
  try {
    const onboarding = await applicationOnboardingFromNextPath(consumed.nextPath, jwtSecret)
    if (onboarding === 'invalid') { res.status(400).json({ error: 'application_signin_unavailable' }); return }
    const continuation = consumed.nextPath && verifiedContinuation?.matches(consumed.nextPath)
      ? await verifiedContinuation.resolve({ email: consumed.email, nextPath: consumed.nextPath, timezone: captureTz })
      : undefined
    if (continuation === null) { res.status(410).json({ error: 'email_continuation_unavailable' }); return }
    const adopted = continuation || onboarding === 'application' ? null : await resolveVerifiedEmailUser?.(consumed.email)
    const { user, isNew } = continuation ?? (adopted
      ? { user: adopted, isNew: false }
      : await findOrCreateEmailUser(consumed.email, captureTz, onboarding))

    let linkWarning: string | undefined
    if (tgLink) {
      linkWarning = await tryLinkTelegram(
        user.id,
        tgLink.token,
        jwtSecret,
        tgLink.linkedAccountStore,
        tgLink.notifyTelegramLinked,
      )
    }

    const tokens = await createSessionTokens(user.id, jwtSecret, req, sessions, consumed.email)
    res.json({
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        avatarUrl: user.avatarUrl,
        createdAt: user.createdAt.toISOString(),
      },
      isNew,
      nextPath: consumed.nextPath,
      ...(linkWarning ? { linkWarning } : {}),
      ...tokens,
    })
  } catch (err) {
    console.error('[auth/email] session mint error:', err)
    res.status(500).json({ error: 'Authentication failed' })
  }
}

/**
 * Resolve the user record for an email magic-link sign-in.
 *
 * Three branches:
 *   1. Existing shadow user (auth_provider='channel') with this email →
 *      promote to auth_provider='email' (same pattern as the Google
 *      shadow-promotion branch).
 *   2. Existing real user (auth_provider='google' or 'email') with this
 *      email → return as-is. auth_provider is NOT changed; magic-link
 *      sign-in is treated as an alternate authentication method, not a
 *      provider switch.
 *   3. No existing user → create new with auth_provider='email'.
 *
 * Timezone backfill is applied in branches 1 and 2 when the stored value
 * is still the 'UTC' default (same self-healing logic as the Google
 * shadow-promotion branch).
 */
async function findOrCreateEmailUser(
  email: string,
  captureTz: string | undefined,
  onboarding: 'workspace' | 'application' = 'workspace',
): Promise<{ user: User; isNew: boolean }> {
  const existing = await findUserByEmail(email)
  if (existing) {
    if (existing.authProvider === 'channel') {
      await promoteChannelUser(existing.id, {
        authProvider: 'email',
        authProviderId: email,
      })
      if (
        captureTz &&
        captureTz !== 'UTC' &&
        (!existing.timezone || existing.timezone === 'UTC')
      ) {
        await updateUserTimezone(existing.id, captureTz).catch((err) =>
          console.error('[auth/email] shadow tz backfill failed:', err),
        )
        existing.timezone = captureTz
      }
      return {
        user: { ...existing, authProvider: 'email', authProviderId: email },
        isNew: false,
      }
    }
    if (
      captureTz &&
      captureTz !== 'UTC' &&
      (!existing.timezone || existing.timezone === 'UTC')
    ) {
      await updateUserTimezone(existing.id, captureTz).catch((err) =>
        console.error('[auth/email] existing tz backfill failed:', err),
      )
      existing.timezone = captureTz
    }
    return { user: existing, isNew: false }
  }
  return await findOrCreateUser({
    authProvider: 'email',
    authProviderId: email,
    email,
    timezone: captureTz,
    ...(onboarding === 'application' ? { onboarding } : {}),
  })
}

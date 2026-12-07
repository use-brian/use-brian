import { describe, expect, it } from 'vitest'
import { isOutpostEmailDomainAllowed, matchedOidcWorkspaceIds, parseOidcEnrollmentConfig, parseStrictBoolean, validateOutpostAuthConfig } from '../outpost-auth-config.js'

const smtp = {
  SMTP_USER: 'mailer@example.com',
  SMTP_PASSWORD: 'smtp-password',
  EMAIL_FROM_ADDRESS: 'auth@example.com',
}

const oidc = {
  OUTPOST_OIDC_ISSUER_URL: 'https://id.example.com/tenant',
  OUTPOST_OIDC_CLIENT_ID: 'client-id',
  OUTPOST_OIDC_CLIENT_SECRET: 'client-secret',
  OUTPOST_OIDC_PROVIDER_NAME: 'Company SSO',
  OUTPOST_AUTH_BRIDGE_SECRET: 'a'.repeat(32),
}

describe('[COMP:app/outpost-auth] Outpost auth configuration', () => {
  it('matches only complete mailboxes on exact configured domains', () => {
    const domains = validateOutpostAuthConfig('outpost', 'production', {
      ...smtp, OUTPOST_AUTH_ALLOWED_EMAIL_DOMAINS: 'Team.Example, bücher.example',
    })?.allowedEmailDomains
    expect([...domains!]).toEqual(['team.example', 'xn--bcher-kva.example'])
    expect(isOutpostEmailDomainAllowed(domains, 'member+office@TEAM.EXAMPLE')).toBe(true)
    expect(isOutpostEmailDomainAllowed(domains, 'member@bücher.example')).toBe(true)
    for (const mailbox of [undefined, 'team.example', 'a@sub.team.example', 'a@team.example.other',
      'a@team.example/path', 'a@team.example:443', 'a@team.example#x', 'a@%74eam.example',
      'a@team.example@team.example', 'bad,other@team.example', 'a..b@team.example']) {
      expect(isOutpostEmailDomainAllowed(domains, mailbox)).toBe(false)
    }
    expect(isOutpostEmailDomainAllowed(undefined, undefined)).toBe(true)
  })

  it('rejects invalid or empty domain settings before starting Outpost', () => {
    for (const value of ['', ' ', 'team.example,', '*.team.example', '@team.example', 'team.example/path', 'team.example:443']) {
      expect(() => validateOutpostAuthConfig('outpost', 'production', {
        ...smtp, OUTPOST_AUTH_ALLOWED_EMAIL_DOMAINS: value,
      })).toThrow(/OUTPOST_AUTH_ALLOWED_EMAIL_DOMAINS/)
    }
    expect(validateOutpostAuthConfig('hosted', 'production', { OUTPOST_AUTH_ALLOWED_EMAIL_DOMAINS: '' })).toBeUndefined()
  })

  it('requires explicit paired owner adoption configuration in email-only Outpost', () => {
    const adoption = { OUTPOST_LOCAL_OWNER_USER_ID: '10000000-0000-4000-a000-000000000001', OUTPOST_LOCAL_OWNER_EMAIL: ' Owner@Example.com ' }
    expect(validateOutpostAuthConfig('outpost', 'production', { ...smtp, ...adoption })?.localOwner)
      .toEqual({ userId: adoption.OUTPOST_LOCAL_OWNER_USER_ID, email: 'owner@example.com' })
    for (const profile of ['oss', 'hosted']) expect(() => validateOutpostAuthConfig(profile, 'production', adoption)).toThrow(/Outpost owner/)
    for (const invalid of [
      { OUTPOST_LOCAL_OWNER_USER_ID: adoption.OUTPOST_LOCAL_OWNER_USER_ID },
      { OUTPOST_LOCAL_OWNER_EMAIL: adoption.OUTPOST_LOCAL_OWNER_EMAIL },
      { ...adoption, OUTPOST_LOCAL_OWNER_USER_ID: 'not-a-uuid' },
      { ...adoption, OUTPOST_LOCAL_OWNER_EMAIL: 'owner@local' },
      { ...adoption, OUTPOST_AUTH_EMAIL_ENABLED: false },
      { ...adoption, OUTPOST_AUTH_OIDC_ENABLED: true, ...oidc },
    ]) expect(() => validateOutpostAuthConfig('outpost', 'production', { ...smtp, ...invalid })).toThrow()
  })
  const workspaceOne = '11111111-1111-4111-8111-111111111111'
  const workspaceTwo = '22222222-2222-4222-8222-222222222222'
  it('uses email-on and OIDC-off defaults in Outpost', () => {
    expect(validateOutpostAuthConfig('outpost', 'production', smtp)).toMatchObject({
      emailEnabled: true,
      oidcEnabled: false,
    })
  })

  it('does not enforce Outpost provider configuration in other profiles', () => {
    expect(validateOutpostAuthConfig('hosted', 'production', {
      OUTPOST_AUTH_EMAIL_ENABLED: false,
      OUTPOST_AUTH_OIDC_ENABLED: false,
    })).toBeUndefined()
  })

  it('rejects both providers disabled and incomplete enabled providers', () => {
    expect(() => validateOutpostAuthConfig('outpost', 'production', {
      OUTPOST_AUTH_EMAIL_ENABLED: false,
      OUTPOST_AUTH_OIDC_ENABLED: false,
    })).toThrow(/at least one/)
    expect(() => validateOutpostAuthConfig('outpost', 'production', {
      OUTPOST_AUTH_EMAIL_ENABLED: true,
    })).toThrow(/SMTP_USER/)
    expect(() => validateOutpostAuthConfig('outpost', 'production', {
      OUTPOST_AUTH_EMAIL_ENABLED: false,
      OUTPOST_AUTH_OIDC_ENABLED: true,
      ...oidc,
      OUTPOST_OIDC_PROVIDER_NAME: '',
    })).toThrow(/OUTPOST_OIDC_PROVIDER_NAME/)
  })

  it('accepts legacy Gmail credentials for existing deployments', () => {
    expect(validateOutpostAuthConfig('outpost', 'production', {
      GMAIL_SMTP_USER: 'mailer@example.com',
      GMAIL_SMTP_APP_PASSWORD: 'app-password',
      EMAIL_FROM_ADDRESS: 'auth@example.com',
    })).toMatchObject({ emailEnabled: true })
  })

  it('accepts complete OIDC and requires production HTTPS plus a 32-character bridge secret', () => {
    expect(validateOutpostAuthConfig('outpost', 'production', {
      OUTPOST_AUTH_EMAIL_ENABLED: false,
      OUTPOST_AUTH_OIDC_ENABLED: true,
      ...oidc,
    })?.oidc).toMatchObject({ issuerUrl: oidc.OUTPOST_OIDC_ISSUER_URL, subjectIdentityEnabled: false })
    expect(validateOutpostAuthConfig('outpost', 'production', {
      OUTPOST_AUTH_EMAIL_ENABLED: false,
      OUTPOST_AUTH_OIDC_ENABLED: true,
      OUTPOST_OIDC_SUBJECT_IDENTITY_ENABLED: true,
      ...oidc,
    })?.oidc?.subjectIdentityEnabled).toBe(true)
    expect(() => validateOutpostAuthConfig('outpost', 'production', {
      OUTPOST_AUTH_EMAIL_ENABLED: false,
      OUTPOST_AUTH_OIDC_ENABLED: true,
      ...oidc,
      OUTPOST_OIDC_ISSUER_URL: 'http://id.example.com',
    })).toThrow(/HTTPS/)
    expect(() => validateOutpostAuthConfig('outpost', 'development', {
      OUTPOST_AUTH_EMAIL_ENABLED: false,
      OUTPOST_AUTH_OIDC_ENABLED: true,
      ...oidc,
      OUTPOST_AUTH_BRIDGE_SECRET: 'short',
    })).toThrow(/32 characters/)
  })

  it('strictly parses direct-entry booleans without default drift', () => {
    expect(parseStrictBoolean(undefined, 'FLAG', true)).toBe(true)
    expect(parseStrictBoolean(undefined, 'FLAG', false)).toBe(false)
    expect(parseStrictBoolean(' true ', 'FLAG', false)).toBe(true)
    expect(parseStrictBoolean('1', 'FLAG', false)).toBe(true)
    expect(parseStrictBoolean('false', 'FLAG', true)).toBe(false)
    expect(parseStrictBoolean('0', 'FLAG', true)).toBe(false)
    expect(() => parseStrictBoolean('', 'FLAG', true)).toThrow(/FLAG/)
    expect(() => parseStrictBoolean('yes', 'FLAG', true)).toThrow(/FLAG/)
  })

  it('parses bounded exact domain and group workspace mappings', () => {
    const enrollment = parseOidcEnrollmentConfig('mapped', JSON.stringify({
      version: 1,
      groupClaim: 'groups',
      additionalScopes: ['groups', 'groups', 'openid'],
      rules: [
        { emailDomain: 'EXAMPLE.COM', workspaceId: workspaceOne },
        { group: 'Engineering', workspaceId: workspaceTwo },
      ],
    }))
    expect(enrollment).toMatchObject({ mode: 'mapped', additionalScopes: ['groups'] })
    expect(matchedOidcWorkspaceIds(enrollment, { email: 'user@example.com', groups: ['Engineering'], groupClaim: 'groups' }))
      .toEqual([workspaceOne, workspaceTwo])
    expect(matchedOidcWorkspaceIds(enrollment, { email: 'user@example.com.attacker.test', groups: ['engineering'], groupClaim: 'groups' }))
      .toEqual([])
  })

  it('rejects malformed or ambiguous workspace mappings', () => {
    expect(() => parseOidcEnrollmentConfig('mapped', undefined)).toThrow(/required/)
    expect(() => parseOidcEnrollmentConfig('other', '{}')).toThrow(/invite_only or mapped/)
    expect(() => parseOidcEnrollmentConfig('mapped', JSON.stringify({ version: 1, rules: [
      { emailDomain: 'example.com', group: 'engineering', workspaceId: workspaceOne },
    ] }))).toThrow(/exactly one/)
    expect(() => parseOidcEnrollmentConfig('mapped', JSON.stringify({ version: 1, rules: [
      { group: 'engineering', workspaceId: workspaceOne },
    ] }))).toThrow(/groupClaim/)
  })
})

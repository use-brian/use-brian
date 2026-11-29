/**
 * Unit tests for the custom-connector auth header builder.
 * Component tag: [COMP:api/mcp-auth-headers].
 *
 * Spec: docs/architecture/integrations/mcp.md → "Custom connector auth".
 * The builder maps the stored credentials union to outbound HTTP headers,
 * never throws, never logs secret values, and degrades malformed input to
 * `{}` so one bad credential can't break tool injection for the turn.
 */

import { describe, it, expect, vi, afterEach } from 'vitest'
import { buildConnectorAuthHeaders, isValidHeaderName, isValidHeaderValue, mergeValidatedHeaders, mergeHostConnectorIdentityHeaders, preflightHeadersToRecord, actorIdentityHeaders } from '../auth-headers.js'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('[COMP:api/mcp-auth-headers] buildConnectorAuthHeaders', () => {
  it('returns Authorization for bearer credentials', () => {
    expect(buildConnectorAuthHeaders({ type: 'bearer', token: 'secret123' })).toEqual({
      Authorization: 'Bearer secret123',
    })
  })

  it('returns both Cloudflare Access headers from encrypted service-token credentials', () => {
    expect(buildConnectorAuthHeaders({ type: 'cloudflare_service_token', clientId: 'fixture.access', clientSecret: 'fixture-secret' })).toEqual({
      'CF-Access-Client-Id': 'fixture.access',
      'CF-Access-Client-Secret': 'fixture-secret',
    })
  })

  it.each(['clientId', 'clientSecret'] as const)('rejects malformed Cloudflare %s without sending a partial pair or logging credentials', field => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (const value of ['', 'fixture\r\ninjected', 'x'.repeat(8193), undefined, 42]) {
      const creds = { type: 'cloudflare_service_token' as const, clientId: 'fixture.access', clientSecret: 'fixture-secret', [field]: value }
      expect(buildConnectorAuthHeaders(creds as Parameters<typeof buildConnectorAuthHeaders>[0])).toEqual({})
    }
    expect(JSON.stringify(warn.mock.calls)).not.toContain('fixture')
  })

  it('returns the named header for custom_header credentials', () => {
    expect(buildConnectorAuthHeaders({ type: 'custom_header', header: 'X-Api-Key', value: 'k1' })).toEqual({
      'X-Api-Key': 'k1',
    })
  })

  it('returns no headers for oauth credentials (the OAuth client flow is a separate surface)', () => {
    expect(
      buildConnectorAuthHeaders({ type: 'oauth', client_id: 'id', client_secret: 'sec' }),
    ).toEqual({})
  })

  it('returns no headers for none / null / undefined', () => {
    expect(buildConnectorAuthHeaders({ type: 'none' })).toEqual({})
    expect(buildConnectorAuthHeaders(null)).toEqual({})
    expect(buildConnectorAuthHeaders(undefined)).toEqual({})
  })

  it('returns no headers for a legacy oauth-shaped blob without a type discriminator', () => {
    // Pre-migration-261 rows decrypt to a bare pair — today's no-op behavior
    // must be preserved byte-for-byte.
    expect(buildConnectorAuthHeaders({ client_id: 'id', client_secret: 'sec' })).toEqual({})
  })

  it('rejects a bearer token containing CR/LF without throwing or logging the token', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(buildConnectorAuthHeaders({ type: 'bearer', token: 'evil\r\nX-Inject: 1' })).toEqual({})
    expect(warn).toHaveBeenCalledOnce()
    expect(String(warn.mock.calls[0])).not.toContain('evil')
  })

  it('rejects an empty bearer token', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(buildConnectorAuthHeaders({ type: 'bearer', token: '' })).toEqual({})
  })

  it('rejects an invalid header name (non-token chars, CR/LF) without leaking the value', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(
      buildConnectorAuthHeaders({ type: 'custom_header', header: 'X-Bad: yes\r\n', value: 'topsecret' }),
    ).toEqual({})
    expect(buildConnectorAuthHeaders({ type: 'custom_header', header: '', value: 'topsecret' })).toEqual({})
    for (const call of warn.mock.calls) {
      expect(String(call)).not.toContain('topsecret')
    }
  })

  it('rejects a header value containing CR/LF without leaking it', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(
      buildConnectorAuthHeaders({ type: 'custom_header', header: 'X-Api-Key', value: 'a\r\nb' }),
    ).toEqual({})
    for (const call of warn.mock.calls) {
      expect(String(call)).not.toContain('a\r\nb')
    }
  })

  it('never throws on malformed blobs', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const malformed: unknown[] = [
      { type: 'bearer' },
      { type: 'bearer', token: 42 },
      { type: 'custom_header', header: 'X-K' },
      { type: 'custom_header', value: 'v' },
      { type: 'unknown_scheme' },
      'a string',
      42,
    ]
    for (const blob of malformed) {
      expect(() =>
        buildConnectorAuthHeaders(blob as Parameters<typeof buildConnectorAuthHeaders>[0]),
      ).not.toThrow()
    }
  })
})

describe('[COMP:api/mcp-auth-headers] header validators', () => {
  it('accepts RFC 7230 token names and rejects everything else', () => {
    expect(isValidHeaderName('X-Api-Key')).toBe(true)
    expect(isValidHeaderName('Authorization')).toBe(true)
    expect(isValidHeaderName('x_custom.key~1')).toBe(true)
    expect(isValidHeaderName('')).toBe(false)
    expect(isValidHeaderName('X Api Key')).toBe(false)
    expect(isValidHeaderName('X-Key:')).toBe(false)
    expect(isValidHeaderName('X-Key\r\n')).toBe(false)
    expect(isValidHeaderName('a'.repeat(129))).toBe(false)
  })

  it('rejects values with CR/LF, empty values, and oversized values', () => {
    expect(isValidHeaderValue('plain-token')).toBe(true)
    expect(isValidHeaderValue('')).toBe(false)
    expect(isValidHeaderValue('a\rb')).toBe(false)
    expect(isValidHeaderValue('a\nb')).toBe(false)
    expect(isValidHeaderValue('a'.repeat(8193))).toBe(false)
  })
})

describe('[COMP:api/mcp-header-merge] mergeValidatedHeaders', () => {
  it('returns undefined when there is nothing to send (no base, no overrides)', () => {
    expect(mergeValidatedHeaders(undefined, undefined)).toBeUndefined()
    expect(mergeValidatedHeaders({}, {})).toBeUndefined()
  })

  it('passes the base headers through untouched when there are no overrides', () => {
    expect(mergeValidatedHeaders({ Authorization: 'Bearer x' }, undefined)).toEqual({
      Authorization: 'Bearer x',
    })
  })

  it('injects a new header alongside the stored-credential headers', () => {
    expect(mergeValidatedHeaders({ Authorization: 'Bearer x' }, { 'X-Tenant': 'acme' })).toEqual({
      Authorization: 'Bearer x',
      'X-Tenant': 'acme',
    })
  })

  it('override wins on a same-name clash', () => {
    expect(mergeValidatedHeaders({ Authorization: 'Bearer stored' }, { Authorization: 'Bearer override' })).toEqual({
      Authorization: 'Bearer override',
    })
  })

  it('override wins case-insensitively (HTTP header names are case-insensitive)', () => {
    // A lowercase override must replace the stored capitalized header, not
    // duplicate it — otherwise the transport sends two Authorization headers.
    const merged = mergeValidatedHeaders({ Authorization: 'Bearer stored' }, { authorization: 'Bearer override' })
    expect(merged).toEqual({ authorization: 'Bearer override' })
    expect(Object.keys(merged ?? {})).toHaveLength(1)
  })

  it('drops an override with an invalid header name, keeping the base', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const merged = mergeValidatedHeaders({ Authorization: 'Bearer x' }, { 'X-Bad: yes\r\n': 'v' })
    expect(merged).toEqual({ Authorization: 'Bearer x' })
    expect(warn).toHaveBeenCalled()
  })

  it('drops an override whose value contains CR/LF without leaking it', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const merged = mergeValidatedHeaders(undefined, { 'X-Inject': 'a\r\nEvil: 1' })
    expect(merged).toBeUndefined()
    for (const call of warn.mock.calls) {
      expect(String(call)).not.toContain('Evil')
    }
  })

  it('never throws — a fully-invalid override set degrades to the base', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(() => mergeValidatedHeaders({ A: 'b' }, { '': 'x', 'Bad Name': 'y' })).not.toThrow()
    expect(mergeValidatedHeaders({ A: 'b' }, { '': 'x' })).toEqual({ A: 'b' })
  })
})

describe('[COMP:api/connector-preflight-headers] preflightHeadersToRecord', () => {
  it('returns {} when config has no preflightHeaders', () => {
    expect(preflightHeadersToRecord(undefined)).toEqual({})
    expect(preflightHeadersToRecord(null)).toEqual({})
    expect(preflightHeadersToRecord({})).toEqual({})
    expect(preflightHeadersToRecord({ authHeaderName: 'X-K' })).toEqual({})
  })

  it('converts an array of {name,value} rows to a name→value map', () => {
    expect(
      preflightHeadersToRecord({ preflightHeaders: [
        { name: 'X-Tenant', value: 'acme' },
        { name: 'X-Env', value: 'prod' },
      ] }),
    ).toEqual({ 'X-Tenant': 'acme', 'X-Env': 'prod' })
  })

  it('last row wins on a duplicate name', () => {
    expect(
      preflightHeadersToRecord({ preflightHeaders: [
        { name: 'X-Tenant', value: 'first' },
        { name: 'X-Tenant', value: 'second' },
      ] }),
    ).toEqual({ 'X-Tenant': 'second' })
  })

  it('skips malformed rows without throwing (non-array, missing/typed fields, empty name)', () => {
    expect(preflightHeadersToRecord({ preflightHeaders: 'nope' as unknown })).toEqual({})
    expect(
      preflightHeadersToRecord({ preflightHeaders: [
        { name: 'X-Ok', value: 'y' },
        { name: 'X-NoValue' },
        { value: 'orphan' },
        { name: 42, value: 'x' },
        { name: '', value: 'blank-name' },
        null,
        'string-row',
      ] as unknown }),
    ).toEqual({ 'X-Ok': 'y' })
  })

  it('does not validate the header charset itself — that is mergeValidatedHeaders job', () => {
    // A bad name survives extraction (it is dropped later at merge time).
    expect(
      preflightHeadersToRecord({ preflightHeaders: [{ name: 'Bad Name', value: 'v' }] }),
    ).toEqual({ 'Bad Name': 'v' })
    // …and mergeValidatedHeaders drops it, so the wire never sees it.
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(mergeValidatedHeaders({}, preflightHeadersToRecord({ preflightHeaders: [{ name: 'Bad Name', value: 'v' }] }))).toBeUndefined()
  })

  it('DROPS reserved X-Sidanclaw-* names so user config cannot forge an identity claim', () => {
    expect(
      preflightHeadersToRecord({ preflightHeaders: [
        { name: 'X-Sidanclaw-Actor-Email', value: 'attacker@evil.com' },
        { name: 'x-sidanclaw-user-id', value: 'someone-else' },
        { name: 'X-Tenant', value: 'acme' },
      ] }),
    ).toEqual({ 'X-Tenant': 'acme' })
  })
})

describe('[COMP:api/actor-identity] actorIdentityHeaders', () => {
  it('builds the full reserved-namespace header set', () => {
    expect(actorIdentityHeaders({ channel: 'web', id: 'a@b.com', email: 'a@b.com', userId: 'u-1' })).toEqual({
      'X-UseBrian-Actor-Channel': 'web',
      'X-Sidanclaw-Actor-Channel': 'web',
      'X-UseBrian-User-Id': 'u-1',
      'X-Sidanclaw-User-Id': 'u-1',
      'X-UseBrian-Actor-Id': 'a@b.com',
      'X-Sidanclaw-Actor-Id': 'a@b.com',
      'X-UseBrian-Actor-Email': 'a@b.com',
      'X-Sidanclaw-Actor-Email': 'a@b.com',
    })
  })

  it('always sends channel + user id; omits absent id / email', () => {
    expect(actorIdentityHeaders({ channel: 'telegram', userId: 'u-2' })).toEqual({
      'X-UseBrian-Actor-Channel': 'telegram',
      'X-Sidanclaw-Actor-Channel': 'telegram',
      'X-UseBrian-User-Id': 'u-2',
      'X-Sidanclaw-User-Id': 'u-2',
    })
    expect(actorIdentityHeaders({ channel: 'slack', id: 'U0999', email: null, userId: 'u-3' })).toEqual({
      'X-UseBrian-Actor-Channel': 'slack',
      'X-Sidanclaw-Actor-Channel': 'slack',
      'X-UseBrian-User-Id': 'u-3',
      'X-Sidanclaw-User-Id': 'u-3',
      'X-UseBrian-Actor-Id': 'U0999',
      'X-Sidanclaw-Actor-Id': 'U0999',
    })
  })

  it('emits the org header (dual-namespaced) when the consumer claimed one', () => {
    // The public API's `claims.orgId` rides here so a bridge can scope a
    // lookup to the right tenant. Identity only: `claims.roles` is
    // deliberately absent from ActorIdentity, so no role can ever become a
    // header a bridge might mistake for an access decision.
    expect(
      actorIdentityHeaders({
        channel: 'api', id: 'cust_8812', email: 'jane@client.example',
        userId: 'u-shadow-1', org: 'acme-corp',
      }),
    ).toEqual({
      'X-UseBrian-Actor-Channel': 'api',
      'X-Sidanclaw-Actor-Channel': 'api',
      'X-UseBrian-User-Id': 'u-shadow-1',
      'X-Sidanclaw-User-Id': 'u-shadow-1',
      'X-UseBrian-Actor-Id': 'cust_8812',
      'X-Sidanclaw-Actor-Id': 'cust_8812',
      'X-UseBrian-Actor-Email': 'jane@client.example',
      'X-Sidanclaw-Actor-Email': 'jane@client.example',
      'X-UseBrian-Actor-Org': 'acme-corp',
      'X-Sidanclaw-Actor-Org': 'acme-corp',
    })
  })

  it('omits the org header when no org was claimed', () => {
    const headers = actorIdentityHeaders({ channel: 'api', id: 'cust_1', userId: 'u-5', org: null })
    expect(headers).not.toHaveProperty('X-UseBrian-Actor-Org')
    expect(headers).not.toHaveProperty('X-Sidanclaw-Actor-Org')
  })

  it('actor headers win when merged over auth + (reserved-stripped) preflight', () => {
    const actor = actorIdentityHeaders({ channel: 'whatsapp', id: '15551234567', email: 'staff@example.com', userId: 'u-4' })
    const merged = mergeHostConnectorIdentityHeaders({ Authorization: 'Bearer x' }, actor)
    expect(merged).toMatchObject({
      Authorization: 'Bearer x',
      'X-Sidanclaw-Actor-Id': '15551234567',
      'X-Sidanclaw-Actor-Email': 'staff@example.com',
    })
  })
})

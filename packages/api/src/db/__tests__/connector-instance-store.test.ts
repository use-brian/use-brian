/**
 * Unit tests for the connector-instance store (Stage 1 of the
 * team-connector promotion).
 *
 * These tests mock the DB layer and assert on SQL shape + params.
 * Constraint enforcement (`owner_xor`, RLS policies) is verified at the
 * SQL level by migration 083 — the store interface here is tested for
 * parameter threading, encryption handling, and RLS-vs-system call
 * routing.
 *
 * Component tag: [COMP:api/connector-instance-store].
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { randomBytes } from 'node:crypto'
import { PGlite } from '@electric-sql/pglite'
import express from 'express'
import request from 'supertest'
import { createConnectorLifecycleService } from '../../connectors/lifecycle-service.js'

vi.mock('../client.js', () => ({
  query: vi.fn(),
  queryWithRLS: vi.fn(),
}))

import {
  connectorInstanceGovernanceId,
  createConnectorInstanceStore,
  parseConnectorInstanceGovernanceId,
  type ConnectorInstance,
} from '../connector-instance-store.js'
import { query, queryWithRLS } from '../client.js'
import { createDbConnectorStore } from '../connector-store.js'
import { decryptCredentials, encryptCredentials } from '../credential-crypto.js'

const mockQuery = vi.mocked(query)
const mockQueryWithRLS = vi.mocked(queryWithRLS)

const key = randomBytes(32)

beforeEach(() => {
  vi.clearAllMocks()
})

describe('[COMP:api/connector-instance-store] governance identity', () => {
  it('round-trips a provider and concrete instance id', () => {
    const id = connectorInstanceGovernanceId('imap', 'instance-123')
    expect(id).toBe('imap:instance-123')
    expect(parseConnectorInstanceGovernanceId(id)).toEqual({ provider: 'imap', instanceId: 'instance-123' })
    expect(parseConnectorInstanceGovernanceId('imap')).toBeNull()
  })
})

// ── Helpers ────────────────────────────────────────────────────

function fakeRow(overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
  return {
    id: 'ci_1',
    scope: 'user',
    userId: 'u_1',
    workspaceId: null,
    provider: 'gcal',
    label: 'Primary Google',
    connectedEmail: 'alice@example.com',
    url: null,
    custom: false,
    config: {},
    sensitivity: 'internal',
    connected: true,
    ingestionEnabled: false,
    ingestWorkspaceId: null,
    credentialsType: 'none',
    healthStatus: 'ok',
    lastError: null,
    lastCheckedAt: null,
    compartments: [],
    projectIds: [],
    createdBy: 'u_1',
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  }
}

// ── Tests ──────────────────────────────────────────────────────

describe('[COMP:api/connector-instance-store] createConnectorInstanceStore', () => {
  it('fences live Teams rotation by predecessor, exact instance and encrypted row version', async () => {
    const instanceStore = createConnectorInstanceStore(key)
    await instanceStore.updateCredentialsSystem('ci', { client_id: 'msgraph_oauth', client_secret: 'full' })
    const encrypted = mockQuery.mock.calls[0][1]?.[1]
    expect(Buffer.isBuffer(encrypted)).toBe(true)
    mockQuery.mockClear()
    mockQuery.mockResolvedValueOnce({ rows: [{ credentials: encrypted }] } as never)
    expect(await instanceStore.rotateMsGraphCredentialsSystem('ci', 'older', 'rotated')).toBe(false)
    expect(mockQuery).toHaveBeenCalledTimes(1)

    mockQuery.mockResolvedValueOnce({ rows: [{ credentials: encrypted }] } as never)
    mockQuery.mockResolvedValueOnce({ rowCount: 0 } as never)
    expect(await instanceStore.rotateMsGraphCredentialsSystem('ci', 'full', 'rotated')).toBe(false)
    expect(mockQuery.mock.calls[2]).toEqual([expect.stringContaining('AND credentials=$3'),
      ['ci', expect.any(Buffer), encrypted]])
    expect(mockQuery.mock.calls[2]![0]).toContain("provider='msgraph' AND connected")
    expect(mockQuery.mock.calls[2]![0]).toContain('msGraphChatOnly')

    mockQueryWithRLS.mockResolvedValueOnce({ rows: [{ credentials: encrypted }] } as never)
    mockQueryWithRLS.mockResolvedValueOnce({ rowCount: 1 } as never)
    expect(await createDbConnectorStore(key).rotateMsGraphCredentials('user', 'ci', 'full', 'rotated')).toBe(true)
    expect(mockQueryWithRLS.mock.calls[1]).toEqual(['user', expect.stringContaining("scope='user' AND user_id=$2"),
      ['ci', 'user', expect.any(Buffer), encrypted]])
  })

  describe('listForUser', () => {
    it('scopes in SQL to the caller — own user instances + their workspaces', async () => {
      // RLS is defense-in-depth, not the filter: a privileged DB role
      // bypasses RLS, so a WHERE-less read would leak every tenant's
      // connectors. The query must scope explicitly.
      const store = createConnectorInstanceStore(key)
      mockQueryWithRLS.mockResolvedValueOnce({
        rows: [fakeRow()],
        rowCount: 1,
      } as never)

      const rows = await store.listForUser('u_1')

      expect(rows).toHaveLength(1)
      expect(mockQueryWithRLS).toHaveBeenCalledTimes(1)
      const [calledUserId, sql, params] = mockQueryWithRLS.mock.calls[0] as [
        string,
        string,
        unknown[],
      ]
      expect(calledUserId).toBe('u_1')
      expect(sql).toContain('FROM connector_instance')
      expect(sql).toContain('WHERE')
      expect(sql).toContain("scope = 'user'")
      expect(sql).toContain("scope = 'workspace'")
      expect(sql).toContain('workspace_members')
      expect(params).toEqual(['u_1'])
    })
  })

  describe('listByUser / listByTeam', () => {
    it('listByUser filters to scope=user and owner', async () => {
      const store = createConnectorInstanceStore(key)
      mockQueryWithRLS.mockResolvedValueOnce({ rows: [], rowCount: 0 } as never)

      await store.listByUser('u_1', 'u_2')

      const [, sql, params] = mockQueryWithRLS.mock.calls[0] as [string, string, unknown[]]
      expect(sql).toContain("scope = 'user'")
      expect(sql).toContain('user_id = $1')
      expect(params).toEqual(['u_2'])
    })

    it('listByTeam filters to scope=team and workspace_id', async () => {
      const store = createConnectorInstanceStore(key)
      mockQueryWithRLS.mockResolvedValueOnce({ rows: [], rowCount: 0 } as never)

      await store.listByWorkspace('u_1', 'team_42')

      const [, sql, params] = mockQueryWithRLS.mock.calls[0] as [string, string, unknown[]]
      expect(sql).toContain("scope = 'workspace'")
      expect(sql).toContain('workspace_id = $1')
      expect(params).toEqual(['team_42'])
    })
  })

  describe('createUserInstance', () => {
    it('writes scope=user with workspace_id NULL and user_id set', async () => {
      const store = createConnectorInstanceStore(key)
      mockQueryWithRLS.mockResolvedValueOnce({
        rows: [fakeRow()],
        rowCount: 1,
      } as never)

      await store.createUserInstance({
        userId: 'u_1',
        provider: 'gcal',
        label: 'Primary Google',
      })

      const [calledUserId, sql, params] = mockQueryWithRLS.mock.calls[0] as [string, string, unknown[]]
      expect(calledUserId).toBe('u_1')
      expect(sql).toContain("VALUES ('user', $1, NULL,")
      // No credentials → credentials_type defaults to 'none' (migration 261).
      expect(params[7]).toBe('none')
      // Sensitivity defaults to 'internal' per spec.
      expect(params[9]).toBe('internal')
      // connected defaults to false.
      expect(params[10]).toBe(false)
    })

    it('encrypts credentials when provided', async () => {
      const store = createConnectorInstanceStore(key)
      mockQueryWithRLS.mockResolvedValueOnce({
        rows: [fakeRow()],
        rowCount: 1,
      } as never)

      await store.createUserInstance({
        userId: 'u_1',
        provider: 'github',
        label: 'GitHub',
        credentials: { client_id: 'x', client_secret: 'ghp_secret123' },
      })

      const [, , params] = mockQueryWithRLS.mock.calls[0] as [string, string, unknown[]]
      const stored = params[6] as Buffer
      expect(Buffer.isBuffer(stored)).toBe(true)
      // Confirm roundtrip: decrypting yields back the same credentials.
      const decoded = decryptCredentials(stored, key)
      expect(decoded).toEqual({ client_id: 'x', client_secret: 'ghp_secret123' })
      // Legacy oauth-shaped blob (no `type`) → credentials_type 'oauth'.
      expect(params[7]).toBe('oauth')
    })

    it('throws when credentials provided but no encryption key configured', async () => {
      const store = createConnectorInstanceStore(null)

      await expect(
        store.createUserInstance({
          userId: 'u_1',
          provider: 'github',
          label: 'GitHub',
          credentials: { client_id: 'x', client_secret: 'y' },
        }),
      ).rejects.toThrow(/CHANNEL_CREDENTIAL_KEY/)
    })

    it('respects explicit sensitivity override', async () => {
      const store = createConnectorInstanceStore(key)
      mockQueryWithRLS.mockResolvedValueOnce({
        rows: [fakeRow({ sensitivity: 'confidential' })],
        rowCount: 1,
      } as never)

      await store.createUserInstance({
        userId: 'u_1',
        provider: 'gmail',
        label: 'Gmail',
        sensitivity: 'confidential',
      })

      const [, , params] = mockQueryWithRLS.mock.calls[0] as [string, string, unknown[]]
      expect(params[9]).toBe('confidential')
    })

    it('allows the same (user, provider) to be inserted twice (multi-instance)', async () => {
      // No UNIQUE constraint on (user_id, provider) — the store doesn't
      // guard against duplicates. Two INSERTs should both succeed at the
      // store layer; DB-level enforcement is the RLS CHECK only.
      const store = createConnectorInstanceStore(key)
      mockQueryWithRLS
        .mockResolvedValueOnce({ rows: [fakeRow({ id: 'ci_a', label: 'Work Google' })], rowCount: 1 } as never)
        .mockResolvedValueOnce({ rows: [fakeRow({ id: 'ci_b', label: 'Personal Google' })], rowCount: 1 } as never)

      const a = await store.createUserInstance({ userId: 'u_1', provider: 'gcal', label: 'Work Google' })
      const b = await store.createUserInstance({ userId: 'u_1', provider: 'gcal', label: 'Personal Google' })

      expect(a.id).not.toBe(b.id)
      expect(mockQueryWithRLS).toHaveBeenCalledTimes(2)
    })
  })

  describe('createWorkspaceInstance', () => {
    it('writes scope=team with user_id NULL and workspace_id set', async () => {
      const store = createConnectorInstanceStore(key)
      mockQueryWithRLS.mockResolvedValueOnce({
        rows: [fakeRow({
          scope: 'workspace',
          userId: null,
          workspaceId: 'team_42',
          provider: 'github',
          label: 'Engineering GitHub',
          createdBy: 'u_admin',
        })],
        rowCount: 1,
      } as never)

      await store.createWorkspaceInstance({
        workspaceId: 'team_42',
        provider: 'github',
        label: 'Engineering GitHub',
        createdBy: 'u_admin',
      })

      const [calledUserId, sql, params] = mockQueryWithRLS.mock.calls[0] as [string, string, unknown[]]
      // RLS executes as the authorizing admin so ci_team_member evaluates correctly.
      expect(calledUserId).toBe('u_admin')
      expect(sql).toContain("VALUES ('workspace', NULL, $1,")
      // created_by last positional param.
      expect(params[11]).toBe('u_admin')
    })
  })

  describe('transferToWorkspace', () => {
    it('atomically converts scope=user → workspace, nulls user_id + ingest, and deletes grants', async () => {
      const store = createConnectorInstanceStore(key)
      mockQueryWithRLS.mockResolvedValueOnce({
        rows: [fakeRow({ scope: 'workspace', userId: null, workspaceId: 'ws_9', sensitivity: 'confidential' })],
        rowCount: 1,
      } as never)

      const result = await store.transferToWorkspace('u_1', 'ci_1', 'ws_9', 'confidential')

      expect(result?.scope).toBe('workspace')
      expect(mockQueryWithRLS).toHaveBeenCalledTimes(1)

      const [updUser, updSql, updParams] = mockQueryWithRLS.mock.calls[0] as [string, string, unknown[]]
      expect(updUser).toBe('u_1')
      expect(updSql).toContain("SET scope = 'workspace'")
      expect(updSql).toContain('user_id = NULL')
      expect(updSql).toContain('ingest_workspace_id = NULL')
      expect(updSql).toContain('cleared_grants AS')
      expect(updSql).toContain('DELETE FROM connector_grant')
      // Explicit ownership guard mirrors the RLS USING clause.
      expect(updSql).toContain("WHERE id = $1 AND scope = 'user' AND user_id = $4")
      expect(updParams).toEqual(['ci_1', 'ws_9', 'confidential', 'u_1'])

    })

    it('returns null and skips grant cleanup when the caller does not own the row', async () => {
      const store = createConnectorInstanceStore(key)
      // UPDATE matches 0 rows (non-owner / non-member / already workspace-scoped).
      mockQueryWithRLS.mockResolvedValueOnce({ rows: [], rowCount: 0 } as never)

      const result = await store.transferToWorkspace('intruder', 'ci_1', 'ws_9')

      expect(result).toBeNull()
      // The grant DELETE is guarded by the empty transferred CTE.
      expect(mockQueryWithRLS).toHaveBeenCalledTimes(1)
    })

    it('keeps the existing sensitivity (COALESCE) when none is passed', async () => {
      const store = createConnectorInstanceStore(key)
      mockQueryWithRLS.mockResolvedValueOnce({
        rows: [fakeRow({ scope: 'workspace', userId: null, workspaceId: 'ws_9' })],
        rowCount: 1,
      } as never)
      await store.transferToWorkspace('u_1', 'ci_1', 'ws_9')

      const [, sql, params] = mockQueryWithRLS.mock.calls[0] as [string, string, unknown[]]
      expect(sql).toContain('sensitivity = COALESCE($3::text, sensitivity)')
      expect(params[2]).toBeNull()
    })
  })

  describe('update', () => {
    it('builds a dynamic SET list from provided keys', async () => {
      const store = createConnectorInstanceStore(key)
      mockQueryWithRLS.mockResolvedValueOnce({
        rows: [fakeRow({ label: 'Renamed', sensitivity: 'confidential' })],
        rowCount: 1,
      } as never)

      await store.update('u_1', 'ci_1', { label: 'Renamed', sensitivity: 'confidential' })

      const [, sql, params] = mockQueryWithRLS.mock.calls[0] as [string, string, unknown[]]
      expect(sql).toContain('label = $1')
      expect(sql).toContain('sensitivity = $2')
      expect(sql).toContain('WHERE id = $3')
      expect(params).toEqual(['Renamed', 'confidential', 'ci_1'])
    })

    it('returns the current row as no-op when no updates provided', async () => {
      const store = createConnectorInstanceStore(key)
      mockQueryWithRLS.mockResolvedValueOnce({
        rows: [fakeRow()],
        rowCount: 1,
      } as never)

      const row = await store.update('u_1', 'ci_1', {})

      const [, sql] = mockQueryWithRLS.mock.calls[0] as [string, string, unknown[]]
      expect(sql).toContain('SELECT')
      expect(sql).not.toContain('UPDATE')
      expect(row?.id).toBe('ci_1')
    })

    it('encrypts credentials on update when provided', async () => {
      const store = createConnectorInstanceStore(key)
      mockQueryWithRLS.mockResolvedValueOnce({
        rows: [fakeRow()],
        rowCount: 1,
      } as never)

      await store.update('u_1', 'ci_1', {
        credentials: { client_id: 'x', client_secret: 'rotated' },
      })

      const [, sql, params] = mockQueryWithRLS.mock.calls[0] as [string, string, unknown[]]
      const stored = params[0] as Buffer
      expect(Buffer.isBuffer(stored)).toBe(true)
      expect(decryptCredentials(stored, key)).toEqual({
        client_id: 'x',
        client_secret: 'rotated',
      })
      // A credentials write always re-derives the discriminator column.
      expect(sql).toContain('credentials_type = $2')
      expect(params[1]).toBe('oauth')
    })

    it('writes the bearer type and guards rotation against a concurrent pairing', async () => {
      const store = createConnectorInstanceStore(key)
      const previous = encryptCredentials({ type: 'bearer', token: 'old' }, key)
      mockQueryWithRLS
        .mockResolvedValueOnce({ rows: [{ credentials: previous }], rowCount: 1 } as never)
        .mockResolvedValueOnce({ rows: [fakeRow({ credentialsType: 'bearer' })], rowCount: 1 } as never)

      const credentials = { type: 'bearer', token: 'rotated' } as const
      await store.update('u_1', 'ci_1', { credentials })

      expect(mockQueryWithRLS).toHaveBeenNthCalledWith(1, 'u_1',
        expect.stringContaining('SELECT credentials FROM connector_instance WHERE id = $1'), ['ci_1'])
      const [actor, sql, params] = mockQueryWithRLS.mock.calls[1] as [string, string, unknown[]]
      expect(actor).toBe('u_1')
      expect(sql).toContain('credentials = $2, credentials_type = $3')
      expect(sql).toContain('WHERE id = $4 AND credentials IS NOT DISTINCT FROM $1::bytea')
      expect(params).toEqual([previous, expect.any(Buffer), 'bearer', 'ci_1'])
      expect(decryptCredentials(params[1] as Buffer, key)).toEqual(credentials)
    })
  })

  describe('getAuthCredentials / getAuthCredentialsSystem', () => {
    it('reads without the connected filter and normalizes a typed blob (RLS-gated)', async () => {
      const store = createConnectorInstanceStore(key)
      const blob = encryptCredentials({ type: 'bearer', token: 't9' }, key)
      mockQueryWithRLS.mockResolvedValueOnce({ rows: [{ credentials: blob }], rowCount: 1 } as never)

      const out = await store.getAuthCredentials('u_1', 'ci_1')

      expect(out).toEqual({ type: 'bearer', token: 't9' })
      // The probe must read credentials of a not-yet-connected row.
      const [, sql] = mockQueryWithRLS.mock.calls[0] as [string, string, unknown[]]
      expect(sql).not.toContain('connected = true')
    })

    it('system variant stamps a legacy oauth-shaped blob with type oauth', async () => {
      const store = createConnectorInstanceStore(key)
      const blob = encryptCredentials({ client_id: 'a', client_secret: 'b' }, key)
      mockQuery.mockResolvedValueOnce({ rows: [{ credentials: blob }], rowCount: 1 } as never)

      expect(await store.getAuthCredentialsSystem('ci_1')).toEqual({
        type: 'oauth',
        client_id: 'a',
        client_secret: 'b',
      })
      const [sql] = mockQuery.mock.calls[0] as [string, unknown[]]
      expect(sql).not.toContain('connected = true')
    })

    it('returns null when the row has no credentials', async () => {
      const store = createConnectorInstanceStore(key)
      mockQuery.mockResolvedValueOnce({ rows: [{ credentials: null }], rowCount: 1 } as never)
      expect(await store.getAuthCredentialsSystem('ci_1')).toBeNull()
    })
  })

  describe('setConfig', () => {
    it('merges keys via jsonb concat', async () => {
      const store = createConnectorInstanceStore(key)
      mockQueryWithRLS.mockResolvedValueOnce({ rows: [], rowCount: 1 } as never)

      await store.setConfig('u_1', 'ci_1', { connectedEmail: 'new@example.com' })

      const [, sql, params] = mockQueryWithRLS.mock.calls[0] as [string, string, unknown[]]
      expect(sql).toContain("COALESCE(config, '{}') ||")
      expect(params[1]).toBe(JSON.stringify({ connectedEmail: 'new@example.com' }))
    })
  })

  it('keeps mailbox sync state and Teams grant mode server-owned through actor config patches', async () => {
    const db = new PGlite()
    try {
      await db.exec(`CREATE TABLE connector_instance (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), scope text, user_id text, workspace_id text,
        provider text, label text, connected_email text, url text, custom boolean, config jsonb,
        sensitivity text, connected boolean, ingestion_enabled boolean, ingest_workspace_id text,
        credentials bytea, credentials_type text, health_status text, last_error text, last_checked_at timestamptz,
        compartments text[], project_ids uuid[], created_by text, created_at timestamptz, updated_at timestamptz
      )`)
      mockQueryWithRLS.mockImplementation(async (_actor, sql, params) => await db.query(sql, params) as never)
      mockQuery.mockImplementation(async (sql, params) => {
        const result = await db.query(sql, params)
        return { ...result, rowCount: result.affectedRows } as never
      })
      const instances = createConnectorInstanceStore(key)
      const incoming = {
        provider: 'imap',
        label: 'Fixture inbox',
        config: { sendAsAliases: ['initial@example.test'], mailboxSync: { searchCoverage: { forged: true } } },
      }
      const personal = await instances.createUserInstance({ ...incoming, userId: 'u_1' })
      const workspace = await instances.createWorkspaceInstance({ ...incoming, workspaceId: 'w_1', createdBy: 'u_1' })
      for (const mailbox of [personal, workspace]) {
        expect(mailbox.config).toEqual({ sendAsAliases: ['initial@example.test'] })
      }
      const sync = { folders: {}, searchCoverage: { verified: true } }
      expect(await instances.setMailboxSyncStateSystem(personal.id, sync, null)).toBe(true)
      const legacyStore = createDbConnectorStore(key)
      const lifecycle = createConnectorLifecycleService({
        instanceStore: instances, legacyStore, registry: [], policy: { directoryInstall: 'reuse_primary' },
      })
      const config = await lifecycle.configure('u_1', { kind: 'instance', instanceId: personal.id }, {
        sendAsAliases: ['updated@example.test'], mailboxSync: { archiveResetToken: 'forged' },
      })
      expect(config).toEqual({ sendAsAliases: ['updated@example.test'], mailboxSync: sync })
      const { connectorRoutes } = await import('../../routes/connectors.js')
      const app = express()
      app.use(express.json())
      app.use((req, _res, next) => { req.userId = 'u_1'; next() })
      app.use('/api/connectors', connectorRoutes({ connectorStore: legacyStore, connectorInstanceStore: instances }))
      const response = await request(app).patch('/api/connectors/imap/config').send({
        sendAsAliases: ['primary@example.test'], mailboxSync: { searchCoverage: { forged: true } },
      }).expect(200)
      expect(response.body.config).toEqual({ sendAsAliases: ['primary@example.test'], mailboxSync: sync })
      await instances.setConfig('u_1', personal.id, { sendAsAliases: ['final@example.test'], mailboxSync: null })
      const teams = await instances.createUserInstance({ userId: 'u_1', provider: 'msgraph', label: 'Teams',
        connected: true, credentials: { client_id: 'msgraph_oauth', client_secret: 'archive-grant' },
        config: { msGraphChatOnly: true } })
      await request(app).patch('/api/connectors/msgraph/config').send({ msGraphChatOnly: false }).expect(200)
      await instances.update('u_1', teams.id, { configPatch: { msGraphChatOnly: false } })
      expect((await instances.get('u_1', teams.id))?.config.msGraphChatOnly).toBe(true)
      expect((await request(app).get('/api/connectors/msgraph/tools').expect(200)).body.tools).toEqual([])
      await instances.update('u_1', teams.id, { credentials: { client_id: 'msgraph_oauth', client_secret: 'full-grant' },
        configPatch: { msGraphChatOnly: false } })
      expect((await request(app).get('/api/connectors/msgraph/tools').expect(200)).body.tools.length).toBeGreaterThan(0)
      await instances.setConfig('u_1', personal.id, [] as never)
      expect((await instances.get('u_1', personal.id))?.config).toEqual({
        sendAsAliases: ['final@example.test'], mailboxSync: sync,
      })
    } finally {
      mockQuery.mockReset()
      mockQueryWithRLS.mockReset()
      await db.close()
    }
  })

  describe('getCredentials / getCredentialsSystem', () => {
    it('getCredentials goes through RLS and decrypts', async () => {
      const store = createConnectorInstanceStore(key)
      const { encryptCredentials } = await import('../channel-integrations.js')
      const encrypted = encryptCredentials(
        { client_id: 'x', client_secret: 'secret' } as unknown as import('../channel-integrations.js').ChannelCredentials,
        key,
      )
      mockQueryWithRLS.mockResolvedValueOnce({
        rows: [{ credentials: encrypted }],
        rowCount: 1,
      } as never)

      const creds = await store.getCredentials('u_1', 'ci_1')

      expect(creds).toEqual({ client_id: 'x', client_secret: 'secret' })
      const [, sql] = mockQueryWithRLS.mock.calls[0] as [string, string, unknown[]]
      expect(sql).toContain('connected = true')
    })

    it('getCredentialsSystem bypasses RLS via query()', async () => {
      const store = createConnectorInstanceStore(key)
      const { encryptCredentials } = await import('../channel-integrations.js')
      const encrypted = encryptCredentials(
        { client_id: 'x', client_secret: 'secret' } as unknown as import('../channel-integrations.js').ChannelCredentials,
        key,
      )
      mockQuery.mockResolvedValueOnce({
        rows: [{ credentials: encrypted }],
        rowCount: 1,
      } as never)

      const creds = await store.getCredentialsSystem('ci_1')

      expect(creds).toEqual({ client_id: 'x', client_secret: 'secret' })
      expect(mockQuery).toHaveBeenCalledTimes(1)
      expect(mockQueryWithRLS).not.toHaveBeenCalled()
    })

    it('returns null when the row has no credentials stored', async () => {
      const store = createConnectorInstanceStore(key)
      mockQueryWithRLS.mockResolvedValueOnce({
        rows: [{ credentials: null }],
        rowCount: 1,
      } as never)

      const creds = await store.getCredentials('u_1', 'ci_1')
      expect(creds).toBeNull()
    })

    it('returns null when no encryption key is configured', async () => {
      const store = createConnectorInstanceStore(null)
      mockQueryWithRLS.mockResolvedValueOnce({
        rows: [{ credentials: Buffer.from('fake-but-unreadable-without-key') }],
        rowCount: 1,
      } as never)

      const creds = await store.getCredentials('u_1', 'ci_1')
      expect(creds).toBeNull()
    })
  })

  describe('updateCredentialsSystem', () => {
    it('encrypts and persists the rotated tuple via query() — no RLS', async () => {
      const store = createConnectorInstanceStore(key)
      mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 1 } as never)

      await store.updateCredentialsSystem('ci_1', {
        client_id: 'fathom_oauth',
        client_secret: 'rotated-tuple',
      })

      expect(mockQuery).toHaveBeenCalledTimes(1)
      expect(mockQueryWithRLS).not.toHaveBeenCalled()
      const [, params] = mockQuery.mock.calls[0] as [string, unknown[]]
      const stored = params[1] as Buffer
      expect(Buffer.isBuffer(stored)).toBe(true)
      expect(decryptCredentials(stored, key)).toEqual({
        client_id: 'fathom_oauth',
        client_secret: 'rotated-tuple',
      })
    })

    it('throws when no encryption key is configured', async () => {
      const store = createConnectorInstanceStore(null)
      await expect(
        store.updateCredentialsSystem('ci_1', {
          client_id: 'fathom_oauth',
          client_secret: 'rotated-tuple',
        }),
      ).rejects.toThrow(/CHANNEL_CREDENTIAL_KEY/)
    })
  })

  describe('findByWorkspaceProviderSystem', () => {
    it('used by workers (KB sync) — returns first team instance for provider', async () => {
      const store = createConnectorInstanceStore(key)
      mockQuery.mockResolvedValueOnce({
        rows: [fakeRow({
          scope: 'workspace',
          userId: null,
          workspaceId: 'team_42',
          provider: 'github',
          label: 'Engineering GitHub',
        })],
        rowCount: 1,
      } as never)

      const inst = await store.findByWorkspaceProviderSystem('team_42', 'github')

      expect(inst?.provider).toBe('github')
      expect(inst?.scope).toBe('workspace')
      const [sql, params] = mockQuery.mock.calls[0] as [string, unknown[]]
      expect(sql).toContain("scope = 'workspace'")
      expect(sql).toContain('workspace_id = $1')
      expect(sql).toContain('provider = $2')
      expect(sql).toContain('LIMIT 1')
      expect(params).toEqual(['team_42', 'github'])
    })

    it('returns null when team has no instance for that provider', async () => {
      const store = createConnectorInstanceStore(key)
      mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 } as never)
      const inst = await store.findByWorkspaceProviderSystem('team_42', 'github')
      expect(inst).toBeNull()
    })
  })

  describe('findByUserProviderSystem', () => {
    it('returns all of a user\'s instances for a provider (multi-instance)', async () => {
      const store = createConnectorInstanceStore(key)
      mockQuery.mockResolvedValueOnce({
        rows: [
          fakeRow({ id: 'ci_a', label: 'Work Google' }),
          fakeRow({ id: 'ci_b', label: 'Personal Google' }),
        ],
        rowCount: 2,
      } as never)

      const rows = await store.findByUserProviderSystem('u_1', 'gcal')
      expect(rows).toHaveLength(2)
      expect(rows.map(r => r.label)).toEqual(['Work Google', 'Personal Google'])
    })
  })

  describe('listByWorkspaceSystem', () => {
    it('returns every team-native instance — used by the connector resolver', async () => {
      const store = createConnectorInstanceStore(key)
      mockQuery.mockResolvedValueOnce({
        rows: [
          fakeRow({ scope: 'workspace', userId: null, workspaceId: 't_1', provider: 'github', label: 'Engineering GitHub' }),
          fakeRow({ scope: 'workspace', userId: null, workspaceId: 't_1', provider: 'notion', label: 'Engineering Notion' }),
        ],
        rowCount: 2,
      } as never)

      const rows = await store.listByWorkspaceSystem('t_1')
      expect(rows).toHaveLength(2)
      const [sql] = mockQuery.mock.calls[0] as [string, unknown[]]
      expect(sql).toContain("scope = 'workspace'")
      expect(sql).toContain('workspace_id = $1')
    })
  })

  describe('listByUserSystem', () => {
    it('returns every user-scoped instance', async () => {
      const store = createConnectorInstanceStore(key)
      mockQuery.mockResolvedValueOnce({
        rows: [fakeRow()],
        rowCount: 1,
      } as never)

      await store.listByUserSystem('u_1')

      const [sql, params] = mockQuery.mock.calls[0] as [string, unknown[]]
      expect(sql).toContain("scope = 'user'")
      expect(sql).toContain('user_id = $1')
      expect(params).toEqual(['u_1'])
    })
  })

  describe('delete', () => {
    it('deletes through RLS and returns true when a row was removed', async () => {
      const store = createConnectorInstanceStore(key)
      mockQueryWithRLS.mockResolvedValueOnce({ rows: [], rowCount: 1 } as never)

      const ok = await store.delete('u_1', 'ci_1')
      expect(ok).toBe(true)
    })

    it('returns false when no row was removed', async () => {
      const store = createConnectorInstanceStore(key)
      mockQueryWithRLS.mockResolvedValueOnce({ rows: [], rowCount: 0 } as never)

      const ok = await store.delete('u_1', 'ci_1')
      expect(ok).toBe(false)
    })
  })

  describe('[COMP:integrations/connector-health] markHealth', () => {
    it('writes health only on a transition and returns whether it changed', async () => {
      const store = createConnectorInstanceStore(key)
      mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 1 } as never)

      const changed = await store.markHealth('ci_1', 'auth_failed', '401 Bad credentials')
      expect(changed).toBe(true)
      const [sql, params] = mockQuery.mock.calls[0] as [string, unknown[]]
      expect(sql).toContain('UPDATE connector_instance')
      expect(sql).toContain('health_status = $2')
      expect(sql).toContain('IS DISTINCT FROM')
      expect(params).toEqual(['ci_1', 'auth_failed', '401 Bad credentials'])
    })

    it('returns false when no row transitioned (idempotent success path)', async () => {
      const store = createConnectorInstanceStore(key)
      mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 } as never)
      expect(await store.markHealth('ci_1', 'ok')).toBe(false)
    })
  })

  describe('setMailboxSyncStateSystem', () => {
    it('uses requestedAt as a compare-and-set token and reports whether the cursor won', async () => {
      const store = createConnectorInstanceStore(key)
      const mailboxSync = {
        folders: {},
        backfill: { scope: 'all', requestedAt: '2026-08-21T01:00:00Z', status: 'running' },
      }
      mockQuery
        .mockResolvedValueOnce({ rows: [], rowCount: 1 } as never)
        .mockResolvedValueOnce({ rows: [], rowCount: 0 } as never)

      expect(await store.setMailboxSyncStateSystem(
        'ci_1',
        mailboxSync,
        '2026-08-20T01:00:00Z',
      )).toBe(true)
      const [sql, params] = mockQuery.mock.calls[0] as [string, unknown[]]
      expect(sql).toContain("config #>> '{mailboxSync,backfill,requestedAt}'")
      expect(sql).toContain('IS NOT DISTINCT FROM $3::text')
      expect(params).toEqual([
        'ci_1',
        JSON.stringify(mailboxSync),
        '2026-08-20T01:00:00Z',
      ])

      expect(await store.setMailboxSyncStateSystem('ci_1', mailboxSync, null)).toBe(false)
    })
  })

  describe('[COMP:integrations/connector-health] reconnect resets health', () => {
    it('update() with fresh credentials also clears auth_failed', async () => {
      const store = createConnectorInstanceStore(key)
      mockQueryWithRLS.mockResolvedValueOnce({ rows: [fakeRow()], rowCount: 1 } as never)

      await store.update('u_1', 'ci_1', {
        credentials: { type: 'oauth', client_id: '', client_secret: 'pat' },
      })
      const [, sql] = mockQueryWithRLS.mock.calls[0] as [string, string, unknown[]]
      expect(sql).toContain("health_status = 'ok'")
      expect(sql).toContain('last_error = NULL')
    })

    it('updateCredentialsSystem() clears auth_failed', async () => {
      const store = createConnectorInstanceStore(key)
      mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 1 } as never)

      await store.updateCredentialsSystem('ci_1', { type: 'oauth', client_id: '', client_secret: 'pat' })
      const [sql] = mockQuery.mock.calls[0] as [string, unknown[]]
      expect(sql).toContain("health_status = 'ok'")
      expect(sql).toContain('last_error = NULL')
    })
  })
})

import { describe, it, expect, vi, beforeEach } from 'vitest'
import express from 'express'
import request from 'supertest'

vi.mock('../../db/client.js', () => ({
  query: vi.fn(),
  queryWithRLS: vi.fn(),
  getPool: () => ({ query: profileQuery }),
}))

// verifyMembership now delegates to `resolveAssistantAccess` — the single access
// predicate (see [COMP:api/assistant-access]). It is one call, not a route-local
// membership join, so the gate is stubbed here instead of via queryWithRLS.
vi.mock('../../db/users.js', () => ({
  resolveAssistantAccess: vi.fn(),
}))

const profileQuery = vi.hoisted(() => vi.fn().mockResolvedValue({ rows: [] }))
const nativeExecution = vi.hoisted(() => vi.fn())
const sourceFactory = vi.hoisted(() => vi.fn())
vi.mock('../../application-platform/native-module-runtime.js', () => ({ resolveNativeApplicationModuleExecution: nativeExecution }))
vi.mock('../../application-platform/source-runtime.js', () => ({ getSharedConnectorSourceRuntimeFactory: () => sourceFactory }))

const mockVisibleConnectors = vi.hoisted(() => vi.fn())
vi.mock('../../connectors/usable-connectors.js', () => ({ listUsableWorkspaceConnectors: mockVisibleConnectors }))

const mockDiscoverCli = vi.fn()
vi.mock('../../mcp/cli-transport.js', () => ({
  discoverCliServer: (...args: unknown[]) => mockDiscoverCli(...args),
}))
const mockDiscoverMcp = vi.fn()
vi.mock('../../mcp/client.js', () => ({
  discoverMcpServer: (...args: unknown[]) => mockDiscoverMcp(...args),
}))

import { assistantRoutes } from '../assistants.js'
import { queryWithRLS } from '../../db/client.js'
import { resolveAssistantAccess } from '../../db/users.js'
import {
  ALL_EXACT_INSTANCE_GOVERNANCE_CONNECTOR_IDS,
  MULTI_INSTANCE_CONNECTOR_IDS,
} from '@use-brian/shared'

const mockQueryWithRLS = vi.mocked(queryWithRLS)
const mockAccess = vi.mocked(resolveAssistantAccess)

const connectorStore = { list: vi.fn() }
const assistantConnectorStore = { listForAssistant: vi.fn() }
const connectorInstanceStore = {
  listByWorkspaceSystem: vi.fn(),
  get: vi.fn(),
  getAuthCredentialsSystem: vi.fn(),
}
const connectorGrantStore = { listForTargetSystem: vi.fn() }
const mcpSettingsStore = { getPolicy: vi.fn(), setPolicy: vi.fn() }
const workspaceToolPolicyStore = {
  getPolicy: vi.fn(),
  setPolicy: vi.fn(),
  listForWorkspace: vi.fn(),
}
const workspaceStore = { getRole: vi.fn() }
const capabilityStore = { listActive: vi.fn<(id: string) => Promise<string[]>>() }

beforeEach(() => {
  mockVisibleConnectors.mockReset().mockResolvedValue([])
  mockQueryWithRLS.mockReset()
  connectorStore.list.mockReset().mockResolvedValue([])
  assistantConnectorStore.listForAssistant.mockReset().mockResolvedValue([])
  connectorInstanceStore.listByWorkspaceSystem.mockReset().mockResolvedValue([])
  connectorInstanceStore.get.mockReset().mockResolvedValue(null)
  connectorInstanceStore.getAuthCredentialsSystem.mockReset().mockResolvedValue(null)
  connectorGrantStore.listForTargetSystem.mockReset().mockResolvedValue([])
  mockDiscoverCli.mockReset().mockResolvedValue({ name: 'CLI', tools: [] })
  mockDiscoverMcp.mockReset().mockResolvedValue({ name: 'Custom MCP', tools: [] })
  capabilityStore.listActive.mockReset().mockResolvedValue([])
  mcpSettingsStore.getPolicy.mockReset().mockResolvedValue(null)
  mcpSettingsStore.setPolicy.mockReset().mockResolvedValue(undefined)
  workspaceToolPolicyStore.getPolicy.mockReset().mockResolvedValue(null)
  workspaceToolPolicyStore.setPolicy.mockReset().mockResolvedValue(undefined)
  workspaceToolPolicyStore.listForWorkspace.mockReset().mockResolvedValue([])
  workspaceStore.getRole.mockReset().mockResolvedValue('owner')
})

function makeApp(userId: string, settingsOverrides = {}) {
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    ;(req as unknown as { userId: string }).userId = userId
    next()
  })
  app.use(
    '/api/assistants',
    assistantRoutes({
      connectorStore: connectorStore as never,
      assistantConnectorStore: assistantConnectorStore as never,
      connectorInstanceStore: connectorInstanceStore as never,
      connectorGrantStore: connectorGrantStore as never,
      mcpSettingsStore: { ...mcpSettingsStore, ...settingsOverrides } as never,
      workspaceToolPolicyStore: workspaceToolPolicyStore as never,
      workspaceStore: workspaceStore as never,
      // Built-in primitive rows report `enabled` from the capability grant
      // (docs/architecture/features/builtin-primitives.md), so this handler
      // reads the store — an empty stub object is no longer sufficient.
      capabilityStore: capabilityStore as never,
    }),
  )
  return app
}

// verifyMembership resolves through the access predicate (one call, no
// queryWithRLS); the endpoint then runs a queryWithRLS for the assistant's
// workspace_id. Queue both per request.
function queueMembershipAndTeam(role: string, workspaceId: string | null) {
  mockAccess.mockResolvedValueOnce({
    assistant: { id: 'a-1', name: 'A', workspaceId },
    role,
  } as never)
  mockQueryWithRLS.mockResolvedValueOnce({
    rows: [{ workspace_id: workspaceId }],
    rowCount: 1,
  } as never) // team
}

describe('[COMP:routes/assistants-connector-scoping] GET /:assistantId/connectors workspace gate', () => {
  // Mirrors injectMcpTools's scoping gate (incidents 2026-06-01 / 2026-06-02 /
  // 2026-07-14): a workspace assistant's editor lists only team-native +
  // granted connectors — the viewer's personal ones are never even loaded,
  // whatever the workspace's member count.
  it("suppresses the viewer's personal connectors for a multi-member workspace", async () => {
    queueMembershipAndTeam('admin', 'ws-shared')
    connectorInstanceStore.listByWorkspaceSystem.mockResolvedValueOnce([
      { provider: 'github', label: 'Team Github', url: null, custom: false, connected: true },
    ])

    const res = await request(makeApp('u-admin')).get('/api/assistants/a-1/connectors')

    expect(res.status).toBe(200)
    // The fix: personal connectors are never even loaded for a workspace assistant.
    expect(connectorStore.list).not.toHaveBeenCalled()
    const connectors = res.body.connectors as Array<{ id: string; scope: string }>
    // Non-builtin rows: only the team-native one. Built-in primitives
    // (files) are synthesized in every response — asserted separately below.
    expect(connectors.filter((c) => c.scope !== 'builtin').map((c) => c.id)).toEqual(['github'])
    expect(connectors[0].scope).toBe('team-native')
  })

  it('lists workspace custom connectors under exact instance ids', async () => {
    queueMembershipAndTeam('admin', 'ws-shared')
    connectorInstanceStore.listByWorkspaceSystem.mockResolvedValueOnce([{
      id: 'custom-1', provider: '11111111-1111-4111-8111-111111111111',
      label: 'Team CRM', url: 'https://crm.example.com/mcp',
      custom: true, connected: true,
    }])

    const res = await request(makeApp('u-admin')).get('/api/assistants/a-1/connectors')

    expect(res.status).toBe(200)
    expect(res.body.connectors).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: '11111111-1111-4111-8111-111111111111:custom-1',
        providerId: '11111111-1111-4111-8111-111111111111',
        custom: true,
        instanceId: 'custom-1',
      }),
    ]))
  })

  it('does not expose internal WhatsApp channel instances as tool connectors', async () => {
    queueMembershipAndTeam('admin', 'ws-shared')
    connectorInstanceStore.listByWorkspaceSystem.mockResolvedValueOnce([
      { provider: 'whatsapp', label: 'WhatsApp', url: null, custom: false, connected: true },
      { provider: 'github', label: 'Team Github', url: null, custom: false, connected: true },
    ])

    const res = await request(makeApp('u-admin')).get('/api/assistants/a-1/connectors')

    expect(res.status).toBe(200)
    const ids = (res.body.connectors as Array<{ id: string }>).map((c) => c.id)
    expect(ids).toContain('github')
    expect(ids).not.toContain('whatsapp')
  })

  it('keeps AgentMail configuration on its owning Channel', async () => {
    queueMembershipAndTeam('admin', 'ws-shared')
    connectorInstanceStore.listByWorkspaceSystem.mockResolvedValueOnce([
      {
        id: 'inbox-1', provider: 'agentmail', label: 'hello@agentmail.to',
        connectedEmail: 'hello@agentmail.to', url: null, custom: false,
        connected: true, healthStatus: 'ok', createdAt: new Date('2026-08-14T00:00:00Z'),
      },
      { id: 'github-1', provider: 'github', label: 'Team Github', url: null, custom: false, connected: true },
    ])

    const res = await request(makeApp('u-admin')).get('/api/assistants/a-1/connectors')

    expect(res.status).toBe(200)
    const providers = (res.body.connectors as Array<{ id: string; providerId?: string }>)
      .map((connector) => connector.providerId ?? connector.id)
    expect(providers).toContain('github')
    expect(providers).not.toContain('agentmail')
  })

  it('suppresses personal connectors for a SOLO workspace too — exposure is the boundary (2026-07-14)', async () => {
    queueMembershipAndTeam('owner', 'ws-personal')
    connectorStore.list.mockResolvedValueOnce([
      { connectorId: 'gmail', name: 'Gmail', url: null, custom: false, connected: true },
    ])

    const res = await request(makeApp('u-owner')).get('/api/assistants/a-1/connectors')

    expect(res.status).toBe(200)
    // The old solo default base-loaded the owner's full personal set here.
    expect(connectorStore.list).not.toHaveBeenCalled()
    const gmail = (res.body.connectors as Array<{ id: string }>).find((c) => c.id === 'gmail')
    expect(gmail).toBeUndefined()
  })

  it('lists a connector exposed to the workspace with its connected account identity', async () => {
    queueMembershipAndTeam('owner', 'ws-personal')
    connectorGrantStore.listForTargetSystem.mockResolvedValueOnce([
      {
        grantedByUserId: 'u-owner',
        instance: {
          provider: 'gcal', label: 'Google Calendar', connectedEmail: 'calendar.owner@example.com',
          url: null, custom: false, connected: true,
        },
      },
    ])

    const res = await request(makeApp('u-owner')).get('/api/assistants/a-1/connectors')

    expect(res.status).toBe(200)
    const calendar = (res.body.connectors as Array<{
      id: string; name: string; connectedEmail?: string; scope: string
    }>).find(
      (c) => c.id === 'gcal',
    )
    expect(calendar).toMatchObject({
      name: 'Google Calendar',
      connectedEmail: 'calendar.owner@example.com',
      scope: 'team-grant',
    })
  })

  it('projects every shared CLI instance as a separate connector card', async () => {
    queueMembershipAndTeam('owner', 'ws-personal')
    connectorGrantStore.listForTargetSystem.mockResolvedValueOnce([
      {
        grantedByUserId: 'u-owner',
        instance: {
          id: 'cli-newer', provider: 'cli', label: 'Project calendar',
          url: null, custom: false, connected: true, config: {},
          createdAt: new Date('2026-07-03T00:00:00Z'),
        },
      },
      {
        grantedByUserId: 'u-teammate',
        instance: {
          id: 'cli-primary', provider: 'cli', label: 'Proton calendar',
          url: null, custom: false, connected: true, config: {},
          createdAt: new Date('2026-07-01T00:00:00Z'),
        },
      },
    ])

    const res = await request(makeApp('u-owner')).get('/api/assistants/a-1/connectors')

    expect(res.status).toBe(200)
    const cli = (res.body.connectors as Array<{
      id: string; providerId?: string; name: string; instanceId?: string
    }>).filter((connector) => connector.providerId === 'cli')
    expect(cli).toEqual([
      expect.objectContaining({
        id: 'cli:cli-primary', instanceId: 'cli-primary', name: 'Proton calendar',
      }),
      expect.objectContaining({
        id: 'cli:cli-newer', instanceId: 'cli-newer', name: 'Project calendar',
      }),
    ])
  })

  it('projects every connected instance for repeated providers with independent extra-account governance', async () => {
    queueMembershipAndTeam('owner', 'ws-personal')
    assistantConnectorStore.listForAssistant.mockResolvedValueOnce([
      { connectorId: 'gmail:gmail-work', enabled: false },
    ])
    connectorGrantStore.listForTargetSystem.mockResolvedValueOnce([
      ...[
        ['gmail', 'gmail-primary', 'Personal Gmail', '2026-07-01T00:00:00Z'],
        ['gmail', 'gmail-work', 'Work Gmail', '2026-07-02T00:00:00Z'],
        ['gcal', 'gcal-primary', 'Personal Calendar', '2026-07-01T00:00:00Z'],
        ['gcal', 'gcal-work', 'Work Calendar', '2026-07-02T00:00:00Z'],
        ['github', 'github-primary', 'GitHub - hinson', '2026-07-01T00:00:00Z'],
        ['github', 'github-work', 'GitHub - brian', '2026-07-02T00:00:00Z'],
      ] as const,
    ].map(([provider, id, label, createdAt]) => ({
      grantedByUserId: 'u-owner',
      instance: {
        id, provider, label, url: null, custom: false, connected: true,
        healthStatus: 'ok', createdAt: new Date(createdAt),
      },
    })))

    const res = await request(makeApp('u-owner')).get('/api/assistants/a-1/connectors')

    expect(res.status).toBe(200)
    const rows = (res.body.connectors as Array<{
      id: string; providerId?: string; instanceId?: string; name: string; enabled: boolean
    }>).filter((connector) => ['gmail', 'gcal', 'github'].includes(connector.providerId ?? connector.id))
    expect(rows).toHaveLength(6)
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'gmail', providerId: 'gmail', instanceId: 'gmail-primary', name: 'Personal Gmail', enabled: true }),
      expect.objectContaining({ id: 'gmail:gmail-work', providerId: 'gmail', instanceId: 'gmail-work', name: 'Work Gmail', enabled: false }),
      expect.objectContaining({ id: 'gcal', providerId: 'gcal', instanceId: 'gcal-primary', name: 'Personal Calendar' }),
      expect.objectContaining({ id: 'gcal:gcal-work', providerId: 'gcal', instanceId: 'gcal-work', name: 'Work Calendar' }),
      expect.objectContaining({ id: 'github', providerId: 'github', instanceId: 'github-primary', name: 'GitHub - hinson' }),
      expect.objectContaining({ id: 'github:github-work', providerId: 'github', instanceId: 'github-work', name: 'GitHub - brian' }),
    ]))
  })

  it('automatically projects two cards for every assistant-configured multi-instance connector', async () => {
    queueMembershipAndTeam('owner', 'ws-personal')
    const providers = [...MULTI_INSTANCE_CONNECTOR_IDS].sort()
    const assistantConfiguredProviders = providers.filter((provider) => provider !== 'agentmail')
    connectorGrantStore.listForTargetSystem.mockResolvedValueOnce(
      providers.flatMap((provider) => [0, 1].map((index) => ({
        grantedByUserId: 'u-owner',
        instance: {
          id: `${provider}-${index + 1}`,
          provider,
          label: `${provider} ${index + 1}`,
          connectedEmail: `${provider}-${index + 1}@example.com`,
          url: null,
          custom: false,
          connected: true,
          healthStatus: 'ok',
          createdAt: new Date(`2026-07-0${index + 1}T00:00:00Z`),
        },
      }))),
    )

    const res = await request(makeApp('u-owner')).get('/api/assistants/a-1/connectors')

    expect(res.status).toBe(200)
    const rows = (res.body.connectors as Array<{ id: string; providerId?: string }>)
      .filter((connector) => connector.providerId && MULTI_INSTANCE_CONNECTOR_IDS.has(connector.providerId))
    expect(rows).toHaveLength(assistantConfiguredProviders.length * 2)
    for (const provider of assistantConfiguredProviders) {
      const ids = rows
        .filter((connector) => connector.providerId === provider)
        .map((connector) => connector.id)
      const primaryId = ALL_EXACT_INSTANCE_GOVERNANCE_CONNECTOR_IDS.has(provider)
        ? `${provider}:${provider}-1`
        : provider
      expect(ids).toEqual([primaryId, `${provider}:${provider}-2`])
    }
  })

  it('projects every winning-grantor IMAP mailbox as a separately governed top-level connector', async () => {
    queueMembershipAndTeam('owner', 'ws-personal')
    connectorGrantStore.listForTargetSystem.mockResolvedValueOnce([
      {
        grantedByUserId: 'u-owner',
        instance: {
          id: 'imap-newer', provider: 'imap', label: 'Newer label', connectedEmail: 'newer@example.com',
          url: null, custom: false, connected: true, healthStatus: 'ok',
          createdAt: new Date('2026-07-03T00:00:00Z'),
        },
      },
      {
        grantedByUserId: 'u-owner',
        instance: {
          id: 'imap-primary', provider: 'imap', label: 'Primary label', connectedEmail: 'primary@example.com',
          url: null, custom: false, connected: true, healthStatus: 'ok',
          createdAt: new Date('2026-07-01T00:00:00Z'),
        },
      },
      {
        // A later member's same-provider grant stays shadowed, matching the
        // runtime's one-grantor-per-provider precedence.
        grantedByUserId: 'u-teammate',
        instance: {
          id: 'imap-teammate', provider: 'imap', label: 'Teammate', connectedEmail: 'teammate@example.com',
          url: null, custom: false, connected: true, healthStatus: 'ok',
          createdAt: new Date('2026-07-02T00:00:00Z'),
        },
      },
    ])

    const res = await request(makeApp('u-owner')).get('/api/assistants/a-1/connectors')

    expect(res.status).toBe(200)
    const imap = (res.body.connectors as Array<{
      id: string
      providerId?: string
      name: string
      scope: string
      instanceId?: string
    }>).filter((connector) => connector.providerId === 'imap')
    expect(imap).toEqual([
      expect.objectContaining({
        id: 'imap:imap-primary', providerId: 'imap', instanceId: 'imap-primary',
        name: 'primary@example.com', scope: 'team-grant',
      }),
      expect.objectContaining({
        id: 'imap:imap-newer', providerId: 'imap', instanceId: 'imap-newer',
        name: 'newer@example.com', scope: 'team-grant',
      }),
    ])
  })

  it('does not advertise a later grantor when the winning IMAP grantor needs reconnect', async () => {
    queueMembershipAndTeam('owner', 'ws-personal')
    connectorGrantStore.listForTargetSystem.mockResolvedValueOnce([
      {
        grantedByUserId: 'u-owner',
        instance: {
          id: 'imap-dead', provider: 'imap', label: 'owner@example.com',
          url: null, custom: false, connected: true, healthStatus: 'auth_failed',
          createdAt: new Date('2026-07-01T00:00:00Z'),
        },
      },
      {
        grantedByUserId: 'u-teammate',
        instance: {
          id: 'imap-shadowed', provider: 'imap', label: 'teammate@example.com',
          url: null, custom: false, connected: true, healthStatus: 'ok',
          createdAt: new Date('2026-07-02T00:00:00Z'),
        },
      },
    ])

    const res = await request(makeApp('u-owner')).get('/api/assistants/a-1/connectors')

    expect(res.status).toBe(200)
    expect((res.body.connectors as Array<{ providerId?: string }>).some((connector) => connector.providerId === 'imap')).toBe(false)
  })

  it('synthesizes a built-in row (Workspace Files) with no backing connector row, reporting the capability grant', async () => {
    queueMembershipAndTeam('admin', 'ws-shared')
    // No instances, no grants, no personal connectors — the built-in must
    // still appear (it has no row in ANY source; the route synthesizes it).
    // `enabled` is the `files` capability grant, which this assistant holds.
    // See docs/architecture/features/builtin-primitives.md.
    capabilityStore.listActive.mockResolvedValueOnce(['files'])
    const res = await request(makeApp('u-admin')).get('/api/assistants/a-1/connectors')

    expect(res.status).toBe(200)
    const files = (
      res.body.connectors as Array<{ id: string; scope: string; connected: boolean; enabled: boolean; custom: boolean }>
    ).find((c) => c.id === 'files')
    expect(files).toBeDefined()
    expect(files?.scope).toBe('builtin')
    expect(files?.connected).toBe(true)
    expect(files?.enabled).toBe(true)
    expect(files?.custom).toBe(false)
  })

  it('reports a built-in row as OFF when the assistant lacks the capability', async () => {
    queueMembershipAndTeam('admin', 'ws-shared')
    capabilityStore.listActive.mockResolvedValueOnce([])
    const res = await request(makeApp('u-admin')).get('/api/assistants/a-1/connectors')

    const files = (res.body.connectors as Array<{ id: string; enabled: boolean }>).find((c) => c.id === 'files')
    // Still listed (so its per-tool policy stays reachable), but off.
    expect(files).toBeDefined()
    expect(files?.enabled).toBe(false)
  })

  it('applies a stored per-assistant enabled=false to the synthesized built-in row', async () => {
    queueMembershipAndTeam('admin', 'ws-shared')
    assistantConnectorStore.listForAssistant.mockResolvedValueOnce([
      { connectorId: 'files', enabled: false },
    ])

    const res = await request(makeApp('u-admin')).get('/api/assistants/a-1/connectors')

    expect(res.status).toBe(200)
    const files = (res.body.connectors as Array<{ id: string; enabled: boolean }>).find(
      (c) => c.id === 'files',
    )
    expect(files?.enabled).toBe(false)
  })

  it('loads personal connectors for a workspace-less personal assistant', async () => {
    queueMembershipAndTeam('owner', null) // no workspace
    connectorStore.list.mockResolvedValueOnce([
      { connectorId: 'notion', name: 'Notion', url: null, custom: false, connected: true },
    ])

    const res = await request(makeApp('u-owner')).get('/api/assistants/a-1/connectors')

    expect(res.status).toBe(200)
    expect(connectorStore.list).toHaveBeenCalledWith('u-owner')
    const ids = (res.body.connectors as Array<{ id: string }>).map((c) => c.id)
    expect(ids).toContain('notion')
  })
})

describe('[COMP:routes/assistants-connector-scoping] account-bound connector governance routes', () => {
  function expose(provider: string, ids: string[], userId = 'u-owner') {
    const grants = ids.map((id, index) => ({ grantedByUserId: userId, instance: {
      id, provider, connected: true, scope: 'user', userId, createdAt: new Date(index),
    } }))
    connectorGrantStore.listForTargetSystem.mockResolvedValue(grants)
    return grants
  }

  it.each(['gcal', 'gcal:extra'])('shows the applicable %s Calendar setting read-only to a cleared teammate', async key => {
    mockAccess.mockResolvedValue({ assistant: { id: 'a-1', workspaceId: 'ws-1' }, role: 'owner' } as never)
    const grants = expose('gcal', ['primary', 'extra'], 'u-grantor')
    mockVisibleConnectors.mockResolvedValue(grants)
    mcpSettingsStore.getPolicy.mockImplementation(async ({ userId, assistantId, serverName }: {
      userId: string; assistantId: string; serverName: string
    }) => ({ policy: userId === 'u-grantor' && assistantId === 'a-1' && serverName === key ? 'block' : 'allow' }))
    const app = makeApp('u-member')
    const path = `/api/assistants/a-1/connectors/${encodeURIComponent(key)}/tools`
    const read = await request(app).get(path)
    expect(read.status).toBe(200)
    expect(read.body.readOnly).toBe(true)
    const tool = read.body.tools.find((row: { name: string }) => row.name === 'googleCalendarCreateEvent')
    expect(tool.effectivePolicy).toBe('block')
    expect(tool.appPolicy).toBeUndefined()
    expect(tool.assistantPolicy).toBeUndefined()
    const write = await request(app).post(`${path}/policy`).send({ serverName: key, toolName: tool.name, policy: 'allow' })
    expect(write.status).toBe(403)
    expect(mcpSettingsStore.setPolicy).not.toHaveBeenCalled()
    mockVisibleConnectors.mockResolvedValue([])
    mcpSettingsStore.getPolicy.mockClear()
    expect((await request(app).get(path)).status).toBe(404)
    expect((await request(app).post(`${path}/policy`).send({ serverName: key, toolName: tool.name, policy: 'allow' })).status).toBe(404)
    expect(mcpSettingsStore.getPolicy).not.toHaveBeenCalled()
  })

  it('batches tool picker overrides for app, exact instance and provider fallback', async () => {
    expose('github', ['base', 'work'])
    queueMembershipAndTeam('owner', 'ws-1')
    const getPolicies = vi.fn(async () => [
      { assistantId: '00000000-0000-0000-0000-000000000000', serverName: 'github', toolName: 'githubSearchRepositories', policy: 'ask' },
      { assistantId: 'a-1', serverName: 'github:work', toolName: 'githubSearchRepositories', policy: 'allow' },
      { assistantId: 'a-1', serverName: 'github', toolName: 'githubSearchRepositories', policy: 'block' },
      { assistantId: 'a-1', serverName: 'github', toolName: 'githubGetRepository', policy: 'block' },
    ])
    const response = await request(makeApp('u-owner', { getPolicies }))
      .get('/api/assistants/a-1/connectors/github%3Awork/tools')
    expect(response.status).toBe(200)
    expect(response.body.tools).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'githubSearchRepositories', appPolicy: 'ask', assistantPolicy: 'allow', effectivePolicy: 'ask' }),
      expect.objectContaining({ name: 'githubGetRepository', appPolicy: 'allow', assistantPolicy: 'block', effectivePolicy: 'block' }),
    ]))
    expect(getPolicies).toHaveBeenCalledExactlyOnceWith({
      userId: 'u-owner', toolNames: expect.arrayContaining(['githubSearchRepositories', 'githubGetRepository']),
      scopes: [
        { assistantId: '00000000-0000-0000-0000-000000000000', serverName: 'github' },
        { assistantId: 'a-1', serverName: 'github:work' },
        { assistantId: 'a-1', serverName: 'github' },
      ],
    })
    expect(mcpSettingsStore.getPolicy).not.toHaveBeenCalled()
  })

  it('reads and writes L2 policy under the instance id while L1 stays canonical', async () => {
    expose('imap', ['mailbox-1'])
    mockAccess.mockResolvedValue({
      assistant: { id: 'a-1', name: 'A', workspaceId: 'ws-1' },
      role: 'owner',
    } as never)
    mcpSettingsStore.getPolicy.mockImplementation(async (params: {
      assistantId: string; serverName: string; toolName: string
    }) => (
      params.assistantId === 'a-1'
      && params.serverName === 'imap:mailbox-1'
      && params.toolName === 'imapSendMessage'
        ? { policy: 'block' }
        : null
    ))

    const listed = await request(makeApp('u-owner'))
      .get('/api/assistants/a-1/connectors/imap%3Amailbox-1/tools')
    expect(listed.status).toBe(200)
    expect(listed.body).toMatchObject({ serverName: 'imap:mailbox-1', providerId: 'imap' })
    expect(listed.body.tools).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'imapSendMessage', assistantPolicy: 'block', effectivePolicy: 'block' }),
    ]))
    expect(mcpSettingsStore.getPolicy).toHaveBeenCalledWith(expect.objectContaining({
      assistantId: '00000000-0000-0000-0000-000000000000',
      serverName: 'imap',
      toolName: 'imapSendMessage',
    }))
    expect(mcpSettingsStore.getPolicy).toHaveBeenCalledWith(expect.objectContaining({
      assistantId: 'a-1', serverName: 'imap:mailbox-1', toolName: 'imapSendMessage',
    }))

    const updated = await request(makeApp('u-owner'))
      .post('/api/assistants/a-1/connectors/imap%3Amailbox-1/tools/policy')
      .send({ serverName: 'imap', toolName: 'imapSendMessage', policy: 'allow' })
    expect(updated.status).toBe(200)
    expect(mcpSettingsStore.setPolicy).toHaveBeenCalledWith(expect.objectContaining({
      assistantId: 'a-1',
      serverName: 'imap:mailbox-1',
      toolName: 'imapSendMessage',
      policy: 'allow',
    }))
  })

  it('uses exact instance policy keys for every official multi-account provider', async () => {
    expose('github', ['primary', 'github-work'])
    mockAccess.mockResolvedValue({
      assistant: { id: 'a-1', name: 'A', workspaceId: 'ws-1' },
      role: 'owner',
    } as never)
    mcpSettingsStore.getPolicy.mockImplementation(async (params: {
      assistantId: string; serverName: string; toolName: string
    }) => (
      params.assistantId === 'a-1'
      && params.serverName === 'github:github-work'
      && params.toolName === 'githubCreateIssue'
        ? { policy: 'block' }
        : null
    ))

    const listed = await request(makeApp('u-owner'))
      .get('/api/assistants/a-1/connectors/github%3Agithub-work/tools')
    expect(listed.status).toBe(200)
    expect(listed.body).toMatchObject({ serverName: 'github:github-work', providerId: 'github' })
    expect(listed.body.tools).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'githubCreateIssue', assistantPolicy: 'block', effectivePolicy: 'block' }),
    ]))

    const updated = await request(makeApp('u-owner'))
      .post('/api/assistants/a-1/connectors/github%3Agithub-work/tools/policy')
      .send({ serverName: 'github', toolName: 'githubCreateIssue', policy: 'allow' })
    expect(updated.status).toBe(200)
    expect(mcpSettingsStore.setPolicy).toHaveBeenCalledWith(expect.objectContaining({
      assistantId: 'a-1', serverName: 'github:github-work', toolName: 'githubCreateIssue', policy: 'allow',
    }))
  })
})

describe('[COMP:routes/assistants-connector-scoping] CLI instance governance routes', () => {
  it('discovers the selected authorized CLI instance and composes L1/L2 policy', async () => {
    mockAccess.mockResolvedValue({
      assistant: { id: 'a-1', name: 'A', workspaceId: 'ws-1' },
      role: 'owner',
    } as never)
    const instance = {
      id: 'cli-1', scope: 'user', userId: 'u-owner', workspaceId: null,
      provider: 'cli', label: 'Proton calendar', connected: true,
      config: { cwd: '/tmp' },
    }
    connectorGrantStore.listForTargetSystem.mockResolvedValue([{ grantedByUserId: 'u-owner', instance }])
    connectorInstanceStore.getAuthCredentialsSystem.mockResolvedValue({
      type: 'cli', binaryPath: '/usr/bin/node', args: ['/tmp/proton.js'],
    })
    mockDiscoverCli.mockResolvedValue({
      name: 'Proton calendar',
      tools: [{ name: 'listEvents', description: 'Read calendar events' }],
    })
    mcpSettingsStore.getPolicy.mockImplementation(async (params: { assistantId: string }) => (
      params.assistantId === 'a-1' ? { policy: 'block' } : { policy: 'allow' }
    ))

    const res = await request(makeApp('u-owner'))
      .get('/api/assistants/a-1/connectors/cli%3Acli-1/tools')

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      serverName: 'Proton calendar', providerId: 'cli', instanceId: 'cli-1',
      tools: [{
        name: 'listEvents', classification: 'read', appPolicy: 'allow',
        assistantPolicy: 'block', effectivePolicy: 'block',
      }],
    })
    expect(mockDiscoverCli).toHaveBeenCalledWith(expect.objectContaining({
      binaryPath: '/usr/bin/node', args: ['/tmp/proton.js'], cwd: '/tmp',
    }), 'Proton calendar')

    const updated = await request(makeApp('u-owner'))
      .post('/api/assistants/a-1/connectors/cli%3Acli-1/tools/policy')
      .send({ serverName: 'Proton calendar', toolName: 'listEvents', policy: 'ask' })
    expect(updated.status).toBe(200)
    expect(mcpSettingsStore.setPolicy).toHaveBeenCalledWith(expect.objectContaining({
      assistantId: 'a-1',
      userId: 'u-owner',
      serverName: 'Proton calendar',
      toolName: 'listEvents',
      policy: 'ask',
    }))
  })
})

describe('[COMP:routes/assistants-connector-scoping] custom instance tool discovery', () => {
  it.each(['qualified', 'pending', 'revoked during discovery', 'native access denied', 'missing runtime'])(
    '[COMP:api/external-source-access] binds protected discovery to member, assistant and instance (%s)', async status => {
      queueMembershipAndTeam('owner', 'ws-1')
      const provider = '11111111-1111-4111-8111-111111111111'
      const instance = {
        id: 'mcp-1', scope: 'workspace', workspaceId: 'ws-1', provider, custom: true, connected: true,
        label: 'Operations', url: 'https://operations.example/mcp',
      }
      connectorInstanceStore.listByWorkspaceSystem.mockResolvedValue([instance])
      connectorInstanceStore.getAuthCredentialsSystem.mockResolvedValue({ type: 'bearer', token: 'fixture-token' })
      mockVisibleConnectors.mockResolvedValue([{ instance }])
      profileQuery.mockResolvedValueOnce({ rows: [{}] })
      const execution = { security: { provenance: null } }
      const discover = vi.fn().mockResolvedValue({ name: instance.label, tools: [{ name: 'listRecords', description: 'List records' }] })
      const assertCurrent = vi.fn()
      if (status === 'revoked during discovery') assertCurrent.mockRejectedValue(new Error('revoked'))
      nativeExecution.mockReset().mockResolvedValue(execution)
      if (status === 'native access denied') nativeExecution.mockRejectedValue(new Error('denied'))
      sourceFactory.mockReset().mockResolvedValue(status === 'missing runtime' ? null : { discover, assertCurrent })
      if (status === 'pending') sourceFactory.mockRejectedValue(new Error('pending'))
      const result = await request(makeApp('u-owner')).get(`/api/assistants/a-1/connectors/${provider}%3Amcp-1/tools`)
      expect(profileQuery).toHaveBeenCalledWith(expect.stringContaining('original_connector_instance_id'), ['ws-1','mcp-1'])
      expect(nativeExecution).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u-owner' }), 'ws-1', 'a-1')
      expect(mockDiscoverMcp).not.toHaveBeenCalled()
      expect(result.headers['cache-control']).toContain('no-store')
      expect(JSON.stringify(result.body)).not.toContain('fixture-token')
      if (status !== 'qualified') {
        expect(result.status).toBe(403)
        expect(result.body).toMatchObject({ signedDiscovery: true })
        expect(result.body.tools).toBeUndefined()
        return
      }
      expect(result.status).toBe(200)
      expect(sourceFactory).toHaveBeenCalledWith(expect.objectContaining({
        workspaceId: 'ws-1', instanceId: 'mcp-1', execution, headers: 'instance',
      }))
      // Credentials are resolved once by the runtime after native admission.
      expect(connectorInstanceStore.getAuthCredentialsSystem).not.toHaveBeenCalled()
      expect(discover).toHaveBeenCalledWith(instance.label)
      expect(assertCurrent).toHaveBeenCalledOnce()
      expect(result.body.tools).toMatchObject([{ name:'listRecords' }])
    })
  it('withholds an unsigned catalog if a review is created during discovery', async () => {
    queueMembershipAndTeam('owner', 'ws-1')
    const provider = '11111111-1111-4111-8111-111111111111'
    connectorInstanceStore.listByWorkspaceSystem.mockResolvedValue([{
      id: 'mcp-1', scope: 'workspace', workspaceId: 'ws-1', provider, custom: true, connected: true,
      label: 'Operations', url: 'https://operations.example/mcp',
    }])
    mockDiscoverMcp.mockImplementationOnce(async () => {
      profileQuery.mockResolvedValueOnce({ rows: [{}] })
      return { name: 'Operations', tools: [{ name: 'privateCatalog', description: 'Read a record' }] }
    })
    const result = await request(makeApp('u-owner')).get(`/api/assistants/a-1/connectors/${provider}%3Amcp-1/tools`)
    expect(result.status).toBeGreaterThanOrEqual(400)
    expect(result.body.tools).toBeUndefined()
    expect(mockDiscoverMcp).toHaveBeenCalledOnce()
  })
  it('discovers an exact custom HTTP instance granted to the workspace', async () => {
    queueMembershipAndTeam('owner', 'ws-1')
    const instance = {
      id: 'mcp-1', scope: 'user', userId: 'u-grantor', workspaceId: null,
      provider: '11111111-1111-4111-8111-111111111111',
      label: 'Granted CRM', url: 'https://crm.example.com/mcp',
      custom: true, connected: true, config: {},
    }
    mockVisibleConnectors.mockResolvedValue([{ instance }])
    connectorGrantStore.listForTargetSystem.mockResolvedValue([{ grantedByUserId: 'u-grantor', instance }])
    connectorStore.list.mockResolvedValue([{
      id: 'mcp-1', connectorId: instance.provider, name: 'Viewer copy',
      url: 'https://wrong.example.com/mcp', custom: true, connected: true,
    }])
    connectorInstanceStore.getAuthCredentialsSystem.mockResolvedValue(null)
    mockDiscoverMcp.mockResolvedValue({
      name: 'Granted CRM',
      tools: [{ name: 'read_customer', description: 'Read a customer record.' }],
    })

    const res = await request(makeApp('u-owner')).get(
      '/api/assistants/a-1/connectors/11111111-1111-4111-8111-111111111111%3Amcp-1/tools',
    )

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      serverName: 'Granted CRM',
      tools: [expect.objectContaining({ name: 'read_customer', classification: 'read' })],
    })
    expect(mockDiscoverMcp).toHaveBeenCalledWith(
      'https://crm.example.com/mcp',
      'Granted CRM',
      {}, expect.any(Function),
    )
    expect(connectorInstanceStore.getAuthCredentialsSystem).toHaveBeenCalledWith('mcp-1')

    mockAccess.mockResolvedValueOnce({
      assistant: { id: 'a-1', name: 'A', workspaceId: 'ws-1' },
      role: 'owner',
    } as never)
    const updated = await request(makeApp('u-owner'))
      .post('/api/assistants/a-1/connectors/11111111-1111-4111-8111-111111111111%3Amcp-1/tools/policy')
      .send({ serverName: 'Granted CRM', toolName: 'read_customer', policy: 'block' })
    expect(updated.status).toBe(403)
    expect(mcpSettingsStore.setPolicy).not.toHaveBeenCalled()
  })

  it('writes workspace-owned CLI policy to the exact workspace governance id', async () => {
    mockAccess.mockResolvedValue({
      assistant: { id: 'a-1', name: 'A', workspaceId: 'ws-1' },
      role: 'owner',
    } as never)
    connectorInstanceStore.listByWorkspaceSystem.mockResolvedValue([{
      id: 'cli-team', scope: 'workspace', workspaceId: 'ws-1',
      provider: 'cli', label: 'Team CLI', connected: true,
    }])

    const updated = await request(makeApp('u-owner'))
      .post('/api/assistants/a-1/connectors/cli%3Acli-team/tools/policy')
      .send({ serverName: 'Team CLI', toolName: 'read_data', policy: 'block' })

    expect(updated.status).toBe(200)
    expect(workspaceToolPolicyStore.setPolicy).toHaveBeenCalledWith(expect.objectContaining({
      workspaceId: 'ws-1',
      serverName: 'cli:cli-team',
      toolName: 'read_data',
      policy: 'block',
      updatedBy: 'u-owner',
    }))
    expect(mcpSettingsStore.setPolicy).not.toHaveBeenCalled()
  })

  it('rejects workspace-wide dynamic policy writes from ordinary members', async () => {
    mockAccess.mockResolvedValue({
      assistant: { id: 'a-1', name: 'A', workspaceId: 'ws-1' },
      role: 'member',
    } as never)
    connectorInstanceStore.listByWorkspaceSystem.mockResolvedValue([{
      id: 'cli-team', scope: 'workspace', workspaceId: 'ws-1',
      provider: 'cli', label: 'Team CLI', connected: true,
    }])
    workspaceStore.getRole.mockResolvedValue('member')

    const updated = await request(makeApp('u-member'))
      .post('/api/assistants/a-1/connectors/cli%3Acli-team/tools/policy')
      .send({ serverName: 'Team CLI', toolName: 'read_data', policy: 'allow' })

    expect(updated.status).toBe(403)
    expect(workspaceToolPolicyStore.setPolicy).not.toHaveBeenCalled()
    expect(mcpSettingsStore.setPolicy).not.toHaveBeenCalled()
  })
})

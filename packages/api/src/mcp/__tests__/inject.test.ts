/**
 * Entrypoint capability surfaces (M3 WP5): the behavior suite written
 * against the retired injector, run through the production surface
 * (`mcp/surface.ts`, via `surface-harness.ts`). Covers the fail-soft
 * contract (a connector-store error degrades to an empty result rather than
 * throwing), the no-connectors result, the provider `describe()` tables the
 * drift sweep reads, the descriptor-lifecycle size accessor, and every
 * connector family's lanes, policy, grants, auth threading and fold.
 * Component tag: [COMP:api/mcp-surface].
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createConfirmationResolver, type ToolConfirmationRequest } from '@use-brian/agent-runtime/mcp/types.js'
import { instanceToolSuffix } from '../tool-names.js'

/** Canonical store rows always carry explicit General or labelled audience arrays. */
function explicitConnectorBindings<T extends object>(rows: T[]) {
  return rows.map(row => ({ compartments: [], projectIds: [], ...row,
    ...('instance' in row ? { instance: { compartments: [], projectIds: [], ...(row.instance as object) } } : {}),
  }))
}

// Built-in connector injectors resolve their OAuth app creds via
// getConnectorConfig and no-op when none are configured — default to
// undefined so the no-connector path is inert regardless of the runner's
// process.env. The Google multi-account suite overrides per test.
const getConnectorConfig = vi.fn<(provider: string) => { clientId: string; clientSecret: string } | undefined>()
  .mockReturnValue(undefined)
vi.mock('../../connector-config.js', () => ({
  getConnectorConfig: (provider: string) => getConnectorConfig(provider),
}))

// Google API client — the multi-account suite needs token refresh and
// Calendar enrichment to be observable without the network. Everything else
// keeps the real (unreached) implementation.
const refreshGoogleAccessToken = vi.fn(
  async (refreshToken: string, _clientId: string, _clientSecret: string) => `access-${refreshToken}`,
)
const createCalendarEvent = vi.fn(async (_token: string, _event: unknown, _id: string, _updates: unknown) => ({ id: 'event-created' }))
const getCalendarEvent = vi.fn(
  async (_token: string, eventId: string, _calendarId: string) => ({ id: eventId, summary: 'Planning' }),
)
const getDriveFileContentWithMetadata = vi.fn(async (_token: string, _fileId: string, _mime?: string) => ({
  file: {
    id: 'drive-file-1', name: 'Renewal playbook',
    mimeType: 'application/vnd.google-apps.document', version: '128',
    modifiedTime: '2026-08-10T08:30:00.000Z',
  },
  content: 'Renewals require finance approval.',
}))
const sendGmailMessage = vi.fn(async (_token: string, _params: unknown) => ({
  id: 'gmail-message-1',
  threadId: 'gmail-thread-1',
}))
vi.mock('../../google/client.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  refreshGoogleAccessToken: (refreshToken: string, clientId: string, clientSecret: string) =>
    refreshGoogleAccessToken(refreshToken, clientId, clientSecret),
  createCalendarEvent: (token: string, event: unknown, id: string, updates: unknown) => createCalendarEvent(token, event, id, updates),
  getCalendarEvent: (token: string, eventId: string, calendarId: string) =>
    getCalendarEvent(token, eventId, calendarId),
  getDriveFileContentWithMetadata: (token: string, fileId: string, mime?: string) =>
    getDriveFileContentWithMetadata(token, fileId, mime),
  sendGmailMessage: (token: string, params: unknown) => sendGmailMessage(token, params),
}))

const enqueueGDriveLazyEnrichment = vi.fn(async (_input: unknown) => ({ enqueued: true, jobId: 'job-1' }))
vi.mock('../../db/gdrive-enrichment-store.js', () => ({
  enqueueGDriveLazyEnrichment: (input: unknown) => enqueueGDriveLazyEnrichment(input),
}))

type CatalogPolicyStub = {
  configured: boolean
  syncScope: string | null
  status: string | null
  selectedFolders: Array<{ id: string; name: string }>
  allowed: boolean
}
type CatalogRuntimeStub = Omit<CatalogPolicyStub, 'allowed'>
const getGDriveCatalogReadPolicy = vi.fn<(input: unknown) => Promise<CatalogPolicyStub>>(async () => ({
  configured: false, syncScope: null, status: null, selectedFolders: [], allowed: true,
}))
const getGDriveCatalogRuntimeScope = vi.fn<(input: unknown) => Promise<CatalogRuntimeStub>>(async () => ({
  configured: false, syncScope: null, status: null, selectedFolders: [],
}))
const listGDriveCatalogFiles = vi.fn<(input: unknown) => Promise<Array<Record<string, unknown>>>>(async () => [])
vi.mock('../../db/gdrive-catalog-store.js', () => ({
  getGDriveCatalogReadPolicy: (input: unknown) => getGDriveCatalogReadPolicy(input),
  getGDriveCatalogRuntimeScope: (input: unknown) => getGDriveCatalogRuntimeScope(input),
  listGDriveCatalogFiles: (input: unknown) => listGDriveCatalogFiles(input),
}))

// Custom remote MCP discovery / calls — stubbed so the tests never hit the
// network. Discovery returns a tiny server; tests that don't connect a custom
// MCP simply never invoke it.
const discoverMcpServer = vi.fn()
const callRemoteMcpTool = vi.fn()
vi.mock('../client.js', () => ({
  discoverMcpServer: (...args: unknown[]) => discoverMcpServer(...args),
  callRemoteMcpTool: (...args: unknown[]) => callRemoteMcpTool(...args),
}))

const discoverCliServer = vi.fn()
const callCliMcpTool = vi.fn()
vi.mock('../cli-transport.js', () => ({
  discoverCliServer: (...args: unknown[]) => discoverCliServer(...args),
  callCliMcpTool: (...args: unknown[]) => callCliMcpTool(...args),
}))

// Microsoft Graph transport. The injector builds the client eagerly but only
// resolves an access token lazily (on tool execute), so capturing the resolver
// is the only way to assert WHICH instance's credentials a workspace-overlaid
// msgraph connector binds to — without a network call. The tool factory reads
// the client's methods lazily too, so a bare object is a sufficient stand-in.
const msGraphTokenResolvers: Array<() => Promise<string>> = []
vi.mock('../../msgraph/client.js', () => ({
  createMsGraphClient: (opts: { getAccessToken: () => Promise<string> }) => {
    msGraphTokenResolvers.push(opts.getAccessToken)
    return {}
  },
}))

import { composeForTest, discoverSources } from './surface-harness.js'
import { createDescriptorLifecycle, descriptorLifecycleSize } from '../descriptors.js'
import { PROVIDER_MODULES } from '../providers/index.js'
import { createRemoteMcpSession, type RemoteMcpInstance } from '../providers/remote-mcp.js'

/** Tools each connector's provider `describe()` reports (the runtime surface the drift sweep reads). */
const DESCRIBED_TOOLS_BY_CONNECTOR: Record<string, string[]> = {}
for (const descriptor of Object.values(PROVIDER_MODULES).flatMap((provider) => provider.describe())) {
  (DESCRIBED_TOOLS_BY_CONNECTOR[descriptor.connectorId] ??= []).push(descriptor.name)
}
import { createGoogleDriveTools } from '@use-brian/core/tools/base/google-drive.js'
import { createGmailTools } from '@use-brian/core/tools/base/google-gmail.js'
import { createGoogleMapsTools } from '@use-brian/core/tools/base/google-maps.js'
import { createSearchConsoleTools } from '@use-brian/core/tools/base/gsc.js'
import { OFFICIAL_CONNECTOR_TOOLS } from '@use-brian/shared/builtin-connectors'
import { packSearchConsoleCredentials } from '../../gsc/client.js'
import { buildUnavailableCapabilitiesPrompt } from '../../routes/route-helpers.js'
import { packMsGraphTokens } from '../../msgraph/token.js'
import { packGoogleRefreshCredential } from '../../google/client.js'

function settingsStoreStub() {
  // Generous stub — the no-connector path touches few of these, but
  // returning safe defaults keeps the test resilient to internal calls.
  return new Proxy(
    {},
    { get: (_target, key) => vi.fn().mockResolvedValue(key === 'getPolicies' ? [] : undefined) },
  )
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'debug').mockImplementation(() => {})
  // Reset only the discovery stubs.
  discoverMcpServer.mockReset()
  callRemoteMcpTool.mockReset()
  discoverCliServer.mockReset()
  callCliMcpTool.mockReset()
  getGDriveCatalogReadPolicy.mockReset()
  getGDriveCatalogReadPolicy.mockResolvedValue({
    configured: false, syncScope: null, status: null, selectedFolders: [], allowed: true,
  })
  getGDriveCatalogRuntimeScope.mockReset()
  getGDriveCatalogRuntimeScope.mockResolvedValue({
    configured: false, syncScope: null, status: null, selectedFolders: [],
  })
  listGDriveCatalogFiles.mockReset()
  listGDriveCatalogFiles.mockResolvedValue([])
})

describe('[COMP:api/mcp-surface] composeSurfaceCapabilities', () => {
  it('degrades to an empty result without throwing when the connector store errors', async () => {
    const tools = new Map()
    const result = await composeForTest({
      userId: 'u-1',
      assistantId: 'a-1',
      tools,
      connectorStore: { list: vi.fn().mockRejectedValue(new Error('db down')) } as never,
      settingsStore: settingsStoreStub() as never,
    })
    expect(typeof result.enrichConfirmation).toBe('function')
    expect(Array.isArray(result.unavailable)).toBe(true)
    expect(result.searchableSources).toEqual([])
    expect(tools.size).toBe(0)
  })

  it('returns a valid McpInjectionResult when the user has no connectors', async () => {
    const result = await composeForTest({
      userId: 'u-1',
      assistantId: 'a-1',
      tools: new Map(),
      connectorStore: { list: vi.fn().mockResolvedValue([]) } as never,
      settingsStore: settingsStoreStub() as never,
    })
    expect(typeof result.enrichConfirmation).toBe('function')
    expect(Array.isArray(result.unavailable)).toBe(true)
    expect(result.searchableSources).toEqual([])
    // enrichConfirmation is an identity pass-through when no enrichers wired
    const input = { a: 1 }
    expect(await result.enrichConfirmation('someTool', input)).toEqual(input)
  })
})

describe('[COMP:api/mcp-surface] KB write-tool exposure gate', () => {
  type KbSource = { id: string; repo: string; sourceType: 'github' | 'local'; writeAccess?: boolean | null }

  function kbStoreStub(sources: KbSource[]) {
    return {
      hasEntriesForAssistant: vi.fn().mockResolvedValue(true),
      listSourcesForAssistant: vi.fn().mockResolvedValue(sources),
    } as never
  }

  const repoWriterStub = {
    commitEntryUpdate: vi.fn(),
    commitEntryCreate: vi.fn(),
  }

  async function inject(params: {
    sources: KbSource[]
    allowKnowledgeWrites?: boolean
    withWriter?: boolean
    keepBuiltinsDirect?: boolean
    withCaptureRule?: boolean
  }) {
    const tools = new Map()
    const targetSourceId = params.sources[0]?.id ?? null
    const knowledgeCaptureRuleStore = {
      listEnabledForWorkspace: vi.fn().mockResolvedValue(
        params.withCaptureRule === false
          ? []
          : [{
              id: 'rule-1', workspaceId: 'ws-1', name: 'Pricing research',
              matchPhrases: ['pricing'], instructions: 'Capture verified pricing changes.',
              targetSourceId, pathPrefix: '', defaultSensitivity: 'internal', enabled: true,
              createdBy: 'u-1', createdAt: new Date(), updatedAt: new Date(),
            }],
      ),
    }
    const result = await composeForTest({
      userId: 'u-1',
      assistantId: 'a-1',
      tools,
      connectorStore: { list: vi.fn().mockResolvedValue([]) } as never,
      settingsStore: settingsStoreStub() as never,
      knowledgeStore: kbStoreStub(params.sources),
      knowledgeRepoWriter: params.withWriter === false ? undefined : (repoWriterStub as never),
      allowKnowledgeWrites: params.allowKnowledgeWrites,
      knowledgeCaptureRuleStore: knowledgeCaptureRuleStore as never,
      knowledgeCaptureText: 'latest pricing research',
      assistantTeamId: 'ws-1',
      keepBuiltinsDirect: params.keepBuiltinsDirect ?? true,
    })
    return { tools, result }
  }

  const WRITABLE: KbSource[] = [{ id: 's1', repo: 'acme/kb', sourceType: 'github', writeAccess: true }]
  const READ_ONLY: KbSource[] = [{ id: 's1', repo: 'acme/kb', sourceType: 'github', writeAccess: null }]
  const LOCAL: KbSource[] = [{ id: 'local1', repo: '/srv/kb', sourceType: 'local', writeAccess: null }]

  it('exposes updateKnowledgeEntry on an interactive surface with a writable source', async () => {
    const { tools, result } = await inject({ sources: WRITABLE, allowKnowledgeWrites: true })
    expect([...tools.keys()]).toContain('updateKnowledgeEntry')
    expect([...tools.keys()]).toContain('addKnowledgeEntry')
    expect(result.knowledgeCapturePrompt).toContain('Pricing research')
    expect(result.unavailable.join(' ')).not.toContain('knowledge base editing')
  })

  it('treats a local source as writable without a GitHub capability probe', async () => {
    const { tools, result } = await inject({ sources: LOCAL, allowKnowledgeWrites: true })
    expect([...tools.keys()]).toContain('updateKnowledgeEntry')
    expect(result.unavailable.join(' ')).not.toContain('GitHub token')
  })

  it('keeps write tools out on non-interactive surfaces (default), with no unavailable advert', async () => {
    const { tools, result } = await inject({ sources: WRITABLE })
    expect([...tools.keys()]).not.toContain('updateKnowledgeEntry')
    expect([...tools.keys()]).not.toContain('addKnowledgeEntry')
    expect([...tools.keys()]).toContain('searchKnowledge')
    // The capability doesn't exist on this surface by design — advertising
    // it as "unavailable" would invite the model to promise it.
    expect(result.unavailable.join(' ')).not.toContain('knowledge base editing')
  })

  it('keeps interactive assistants read-only when no capture category matches', async () => {
    const { tools, result } = await inject({
      sources: WRITABLE,
      allowKnowledgeWrites: true,
      withCaptureRule: false,
    })
    expect([...tools.keys()]).not.toContain('addKnowledgeEntry')
    expect([...tools.keys()]).not.toContain('updateKnowledgeEntry')
    expect(result.knowledgeCapturePrompt).toBeUndefined()
    expect(result.unavailable.join(' ')).not.toContain('knowledge capture')
  })

  it('reports a precise read-only reason when no source is writable', async () => {
    const { tools, result } = await inject({ sources: READ_ONLY, allowKnowledgeWrites: true })
    expect([...tools.keys()]).not.toContain('updateKnowledgeEntry')
    const line = result.unavailable.find((u) => u.includes('knowledge capture category'))
    expect(line).toBeDefined()
    expect(line).toContain('read-only')
    expect(line).toContain('acme/kb')
  })

  it('reports the matched category as unavailable when the writer port is absent', async () => {
    const { result } = await inject({ sources: WRITABLE, allowKnowledgeWrites: true, withWriter: false })
    const line = result.unavailable.find((u) => u.includes('knowledge capture category'))
    expect(line).toContain('read-only')
  })

  it('keeps write tools out of the mcp_search index when gated (closed world)', async () => {
    const denied = await inject({ sources: WRITABLE, allowKnowledgeWrites: false, keepBuiltinsDirect: false })
    const deniedSearch = denied.tools.get('mcp_search')
    expect(deniedSearch).toBeDefined()
    const deniedHits = await deniedSearch!.execute({ query: 'update knowledge entry' }, {} as never)
    expect(JSON.stringify(deniedHits.data)).not.toContain('updateKnowledgeEntry')

    const allowed = await inject({ sources: WRITABLE, allowKnowledgeWrites: true, keepBuiltinsDirect: false })
    const allowedSearch = allowed.tools.get('mcp_search')
    const allowedHits = await allowedSearch!.execute({ query: 'update knowledge entry' }, {} as never)
    expect(JSON.stringify(allowedHits.data)).toContain('updateKnowledgeEntry')
  })
})

describe('[COMP:api/mcp-surface] workspace connector-scoping gate', () => {
  // Regression guard for the 2026-06-01 cross-member leak and the 2026-07-14
  // cross-workspace leak: NO workspace assistant may load the workspace
  // owner's personal connectors as its base tool set — exposure
  // (connector_grant) is the injection boundary in every workspace, solo
  // included. The base `connectorStore.list(userId)` load is the leak source,
  // so we assert whether it is called per assistant context.

  function listSpy() {
    return vi.fn().mockResolvedValue([])
  }

  it('workspace assistant (any member count): does NOT load the owner-personal connector base', async () => {
    const list = listSpy()
    await composeForTest({
      userId: 'owner-1',
      assistantId: 'a-1',
      tools: new Map(),
      connectorStore: { list } as never,
      settingsStore: settingsStoreStub() as never,
      assistantTeamId: 'ws-any',
    })
    expect(list).not.toHaveBeenCalled()
  })

  it('no workspace (personal assistant): loads the connector base', async () => {
    const list = listSpy()
    await composeForTest({
      userId: 'u-1',
      assistantId: 'a-1',
      tools: new Map(),
      connectorStore: { list } as never,
      settingsStore: settingsStoreStub() as never,
    })
    expect(list).toHaveBeenCalledWith('u-1')
  })
})

describe('[COMP:api/mcp-surface] granted custom MCP overlay', () => {
  // Regression: a user-scoped CUSTOM remote MCP shared to a shared workspace
  // via a connector_grant was silently dropped (the grant overlay only
  // re-injected known built-in providers). For a shared workspace the
  // owner-personal base load is suppressed, so the grant is the only source —
  // it must be discovered and surfaced through mcp_search / mcp_call.
  it('discovers and injects a user-scoped custom MCP granted to a shared workspace', async () => {
    discoverMcpServer.mockResolvedValueOnce({
      name: 'My MCP',
      tools: [{ name: 'doThing', description: 'does a thing', inputSchema: { type: 'object', properties: {} } }],
    })
    const tools = new Map()
    const connectorGrantStore = {
      listForTargetSystem: vi.fn().mockResolvedValue(explicitConnectorBindings([
        {
          grantedByUserId: 'grantor-1',
          instance: {
            id: 'ci-mcp', scope: 'user', userId: 'grantor-1', workspaceId: null,
            provider: 'mcp-uuid-123', label: 'My MCP', url: 'http://localhost:8770/mcp',
            custom: true, connected: true, config: {}, sensitivity: 'internal',
          },
        },
      ])),
    }
    const isEnabled = vi.fn().mockResolvedValue(true)

    await composeForTest({
      userId: 'owner-1',
      assistantId: 'a-1',
      tools,
      connectorStore: { list: vi.fn().mockResolvedValue([]) } as never,
      settingsStore: settingsStoreStub() as never,
      connectorGrantStore: connectorGrantStore as never,
      assistantConnectorStore: { isEnabled } as never,
      assistantTeamId: 'ws-shared',
    })
    await discoverSources(tools, 'My MCP')

    // The granted custom MCP was discovered by URL...
    expect(discoverMcpServer).toHaveBeenCalledWith('http://localhost:8770/mcp', 'My MCP', {})
    // ...and surfaced through the unified search pair. (Both would be absent if
    // the grant were dropped — no other source exists for this workspace.)
    expect(tools.has('mcp_search')).toBe(true)
    expect(tools.has('mcp_call')).toBe(true)
    expect(isEnabled).toHaveBeenCalledWith('a-1', 'mcp-uuid-123:ci-mcp', 'mcp-uuid-123')
  })

  it('does not relabel a custom source that collides with an official connector id', async () => {
    discoverMcpServer.mockResolvedValueOnce({
      name: 'gcal',
      tools: [{ name: 'lookupShift', description: 'looks up a work shift', inputSchema: { type: 'object' } }],
    })
    const result = await composeForTest({
      userId: 'u-1',
      assistantId: 'a-1',
      tools: new Map(),
      connectorStore: {
        list: vi.fn().mockResolvedValue([{
          id: 'ci-custom', connectorId: 'custom-1', name: 'gcal',
          url: 'http://localhost:8773/mcp', connected: true, custom: true,
          createdAt: new Date(0), updatedAt: new Date(0),
        }]),
      } as never,
      settingsStore: settingsStoreStub() as never,
    })

    expect(result.searchableSources).toContain('gcal')
    expect(result.searchableSources).not.toContain('Google Calendar')
    expect(result.routineCalendarTools?.size??0).toBe(0)
  })

  it('restricts a custom MCP search index to pinned workflow tool names', async () => {
    callRemoteMcpTool.mockResolvedValueOnce('customer found')
    discoverMcpServer.mockResolvedValueOnce({
      name: 'CRM MCP',
      tools: [
        { name: 'readCustomer', description: 'Read a customer', inputSchema: { type: 'object' } },
        { name: 'deleteCustomer', description: 'Delete a customer', inputSchema: { type: 'object' } },
      ],
    })
    const tools = new Map()
    const result = await composeForTest({
      userId: 'owner-1',
      assistantId: 'a-1',
      tools,
      connectorStore: { list: vi.fn().mockResolvedValue([]) } as never,
      settingsStore: settingsStoreStub() as never,
      connectorGrantStore: {
        listForTargetSystem: vi.fn().mockResolvedValue(explicitConnectorBindings([{
          grantedByUserId: 'grantor-1',
          instance: {
            id: 'ci-crm', provider: 'mcp-crm', label: 'CRM MCP',
            url: 'http://localhost:8772/mcp', custom: true, connected: true, config: {},
          },
        }])),
      } as never,
      assistantTeamId: 'ws-shared',
      restrictSearchToToolNames: ['readCustomer'],
    })

    expect(result.restrictedSearchToolNames).toEqual(['readCustomer'])
    const search = tools.get('mcp_search') as { execute: (i: unknown, c: unknown) => Promise<{ data: unknown }> }
    const hits = await search.execute({ query: 'customer', limit: 8 }, {} as never)
    expect(JSON.stringify(hits.data)).toContain('readCustomer')
    expect(JSON.stringify(hits.data)).not.toContain('deleteCustomer')
    const call = tools.get('mcp_call') as { execute: (i: unknown, c: unknown) => Promise<unknown> }
    await call.execute({ server: 'CRM MCP', tool: 'readCustomer', args: { id: 'cust-1' } }, {} as never)
    expect(callRemoteMcpTool).toHaveBeenCalledWith(
      'http://localhost:8772/mcp',
      'readCustomer',
      { id: 'cust-1' },
      undefined,
    )
  })

  it('skips a disconnected granted custom MCP', async () => {
    const tools = new Map()
    const connectorGrantStore = {
      listForTargetSystem: vi.fn().mockResolvedValue(explicitConnectorBindings([
        {
          grantedByUserId: 'grantor-1',
          instance: {
            id: 'ci-mcp', provider: 'mcp-uuid-456', label: 'Down MCP',
            url: 'http://localhost:8771/mcp', custom: true, connected: false, config: {},
          },
        },
      ])),
    }
    await composeForTest({
      userId: 'owner-1', assistantId: 'a-1', tools,
      connectorStore: { list: vi.fn().mockResolvedValue([]) } as never,
      settingsStore: settingsStoreStub() as never,
      connectorGrantStore: connectorGrantStore as never,
      assistantTeamId: 'ws-shared',
    })
    expect(discoverMcpServer).not.toHaveBeenCalled()
    expect(tools.has('mcp_call')).toBe(false)
  })
})

describe('[COMP:api/mcp-surface] granted CLI MCP overlay', () => {
  it('discovers each exposed CLI instance only when selected', async () => {
    discoverCliServer.mockImplementation(async (_params, name) => ({
      name,
      url: `stdio://${name}`,
      tools: [{ name: `read${name.replace(/\W/g, '')}`, description: `Read from ${name}`, inputSchema: { type: 'object' } }],
    }))
    const instances = [
      { id: 'cli-1', provider: 'cli', label: 'Test Filesystem', connected: true, config: {}, updatedAt: new Date(0) },
      { id: 'cli-2', provider: 'cli', label: 'Project Filesystem', connected: true, config: {}, updatedAt: new Date(0) },
    ]
    const tools = new Map()
    const connectorGrantStore = {
      listForTargetSystem: vi.fn().mockResolvedValue(explicitConnectorBindings(instances.map((instance) => ({
        grantedByUserId: 'grantor-1',
        instance,
      })))),
    }
    const connectorInstanceStore = {
      listByWorkspaceSystem: vi.fn().mockResolvedValue(explicitConnectorBindings([])),
      getAuthCredentialsSystem: vi.fn(async (id: string) => ({
        type: 'cli', binaryPath: '/usr/bin/node', args: [`/tmp/${id}.js`],
      })),
    }

    await composeForTest({
      userId: 'owner-1', assistantId: 'a-1', tools,
      connectorStore: { list: vi.fn().mockResolvedValue([]) } as never,
      settingsStore: settingsStoreStub() as never,
      connectorGrantStore: connectorGrantStore as never,
      connectorInstanceStore: connectorInstanceStore as never,
      assistantTeamId: 'ws-shared',
    })
    await discoverSources(tools, 'Test Filesystem')
    expect(discoverCliServer).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'Test Filesystem')
    await discoverSources(tools, 'Project Filesystem')

    expect(discoverCliServer).toHaveBeenCalledTimes(2)
    expect(discoverCliServer).toHaveBeenCalledWith(expect.anything(), 'Test Filesystem')
    expect(discoverCliServer).toHaveBeenCalledWith(expect.anything(), 'Project Filesystem')
    expect(tools.has('mcp_search')).toBe(true)
    expect(tools.has('mcp_call')).toBe(true)
  })

  it('matches pinned CLI tools by persisted legacy MCP names', async () => {
    callCliMcpTool.mockResolvedValueOnce('local customer found')
    discoverCliServer.mockResolvedValueOnce({
      name: 'Local CRM',
      url: 'stdio://Local CRM',
      tools: [
        { name: 'readLocalCustomer', description: 'Read a local customer', inputSchema: { type: 'object' } },
        { name: 'deleteLocalCustomer', description: 'Delete a local customer', inputSchema: { type: 'object' } },
      ],
    })
    const tools = new Map()
    const result = await composeForTest({
      userId: 'owner-1', assistantId: 'a-1', tools,
      connectorStore: { list: vi.fn().mockResolvedValue([]) } as never,
      settingsStore: settingsStoreStub() as never,
      connectorGrantStore: {
        listForTargetSystem: vi.fn().mockResolvedValue(explicitConnectorBindings([{
          grantedByUserId: 'grantor-1',
          instance: {
            id: 'cli-local', provider: 'cli', label: 'Local CRM',
            connected: true, config: {}, updatedAt: new Date(0),
          },
        }])),
      } as never,
      connectorInstanceStore: {
        listByWorkspaceSystem: vi.fn().mockResolvedValue(explicitConnectorBindings([])),
        getAuthCredentialsSystem: vi.fn().mockResolvedValue({
          type: 'cli', binaryPath: '/usr/bin/node', args: ['/tmp/local-crm.js'],
        }),
      } as never,
      assistantTeamId: 'ws-shared',
      restrictSearchToToolNames: ['mcp_Local_CRM_readLocalCustomer'],
      keepDynamicToolsDirect: true,
    })

    expect(result.restrictedSearchToolNames).toEqual(['mcp_Local_CRM_readLocalCustomer'])
    const search = tools.get('mcp_search') as { execute: (i: unknown, c: unknown) => Promise<{ data: unknown }> }
    const hits = await search.execute({ query: 'local customer', limit: 8 }, {} as never)
    expect(JSON.stringify(hits.data)).toContain('readLocalCustomer')
    expect(JSON.stringify(hits.data)).not.toContain('deleteLocalCustomer')
    expect(tools.has('readLocalCustomer')).toBe(true)
    expect(tools.has('mcp_Local_CRM_readLocalCustomer')).toBe(true)
    const call = tools.get('mcp_call') as { execute: (i: unknown, c: unknown) => Promise<unknown> }
    await call.execute({ server: 'Local CRM', tool: 'readLocalCustomer', args: { id: 'cust-2' } }, {} as never)
    expect(callCliMcpTool).toHaveBeenCalledWith(
      expect.objectContaining({ binaryPath: '/usr/bin/node' }),
      'readLocalCustomer',
      { id: 'cust-2' },
    )
    const legacy = tools.get('mcp_Local_CRM_readLocalCustomer') as {
      execute: (i: unknown, c: unknown) => Promise<unknown>
    }
    await legacy.execute({ id: 'cust-3' }, {} as never)
    expect(callCliMcpTool).toHaveBeenLastCalledWith(
      expect.objectContaining({ binaryPath: '/usr/bin/node' }),
      'readLocalCustomer',
      { id: 'cust-3' },
    )
  })

  it('skips only the CLI instance disabled for this assistant', async () => {
    discoverCliServer.mockImplementation(async (_params, name) => ({
      name,
      url: `stdio://${name}`,
      tools: [{ name: `read${name}`, description: 'Read data', inputSchema: { type: 'object' } }],
    }))
    const instances = [
      { id: 'cli-disabled-1', provider: 'cli', label: 'One', connected: true, config: {}, updatedAt: new Date(0) },
      { id: 'cli-enabled-2', provider: 'cli', label: 'Two', connected: true, config: {}, updatedAt: new Date(0) },
    ]
    const isEnabled = vi.fn(async (_assistantId: string, governanceId: string) => governanceId !== 'cli:cli-disabled-1')
    const tools = new Map()

    await composeForTest({
      userId: 'owner-1', assistantId: 'a-1', tools,
      connectorStore: { list: vi.fn().mockResolvedValue([]) } as never,
      settingsStore: settingsStoreStub() as never,
      assistantConnectorStore: { isEnabled } as never,
      connectorGrantStore: {
        listForTargetSystem: vi.fn().mockResolvedValue(explicitConnectorBindings(instances.map((instance) => ({
          grantedByUserId: 'grantor-1', instance,
        })))),
      } as never,
      connectorInstanceStore: {
        listByWorkspaceSystem: vi.fn().mockResolvedValue(explicitConnectorBindings([])),
        getAuthCredentialsSystem: vi.fn().mockResolvedValue({
          type: 'cli', binaryPath: '/usr/bin/node', args: ['/tmp/server.js'],
        }),
      } as never,
      assistantTeamId: 'ws-shared',
    })
    await discoverSources(tools, 'Two')

    expect(isEnabled).toHaveBeenCalledWith('a-1', 'cli:cli-disabled-1', 'cli')
    expect(isEnabled).toHaveBeenCalledWith('a-1', 'cli:cli-enabled-2', 'cli')
    expect(discoverCliServer).toHaveBeenCalledTimes(1)
    expect(discoverCliServer).toHaveBeenCalledWith(expect.anything(), 'Two')
  })

  it('does not broaden a restricted legacy name across duplicate CLI labels', async () => {
    discoverCliServer.mockImplementation(async (_params, name) => ({
      name,
      url: `stdio://${name}`,
      tools: [{ name: 'readEvents', description: 'Read events', inputSchema: { type: 'object' } }],
    }))
    const instances = ['cli-a', 'cli-b'].map((id) => ({
      id, provider: 'cli', label: 'Calendar', connected: true, config: {}, updatedAt: new Date(0),
    }))
    const tools = new Map()
    const result = await composeForTest({
      userId: 'owner-1', assistantId: 'a-1', tools,
      connectorStore: { list: vi.fn().mockResolvedValue([]) } as never,
      settingsStore: settingsStoreStub() as never,
      connectorGrantStore: {
        listForTargetSystem: vi.fn().mockResolvedValue(explicitConnectorBindings(instances.map((instance) => ({
          grantedByUserId: 'grantor-1', instance,
        })))),
      } as never,
      connectorInstanceStore: {
        listByWorkspaceSystem: vi.fn().mockResolvedValue(explicitConnectorBindings([])),
        getAuthCredentialsSystem: vi.fn().mockResolvedValue({
          type: 'cli', binaryPath: '/usr/bin/node', args: ['/tmp/calendar.js'],
        }),
      } as never,
      assistantTeamId: 'ws-shared',
      keepBuiltinsDirect: true,
      restrictSearchToToolNames: ['mcp_Calendar_readEvents'],
    })

    expect(result.restrictedSearchToolNames).toEqual([])
    expect(tools.has('mcp_search')).toBe(false)
    expect(tools.has('mcp_call')).toBe(false)
  })
})

describe('[COMP:api/mcp-surface] custom connector auth threading', () => {
  // Execution dispatches by serverUrl alone (tool-search's mcp_call carries
  // no per-entry credentials), so inject.ts joins per-connector auth headers
  // by URL. Both halves matter: discovery AND the mcp_call dispatcher.
  it('threads bearer headers through discovery and the mcp_call dispatcher', async () => {
    discoverMcpServer.mockResolvedValueOnce({
      name: 'Trading MCP',
      url: 'http://localhost:9000/mcp',
      tools: [{ name: 'getQuote', description: 'Read a market quote', inputSchema: { type: 'object', properties: {} } }],
    })
    callRemoteMcpTool.mockResolvedValueOnce('42')
    const tools = new Map()
    const connectorStore = {
      list: vi.fn().mockResolvedValue([
        {
          id: 'ci-bear', connectorId: 'cx-1', name: 'Trading MCP', connected: true,
          url: 'http://localhost:9000/mcp', custom: true,
          createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-06-01T00:00:00Z'),
        },
      ]),
    }
    const connectorInstanceStore = {
      getAuthCredentialsSystem: vi.fn().mockResolvedValue({ type: 'bearer', token: 'tok-1' }),
      getCredentialsSystem: vi.fn(),
      updateCredentialsSystem: vi.fn(),
    }

    await composeForTest({
      userId: 'u-bearer',
      assistantId: 'a-1',
      tools,
      connectorStore: connectorStore as never,
      settingsStore: settingsStoreStub() as never,
      connectorInstanceStore: connectorInstanceStore as never,
    })
    await discoverSources(tools, 'Trading MCP')

    // Discovery carried the Authorization header...
    expect(connectorInstanceStore.getAuthCredentialsSystem).toHaveBeenCalledWith('ci-bear')
    expect(discoverMcpServer).toHaveBeenCalledWith(
      'http://localhost:9000/mcp', 'Trading MCP', { Authorization: 'Bearer tok-1' },
    )

    // ...and execution joins the same headers by serverUrl through mcp_call.
    const mcpCall = tools.get('mcp_call') as { execute: (i: unknown, c: unknown) => Promise<unknown> }
    expect(mcpCall).toBeTruthy()
    await mcpCall.execute({ server: 'Trading MCP', tool: 'getQuote', args: { symbol: 'ADA' } }, {} as never)
    expect(callRemoteMcpTool).toHaveBeenCalledWith(
      'http://localhost:9000/mcp', 'getQuote', { symbol: 'ADA' }, { Authorization: 'Bearer tok-1' },
    )
  })

  it.each(['uncached', 'cached'] as const)('skips %s discovery when credentials cannot be read while a sibling still loads', async (mode) => {
    const descriptorLifecycle = createDescriptorLifecycle()
    const settingsStore = settingsStoreStub() as never
    const source = (id: string, name: string): RemoteMcpInstance => ({
      instanceId: id, connectorId: id, governanceId: id, name, url: `https://${id}.example.invalid/mcp`,
      updatedAt: new Date(0), preflightHeaders: {}, sendActorIdentity: false, sendMediaToken: false,
      policyStore: settingsStore, policyUserId: 'fixture-user',
    })
    const privateSource = source('private', 'Private source')
    const publicSource = source('public', 'Public source')
    const getAuthCredentialsSystem = vi.fn(async (id: string) => id === privateSource.instanceId
      ? { type: 'bearer', token: 'fictional-token' } : { type: 'none' })
    const open = () => createRemoteMcpSession({ userId: 'fixture-user', assistantId: 'fixture-assistant',
      settingsStore, descriptorLifecycle, connectorInstanceStore: { getAuthCredentialsSystem } as never,
      authority: { assertBindingsCurrent: async () => {}, sourceRuntime: async () => null,
        pinAuth: vi.fn(), bindingCacheKey: () => '', noteProtectedUnavailable: vi.fn() },
    })
    discoverMcpServer.mockImplementation(async (url, name) => ({ name, url, tools: [
      { name: 'listItems', description: 'List items', inputSchema: { type: 'object' } },
    ] }))
    if (mode === 'cached') {
      await open().discover([privateSource])
      expect(descriptorLifecycle.size()).toBe(1)
      discoverMcpServer.mockClear()
    }
    getAuthCredentialsSystem.mockImplementation(async (id) => {
      if (id === privateSource.instanceId) throw new Error('fixture credential read unavailable')
      return { type: 'none' }
    })

    const session = open()
    await session.discover([privateSource, publicSource])

    expect(discoverMcpServer).toHaveBeenCalledExactlyOnceWith(publicSource.url, publicSource.name, {})
    expect(session.sources.map(({ sourceId }) => sourceId)).toEqual(['connector:public'])
    expect(session.records.map(({ sourceKey }) => sourceKey)).toEqual(['remote:public'])
  })

  it('sends the Cloudflare service-token pair on discovery and tool dispatch', async () => {
    const url = 'https://cloudflare-mcp.example.test/mcp'
    const name = 'Cloudflare MCP'
    const headers = { 'CF-Access-Client-Id': 'fixture.access', 'CF-Access-Client-Secret': 'fixture-secret' }
    discoverMcpServer.mockResolvedValueOnce({
      name, url,
      tools: [{ name: 'getQuote', description: 'Read a market quote', inputSchema: { type: 'object', properties: {} } }],
    })
    callRemoteMcpTool.mockResolvedValueOnce('found')
    const tools = new Map()
    await composeForTest({
      userId: 'u-cloudflare', assistantId: 'a-1', tools,
      connectorStore: {
        list: vi.fn().mockResolvedValue([{
          id: 'ci-cloudflare', connectorId: 'cx-cloudflare', name, url, connected: true, custom: true,
          credentialsType: 'cloudflare_service_token',
          createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-06-02T00:00:00Z'),
        }]),
      } as never,
      settingsStore: settingsStoreStub() as never,
      connectorInstanceStore: {
        getAuthCredentialsSystem: vi.fn().mockResolvedValue({ type: 'cloudflare_service_token', clientId: 'fixture.access', clientSecret: 'fixture-secret' }),
        getCredentialsSystem: vi.fn(), updateCredentialsSystem: vi.fn(),
      } as never,
    })
    await discoverSources(tools, name)
    expect(discoverMcpServer).toHaveBeenCalledWith(url, name, headers)
    const mcpCall = tools.get('mcp_call') as { execute: (i: unknown, c: unknown) => Promise<unknown> }
    await mcpCall.execute({ server: name, tool: 'getQuote', args: {} }, {} as never)
    expect(callRemoteMcpTool).toHaveBeenCalledWith(url, 'getQuote', {}, headers)
  })

  // config.preflightHeaders — static operational headers configured per
  // connector — merge OVER the auth headers and travel on both discovery and
  // the mcp_call dispatcher, same join-by-URL path. See tool-hooks.md.
  // (Unique userId/connectorId/url so the per-process discovery cache, keyed
  // on userId:connectorId:url:updatedAt, doesn't short-circuit discovery.)
  it('merges config.preflightHeaders over auth headers through discovery and dispatch', async () => {
    discoverMcpServer.mockResolvedValueOnce({
      name: 'Preflight MCP', url: 'http://localhost:9100/mcp',
      tools: [{ name: 'getQuote', description: 'Read a market quote', inputSchema: { type: 'object', properties: {} } }],
    })
    callRemoteMcpTool.mockResolvedValueOnce('42')
    const tools = new Map()
    const connectorStore = {
      list: vi.fn().mockResolvedValue([
        {
          id: 'ci-pf-1', connectorId: 'cx-pf-1', name: 'Preflight MCP', connected: true,
          url: 'http://localhost:9100/mcp', custom: true,
          config: { preflightHeaders: [{ name: 'X-Tenant', value: 'acme' }] },
          createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-06-02T00:00:00Z'),
        },
      ]),
    }
    const connectorInstanceStore = {
      getAuthCredentialsSystem: vi.fn().mockResolvedValue({ type: 'bearer', token: 'tok-1' }),
      getCredentialsSystem: vi.fn(), updateCredentialsSystem: vi.fn(),
    }
    await composeForTest({
      userId: 'u-pf-1', assistantId: 'a-1', tools,
      connectorStore: connectorStore as never,
      settingsStore: settingsStoreStub() as never,
      connectorInstanceStore: connectorInstanceStore as never,
    })
    await discoverSources(tools, 'Preflight MCP')
    expect(discoverMcpServer).toHaveBeenCalledWith(
      'http://localhost:9100/mcp', 'Preflight MCP',
      { Authorization: 'Bearer tok-1', 'X-Tenant': 'acme' },
    )
    const mcpCall = tools.get('mcp_call') as { execute: (i: unknown, c: unknown) => Promise<unknown> }
    await mcpCall.execute({ server: 'Preflight MCP', tool: 'getQuote', args: { symbol: 'ADA' } }, {} as never)
    expect(callRemoteMcpTool).toHaveBeenCalledWith(
      'http://localhost:9100/mcp', 'getQuote', { symbol: 'ADA' },
      { Authorization: 'Bearer tok-1', 'X-Tenant': 'acme' },
    )
  })

  it('drops an invalid preflight header at inject time but keeps auth + valid ones', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    discoverMcpServer.mockResolvedValueOnce({ name: 'Preflight MCP 2', url: 'http://localhost:9101/mcp', tools: [] })
    const tools = new Map()
    await composeForTest({
      userId: 'u-pf-2', assistantId: 'a-1', tools,
      connectorStore: {
        list: vi.fn().mockResolvedValue([
          {
            id: 'ci-pf-2', connectorId: 'cx-pf-2', name: 'Preflight MCP 2', connected: true,
            url: 'http://localhost:9101/mcp', custom: true,
            config: { preflightHeaders: [{ name: 'X-Bad: nope\r\n', value: 'v' }, { name: 'X-Good', value: 'ok' }] },
            createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-06-03T00:00:00Z'),
          },
        ]),
      } as never,
      settingsStore: settingsStoreStub() as never,
      connectorInstanceStore: {
        getAuthCredentialsSystem: vi.fn().mockResolvedValue({ type: 'bearer', token: 'tok-1' }),
        getCredentialsSystem: vi.fn(), updateCredentialsSystem: vi.fn(),
      } as never,
    })
    await discoverSources(tools, 'Preflight MCP 2')
    expect(discoverMcpServer).toHaveBeenCalledWith(
      'http://localhost:9101/mcp', 'Preflight MCP 2',
      { Authorization: 'Bearer tok-1', 'X-Good': 'ok' },
    )
  })

  // Opt-in actor identity: the connector with config.sendActorIdentity gets the
  // reserved X-Sidanclaw-Actor-* headers (over auth + preflight). See tool-hooks.md.
  it('injects X-Sidanclaw-Actor-* for an opted-in connector at highest precedence', async () => {
    discoverMcpServer.mockResolvedValueOnce({
      name: 'Actor MCP', url: 'http://localhost:9200/mcp',
      tools: [{ name: 'getQuote', description: 'q', inputSchema: { type: 'object', properties: {} } }],
    })
    const tools = new Map()
    await composeForTest({
      userId: 'u-actor-1', assistantId: 'a-1', tools,
      connectorStore: {
        list: vi.fn().mockResolvedValue([
          {
            id: 'ci-actor-1', connectorId: 'cx-actor-1', name: 'Actor MCP', connected: true,
            url: 'http://localhost:9200/mcp', custom: true,
            config: { sendActorIdentity: true, preflightHeaders: [{ name: 'X-Tenant', value: 'acme' }] },
            createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-06-04T00:00:00Z'),
          },
        ]),
      } as never,
      settingsStore: settingsStoreStub() as never,
      connectorInstanceStore: {
        getAuthCredentialsSystem: vi.fn().mockResolvedValue({ type: 'bearer', token: 'tok' }),
        getCredentialsSystem: vi.fn(), updateCredentialsSystem: vi.fn(),
      } as never,
      actorIdentity: { channel: 'web', id: 'ceo@corp.com', email: 'ceo@corp.com', userId: 'u-actor-1' },
    })
    await discoverSources(tools, 'Actor MCP')
    expect(discoverMcpServer).toHaveBeenCalledWith('http://localhost:9200/mcp', 'Actor MCP', {
      Authorization: 'Bearer tok',
      'X-Tenant': 'acme',
      'X-UseBrian-Actor-Channel': 'web',
      'X-Sidanclaw-Actor-Channel': 'web',
      'X-UseBrian-User-Id': 'u-actor-1',
      'X-Sidanclaw-User-Id': 'u-actor-1',
      'X-UseBrian-Assistant-Id': 'a-1',
      'X-Sidanclaw-Assistant-Id': 'a-1',
      'X-UseBrian-Actor-Id': 'ceo@corp.com',
      'X-Sidanclaw-Actor-Id': 'ceo@corp.com',
      'X-UseBrian-Actor-Email': 'ceo@corp.com',
      'X-Sidanclaw-Actor-Email': 'ceo@corp.com',
    })
  })

  // The api channel: an external client of the workspace, served through a
  // consumer-hosted bridge MCP server. The bridge resolves Actor-Id back to
  // its own user record and scopes every fetch to that person, so these
  // headers are what makes "one client can never read another" structural
  // rather than a prompt instruction. Actor-Id is the consumer's own opaque
  // externalUserId; User-Id is the stable Use Brian shadow UUID.
  it('injects the api-channel actor headers (id / email / org) for a bridge connector', async () => {
    discoverMcpServer.mockResolvedValueOnce({
      name: 'Bridge MCP', url: 'http://localhost:9202/mcp',
      tools: [{ name: 'getMyOrders', description: 'self-scoped', inputSchema: { type: 'object', properties: {} } }],
    })
    const tools = new Map()
    await composeForTest({
      userId: 'u-owner-1', assistantId: 'a-1', tools,
      connectorStore: {
        list: vi.fn().mockResolvedValue([
          {
            id: 'ci-bridge-1', connectorId: 'cx-bridge-1', name: 'Bridge MCP', connected: true,
            url: 'http://localhost:9202/mcp', custom: true,
            config: { sendActorIdentity: true },
            createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-08-06T00:00:00Z'),
          },
        ]),
      } as never,
      settingsStore: settingsStoreStub() as never,
      connectorInstanceStore: {
        getAuthCredentialsSystem: vi.fn().mockResolvedValue({ type: 'bearer', token: 'bridge-tok' }),
        getCredentialsSystem: vi.fn(), updateCredentialsSystem: vi.fn(),
      } as never,
      actorIdentity: {
        channel: 'api',
        id: 'cust_8812',
        email: 'jane@client.example',
        userId: 'u-shadow-jane',
        org: 'acme-corp',
      },
    })
    await discoverSources(tools, 'Bridge MCP')
    const headers = discoverMcpServer.mock.calls.at(-1)![2] as Record<string, string>
    expect(headers['X-UseBrian-Actor-Channel']).toBe('api')
    expect(headers['X-UseBrian-Actor-Id']).toBe('cust_8812')
    expect(headers['X-UseBrian-Actor-Email']).toBe('jane@client.example')
    expect(headers['X-UseBrian-Actor-Org']).toBe('acme-corp')
    expect(headers['X-UseBrian-User-Id']).toBe('u-shadow-jane')
    expect(headers.Authorization).toBe('Bearer bridge-tok')
  })

  it('does NOT inject actor headers for a connector that did not opt in (no PII leak)', async () => {
    discoverMcpServer.mockResolvedValueOnce({ name: 'No-Actor MCP', url: 'http://localhost:9201/mcp', tools: [] })
    const tools = new Map()
    await composeForTest({
      userId: 'u-actor-2', assistantId: 'a-1', tools,
      connectorStore: {
        list: vi.fn().mockResolvedValue([
          {
            id: 'ci-actor-2', connectorId: 'cx-actor-2', name: 'No-Actor MCP', connected: true,
            url: 'http://localhost:9201/mcp', custom: true,
            config: {}, // sendActorIdentity absent → opted out
            createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-06-05T00:00:00Z'),
          },
        ]),
      } as never,
      settingsStore: settingsStoreStub() as never,
      actorIdentity: { channel: 'web', id: 'ceo@corp.com', email: 'ceo@corp.com', userId: 'u-actor-2' },
    })
    await discoverSources(tools, 'No-Actor MCP')
    expect(discoverMcpServer).toHaveBeenCalledWith('http://localhost:9201/mcp', 'No-Actor MCP', {})
  })

  // Opt-in media capability: the connector with config.sendMediaToken gets the
  // reserved X-Sidanclaw-Media-Token header, gated INDEPENDENTLY of actor identity.
  it('injects X-Sidanclaw-Media-Token for an opted-in connector', async () => {
    discoverMcpServer.mockResolvedValueOnce({ name: 'Media MCP', url: 'http://localhost:9210/mcp', tools: [] })
    const tools = new Map()
    await composeForTest({
      userId: 'u-media-1', assistantId: 'a-1', tools,
      connectorStore: {
        list: vi.fn().mockResolvedValue([
          {
            id: 'ci-media-1', connectorId: 'cx-media-1', name: 'Media MCP', connected: true,
            url: 'http://localhost:9210/mcp', custom: true,
            config: { sendMediaToken: true }, // media opt-in, actor identity NOT opted in
            createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-06-06T00:00:00Z'),
          },
        ]),
      } as never,
      settingsStore: settingsStoreStub() as never,
      actorIdentity: { channel: 'whatsapp', id: '+15551234567', email: null, userId: 'u-media-1', mediaToken: 'tok.media.sig' },
    })
    await discoverSources(tools, 'Media MCP')
    // Media token present; actor headers absent (that connector opted out of identity).
    expect(discoverMcpServer).toHaveBeenCalledWith('http://localhost:9210/mcp', 'Media MCP', {
      'X-UseBrian-Media-Token': 'tok.media.sig',
      'X-Sidanclaw-Media-Token': 'tok.media.sig',
    })
  })

  it('does NOT inject X-Sidanclaw-Media-Token for a connector that did not opt in', async () => {
    discoverMcpServer.mockResolvedValueOnce({ name: 'No-Media MCP', url: 'http://localhost:9211/mcp', tools: [] })
    const tools = new Map()
    await composeForTest({
      userId: 'u-media-2', assistantId: 'a-1', tools,
      connectorStore: {
        list: vi.fn().mockResolvedValue([
          {
            id: 'ci-media-2', connectorId: 'cx-media-2', name: 'No-Media MCP', connected: true,
            url: 'http://localhost:9211/mcp', custom: true,
            config: { sendActorIdentity: true }, // identity opted in, media NOT
            createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-06-07T00:00:00Z'),
          },
        ]),
      } as never,
      settingsStore: settingsStoreStub() as never,
      actorIdentity: { channel: 'whatsapp', id: '+15551234567', email: null, userId: 'u-media-2', mediaToken: 'tok.media.sig' },
    })
    await discoverSources(tools, 'No-Media MCP')
    // Actor headers present (identity opt-in), but NO media token.
    expect(discoverMcpServer).toHaveBeenCalledWith('http://localhost:9211/mcp', 'No-Media MCP', {
      'X-UseBrian-Actor-Channel': 'whatsapp',
      'X-Sidanclaw-Actor-Channel': 'whatsapp',
      'X-UseBrian-User-Id': 'u-media-2',
      'X-Sidanclaw-User-Id': 'u-media-2',
      'X-UseBrian-Assistant-Id': 'a-1',
      'X-Sidanclaw-Assistant-Id': 'a-1',
      'X-UseBrian-Actor-Id': '+15551234567',
      'X-Sidanclaw-Actor-Id': '+15551234567',
    })
  })

  it('discovers with empty headers when no instance store is wired (legacy parity)', async () => {
    discoverMcpServer.mockResolvedValueOnce({ name: 'Open MCP', url: 'http://localhost:9001/mcp', tools: [] })
    const tools = new Map()
    await composeForTest({
      userId: 'u-open',
      assistantId: 'a-1',
      tools,
      connectorStore: {
        list: vi.fn().mockResolvedValue([
          {
            id: 'ci-open', connectorId: 'cx-2', name: 'Open MCP', connected: true,
            url: 'http://localhost:9001/mcp', custom: true,
            createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-06-01T00:00:00Z'),
          },
        ]),
      } as never,
      settingsStore: settingsStoreStub() as never,
    })
    await discoverSources(tools, 'Open MCP')
    expect(discoverMcpServer).toHaveBeenCalledWith('http://localhost:9001/mcp', 'Open MCP', {})
  })
})

describe('[COMP:api/mcp-surface] DESCRIBED_TOOLS_BY_CONNECTOR', () => {
  it('maps each built-in connector to a non-empty, duplicate-free tool list', () => {
    const connectors = Object.keys(DESCRIBED_TOOLS_BY_CONNECTOR)
    expect(connectors).toEqual(
      expect.arrayContaining(['gcal', 'gmail', 'gdrive', 'github', 'notion', 'fathom', 'wordpress', 'gsc', 'msgraph']),
    )
    for (const [connector, toolNames] of Object.entries(DESCRIBED_TOOLS_BY_CONNECTOR)) {
      expect(toolNames.length, connector).toBeGreaterThan(0)
      expect(new Set(toolNames).size, `${connector} has duplicate tool names`).toBe(toolNames.length)
    }
  })

  // Google Search Console: the injected table, the governed table and the
  // builder must agree on the same four names, in the same order — asserted
  // here rather than by eye (docs/architecture/integrations/search-console.md).
  it('advertises exactly the Search Console tools the builder returns, in both tables', () => {
    const built = createSearchConsoleTools({
      listSites: async () => ({}), query: async () => ({}), inspectUrl: async () => ({}), listSitemaps: async () => ({}), defaultSite: async () => null,
    }).map((t) => t.name)
    expect(built).toEqual(['searchConsoleListSites', 'searchConsoleQuery', 'searchConsoleInspectUrl', 'searchConsoleListSitemaps'])
    expect([...DESCRIBED_TOOLS_BY_CONNECTOR.gsc]).toEqual(built)
    expect((OFFICIAL_CONNECTOR_TOOLS.gsc ?? []).map((t) => t.name)).toEqual(built)
  })

  // Regression: both static tables are hand-maintained, and the Drift Sweep
  // page only diffs them against EACH OTHER — so a tool phase-gated OFF in
  // its `createXxxTools()` return array but left listed in both tables reads
  // as "no drift" while being uncallable. That is how Gmail shipped
  // `gmailListMessages` / `gmailGetMessage` as grantable toggles on the
  // assistant tools page for a connector whose only OAuth scope is
  // `gmail.send`: a user granted read access, and the assistant still
  // (correctly) reported it could not read mail. The builder is the truth;
  // anchor both tables to it for the phase-gated Google connectors.
  const PHASE_GATED_BUILDERS: Array<{ connectorId: string; build: () => { name: string }[] }> = [
    { connectorId: 'gmail', build: () => createGmailTools({} as never) },
    { connectorId: 'gdrive', build: () => createGoogleDriveTools({} as never) },
  ]

  for (const { connectorId, build } of PHASE_GATED_BUILDERS) {
    it(`only advertises ${connectorId} tools that the builder actually returns`, () => {
      const built = new Set(build().map((t) => t.name))
      const injected = DESCRIBED_TOOLS_BY_CONNECTOR[connectorId] ?? []
      const governed = (OFFICIAL_CONNECTOR_TOOLS[connectorId] ?? []).map((t) => t.name)

      // Tools from OTHER builders share a connector row (gdrive carries the
      // Docs / Sheets / Slides / picker sets), so only assert the direction
      // that phase-gating breaks: nothing this builder gates off may remain
      // listed. A name the builder does return must be listed in both.
      for (const name of built) {
        expect(injected, `${connectorId}: ${name} is built but missing from DESCRIBED_TOOLS_BY_CONNECTOR`)
          .toContain(name)
        expect(governed, `${connectorId}: ${name} is built but missing from OFFICIAL_CONNECTOR_TOOLS`)
          .toContain(name)
      }

      const ownPrefix = connectorId === 'gmail' ? 'gmail' : 'googleDrive'
      const phantomInjected = injected.filter((n) => n.startsWith(ownPrefix) && !built.has(n))
      const phantomGoverned = governed.filter((n) => n.startsWith(ownPrefix) && !built.has(n))
      expect(phantomInjected, `${connectorId}: listed in DESCRIBED_TOOLS_BY_CONNECTOR but never built`).toEqual([])
      expect(phantomGoverned, `${connectorId}: grantable in the tools page but never built`).toEqual([])
    })
  }
})

describe('[COMP:api/mcp-surface] multi-instance built-ins', () => {
  // Two connected GitHub accounts: the OLDEST keeps the canonical tool names
  // (so single-account users are unchanged); the newer one is injected as a
  // label-qualified variant bound to its own PAT.
  it('injects canonical tools for the primary GitHub and a labelled variant for the extra', async () => {
    const tools = new Map()
    const connectorStore = {
      list: vi.fn().mockResolvedValue([
        { id: 'ci-a', connectorId: 'github', name: 'GitHub', connected: true, url: null, custom: false, createdAt: new Date('2026-01-01T00:00:00Z') },
        { id: 'ci-b', connectorId: 'github', name: 'Work', connected: true, url: null, custom: false, createdAt: new Date('2026-02-01T00:00:00Z') },
      ]),
      getCredentials: vi.fn().mockResolvedValue({ client_id: 'github_pat', client_secret: 'pat-primary' }),
    }
    const connectorInstanceStore = {
      getCredentialsSystem: vi.fn(async (id: string) => ({ client_id: 'github_pat', client_secret: `pat-${id}` })),
      updateCredentialsSystem: vi.fn(),
    }

    await composeForTest({
      userId: 'u-1',
      assistantId: 'a-1',
      tools,
      connectorStore: connectorStore as never,
      settingsStore: settingsStoreStub() as never,
      connectorInstanceStore: connectorInstanceStore as never,
      // Keep built-ins direct so the variants stay in the map (not plucked
      // behind mcp_search), making the assertion straightforward.
      keepBuiltinsDirect: true,
    })

    const names = [...tools.keys()]
    // Primary keeps the canonical name.
    expect(names).toContain('githubSearchRepositories')
    // The extra account gets a suffixed variant, tagged with its label.
    const variant = names.find((n) => n.startsWith('githubSearchRepositories__'))
    expect(variant).toBeTruthy()
    expect((tools.get(variant!) as { description: string }).description).toMatch(/^\[Work\]/)
    // Both the canonical set (10) and the variant set (10) are present.
    expect(names.filter((n) => n.startsWith('githubSearchRepositories')).length).toBe(2)
  })

  it('single GitHub account: no variants, canonical tools only (unchanged behavior)', async () => {
    const tools = new Map()
    const connectorStore = {
      list: vi.fn().mockResolvedValue([
        { id: 'ci-a', connectorId: 'github', name: 'GitHub', connected: true, url: null, custom: false, createdAt: new Date('2026-01-01T00:00:00Z') },
      ]),
      getCredentials: vi.fn().mockResolvedValue({ client_id: 'github_pat', client_secret: 'pat-x' }),
    }
    const connectorInstanceStore = {
      getCredentialsSystem: vi.fn(),
      updateCredentialsSystem: vi.fn(),
    }
    await composeForTest({
      userId: 'u-1', assistantId: 'a-1', tools,
      connectorStore: connectorStore as never,
      settingsStore: settingsStoreStub() as never,
      connectorInstanceStore: connectorInstanceStore as never,
      keepBuiltinsDirect: true,
    })
    const names = [...tools.keys()]
    expect(names).toContain('githubSearchRepositories')
    expect(names.some((n) => n.includes('__'))).toBe(false)
  })

  it('injects canonical WordPress tools for the primary site and labelled variants for an extra site', async () => {
    const primaryCredentials = JSON.stringify({
      siteUrl: 'https://primary.example',
      username: 'site_editor',
      applicationPassword: 'primary app password',
    })
    const extraCredentials = JSON.stringify({
      siteUrl: 'https://docs.example',
      username: 'site_editor',
      applicationPassword: 'docs app password',
    })
    const tools = new Map()
    const connectorStore = {
      list: vi.fn().mockResolvedValue([
        { id: 'ci-wp1', connectorId: 'wordpress', name: 'Primary site', connected: true, url: null, custom: false, createdAt: new Date('2026-01-01T00:00:00Z') },
        { id: 'ci-wp2', connectorId: 'wordpress', name: 'Docs site', connected: true, url: null, custom: false, createdAt: new Date('2026-02-01T00:00:00Z') },
      ]),
      getCredentials: vi.fn().mockResolvedValue({
        client_id: 'wordpress_application_password',
        client_secret: primaryCredentials,
      }),
    }
    const connectorInstanceStore = {
      getCredentialsSystem: vi.fn().mockResolvedValue({
        client_id: 'wordpress_application_password',
        client_secret: extraCredentials,
      }),
      markHealth: vi.fn(),
    }

    await composeForTest({
      userId: 'u-1',
      assistantId: 'a-1',
      tools,
      connectorStore: connectorStore as never,
      settingsStore: settingsStoreStub() as never,
      connectorInstanceStore: connectorInstanceStore as never,
      keepBuiltinsDirect: true,
    })

    const names = [...tools.keys()]
    expect(names).toContain('wordpressGetManagedPage')
    expect(names).toContain('wordpressUpdatePageText')
    expect(names).toContain('wordpressReplacePageImage')
    const variant = names.find((name) => name.startsWith('wordpressGetManagedPage__'))
    expect(variant).toBeTruthy()
    expect((tools.get(variant!) as { description: string }).description).toMatch(/^\[Docs site\]/)
    expect(names.filter((name) => name.startsWith('wordpressGetManagedPage')).length).toBe(2)
  })
})

describe('[COMP:api/mcp-surface] Google Search Console built-in', () => {
  const PEM = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7\n-----END PRIVATE KEY-----\n'
  const envelope = (defaultSite: string | null) => packSearchConsoleCredentials({
    clientEmail: 'sa@example.iam.gserviceaccount.com', privateKey: PEM, tokenUri: 'https://oauth2.googleapis.com/token', defaultSite,
  })

  it('injects canonical tools for the primary service account and labelled variants for an extra one', async () => {
    const tools = new Map()
    const connectorStore = {
      list: vi.fn().mockResolvedValue([
        { id: 'ci-gsc1', connectorId: 'gsc', name: 'sc-domain:example.com', connected: true, url: null, custom: false, createdAt: new Date('2026-01-01T00:00:00Z') },
        { id: 'ci-gsc2', connectorId: 'gsc', name: 'Agency account', connected: true, url: null, custom: false, createdAt: new Date('2026-02-01T00:00:00Z') },
      ]),
      getCredentials: vi.fn().mockResolvedValue({ client_id: 'gsc_service_account', client_secret: envelope('sc-domain:example.com') }),
    }
    const connectorInstanceStore = {
      getCredentialsSystem: vi.fn().mockResolvedValue({ client_id: 'gsc_service_account', client_secret: envelope(null) }),
      markHealth: vi.fn(),
    }
    const { unavailable } = await composeForTest({
      userId: 'u-1',
      assistantId: 'a-1',
      tools,
      connectorStore: connectorStore as never,
      settingsStore: settingsStoreStub() as never,
      connectorInstanceStore: connectorInstanceStore as never,
      keepBuiltinsDirect: true,
    })
    const names = [...tools.keys()]
    for (const name of DESCRIBED_TOOLS_BY_CONNECTOR.gsc) expect(names).toContain(name)
    const variant = names.find((name) => name.startsWith('searchConsoleQuery__'))
    expect(variant).toBeTruthy()
    expect((tools.get(variant!) as { description: string }).description).toMatch(/^\[Agency account\]/)
    expect(names.filter((name) => name.startsWith('searchConsoleListSites')).length).toBe(2)
    expect(unavailable.some((u) => u.startsWith('Google Search Console: not connected'))).toBe(false)
  })

  it('advertises the not-connected notice, and an expired notice for an unreadable envelope', async () => {
    const disconnected = await composeForTest({
      userId: 'u-1', assistantId: 'a-1', tools: new Map(),
      connectorStore: {
        list: vi.fn().mockResolvedValue([
          { id: 'ci-gsc1', connectorId: 'gsc', name: 'x', connected: false, url: null, custom: false, createdAt: new Date('2026-01-01T00:00:00Z') },
        ]),
      } as never,
      settingsStore: settingsStoreStub() as never,
    })
    expect(disconnected.unavailable.some((u) => u.startsWith('Google Search Console: not connected'))).toBe(true)

    const tools = new Map()
    const { unavailable: expired } = await composeForTest({
      userId: 'u-1', assistantId: 'a-1', tools,
      connectorStore: {
        list: vi.fn().mockResolvedValue([
          { id: 'ci-gsc1', connectorId: 'gsc', name: 'x', connected: true, url: null, custom: false, createdAt: new Date('2026-01-01T00:00:00Z') },
        ]),
        getCredentials: vi.fn().mockResolvedValue({ client_id: 'gsc_service_account', client_secret: 'not-an-envelope' }),
      } as never,
      settingsStore: settingsStoreStub() as never,
      keepBuiltinsDirect: true,
    })
    expect([...tools.keys()].some((n) => n.startsWith('searchConsole'))).toBe(false)
    expect(expired.some((u) => /Google Search Console/.test(u) && /expired|reconnect/i.test(u))).toBe(true)
  })
})

describe('[COMP:api/mcp-surface] multi-account Google built-ins', () => {
  // Two connected accounts per Google provider: the oldest keeps the
  // canonical names + the legacy per-provider token path; the newer one is a
  // suffixed variant set bound to its OWN refresh token (resolved lazily off
  // its connector_instance row).
  function googleStores() {
    const connectorStore = {
      list: vi.fn().mockResolvedValue([
        { id: 'ci-gm1', connectorId: 'gmail', name: 'Gmail', connectedEmail: 'primary@example.com', connected: true, url: null, custom: false, createdAt: new Date('2026-01-01T00:00:00Z') },
        { id: 'ci-gm2', connectorId: 'gmail', name: 'Work', connectedEmail: 'work@example.com', connected: true, url: null, custom: false, createdAt: new Date('2026-02-01T00:00:00Z') },
        { id: 'ci-gc1', connectorId: 'gcal', name: 'Google Calendar', connected: true, url: null, custom: false, createdAt: new Date('2026-01-01T00:00:00Z') },
        { id: 'ci-gc2', connectorId: 'gcal', name: 'Work', connected: true, url: null, custom: false, createdAt: new Date('2026-02-01T00:00:00Z') },
      ]),
      // Primary (oldest-connected) credential read — the legacy path.
      getCredentials: vi.fn().mockResolvedValue({ client_id: 'google_refresh', client_secret: 'refresh-primary' }),
      getConfig: vi.fn().mockResolvedValue({}),
      setConnected: vi.fn(),
    }
    const connectorInstanceStore = {
      getCredentialsSystem: vi.fn(async (id: string) => ({ client_id: 'google_refresh', client_secret: `refresh-${id}` })),
      updateCredentialsSystem: vi.fn(),
      markHealth: vi.fn(),
    }
    return { connectorStore, connectorInstanceStore }
  }

  beforeEach(() => {
    getConnectorConfig.mockImplementation((provider: string) =>
      provider === 'google' ? { clientId: 'app-id', clientSecret: 'app-secret' } : undefined,
    )
    refreshGoogleAccessToken.mockClear()
    getCalendarEvent.mockClear()
    sendGmailMessage.mockClear()
  })
  afterEach(() => {
    getConnectorConfig.mockReset()
    getConnectorConfig.mockReturnValue(undefined)
  })

  it('injects canonical Google tools for the primary and labelled variants for the extra accounts', async () => {
    const tools = new Map()
    const { connectorStore, connectorInstanceStore } = googleStores()
    await composeForTest({
      userId: 'u-1',
      assistantId: 'a-1',
      tools,
      connectorStore: connectorStore as never,
      settingsStore: settingsStoreStub() as never,
      connectorInstanceStore: connectorInstanceStore as never,
      keepBuiltinsDirect: true,
    })

    const names = [...tools.keys()]
    // Primaries keep canonical names.
    expect(names).toContain('gmailSendMessage')
    expect(names).toContain('googleCalendarListEvents')
    // Extras get suffixed variants, description-tagged with the label.
    const gmailVariant = names.find((n) => n.startsWith('gmailSendMessage__'))
    const calVariant = names.find((n) => n.startsWith('googleCalendarListEvents__'))
    expect(gmailVariant).toBeTruthy()
    expect(calVariant).toBeTruthy()
    expect((tools.get(gmailVariant!) as { description: string }).description).toMatch(/^\[Work\]/)
    // Only the PRIMARY refresh token was exchanged at inject time
    // (prevalidation); extras resolve lazily at first tool call.
    const exchanged = refreshGoogleAccessToken.mock.calls.map((c) => c[0])
    expect(exchanged).toContain('refresh-primary')
    expect(exchanged).not.toContain('refresh-ci-gm2')
    expect(exchanged).not.toContain('refresh-ci-gc2')
  })

  it.each([false, true])('advertises Calendar and optionally exposes guarded read schemas (%s)', async exposeLocalReadTools => {
    const tools = new Map()
    const { connectorStore, connectorInstanceStore } = googleStores()
    const result = await composeForTest({
      userId: 'u-1',
      assistantId: 'a-1',
      tools,
      connectorStore: connectorStore as never,
      settingsStore: settingsStoreStub() as never,
      connectorInstanceStore: connectorInstanceStore as never,
      keepBuiltinsDirect: false,
      exposeLocalReadTools,
    })

    expect(tools.has('googleCalendarListEvents')).toBe(exposeLocalReadTools)
    expect(tools.has('googleCalendarCreateEvent')).toBe(false)
    expect(tools.has('gmailSendMessage')).toBe(false)
    expect(tools.has('mcp_search')).toBe(true)
    expect(result.searchableSources).toContain('Google Calendar')
    expect(result.searchableSources).not.toContain('gcal')
    expect(result.routineCalendarTools?.size??0).toBe(exposeLocalReadTools?2:0)
    if(exposeLocalReadTools)expect(result.routineCalendarTools?.get('googleCalendarListEvents')).toBe(tools.get('googleCalendarListEvents'))
  })

  it('binds each Gmail confirmation preview to its concrete sender account', async () => {
    const tools = new Map()
    const { connectorStore, connectorInstanceStore } = googleStores()
    await composeForTest({
      userId: 'u-1',
      assistantId: 'a-1',
      tools,
      connectorStore: connectorStore as never,
      settingsStore: settingsStoreStub() as never,
      connectorInstanceStore: connectorInstanceStore as never,
      keepBuiltinsDirect: true,
    })

    const input = { to: ['client@example.com'], subject: 'Hi', body: 'Hello' }
    const primary = tools.get('gmailSendMessage') as {
      describeConfirmation: (input: unknown, context: unknown) => Promise<string[] | null>
    }
    expect(await primary.describeConfirmation(input, {})).toContain(
      '• From: primary@example.com',
    )

    const variantName = [...tools.keys()].find((name) =>
      String(name).startsWith('gmailSendMessage__'),
    )
    const variant = tools.get(variantName) as {
      describeConfirmation: (input: unknown, context: unknown) => Promise<string[] | null>
    }
    expect(await variant.describeConfirmation(input, {})).toContain(
      '• From: work@example.com',
    )
  })

  it('lets admitted Gmail sends proceed while classification remains advisory audit metadata', async () => {
    const tools = new Map()
    const { connectorStore, connectorInstanceStore } = googleStores()
    connectorStore.list.mockResolvedValue([
      { id: 'ci-gm1', connectorId: 'gmail', name: 'Gmail', connectedEmail: 'primary@example.com', connected: true, url: null, custom: false, createdAt: new Date('2026-01-01T00:00:00Z') },
    ])
    const preflight = vi.fn(() => ({
      responseCeiling: 'public' as const,
      retrievalMax: 'public' as const,
      classifierDetected: 'confidential' as const,
      classifierMatches: ['credential'],
      shouldDeny: true,
      shadowOnly: false,
    }))
    const emit = vi.fn(async () => ({ status: 'executed' as const }))
    await composeForTest({
      userId: 'u-1', assistantId: 'a-1', tools,
      connectorStore: connectorStore as never,
      settingsStore: settingsStoreStub() as never,
      connectorInstanceStore: connectorInstanceStore as never,
      connectorActionAudit: { preflight, emit } as never,
      keepBuiltinsDirect: true,
    })

    const result = await tools.get('gmailSendMessage')!.execute(
      { to: ['client@example.com'], subject: 'Hello', body: 'sk_live_secret' },
      { confirmedToolName: 'gmailSendMessage' } as never,
    )

    expect(result.isError).toBeFalsy()
    expect(sendGmailMessage).toHaveBeenCalledTimes(1)
    expect(preflight).toHaveBeenCalledWith(expect.objectContaining({
      enforcement: 'advisory',
      payload: expect.objectContaining({ body: 'sk_live_secret' }),
    }))
    expect(emit).toHaveBeenCalledWith(
      { userId: 'u-1', assistantId: 'a-1' },
      expect.objectContaining({
        connectorId: 'gmail', actionKind: 'send_email', status: 'executed',
        payload: expect.not.objectContaining({ body: expect.anything() }),
      }),
    )
  })

  it('enriches an event mutation from the calendar it will modify', async () => {
    const tools = new Map()
    const { connectorStore, connectorInstanceStore } = googleStores()
    const result = await composeForTest({
      userId: 'u-1', assistantId: 'a-1', tools,
      connectorStore: connectorStore as never,
      settingsStore: settingsStoreStub() as never,
      connectorInstanceStore: connectorInstanceStore as never,
      keepBuiltinsDirect: true,
    })

    await result.enrichConfirmation('googleCalendarDeleteEvent', {
      eventId: 'event-1', calendarId: 'team@example.com',
    })
    expect(getCalendarEvent).toHaveBeenCalledWith(
      'access-refresh-primary', 'event-1', 'team@example.com',
    )
  })

  it('single account per Google provider: canonical tools only, no variants', async () => {
    const tools = new Map()
    const { connectorStore, connectorInstanceStore } = googleStores()
    connectorStore.list.mockResolvedValue([
      { id: 'ci-gm1', connectorId: 'gmail', name: 'Gmail', connected: true, url: null, custom: false, createdAt: new Date('2026-01-01T00:00:00Z') },
    ])
    await composeForTest({
      userId: 'u-1', assistantId: 'a-1', tools,
      connectorStore: connectorStore as never,
      settingsStore: settingsStoreStub() as never,
      connectorInstanceStore: connectorInstanceStore as never,
      keepBuiltinsDirect: true,
    })
    const names = [...tools.keys()]
    expect(names).toContain('gmailSendMessage')
    expect(names.some((n) => n.includes('__'))).toBe(false)
  })
})

describe('[COMP:api/mcp-surface] Google Drive BYO credential refresh', () => {
  afterEach(() => {
    getConnectorConfig.mockReset()
    getConnectorConfig.mockReturnValue(undefined)
  })

  it('uses the encrypted customer app pair without deployment Google config', async () => {
    getConnectorConfig.mockReturnValue(undefined)
    refreshGoogleAccessToken.mockClear()
    const secret = packGoogleRefreshCredential({
      refreshToken: 'customer-refresh',
      appClientId: 'customer-client',
      appClientSecret: 'customer-secret',
    })
    const connectorStore = {
      list: vi.fn().mockResolvedValue([
        { id: 'drive-1', connectorId: 'gdrive', name: 'Company Drive', connected: true, url: null, custom: false, config: { driveAccessMode: 'full_drive_readonly' }, createdAt: new Date(0) },
      ]),
      getCredentials: vi.fn().mockResolvedValue({ client_id: 'google_refresh', client_secret: secret }),
      getConfig: vi.fn().mockResolvedValue({ driveAccessMode: 'full_drive_readonly' }),
      setConnected: vi.fn(),
    }
    const tools = new Map()

    await composeForTest({
      userId: 'u-1', assistantId: 'a-1', tools,
      connectorStore: connectorStore as never,
      settingsStore: settingsStoreStub() as never,
      keepBuiltinsDirect: true,
    })

    expect(refreshGoogleAccessToken).toHaveBeenCalledWith(
      'customer-refresh', 'customer-client', 'customer-secret',
    )
    expect(tools.has('googleDriveListFiles')).toBe(true)
    expect(tools.has('googleDriveGetFileContent')).toBe(true)
  })
})

describe('[COMP:api/mcp-surface] grant overlay instance binding', () => {
  // Incident 2026-07-08 (fls.com.hk): a workspace assistant sent mail from a
  // PERSONAL Gmail that was never exposed to the workspace. The team-grant
  // overlay gated injection on the connector_grant existing, but resolved the
  // refresh token via connectorStore.getCredentials(grantor, 'gmail') =
  // `ORDER BY created_at ASC LIMIT 1` — the grantor's OLDEST connected Gmail,
  // i.e. the personal account — instead of binding to the GRANTED instance.
  beforeEach(() => {
    getConnectorConfig.mockImplementation((provider: string) =>
      provider === 'google' ? { clientId: 'app-id', clientSecret: 'app-secret' } : undefined,
    )
    refreshGoogleAccessToken.mockClear()
  })
  afterEach(() => {
    getConnectorConfig.mockReset()
    getConnectorConfig.mockReturnValue(undefined)
  })

  function stores() {
    // getCredentials returns the PERSONAL (oldest-by-created_at) refresh token —
    // the legacy provider-wide path the fix must NOT take.
    const connectorStore = {
      list: vi.fn().mockResolvedValue([
        { id: 'ci-gm-personal', connectorId: 'gmail', name: 'Gmail', connected: true, url: null, custom: false, createdAt: new Date('2026-04-14T00:00:00Z') },
        { id: 'ci-gm-exposed', connectorId: 'gmail', name: 'hinson.wong@deltadefi.io', connected: true, url: null, custom: false, createdAt: new Date('2026-07-07T00:00:00Z') },
        // A connected but UNGRANTED sibling Google service (Calendar).
        { id: 'ci-gc-personal', connectorId: 'gcal', name: 'Google Calendar', connected: true, url: null, custom: false, createdAt: new Date('2026-04-14T00:00:00Z') },
      ]),
      getCredentials: vi.fn().mockResolvedValue({ client_id: 'google_refresh', client_secret: 'refresh-PERSONAL-oldest' }),
      getConfig: vi.fn().mockResolvedValue({}),
      setConnected: vi.fn(),
    }
    // getCredentialsSystem is instance-bound: token = refresh-<instanceId>.
    const connectorInstanceStore = {
      getCredentialsSystem: vi.fn(async (id: string) => ({ client_id: 'google_refresh', client_secret: `refresh-${id}` })),
      updateCredentialsSystem: vi.fn(),
      markHealth: vi.fn(),
      // No team-native rows — the grant overlay is the only Google source.
      listByWorkspaceSystem: vi.fn().mockResolvedValue(explicitConnectorBindings([])),
    }
    const connectorGrantStore = {
      listForTargetSystem: vi.fn().mockResolvedValue(explicitConnectorBindings([
        {
          grantedByUserId: 'grantor-1',
          instance: {
            id: 'ci-gm-exposed', scope: 'user', userId: 'grantor-1', workspaceId: null,
            provider: 'gmail', label: 'hinson.wong@deltadefi.io', url: null, custom: false,
            connected: true, healthStatus: 'ok', config: {}, sensitivity: 'internal',
          },
        },
      ])),
    }
    return { connectorStore, connectorInstanceStore, connectorGrantStore }
  }

  it.each([
    { lane: 'shared', primaryHealth: 'ok' },
    { lane: 'workspace', primaryHealth: 'ok' },
    { lane: 'workspace', primaryHealth: 'auth_failed' },
  ])('rechecks the $lane Calendar account on every write with oldest account $primaryHealth', async ({ lane, primaryHealth }) => {
    const { connectorStore, connectorInstanceStore } = stores()
    connectorInstanceStore.markHealth.mockResolvedValue(undefined)
    const calendars = ['Personal', 'Company'].map((label, index) => ({
      id: `calendar-${index}`, scope: 'user', userId: 'member', workspaceId: null, provider: 'gcal',
      label, url: null, custom: false, connected: true, healthStatus: index === 0 ? primaryHealth : 'ok', config: {},
      sensitivity: 'internal', createdAt: new Date(index * 1000),
    }))
    const connectorGrantStore = { listForTargetSystem: vi.fn(async () => explicitConnectorBindings(
      lane === 'shared' ? calendars.map(instance => ({ grantedByUserId: 'member', instance })) : [],
    )) }
    if (lane === 'workspace') connectorInstanceStore.listByWorkspaceSystem.mockResolvedValue(explicitConnectorBindings(
      [...calendars].reverse().map(instance => ({ ...instance, scope: 'workspace', userId: null, workspaceId: 'workspace' }))))
    let policy: 'allow' | 'ask' | 'block' = 'allow'
    const settingsStore = { getPolicy: async ({ serverName, toolName }: { serverName: string; toolName: string }) =>
      toolName === 'googleCalendarCreateEvent' && serverName.startsWith('gcal')
        ? { policy: serverName === 'gcal:calendar-1' ? policy : 'allow' } : null }
    let providerDefault: 'allow' | 'block' | undefined
    const workspaceToolPolicyStore = { getPolicy: async (_workspace: string, serverName: string, toolName: string) => {
      if (toolName !== 'googleCalendarCreateEvent') return null
      const entry = serverName === 'gcal:calendar-1' ? policy : providerDefault
      return entry ? { policy: entry } : null
    } }
    const tools = new Map()
    const emit = vi.fn(async () => ({ status: 'executed' as const }))
    await composeForTest({ userId: 'owner', assistantId: 'assistant', assistantTeamId: 'workspace', tools, workspaceToolPolicyStore: workspaceToolPolicyStore as never,
      connectorActionAudit: { emit, preflight: () => ({ shouldDeny: false }) } as never,
      connectorStore: connectorStore as never, connectorInstanceStore: connectorInstanceStore as never,
      connectorGrantStore: connectorGrantStore as never, settingsStore: settingsStore as never })
    const name = primaryHealth === 'auth_failed' ? 'googleCalendarCreateEvent' : `googleCalendarCreateEvent${instanceToolSuffix('calendar-1', 'Company')}`
    expect(String((await tools.get('mcp_search').execute({ query: name }, {})).data)).toContain(name)
    const call = tools.get('mcp_call')
    const request = { server: 'gcal', tool: name, args: { summary: 'Review', start: '2026-11-12', end: '2026-11-13', allDay: true } }
    createCalendarEvent.mockClear()
    expect((await call.execute(request, {})).isError).toBeFalsy()
    expect(createCalendarEvent.mock.calls[0]?.[0]).toBe('access-refresh-calendar-1')
    expect(emit).toHaveBeenCalledWith({ userId: 'owner', assistantId: 'assistant' }, expect.objectContaining({ actionKind: 'create_event' }))
    if (lane === 'workspace') {
      providerDefault = 'block'
      expect((await call.execute(request, {})).isError).toBeFalsy()
      expect(createCalendarEvent).toHaveBeenCalledTimes(2)
    }
    createCalendarEvent.mockClear()
    policy = 'ask'
    expect((await call.execute(request, {})).isError).toBe(true)
    expect(createCalendarEvent).not.toHaveBeenCalled()
    const resolver = createConfirmationResolver()
    const prompt = vi.fn((question: ToolConfirmationRequest) => queueMicrotask(() => resolver.resolve(question.toolCallId, 'allow')))
    expect((await call.execute(request, { confirmationResolver: resolver, notifyConfirmationRequired: prompt })).isError).toBeFalsy()
    expect(prompt).toHaveBeenCalledOnce()
    expect(createCalendarEvent).toHaveBeenCalledOnce()
    providerDefault = 'allow'
    policy = 'block'
    expect((await call.execute(request, {})).isError).toBe(true)
    expect(createCalendarEvent).toHaveBeenCalledOnce()
  })

  it('sends from the GRANTED instance, never the grantor\'s oldest personal account', async () => {
    const tools = new Map()
    const { connectorStore, connectorInstanceStore, connectorGrantStore } = stores()

    await composeForTest({
      userId: 'owner-1',
      assistantId: 'a-1',
      tools,
      connectorStore: connectorStore as never,
      settingsStore: settingsStoreStub() as never,
      connectorInstanceStore: connectorInstanceStore as never,
      connectorGrantStore: connectorGrantStore as never,
      assistantTeamId: 'ws-fls',
      keepBuiltinsDirect: true,
    })

    // Gmail tools ARE injected (the grant exists)...
    expect([...tools.keys()]).toContain('gmailSendMessage')
    // ...bound to the exposed instance's credentials, resolved by instance id.
    expect(connectorInstanceStore.getCredentialsSystem).toHaveBeenCalledWith('ci-gm-exposed')
    const exchanged = refreshGoogleAccessToken.mock.calls.map((c) => c[0])
    expect(exchanged).toContain('refresh-ci-gm-exposed')
    // The personal (oldest) account's token was NEVER exchanged — the leak.
    expect(exchanged).not.toContain('refresh-PERSONAL-oldest')
    expect(exchanged).not.toContain('refresh-ci-gm-personal')
  })

  it('does not let an ungranted sibling Google service ride along on a granted one', async () => {
    const tools = new Map()
    const { connectorStore, connectorInstanceStore, connectorGrantStore } = stores()

    await composeForTest({
      userId: 'owner-1',
      assistantId: 'a-1',
      tools,
      connectorStore: connectorStore as never,
      settingsStore: settingsStoreStub() as never,
      connectorInstanceStore: connectorInstanceStore as never,
      connectorGrantStore: connectorGrantStore as never,
      assistantTeamId: 'ws-fls',
      keepBuiltinsDirect: true,
    })

    const names = [...tools.keys()]
    // Only Gmail was granted — the connected-but-ungranted Calendar must not appear.
    expect(names).toContain('gmailSendMessage')
    expect(names.some((n) => n.startsWith('googleCalendar'))).toBe(false)
    expect(names.some((n) => n.startsWith('googleTasks'))).toBe(false)
  })

  it('queues one versioned enrichment after a full-Drive content read', async () => {
    const connectorStore = {
      list: vi.fn().mockResolvedValue([]),
      getCredentials: vi.fn(),
      getConfig: vi.fn().mockResolvedValue({}),
      setConnected: vi.fn(),
    }
    const connectorInstanceStore = {
      getCredentialsSystem: vi.fn().mockResolvedValue({ client_id: 'google_refresh', client_secret: 'refresh-drive' }),
      updateCredentialsSystem: vi.fn(),
      markHealth: vi.fn(),
      listByWorkspaceSystem: vi.fn().mockResolvedValue(explicitConnectorBindings([])),
    }
    const connectorGrantStore = {
      listForTargetSystem: vi.fn().mockResolvedValue(explicitConnectorBindings([{
        grantedByUserId: 'grantor-1',
        instance: {
          id: 'ci-drive-exposed', scope: 'user', userId: 'grantor-1', workspaceId: null,
          provider: 'gdrive', label: 'Company Drive', url: null, custom: false,
          connected: true, healthStatus: 'ok', sensitivity: 'confidential',
          config: { driveAccessMode: 'full_drive_readonly' },
        },
      }])),
    }
    const tools = new Map()
    enqueueGDriveLazyEnrichment.mockClear()

    await composeForTest({
      userId: 'owner-1', assistantId: 'a-1', tools,
      connectorStore: connectorStore as never,
      settingsStore: settingsStoreStub() as never,
      connectorInstanceStore: connectorInstanceStore as never,
      connectorGrantStore: connectorGrantStore as never,
      assistantTeamId: 'ws-1',
      keepBuiltinsDirect: true,
    })

    const read = tools.get('googleDriveGetFileContent') as { execute: (input: unknown, context: unknown) => Promise<unknown> }
    await read.execute({ fileId: 'drive-file-1' }, {})
    expect(enqueueGDriveLazyEnrichment).toHaveBeenCalledWith(expect.objectContaining({
      workspaceId: 'ws-1',
      connectorInstanceId: 'ci-drive-exposed',
      externalFileId: 'drive-file-1',
      sourceVersion: '128',
    }))
  })

  it('uses the local catalog for selected-folder search and rejects out-of-scope reads', async () => {
    getGDriveCatalogRuntimeScope.mockResolvedValue({
      configured: true,
      syncScope: 'selected_folders',
      status: 'done',
      selectedFolders: [{ id: 'folder-1', name: 'Company' }],
    })
    listGDriveCatalogFiles.mockResolvedValue([{
      externalFileId: 'drive-file-1',
      name: 'Renewal playbook',
      mimeType: 'application/vnd.google-apps.document',
      sourceVersion: '128',
      modifiedTime: '2026-08-10T08:30:00.000Z',
      sizeBytes: null,
      webViewLink: 'https://drive.google.com/file/drive-file-1',
      parentIds: ['folder-1'],
      folderPath: ['Company'],
      isFolder: false,
    }])
    getGDriveCatalogReadPolicy.mockImplementation(async (input: unknown) => ({
      configured: true,
      syncScope: 'selected_folders',
      status: 'done',
      selectedFolders: [{ id: 'folder-1', name: 'Company' }],
      allowed: (input as { externalFileId: string }).externalFileId === 'drive-file-1',
    }))
    const connectorStore = {
      list: vi.fn().mockResolvedValue([]),
      getCredentials: vi.fn(),
      getConfig: vi.fn().mockResolvedValue({}),
      setConnected: vi.fn(),
    }
    const connectorInstanceStore = {
      getCredentialsSystem: vi.fn().mockResolvedValue({ client_id: 'google_refresh', client_secret: 'refresh-drive' }),
      updateCredentialsSystem: vi.fn(),
      markHealth: vi.fn(),
      listByWorkspaceSystem: vi.fn().mockResolvedValue(explicitConnectorBindings([])),
    }
    const connectorGrantStore = {
      listForTargetSystem: vi.fn().mockResolvedValue(explicitConnectorBindings([{
        grantedByUserId: 'grantor-1',
        instance: {
          id: 'ci-drive-exposed', scope: 'user', userId: 'grantor-1', workspaceId: null,
          provider: 'gdrive', label: 'Company Drive', url: null, custom: false,
          connected: true, healthStatus: 'ok', sensitivity: 'confidential',
          config: { driveAccessMode: 'full_drive_readonly' },
        },
      }])),
    }
    const tools = new Map()
    await composeForTest({
      userId: 'owner-1', assistantId: 'a-1', tools,
      connectorStore: connectorStore as never,
      settingsStore: settingsStoreStub() as never,
      connectorInstanceStore: connectorInstanceStore as never,
      connectorGrantStore: connectorGrantStore as never,
      assistantTeamId: 'ws-1',
      keepBuiltinsDirect: true,
    })

    const list = tools.get('googleDriveListFiles') as { execute: (input: unknown, context: unknown) => Promise<{ data: unknown }> }
    const listed = await list.execute({ query: 'renewal' }, {})
    expect(listGDriveCatalogFiles).toHaveBeenCalledWith(expect.objectContaining({ query: 'renewal' }))
    expect(listed.data).toEqual([expect.objectContaining({ id: 'drive-file-1' })])

    const read = tools.get('googleDriveGetFileContent') as { execute: (input: unknown, context: unknown) => Promise<{ data: unknown; isError?: boolean }> }
    const blocked = await read.execute({ fileId: 'outside-file' }, {})
    expect(blocked.isError).toBe(true)
    expect(String(blocked.data)).toContain('outside the Google Drive folders')
    expect(getDriveFileContentWithMetadata).not.toHaveBeenCalledWith(expect.anything(), 'outside-file', expect.anything())
  })

  it('injects every exposed Gmail account and honors an exact extra-account enable switch', async () => {
    const { connectorStore, connectorInstanceStore, connectorGrantStore } = stores()
    connectorGrantStore.listForTargetSystem.mockResolvedValue(explicitConnectorBindings([
      {
        grantedByUserId: 'grantor-1',
        instance: {
          id: 'ci-gm-exposed', provider: 'gmail', label: 'Personal Gmail',
          connectedEmail: 'personal@example.com', connected: true, healthStatus: 'ok',
          custom: false, url: null, createdAt: new Date('2026-07-01T00:00:00Z'),
        },
      },
      {
        grantedByUserId: 'grantor-1',
        instance: {
          id: 'ci-gm-work', provider: 'gmail', label: 'Work Gmail',
          connectedEmail: 'work@example.com', connected: true, healthStatus: 'ok',
          custom: false, url: null, createdAt: new Date('2026-07-02T00:00:00Z'),
        },
      },
    ]))
    const assistantConnectorStore = {
      isEnabled: vi.fn().mockResolvedValue(true),
    }
    const tools = new Map()

    await composeForTest({
      userId: 'owner-1', assistantId: 'a-1', tools,
      connectorStore: connectorStore as never,
      settingsStore: settingsStoreStub() as never,
      assistantConnectorStore: assistantConnectorStore as never,
      connectorInstanceStore: connectorInstanceStore as never,
      connectorGrantStore: connectorGrantStore as never,
      assistantTeamId: 'ws-fls', keepBuiltinsDirect: true,
    })

    const names = [...tools.keys()] as string[]
    expect(names).toContain('gmailSendMessage')
    const variant = names.find((name) => name.startsWith('gmailSendMessage__'))
    expect(variant).toBeTruthy()
    expect((tools.get(variant!) as { description: string }).description).toMatch(/^\[Work Gmail\]/)
    expect(assistantConnectorStore.isEnabled).toHaveBeenCalledWith(
      'a-1', 'gmail:ci-gm-work', 'gmail',
    )

    assistantConnectorStore.isEnabled.mockImplementation(async (
      _assistantId: string,
      connectorId: string,
    ) => connectorId !== 'gmail:ci-gm-work')
    const disabledTools = new Map()
    await composeForTest({
      userId: 'owner-1', assistantId: 'a-1', tools: disabledTools,
      connectorStore: connectorStore as never,
      settingsStore: settingsStoreStub() as never,
      assistantConnectorStore: assistantConnectorStore as never,
      connectorInstanceStore: connectorInstanceStore as never,
      connectorGrantStore: connectorGrantStore as never,
      assistantTeamId: 'ws-fls', keepBuiltinsDirect: true,
    })
    expect([...disabledTools.keys()].some((name) => String(name).startsWith('gmailSendMessage__'))).toBe(false)

    // Exact account switches are independent in both directions: disabling
    // the canonical account must not hide a secondary account that has an
    // explicit enabled row.
    assistantConnectorStore.isEnabled.mockImplementation(async (
      _assistantId: string,
      connectorId: string,
    ) => connectorId !== 'gmail')
    const extraOnlyTools = new Map()
    await composeForTest({
      userId: 'owner-1', assistantId: 'a-1', tools: extraOnlyTools,
      connectorStore: connectorStore as never,
      settingsStore: settingsStoreStub() as never,
      assistantConnectorStore: assistantConnectorStore as never,
      connectorInstanceStore: connectorInstanceStore as never,
      connectorGrantStore: connectorGrantStore as never,
      assistantTeamId: 'ws-fls', keepBuiltinsDirect: true,
    })
    expect(extraOnlyTools.has('gmailSendMessage')).toBe(false)
    expect([...extraOnlyTools.keys()].some((name) => String(name).startsWith('gmailSendMessage__'))).toBe(true)
  })

  it('injects every exposed GitHub account as an exact-credential variant', async () => {
    const connectorStore = {
      list: vi.fn().mockResolvedValue([
        { id: 'ci-gh-primary', connectorId: 'github', name: 'GitHub - hinson', connected: true, createdAt: new Date('2026-07-01T00:00:00Z') },
        { id: 'ci-gh-work', connectorId: 'github', name: 'GitHub - brian', connected: true, createdAt: new Date('2026-07-02T00:00:00Z') },
      ]),
    }
    const connectorInstanceStore = {
      getCredentialsSystem: vi.fn(async (id: string) => ({ client_id: 'github_pat', client_secret: `pat-${id}` })),
      updateCredentialsSystem: vi.fn(), markHealth: vi.fn(),
      listByWorkspaceSystem: vi.fn().mockResolvedValue(explicitConnectorBindings([])),
    }
    const connectorGrantStore = {
      listForTargetSystem: vi.fn().mockResolvedValue(explicitConnectorBindings([
        { grantedByUserId: 'grantor-1', instance: { id: 'ci-gh-primary', provider: 'github', label: 'GitHub - hinson', connected: true, healthStatus: 'ok', custom: false, url: null, createdAt: new Date('2026-07-01T00:00:00Z') } },
        { grantedByUserId: 'grantor-1', instance: { id: 'ci-gh-work', provider: 'github', label: 'GitHub - brian', connected: true, healthStatus: 'ok', custom: false, url: null, createdAt: new Date('2026-07-02T00:00:00Z') } },
      ])),
    }
    const tools = new Map()

    await composeForTest({
      userId: 'owner-1', assistantId: 'a-1', tools,
      connectorStore: connectorStore as never,
      settingsStore: settingsStoreStub() as never,
      connectorInstanceStore: connectorInstanceStore as never,
      connectorGrantStore: connectorGrantStore as never,
      assistantTeamId: 'ws-fls', keepBuiltinsDirect: true,
    })

    const names = [...tools.keys()] as string[]
    expect(names).toContain('githubListIssues')
    expect(names.some((name) => name.startsWith('githubListIssues__'))).toBe(true)
  })
})

describe('[COMP:integrations/connector-health] team-native connector health gate', () => {
  function teamGithub(healthStatus: 'ok' | 'auth_failed') {
    return {
      id: 'ci-ws', scope: 'workspace', userId: null, workspaceId: 'ws-1',
      provider: 'github', label: 'Use Brian', connectedEmail: null, url: null,
      custom: false, config: {}, sensitivity: 'internal', connected: true,
      ingestionEnabled: false, credentialsType: 'oauth', healthStatus,
      lastError: null, lastCheckedAt: null, createdBy: null,
      createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-01-01T00:00:00Z'),
    }
  }
  function makeStores(healthStatus: 'ok' | 'auth_failed') {
    return {
      connectorStore: { list: vi.fn().mockResolvedValue([]), getCredentials: vi.fn().mockResolvedValue(null) },
      connectorInstanceStore: {
        listByWorkspaceSystem: vi.fn().mockResolvedValue(explicitConnectorBindings([teamGithub(healthStatus)])),
        getCredentialsSystem: vi.fn().mockResolvedValue({ client_id: 'github_pat', client_secret: 'pat-ws' }),
        getAuthCredentialsSystem: vi.fn().mockResolvedValue(null),
        markHealth: vi.fn(),
      },
    }
  }

  it('injects a healthy team-native GitHub connector (no reconnect notice)', async () => {
    const tools = new Map()
    const { connectorStore, connectorInstanceStore } = makeStores('ok')
    const result = await composeForTest({
      userId: 'u-1', assistantId: 'a-1', tools,
      connectorStore: connectorStore as never,
      settingsStore: settingsStoreStub() as never,
      connectorInstanceStore: connectorInstanceStore as never,
      assistantTeamId: 'ws-1',
      keepBuiltinsDirect: true,
    })
    expect([...tools.keys()]).toContain('githubSearchRepositories')
    expect(result.unavailable.some((u) => /stopped working/i.test(u))).toBe(false)
  })

  it('skips a dead team-native GitHub connector and tells the model to reconnect', async () => {
    const tools = new Map()
    const { connectorStore, connectorInstanceStore } = makeStores('auth_failed')
    const result = await composeForTest({
      userId: 'u-1', assistantId: 'a-1', tools,
      connectorStore: connectorStore as never,
      settingsStore: settingsStoreStub() as never,
      connectorInstanceStore: connectorInstanceStore as never,
      assistantTeamId: 'ws-1',
      keepBuiltinsDirect: true,
    })
    expect([...tools.keys()].some((n) => n.startsWith('githubSearchRepositories'))).toBe(false)
    expect(result.unavailable.some((u) => /reconnect required/i.test(u) && /github/i.test(u))).toBe(true)
  })
})

describe('[COMP:api/workspace-tool-policy-store] team-owned connector shared policy', () => {
  function teamGithub() {
    return {
      id: 'ci-ws', scope: 'workspace', userId: null, workspaceId: 'ws-1',
      provider: 'github', label: 'Team GitHub', connectedEmail: null, url: null,
      custom: false, config: {}, sensitivity: 'internal', connected: true,
      ingestionEnabled: false, credentialsType: 'oauth', healthStatus: 'ok',
      lastError: null, lastCheckedAt: null, createdBy: null,
      createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-01-01T00:00:00Z'),
    }
  }
  function stores() {
    return {
      connectorStore: { list: vi.fn().mockResolvedValue([]), getCredentials: vi.fn().mockResolvedValue(null) },
      connectorInstanceStore: {
        listByWorkspaceSystem: vi.fn().mockResolvedValue(explicitConnectorBindings([teamGithub()])),
        getCredentialsSystem: vi.fn().mockResolvedValue({ client_id: 'github_pat', client_secret: 'pat-ws' }),
        getAuthCredentialsSystem: vi.fn().mockResolvedValue(null),
        markHealth: vi.fn(),
      },
    }
  }

  it('resolves a team-owned tool policy from workspace_tool_policy, not the per-user store', async () => {
    const tools = new Map()
    const { connectorStore, connectorInstanceStore } = stores()
    // The per-user store would ALLOW (stub returns undefined → default), but the
    // workspace policy BLOCKS this tool — the shared policy must win.
    const workspaceToolPolicyStore = {
      getPolicy: vi.fn().mockImplementation(async (_ws: string, _server: string, tool: string) =>
        tool === 'githubSearchRepositories'
          ? { id: 'p1', workspaceId: 'ws-1', serverName: 'github', toolName: tool, policy: 'block', classification: 'read', updatedBy: 'u-x', updatedAt: new Date() }
          : null,
      ),
      setPolicy: vi.fn(),
      listForWorkspace: vi.fn().mockResolvedValue([]),
    }
    await composeForTest({
      userId: 'u-1', assistantId: 'a-1', tools,
      connectorStore: connectorStore as never,
      settingsStore: settingsStoreStub() as never,
      connectorInstanceStore: connectorInstanceStore as never,
      workspaceToolPolicyStore: workspaceToolPolicyStore as never,
      assistantTeamId: 'ws-1',
      keepBuiltinsDirect: true,
    })
    // The workspace store was consulted, and its `block` excluded the tool.
    expect(workspaceToolPolicyStore.getPolicy).toHaveBeenCalledWith('ws-1', 'github', 'githubSearchRepositories')
    expect([...tools.keys()]).not.toContain('githubSearchRepositories')
  })
})

describe('[COMP:api/mcp-surface] Microsoft Graph (msgraph) built-in', () => {
  // Read-only Teams tools over a rotating-refresh-token credential. Unlike
  // github/notion/fathom there is no extras path: `msgraph` is
  // `single_instance` in OFFICIAL_CONNECTORS, so a second account can never
  // reach the injector. See docs/architecture/integrations/msgraph.md.
  const MSGRAPH_TOOLS = [
    'msTeamsListTeams',
    'msTeamsListChannels',
    'msTeamsReadChannelMessages',
    'msTeamsReadThreadReplies',
    'msTeamsListChats',
    'msTeamsReadChatMessages',
    'msTeamsSearchMessages',
    'msTeamsListMembers',
    'msTeamsFindPerson',
  ]

  function msgraphStore(connected: boolean, credentials?: string) {
    return {
      list: vi.fn().mockResolvedValue([
        { id: 'ci-ms', connectorId: 'msgraph', name: 'Microsoft Teams', connected, url: null, custom: false, createdAt: new Date('2026-01-01T00:00:00Z') },
      ]),
      getCredentials: vi.fn().mockResolvedValue({
        client_id: 'msgraph_oauth',
        client_secret: credentials ?? JSON.stringify({
          accessToken: 'access-1',
          refreshToken: 'refresh-1',
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        }),
      }),
      upsert: vi.fn(),
    }
  }

  async function inject(opts: {
    connected?: boolean
    settingsStore?: unknown
    /** Override the stored envelope (e.g. one carrying a workspace app pair). */
    credentials?: string
  } = {}): Promise<{ tools: Map<string, unknown>; unavailable: string[] }> {
    const tools = new Map()
    const result = await composeForTest({
      userId: 'u-1',
      assistantId: 'a-1',
      tools,
      connectorStore: msgraphStore(opts.connected ?? true, opts.credentials) as never,
      settingsStore: (opts.settingsStore ?? settingsStoreStub()) as never,
      keepBuiltinsDirect: true,
    })
    return { tools, unavailable: result.unavailable }
  }

  beforeEach(() => {
    getConnectorConfig.mockImplementation((provider: string) =>
      provider === 'msgraph' ? { clientId: 'entra-app', clientSecret: 'entra-secret' } : undefined,
    )
  })
  afterEach(() => {
    getConnectorConfig.mockReset()
    getConnectorConfig.mockReturnValue(undefined)
  })

  it('injects all nine read-only Teams tools when connected and enabled', async () => {
    const { tools } = await inject()
    for (const name of MSGRAPH_TOOLS) expect([...tools.keys()], name).toContain(name)
  })

  it('injects nothing and announces the gap when the connector is disconnected', async () => {
    const { tools, unavailable } = await inject({ connected: false })
    for (const name of MSGRAPH_TOOLS) expect(tools.has(name)).toBe(false)
    expect(unavailable.join('\n')).toMatch(/Microsoft Teams: not connected/)
  })

  it('no-ops entirely on a connector-less boot', async () => {
    // Open single-player: no MSGRAPH_CLIENT_ID/SECRET and nothing connected.
    // Silent — not even a not-connected notice, since nothing could connect.
    getConnectorConfig.mockReturnValue(undefined)
    const { tools, unavailable } = await inject({ connected: false })
    for (const name of MSGRAPH_TOOLS) expect(tools.has(name)).toBe(false)
    expect(unavailable.join('\n')).not.toMatch(/Microsoft Teams/)
  })

  /**
   * Deployment config is no longer the GATE, only a fallback: a workspace that
   * registered its own Entra app (migration 394) connects through an app this
   * process has no env var for, and the pair rides in the grant envelope so
   * the refresh path can find it without a workspace id.
   */
  it('injects a workspace-owned connection with no deployment config at all', async () => {
    getConnectorConfig.mockReturnValue(undefined)
    const { tools } = await inject({
      credentials: packMsGraphTokens({
        accessToken: 'at',
        refreshToken: 'rt',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        appClientId: 'ws-client',
        appClientSecret: 'ws-secret',
      }),
    })
    for (const name of MSGRAPH_TOOLS) expect([...tools.keys()], name).toContain(name)
  })

  /**
   * Connected, but nothing can rotate the token — a self-host that removed its
   * env config after users connected. Injecting tools that would all fail at
   * the first refresh is worse than saying the connector is unavailable.
   */
  it('announces the gap when a connected grant has no app to refresh it', async () => {
    getConnectorConfig.mockReturnValue(undefined)
    const { tools, unavailable } = await inject()
    for (const name of MSGRAPH_TOOLS) expect(tools.has(name)).toBe(false)
    expect(unavailable.join('\n')).toMatch(/Microsoft Teams: not connected/)
  })

  it('lands blocked tools in unavailable[] instead of the tool map', async () => {
    const blockAll = {
      getPolicy: vi.fn(async ({ toolName }: { toolName: string }) =>
        toolName.startsWith('msTeams') ? { policy: 'block' } : undefined,
      ),
    }
    const { tools, unavailable } = await inject({ settingsStore: blockAll })
    for (const name of MSGRAPH_TOOLS) {
      expect(tools.has(name), name).toBe(false)
      expect(unavailable).toContain(`${name} (blocked by policy)`)
    }
  })

  it('is single_instance, so a second connected instance produces no variant tools', async () => {
    const tools = new Map()
    const connectorStore = {
      list: vi.fn().mockResolvedValue([
        { id: 'ci-ms1', connectorId: 'msgraph', name: 'Microsoft Teams', connected: true, url: null, custom: false, createdAt: new Date('2026-01-01T00:00:00Z') },
        { id: 'ci-ms2', connectorId: 'msgraph', name: 'Second', connected: true, url: null, custom: false, createdAt: new Date('2026-02-01T00:00:00Z') },
      ]),
      getCredentials: vi.fn().mockResolvedValue({ client_id: 'msgraph_oauth', client_secret: '{}' }),
      upsert: vi.fn(),
    }
    await composeForTest({
      userId: 'u-1', assistantId: 'a-1', tools,
      connectorStore: connectorStore as never,
      settingsStore: settingsStoreStub() as never,
      connectorInstanceStore: {
        getCredentialsSystem: vi.fn(), updateCredentialsSystem: vi.fn(), markHealth: vi.fn(),
      } as never,
      keepBuiltinsDirect: true,
    })
    expect([...tools.keys()]).toContain('msTeamsListTeams')
    expect([...tools.keys()].some((n) => n.startsWith('msTeamsListTeams__'))).toBe(false)
  })

  it('registers its tools in the drift-sweep table so local tool search can see them', async () => {
    // The DESCRIBED_TOOLS_BY_CONNECTOR entry is what turns injected
    // tools into an mcp_search local source — omitting it injects tools the
    // model can never find. Assert the fold, not just the constant.
    expect(DESCRIBED_TOOLS_BY_CONNECTOR.msgraph).toEqual(MSGRAPH_TOOLS)

    const tools = new Map()
    await composeForTest({
      userId: 'u-1', assistantId: 'a-1', tools,
      connectorStore: msgraphStore(true) as never,
      settingsStore: settingsStoreStub() as never,
      keepBuiltinsDirect: false,
    })
    // Folded out of the direct map, reachable through mcp_search.
    expect(tools.has('msTeamsListTeams')).toBe(false)
    expect(tools.has('mcp_search')).toBe(true)
    const searchTool = tools.get('mcp_search') as { execute: (i: unknown, c: unknown) => Promise<{ data: unknown }> }
    const hit = await searchTool.execute({ query: 'teams channel messages' }, {} as never)
    expect(JSON.stringify(hit.data)).toContain('msTeamsReadChannelMessages')
  })
})

describe('[COMP:api/mcp-surface] msgraph workspace overlays', () => {
  // The suite above exercises the PERSONAL-assistant path (no assistantTeamId),
  // which base-loads the owner's connectors. Every assistant that a user
  // actually chats with is workspace-scoped, and the workspace connector-scoping
  // gate suppresses that base load entirely — so for a real assistant the two
  // overlays (member-exposure grant, team-native instance) are the ONLY source
  // of msgraph tools. A provider missing from the overlay branch chains is
  // connected, healthy, and governable in Studio while being invisible at
  // runtime. See docs/architecture/integrations/mcp.md → "Workspace connector
  // scoping" and integrations/msgraph.md §7.
  const PROBE_TOOLS = ['msTeamsListTeams', 'msTeamsSearchMessages', 'msTeamsFindPerson']

  /** A live (unexpired) tuple, so getAccessToken short-circuits the refresh. */
  function packed(refreshToken: string): string {
    return JSON.stringify({
      accessToken: `access-${refreshToken}`,
      refreshToken,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    })
  }

  const exposedInstance = {
    id: 'ci-ms-exposed', scope: 'user', userId: 'grantor-1', workspaceId: null,
    provider: 'msgraph', label: 'Microsoft Teams', url: null, custom: false,
    connected: true, healthStatus: 'ok', config: {}, sensitivity: 'internal',
    updatedAt: new Date('2026-07-28T00:00:00Z'),
  }

  function stores() {
    const connectorStore = {
      // The grantor's dual-written mcp_connectors row + a DECOY older personal
      // instance: provider-wide credential lookup would pick the decoy.
      list: vi.fn().mockResolvedValue([
        { id: 'ci-ms-personal', connectorId: 'msgraph', name: 'Personal Teams', connected: true, url: null, custom: false, createdAt: new Date('2026-01-01T00:00:00Z') },
        { id: 'ci-ms-exposed', connectorId: 'msgraph', name: 'Microsoft Teams', connected: true, url: null, custom: false, createdAt: new Date('2026-07-28T00:00:00Z') },
      ]),
      getCredentials: vi.fn().mockResolvedValue({ client_id: 'msgraph_oauth', client_secret: packed('refresh-PERSONAL-oldest') }),
      upsert: vi.fn(),
    }
    const connectorInstanceStore = {
      getCredentialsSystem: vi.fn(async (id: string) => ({ client_id: 'msgraph_oauth', client_secret: packed(`refresh-${id}`) })),
      updateCredentialsSystem: vi.fn(),
      markHealth: vi.fn(),
      listByWorkspaceSystem: vi.fn().mockResolvedValue(explicitConnectorBindings([])),
    }
    const connectorGrantStore = {
      listForTargetSystem: vi.fn().mockResolvedValue(explicitConnectorBindings([])),
    }
    return { connectorStore, connectorInstanceStore, connectorGrantStore }
  }

  beforeEach(() => {
    msGraphTokenResolvers.length = 0
    getConnectorConfig.mockImplementation((provider: string) =>
      provider === 'msgraph' ? { clientId: 'entra-app', clientSecret: 'entra-secret' } : undefined,
    )
  })
  afterEach(() => {
    getConnectorConfig.mockReset()
    getConnectorConfig.mockReturnValue(undefined)
  })

  it.each(['owned', 'exposed'] as const)('withholds %s department connectors from turns outside that department before credentials', async lane => {
    const diagnostics = vi.spyOn(console, 'info').mockImplementation(() => {})
    const { connectorStore, connectorInstanceStore, connectorGrantStore } = stores()
    const instance = { ...exposedInstance, label: 'PRIVATE-CONNECTOR-LABEL', compartments: ['team:product'], projectIds: ['project'] }
    if (lane === 'owned') connectorInstanceStore.listByWorkspaceSystem.mockResolvedValue(explicitConnectorBindings([
      { ...instance, scope: 'workspace', userId: null, workspaceId: 'ws-1' },
    ]))
    else connectorGrantStore.listForTargetSystem.mockResolvedValue(explicitConnectorBindings([
      { grantedByUserId: 'grantor-1', instance, compartments: ['team:product'], projectIds: ['project'] },
    ]))
    const inject = async (mutationCompartments: string[], expectRestriction = true) => {
      const tools = new Map()
      const result = await composeForTest({
        userId: 'owner-1', assistantId: 'a-1', tools,
        connectorStore: connectorStore as never, settingsStore: settingsStoreStub() as never,
        connectorInstanceStore: connectorInstanceStore as never,
        connectorGrantStore: connectorGrantStore as never,
        assistantTeamId: 'ws-1', keepBuiltinsDirect: true,
        contextScope: { effectiveCompartments: ['team:product', 'team:marketing'],
          effectiveProjectIds: ['project'], access: { mutationCompartments } },
      })
      expect(result.unavailable.filter(message => message.includes('current execution scope'))).toEqual(expectRestriction ? [
        'Connector discovery is limited by the current execution scope. Some connectors belong to a department or Project this turn cannot reach; searching again cannot bypass this restriction.',
      ] : [])
      expect(JSON.stringify(result.unavailable)).not.toContain(instance.id)
      expect(JSON.stringify(result.unavailable)).not.toContain(instance.label)
      expect(JSON.stringify(result.unavailable)).not.toContain('team:product')
      return tools
    }
    const denied = await inject(['team:marketing'])
    for (const name of PROBE_TOOLS) expect(denied.has(name)).toBe(false)
    expect(msGraphTokenResolvers).toHaveLength(0)
    expect(connectorInstanceStore.getCredentialsSystem).not.toHaveBeenCalled()
    // Flat scope metadata cannot replace the missing authenticated initiator.
    const matching = await inject(['team:product'])
    for (const name of PROBE_TOOLS) expect(matching.has(name)).toBe(false)
    expect(connectorInstanceStore.getCredentialsSystem).not.toHaveBeenCalled()
    expect(diagnostics.mock.calls).toEqual(Array.from({ length: 2 }, () => [
      '[mcp-catalog] connector discovery scope restriction',
      { assistantId: 'a-1', workspaceId: 'ws-1', reason: 'connector_exposure_outside_execution_scope' },
    ]))
    diagnostics.mockRestore()
  })

  it.each(['owned', 'exposed'] as const)('does not treat an unbound company-wide scope as native membership for %s connectors', async lane => {
    const tools = new Map()
    const diagnostics = vi.spyOn(console, 'info').mockImplementation(() => {})
    const { connectorStore, connectorInstanceStore, connectorGrantStore } = stores()
    const instance = { ...exposedInstance, compartments: ['team:product'], projectIds: ['project'] }
    if (lane === 'owned') connectorInstanceStore.listByWorkspaceSystem.mockResolvedValue(explicitConnectorBindings([
      { ...instance, scope: 'workspace', userId: null, workspaceId: 'ws-1' },
    ]))
    else connectorGrantStore.listForTargetSystem.mockResolvedValue(explicitConnectorBindings([
      { grantedByUserId: 'grantor-1', instance, compartments: ['team:product'], projectIds: ['project'] },
    ]))

    const result = await composeForTest({
      userId: 'owner-1', assistantId: 'a-1', tools,
      connectorStore: connectorStore as never, settingsStore: settingsStoreStub() as never,
      connectorInstanceStore: connectorInstanceStore as never,
      connectorGrantStore: connectorGrantStore as never,
      assistantTeamId: 'ws-1', keepBuiltinsDirect: true,
      contextScope: { effectiveCompartments: null, effectiveProjectIds: null,
        access: { mutationCompartments: null } },
    })

    for (const name of PROBE_TOOLS) expect(tools.has(name)).toBe(false)
    expect(msGraphTokenResolvers).toHaveLength(0)
    expect(connectorInstanceStore.getCredentialsSystem).not.toHaveBeenCalled()
    expect(result.unavailable.some(message => message.includes('execution scope'))).toBe(true)
    expect(diagnostics).toHaveBeenCalledTimes(1)
    diagnostics.mockRestore()
  })

  it('injects Teams tools for a workspace assistant through a member-exposure grant', async () => {
    const tools = new Map()
    const { connectorStore, connectorInstanceStore, connectorGrantStore } = stores()
    connectorGrantStore.listForTargetSystem.mockResolvedValue(explicitConnectorBindings([
      { grantedByUserId: 'grantor-1', instance: exposedInstance },
    ]))

    await composeForTest({
      userId: 'owner-1', assistantId: 'a-1', tools,
      connectorStore: connectorStore as never,
      settingsStore: settingsStoreStub() as never,
      connectorInstanceStore: connectorInstanceStore as never,
      connectorGrantStore: connectorGrantStore as never,
      assistantTeamId: 'ws-1',
      keepBuiltinsDirect: true,
    })

    for (const name of PROBE_TOOLS) expect([...tools.keys()], name).toContain(name)
  })

  it('binds the granted connector to the EXPOSED instance, not the grantor\'s oldest account', async () => {
    // Same rule as the 2026-07-08 Gmail incident: gating on the grant while
    // resolving credentials provider-wide picks the grantor's oldest connected
    // account, which may never have been exposed to this workspace.
    const tools = new Map()
    const { connectorStore, connectorInstanceStore, connectorGrantStore } = stores()
    connectorGrantStore.listForTargetSystem.mockResolvedValue(explicitConnectorBindings([
      { grantedByUserId: 'grantor-1', instance: exposedInstance },
    ]))

    await composeForTest({
      userId: 'owner-1', assistantId: 'a-1', tools,
      connectorStore: connectorStore as never,
      settingsStore: settingsStoreStub() as never,
      connectorInstanceStore: connectorInstanceStore as never,
      connectorGrantStore: connectorGrantStore as never,
      assistantTeamId: 'ws-1',
      keepBuiltinsDirect: true,
    })

    expect(msGraphTokenResolvers.length).toBeGreaterThan(0)
    const token = await msGraphTokenResolvers[msGraphTokenResolvers.length - 1]!()
    expect(token).toBe('access-refresh-ci-ms-exposed')
    expect(connectorInstanceStore.getCredentialsSystem).toHaveBeenCalledWith('ci-ms-exposed')
  })

  it.each(['personal', 'exposed', 'owned'] as const)('fences a pending %s refresh and denies the cached tool after reconnect', async lane => {
    const { connectorStore, connectorInstanceStore, connectorGrantStore } = stores()
    const instanceId = lane === 'personal' ? 'ci-ms-personal' : exposedInstance.id
    const old = { accessToken: 'expired', refreshToken: 'predecessor', expiresAt: '2000-01-01T00:00:00Z',
      tenantId: 'tenant-A', objectId: 'account-A' }
    const predecessor = JSON.stringify(old)
    let blob = predecessor
    const read = async () => ({ client_id: 'msgraph_oauth', client_secret: blob })
    const rotate = vi.fn(async (id: string, expected: string, next: string) => {
      expect(id).toBe(instanceId)
      if (expected !== blob) return false
      blob = next
      return true
    })
    connectorStore.getCredentials.mockImplementation(read)
    connectorInstanceStore.getCredentialsSystem.mockImplementation(read)
    const personal = { ...connectorStore, rotateMsGraphCredentials: (userId: string, ...args: Parameters<typeof rotate>) => {
      expect(userId).toBe('owner-1')
      return rotate(...args)
    } }
    const instances = { ...connectorInstanceStore, rotateMsGraphCredentialsSystem: rotate }
    if (lane === 'exposed') connectorGrantStore.listForTargetSystem.mockResolvedValue(explicitConnectorBindings([
      { grantedByUserId: 'grantor-1', instance: exposedInstance },
    ]))
    if (lane === 'owned') instances.listByWorkspaceSystem.mockResolvedValue(explicitConnectorBindings([
      { ...exposedInstance, scope: 'workspace', userId: null, workspaceId: 'ws-1' },
    ]))
    await composeForTest({ userId: 'owner-1', assistantId: 'a-1', tools: new Map(),
      connectorStore: personal as never, connectorInstanceStore: instances as never,
      connectorGrantStore: connectorGrantStore as never, settingsStore: settingsStoreStub() as never,
      assistantTeamId: lane === 'personal' ? undefined : 'ws-1', keepBuiltinsDirect: true,
    })
    const resolveToken = msGraphTokenResolvers.at(-1)!
    const replacement = JSON.stringify({ ...old, chatOnly: true, accessToken: 'restricted', refreshToken: 'new',
      expiresAt: '2099-01-01T00:00:00Z' })
    const refresh = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      // The callback commits while Microsoft is processing the old refresh request.
      blob = replacement
      return Response.json({ access_token: 'stale-rotated', refresh_token: 'stale-refresh', expires_in: 3600 })
    })
    try {
      await expect(resolveToken()).rejects.toThrow('connection changed')
      expect(rotate).toHaveBeenCalledWith(instanceId, predecessor, expect.stringContaining('stale-rotated'))
      expect(blob).toBe(replacement)
      await expect(resolveToken()).rejects.toThrow('connection changed')
      for (const changed of [{ tenantId: 'tenant-B' }, { objectId: 'account-B' }]) {
        blob = JSON.stringify({ ...old, ...changed, accessToken: 'replacement-account', expiresAt: '2099-01-01T00:00:00Z' })
        await expect(resolveToken()).rejects.toThrow('connection changed')
      }
      expect(refresh).toHaveBeenCalledTimes(1)
      blob = predecessor
      refresh.mockImplementationOnce(async () => {
        blob = replacement
        return Response.json({ error: 'invalid_grant' }, { status: 400 })
      })
      await expect(resolveToken()).rejects.toThrow('connection changed')
      expect(connectorStore.upsert).not.toHaveBeenCalled()
      expect(connectorInstanceStore.updateCredentialsSystem).not.toHaveBeenCalled()
    } finally {
      refresh.mockRestore()
    }
  })

  it('announces a reconnect instead of injecting when the granted instance is dead', async () => {
    const tools = new Map()
    const { connectorStore, connectorInstanceStore, connectorGrantStore } = stores()
    connectorGrantStore.listForTargetSystem.mockResolvedValue(explicitConnectorBindings([
      { grantedByUserId: 'grantor-1', instance: { ...exposedInstance, healthStatus: 'auth_failed' } },
    ]))

    const result = await composeForTest({
      userId: 'owner-1', assistantId: 'a-1', tools,
      connectorStore: connectorStore as never,
      settingsStore: settingsStoreStub() as never,
      connectorInstanceStore: connectorInstanceStore as never,
      connectorGrantStore: connectorGrantStore as never,
      assistantTeamId: 'ws-1',
      keepBuiltinsDirect: true,
    })

    expect(tools.has('msTeamsListTeams')).toBe(false)
    // The reconnect wording specifically — a bare "Microsoft Teams" match also
    // passes on the not-connected notice the suppressed base load emits, which
    // is what this suite exists to distinguish.
    expect(result.unavailable.join('\n')).toMatch(/Microsoft Teams .*reconnect required/)
  })

  it('retracts the base pass\'s not-connected advert once the grant overlay injects', async () => {
    // The advert and the tools shipped together before this: the model held
    // nine Teams tools while Layer-1 context said Teams was not connected, and
    // answered from the advert ("it has no interactive tools I can call").
    const tools = new Map()
    const { connectorStore, connectorInstanceStore, connectorGrantStore } = stores()
    connectorGrantStore.listForTargetSystem.mockResolvedValue(explicitConnectorBindings([
      { grantedByUserId: 'grantor-1', instance: exposedInstance },
    ]))

    const result = await composeForTest({
      userId: 'owner-1', assistantId: 'a-1', tools,
      connectorStore: connectorStore as never,
      settingsStore: settingsStoreStub() as never,
      connectorInstanceStore: connectorInstanceStore as never,
      connectorGrantStore: connectorGrantStore as never,
      assistantTeamId: 'ws-1',
      keepBuiltinsDirect: true,
    })

    expect([...tools.keys()]).toContain('msTeamsListTeams')
    expect(result.unavailable.join('\n')).not.toMatch(/Microsoft Teams: not connected/)
    // Providers that genuinely did not inject keep their advert.
    expect(result.unavailable.join('\n')).toMatch(/GitHub: not connected/)
  })

  it('pins the issued connector account and refuses replacement before loading credentials', async () => {
    const { connectorStore, connectorInstanceStore, connectorGrantStore } = stores()
    let instance = { ...exposedInstance, id: 'ci-ms-team', scope: 'workspace', userId: null,
      workspaceId: 'ws-1', connectedEmail: 'first@example.com' }
    const bindings: Record<string, string> = {}
    async function inject(bindingMaximum?: Record<string, string>) {
      connectorInstanceStore.listByWorkspaceSystem.mockResolvedValue(explicitConnectorBindings([instance]))
      const tools = new Map()
      await composeForTest({ userId: 'owner-1', assistantId: 'a-1', tools,
        connectorStore: connectorStore as never, settingsStore: settingsStoreStub() as never,
        connectorInstanceStore: connectorInstanceStore as never, connectorGrantStore: connectorGrantStore as never,
        assistantTeamId: 'ws-1', keepBuiltinsDirect: true, bindingMaximum,
        onAdmittedBinding: (key, fingerprint) => { if (!bindingMaximum) bindings[key] = fingerprint },
      })
      return tools
    }
    expect((await inject()).has(PROBE_TOOLS[0])).toBe(true)
    expect(Object.keys(bindings)).toEqual(['instance:ci-ms-team'])
    expect((await inject(bindings)).has(PROBE_TOOLS[0])).toBe(true)
    connectorInstanceStore.getCredentialsSystem.mockClear()
    instance = { ...instance, connectedEmail: 'replacement@example.com' }
    expect((await inject(bindings)).has(PROBE_TOOLS[0])).toBe(false)
    expect(connectorInstanceStore.getCredentialsSystem).not.toHaveBeenCalled()
    expect((await inject({})).has(PROBE_TOOLS[0])).toBe(false)
  })

  it('injects Teams tools for a team-native (workspace-scoped) msgraph instance', async () => {
    const tools = new Map()
    const { connectorStore, connectorInstanceStore, connectorGrantStore } = stores()
    connectorInstanceStore.listByWorkspaceSystem.mockResolvedValue(explicitConnectorBindings([
      {
        id: 'ci-ms-team', scope: 'workspace', userId: null, workspaceId: 'ws-1',
        provider: 'msgraph', label: 'Company Teams', url: null, custom: false,
        connected: true, healthStatus: 'ok', config: {}, sensitivity: 'internal',
        updatedAt: new Date('2026-07-28T00:00:00Z'),
      },
    ]))

    await composeForTest({
      userId: 'owner-1', assistantId: 'a-1', tools,
      connectorStore: connectorStore as never,
      settingsStore: settingsStoreStub() as never,
      connectorInstanceStore: connectorInstanceStore as never,
      connectorGrantStore: connectorGrantStore as never,
      assistantTeamId: 'ws-1',
      keepBuiltinsDirect: true,
    })

    for (const name of PROBE_TOOLS) expect([...tools.keys()], name).toContain(name)
    const token = await msGraphTokenResolvers[msGraphTokenResolvers.length - 1]!()
    expect(token).toBe('access-refresh-ci-ms-team')
  })
})

describe('[COMP:api/mcp-surface] descriptorLifecycleSize', () => {
  it('reports the discovery-cache size as a non-negative number', () => {
    const size = descriptorLifecycleSize()
    expect(typeof size).toBe('number')
    expect(size).toBeGreaterThanOrEqual(0)
  })
})

describe('[COMP:tools/google-maps] built-in Maps discovery', () => {
  const ctx = {
    userId: 'u-1', assistantId: 'a-1', sessionId: 's-1', appId: 'test',
    channelType: 'web', channelId: 'c-1', abortSignal: new AbortController().signal,
  }

  async function injectMaps(keepBuiltinsDirect: boolean) {
    const callTool = vi.fn().mockResolvedValue({ weather: 'sunny' })
    const tools = new Map(createGoogleMapsTools({ callTool }).map((tool) => [tool.name, tool]))
    await composeForTest({
      userId: 'u-1', assistantId: 'a-1', tools,
      connectorStore: { list: vi.fn().mockResolvedValue([]) } as never,
      settingsStore: settingsStoreStub() as never,
      keepBuiltinsDirect,
    })
    return { tools, callTool }
  }

  it('folds Maps behind mcp_search and preserves underlying result metadata', async () => {
    const { tools, callTool } = await injectMaps(false)
    expect(tools.has('googleMapsSearchPlaces')).toBe(false)
    expect(tools.has('googleMapsLookupWeather')).toBe(false)
    expect(tools.has('googleMapsComputeRoute')).toBe(false)

    const search = tools.get('mcp_search')!
    const hits = await search.execute({ query: 'Google Maps weather' }, ctx)
    expect(JSON.stringify(hits.data)).toContain('googleMapsLookupWeather')

    const call = tools.get('mcp_call')!
    const result = await call.execute({
      server: 'google-maps',
      tool: 'googleMapsLookupWeather',
      args: { location: { address: 'Hong Kong' } },
    }, ctx)
    expect(callTool).toHaveBeenCalledWith(
      'lookup_weather',
      { location: { address: 'Hong Kong' } },
      ctx.abortSignal,
    )
    expect(result.meta?.transientProviderContent).toBe(true)
  })

  it('keeps canonical Maps names direct for workflow allow-lists', async () => {
    const { tools } = await injectMaps(true)
    expect([...tools.keys()]).toEqual(expect.arrayContaining([
      'googleMapsSearchPlaces',
      'googleMapsLookupWeather',
      'googleMapsComputeRoute',
    ]))
  })
})

describe('[COMP:api/mcp-surface] built-in fold vs direct (keepBuiltinsDirect)', () => {
  // The contract a workflow `assistant_call` step's `tools` allow-list depends
  // on. With the flag OFF, a built-in connector tool is DELETED from the map
  // and reachable only through `mcp_search` — so pinning it by name resolves to
  // nothing. The callee sets the flag whenever the caller pins an allow-list;
  // this suite is what makes that safe to rely on.
  function githubConnector() {
    return {
      list: vi.fn().mockResolvedValue([
        { id: 'ci-1', connectorId: 'github', name: 'GitHub', connected: true, createdAt: new Date(0) },
      ]),
      getCredentials: vi.fn().mockResolvedValue({ client_secret: 'ghp_test' }),
    }
  }

  async function injectWith(keepBuiltinsDirect: boolean) {
    const tools = new Map()
    const result = await composeForTest({
      userId: 'u-1',
      assistantId: 'a-1',
      tools,
      connectorStore: githubConnector() as never,
      settingsStore: settingsStoreStub() as never,
      keepBuiltinsDirect,
    })
    return { tools, result }
  }

  it('keeps githubListPullRequests under its own name when direct', async () => {
    const { tools } = await injectWith(true)
    expect(tools.has('githubListPullRequests')).toBe(true)
    expect(tools.has('githubGetPullRequest')).toBe(true)
  })

  it('folds it behind mcp_search when NOT direct (why a pinned name resolved to nothing)', async () => {
    const { tools } = await injectWith(false)
    expect(tools.has('githubListPullRequests')).toBe(false)
    expect(tools.has('mcp_search')).toBe(true)
    expect(tools.has('mcp_call')).toBe(true)
  })

  // ── The prod failure this fold caused (2026-07-23) ────────────────
  // Composed against the REAL injector, because the bug lives in the gap
  // between two individually-correct halves: the pluck (above) and the
  // closed-world prompt. TaskMaster held a live github grant, saw
  // ["mcp_search","mcp_call"] as its whole tool map, read a system prompt
  // asserting that map plus the unavailable list was the complete
  // integration surface, and denied a GitHub write it was authorized for.
  describe('closed-world prompt vs the folded surface', () => {
    it('never leaves a connected connector in neither the tool map nor the unavailable list without a search order', async () => {
      // ONE injector run supplies BOTH halves — the map and the unavailable
      // list have to come from the same turn or the composition proves nothing.
      const tools = new Map()
      const result = await composeForTest({
        userId: 'u-1',
        assistantId: 'a-1',
        tools,
        connectorStore: githubConnector() as never,
        settingsStore: settingsStoreStub() as never,
        keepBuiltinsDirect: false,
      })

      // Guard the guard: an empty list would make the github assertion below
      // vacuous, and this turn genuinely adverts other disconnected providers.
      expect(result.unavailable.length).toBeGreaterThan(0)
      // github is connected, so it is correctly absent from `unavailable`...
      expect(result.unavailable.some((u) => /github/i.test(u))).toBe(false)
      // ...and plucked, so it is absent from the visible tool map too.
      expect([...tools.keys()].some((n) => /^github/i.test(n))).toBe(false)
      expect(tools.has('mcp_search')).toBe(true)

      // Which means the prompt must NOT treat those two sets as exhaustive.
      const prompt = buildUnavailableCapabilitiesPrompt(
        result.unavailable,
        tools,
        result.searchableSources,
      )
      expect(prompt).not.toContain('This list plus your tools is the complete integration surface')
      expect(prompt).toContain('mcp_search')
    })

    it('still emits the search order when every connector is healthy (empty unavailable list)', async () => {
      const { tools, result } = await injectWith(false)
      const prompt = buildUnavailableCapabilitiesPrompt([], tools, result.searchableSources)
      expect(prompt).toContain('mcp_search')
      expect(result.searchableSources).toContain('GitHub')
      expect(prompt).toContain('"GitHub"')
    })
  })
})

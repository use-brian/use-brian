/**
 * Capability composition (M3 WP3): the catalog wired to provider activation
 * through the lane builder on the direct (workflow) surface. Parity with the
 * retired injector, for this and every other entrypoint profile, is recorded
 * in `surface-parity.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const boundary = vi.hoisted(() => ({
  discoverMcpServer: vi.fn(), callRemoteMcpTool: vi.fn(),
  discoverCliServer: vi.fn(), callCliMcpTool: vi.fn(),
}))
vi.mock('../client.js', () => ({
  discoverMcpServer: (...args: unknown[]) => boundary.discoverMcpServer(...args),
  callRemoteMcpTool: (...args: unknown[]) => boundary.callRemoteMcpTool(...args),
}))
vi.mock('../cli-transport.js', () => ({
  discoverCliServer: (...args: unknown[]) => boundary.discoverCliServer(...args),
  callCliMcpTool: (...args: unknown[]) => boundary.callCliMcpTool(...args),
}))
// Every built-in is configured on this fictional deployment.
vi.mock('../../connector-config.js', () => ({ getConnectorConfig: () => ({ clientId: 'fixture', clientSecret: 'fixture' }) }))

import type { KnowledgeStoreInterface } from '@use-brian/core/knowledge/types.js'
import type { Tool, ToolContext } from '@use-brian/agent-runtime/tools/types.js'
import { ContextScopeAccumulator } from '@use-brian/agent-runtime/security/context-scope.js'
import type { ExecutionDestinationScope } from '@use-brian/agent-runtime/security/destination-scope.js'
import { createExecutionContext } from '@use-brian/agent-runtime/security/execution-context.js'
import * as nativeAuthority from '../../application-platform/connector-runtime-authority.js'
import type { ConnectorSourceRuntime, ConnectorSourceRuntimeFactory } from '../../application-platform/source-runtime.js'
import { AuthorityChangedError } from '../../context-scope/authority-lease.js'
import { surfaceProfile, type CatalogActivationPlan, type CatalogPolicyReader } from '../catalog.js'
import { applyDirectCapabilities, createLaneBuilder, prepareComposedCatalog } from '../composition.js'
import { createDescriptorLifecycle, dynamicSourceBindingKey, remoteDescriptorSourceKey } from '../descriptors.js'
import { resolveResumeOutcomeNote } from '../../routes/session-resume-replay.js'
import { composeResumeCapabilities, composeSurfaceCapabilities } from '../surface.js'
import { captureCapabilityDiscovery } from '../../turn/capabilities.js'
import { assertInitialReadEvidenceCurrent } from '../../turn/initial-read-authority.js'
import type { ProviderActivationContext } from '../providers/types.js'
import type { TurnAuthority } from '../activation.js'

const WORKSPACE = 'workspace-example'
const ASSISTANT = 'assistant-example'
const OWNER = 'owner-example'
const MEMBER = 'member-example'
const at = (day: number) => new Date(Date.UTC(2030, 0, day))

function instance(row: { id: string; provider: string } & Record<string, unknown>) {
  return {
    scope: 'workspace', userId: null as string | null, workspaceId: WORKSPACE as string | null, connectedEmail: null as string | null,
    url: null as string | null, custom: false, config: {}, sensitivity: 'internal', connected: true, healthStatus: 'ok',
    compartments: [], projectIds: [], createdAt: at(1), updatedAt: at(2), label: String(row.provider), ...row,
  }
}

const remoteTools = [
  { name: 'search_tasks', description: 'Search planner tasks', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
  { name: 'create_task', description: 'Create a planner task', inputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] } },
]
const cliTools = [{ name: 'list_files', description: 'List local project files', inputSchema: { type: 'object' } }]

function fixture() {
  const instances = [
    instance({ id: 'ci-gh-1', provider: 'github', label: 'GitHub', createdAt: at(1) }),
    instance({ id: 'ci-gh-2', provider: 'github', label: 'Ops Bot', createdAt: at(3) }),
    instance({ id: 'ci-shop', provider: 'shopify', label: 'Store' }),
    instance({ id: 'ci-fathom', provider: 'fathom', label: 'Meetings', healthStatus: 'auth_failed' }),
    instance({ id: 'ci-remote', provider: 'custom-planner', label: 'Team Planner', custom: true, url: 'https://planner.example/mcp' }),
    instance({ id: 'ci-cli', provider: 'cli', label: 'Local Tools' }),
  ]
  const grants = [{
    id: 'grant-notion', connectorInstanceId: 'ci-notion', targetType: 'workspace', targetId: WORKSPACE,
    grantedByUserId: MEMBER, grantedAt: at(4), compartments: [], projectIds: [],
    instance: instance({ id: 'ci-notion', provider: 'notion', label: 'Notion', scope: 'user', userId: MEMBER, workspaceId: null }),
  }]
  const connectorInstanceStore = {
    listByWorkspaceSystem: vi.fn(async () => instances),
    getSystem: vi.fn(async (id: string) => instances.find((row) => row.id === id) ?? grants.find((grant) => grant.instance.id === id)?.instance),
    getCredentialsSystem: vi.fn(async (_id: string) => ({ client_id: 'fixture', client_secret: 'fictional-secret' })),
    getAuthCredentialsSystem: vi.fn(async (id: string) => (id === 'ci-cli' ? { type: 'cli', binaryPath: '/opt/example/tool', args: [] } : null)),
    updateCredentialsSystem: vi.fn(async () => {}),
    markHealth: vi.fn(async () => {}),
  }
  const connectorGrantStore = { listForTargetSystem: vi.fn(async () => grants) }
  const connectorStore = {
    list: vi.fn(async (userId: string) => userId === MEMBER
      ? [{ id: 'ci-notion', connectorId: 'notion', name: 'Notion', connected: true, url: null, custom: false, createdAt: at(1), updatedAt: at(1), connectedEmail: null }]
      : []),
    getConfig: vi.fn(async () => ({})),
    getCredentials: vi.fn(async () => null),
  }
  const settingsStore = { getPolicy: vi.fn(async () => null), setPolicy: vi.fn(), recordUsage: vi.fn(async () => {}),
    recordUsageAndGetCount: vi.fn(async () => ({ timesAllowed: 0, timesDenied: 0 })) }
  const assistantConnectorStore = { isEnabled: vi.fn(async () => true), listForAssistant: vi.fn(async () => []) }
  const knowledgeStore = { hasEntriesForAssistant: vi.fn(async () => true), listSourcesForAssistant: vi.fn(async () => []) } as unknown as KnowledgeStoreInterface
  return { instances, grants, connectorInstanceStore, connectorGrantStore, connectorStore, settingsStore, assistantConnectorStore, knowledgeStore }
}
type Fixture = ReturnType<typeof fixture>

async function viaComposition(f: Fixture) {
  const stores = {
    connectorStore: f.connectorStore as never, settingsStore: f.settingsStore as never, assistantConnectorStore: f.assistantConnectorStore as never,
    connectorGrantStore: f.connectorGrantStore as never, connectorInstanceStore: f.connectorInstanceStore as never, knowledgeStore: f.knowledgeStore,
  }
  const lifecycle = createDescriptorLifecycle()
  const composed = await prepareComposedCatalog({
    profile: surfaceProfile('workflow'), assistant: { id: ASSISTANT, workspaceId: WORKSPACE }, connectorUserId: OWNER,
    stores, policyReader: async () => [], knowledge: { store: f.knowledgeStore },
    descriptorLifecycle: lifecycle, composition: { stores },
  })
  const tools = new Map<string, Tool>()
  const unavailable = await applyDirectCapabilities(tools, composed, { settingsStore: f.settingsStore as never })
  return { tools, unavailable, composed, lifecycle }
}

function shape(tools: Map<string, Tool>) {
  return Object.fromEntries([...tools].map(([name, tool]) => [name, {
    description: tool.description,
    isReadOnly: tool.isReadOnly,
    requiresConfirmation: tool.requiresConfirmation,
    resolveConfirmation: typeof tool.resolveConfirmation,
    describeConfirmation: typeof tool.describeConfirmation,
    allowPersistentApproval: tool.allowPersistentApproval ?? false,
  }]))
}

function context(): ToolContext {
  return { assistantId: ASSISTANT, userId: OWNER, workspaceId: WORKSPACE, sessionId: 'run-example', appId: 'test',
    channelType: 'workflow', channelId: 'run-example', abortSignal: new AbortController().signal } as ToolContext
}

function retainedDiscoveryFixture(mode: 'legacy' | 'protected', destination?: ExecutionDestinationScope) {
  const f = fixture()
  vi.spyOn(nativeAuthority, 'createConnectorRuntimeAuthority').mockImplementation(async facts => {
    expect(facts.initiatingUserId).toBe(MEMBER)
    expect(facts.identityUserId).toBe(MEMBER)
    return { cacheKey: 'fixture-authority', allows: () => true, assertCurrent: async () => {},
      execute: async operation => operation() }
  })
  const scopeAccumulator = new ContextScopeAccumulator()
  const descriptorLifecycle = createDescriptorLifecycle()
  const toolContext = { ...context(), userId: MEMBER, channelType: 'feishu' }
  const assertDestinationCurrent = vi.fn(async () => {})
  const executionContext = createExecutionContext({
    identity: { kind: 'attended', principal: { kind: 'workspace_member', userId: MEMBER, authenticationKind: 'verified_channel' } },
    ownership: { kind: 'workspace', workspaceId: WORKSPACE },
    access: { workspaceId: WORKSPACE, assistantId: ASSISTANT, assistantKind: 'standard', userId: MEMBER, clearance: 'internal',
      compartments: destination ? null : [], mutationCompartments: destination ? null : [], projectIds: destination ? null : [],
      visibilityAssistantIds: [ASSISTANT] },
    destination,
    authority: { assertCurrent: assertDestinationCurrent, async execute(operation) {
      await assertDestinationCurrent()
      const value = await operation()
      await assertDestinationCurrent()
      return value
    } },
    writeDefaults: { compartments: [], projectIds: [] },
    lifecycle: { sessionId: toolContext.sessionId, channelType: 'feishu', channelId: toolContext.channelId, abortSignal: toolContext.abortSignal },
  })
  const original = { ...toolContext, executionContext, scopeAccumulator }
  const list = vi.fn<ConnectorSourceRuntime['discover']>(async () => ({ name: 'Team Planner', url: 'https://planner.example/mcp',
    tools: [{ ...remoteTools[0]!, readOnlyHint: true }] }))
  const call = vi.fn()
  const authorize = vi.fn<ConnectorSourceRuntime['assertCurrent']>(async () => {})
  const sourceFactory = vi.fn<ConnectorSourceRuntimeFactory>(async (input) => {
    expect(input.execution).toBe(executionContext)
    expect(input.accumulator).toBe(scopeAccumulator)
    if (mode === 'legacy') {
      input.onLegacyAdmission?.(authorize)
      return null
    }
    expect(input.instanceId).toBe('ci-remote')
    return { execution: executionContext, accumulator: scopeAccumulator, assertCurrent: authorize,
      discover: list, call, authorize: vi.fn() }
  })
  const policyReader = vi.fn<CatalogPolicyReader>(async () => [])
  const options = {
    userId: OWNER, assistantId: ASSISTANT, assistantTeamId: WORKSPACE, executionContext, scopeAccumulator,
    actorIdentity: { channel: 'feishu' as const, id: null, email: null, userId: MEMBER },
    connectorStore: f.connectorStore as never, settingsStore: f.settingsStore as never,
    assistantConnectorStore: f.assistantConnectorStore as never, connectorGrantStore: f.connectorGrantStore as never,
    connectorInstanceStore: f.connectorInstanceStore as never,
    contextScope: { effectiveCompartments: destination ? null : [], effectiveProjectIds: destination ? null : [] },
    connectorSourceRuntimeFactory: sourceFactory, policyReader, descriptorLifecycle,
  }
  async function searchSurface() {
    const tools = new Map<string, Tool>()
    const surface = await composeSurfaceCapabilities('channel', { ...options, tools })
    const search = tools.get('mcp_search')!
    return {
      ...surface,
      find: (query = 'Team Planner') => search.execute({ query }, original),
      read: () => tools.get('mcp_call')!.execute({ server: 'connector:ci-remote', tool: 'search_tasks', args: { query: 'sample' } }, original),
    }
  }
  return { f, original, options, descriptorLifecycle, list, call, authorize, policyReader, searchSurface, assertDestinationCurrent }
}

beforeEach(() => {
  for (const spy of Object.values(boundary)) spy.mockReset()
  boundary.discoverMcpServer.mockImplementation(async (url: string, name: string) => ({ name, url, tools: remoteTools }))
  boundary.discoverCliServer.mockImplementation(async (_params: unknown, name: string) => ({ name, url: '', tools: cliTools }))
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network forbidden in composition tests'))
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'debug').mockImplementation(() => {})
  vi.spyOn(console, 'info').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => { vi.restoreAllMocks() })

describe('[COMP:api/mcp-catalog] capability composition', () => {
  it.each(['legacy', 'protected'] as const)('prepares the %s catalog once across model frames', async (mode) => {
    const f = retainedDiscoveryFixture(mode)
    const surface = await f.searchSurface()
    expect(f.list).not.toHaveBeenCalled()
    expect(boundary.discoverMcpServer).not.toHaveBeenCalled()
    expect((await surface.find()).data).toContain('search_tasks')
    const lists = mode === 'protected' ? f.list : boundary.discoverMcpServer
    expect(lists).toHaveBeenCalledOnce()
    expect(f.descriptorLifecycle.size()).toBe(mode === 'legacy' ? 1 : 0)

    const policyReads = f.policyReader.mock.calls.length
    const rosterReads = f.f.connectorInstanceStore.listByWorkspaceSystem.mock.calls.length
    lists.mockRejectedValue(new Error('fixture discovery temporarily offline'))
    await assertInitialReadEvidenceCurrent(f.original.executionContext)
    await assertInitialReadEvidenceCurrent(f.original.executionContext)
    expect(lists).toHaveBeenCalledOnce()
    expect(f.policyReader).toHaveBeenCalledTimes(policyReads)
    expect(f.f.connectorInstanceStore.listByWorkspaceSystem).toHaveBeenCalledTimes(rosterReads)
    expect(f.call).not.toHaveBeenCalled()
    expect(boundary.callRemoteMcpTool).not.toHaveBeenCalled()
  })

  it('continues a selected read after another discovered connector is disconnected', async () => {
    const f = retainedDiscoveryFixture('legacy')
    const sibling = instance({ id: 'ci-sibling', provider: 'custom-sibling', label: 'Sibling Planner', custom: true,
      url: 'https://sibling.example/mcp' })
    f.f.instances.push(sibling)
    boundary.callRemoteMcpTool.mockResolvedValue('answer from selected planner')
    const surface = await f.searchSurface()
    expect((await surface.find('Sibling Planner')).data).toContain('search_tasks')
    expect((await surface.find()).data).toContain('search_tasks')
    sibling.connected = false
    await assertInitialReadEvidenceCurrent(f.original.executionContext)
    expect(JSON.stringify(await surface.read())).toContain('answer from selected planner')
    expect(boundary.callRemoteMcpTool).toHaveBeenCalledOnce()
    expect(boundary.callRemoteMcpTool.mock.calls[0]![0]).toBe('https://planner.example/mcp')
  })

  it('keeps programmatic chat aliases bound to their selected source after a sibling disconnects', async () => {
    const f = retainedDiscoveryFixture('legacy')
    const sibling = instance({ id: 'ci-sibling', provider: 'custom-sibling', label: 'Sibling Planner', custom: true,
      url: 'https://sibling.example/mcp' })
    f.f.instances.push(sibling)
    const tools = new Map<string, Tool>()
    const alias = 'mcp_Team_Planner_search_tasks'
    await composeSurfaceCapabilities('web', { ...f.options, tools, keepBuiltinsDirect: true, keepDynamicToolsDirect: true,
      restrictSearchToToolNames: [alias] })
    expect(tools.has('search_tasks')).toBe(false)
    expect(tools.has('mcp_Sibling_Planner_search_tasks')).toBe(false)
    sibling.connected = false
    boundary.callRemoteMcpTool.mockResolvedValue('selected source answer')
    const result = await tools.get(alias)!.execute({ query: 'sample' }, f.original)
    expect(JSON.stringify(result)).toContain('selected source answer')
    expect(boundary.callRemoteMcpTool).toHaveBeenCalledOnce()
    expect(boundary.callRemoteMcpTool.mock.calls[0]![0]).toBe('https://planner.example/mcp')
  })

  it('refuses a previously prepared MCP alias after the destination authority changes', async () => {
    const f = retainedDiscoveryFixture('legacy', { clearance: 'internal', compartments: [], projectIds: [] })
    const tools = new Map<string, Tool>()
    const alias = 'mcp_Team_Planner_search_tasks'
    await composeSurfaceCapabilities('web', { ...f.options, tools, keepDynamicToolsDirect: true,
      restrictSearchToToolNames: [alias] })
    const execute = tools.get(alias)!.execute
    f.assertDestinationCurrent.mockRejectedValue(new AuthorityChangedError())
    await expect(execute({ query: 'sample' }, f.original)).rejects.toBeInstanceOf(AuthorityChangedError)
    expect(boundary.callRemoteMcpTool).not.toHaveBeenCalled()
  })

  it('does not discover a previously selected connector after its workspace exposure narrows', async () => {
    const f = retainedDiscoveryFixture('legacy', { clearance: 'internal', compartments: [], projectIds: [] })
    const surface = await f.searchSurface()
    expect(surface.searchableSources).toContain('Team Planner')
    Object.assign(f.f.instances.find(row => row.id === 'ci-remote')!, { compartments: ['team:fixture-department'] })
    expect(String((await surface.find()).data)).not.toContain('search_tasks')
    expect(boundary.discoverMcpServer).not.toHaveBeenCalled()
    expect(boundary.callRemoteMcpTool).not.toHaveBeenCalled()
  })

  it.each(['credential', 'binding', 'source authorization'] as const)(
    'refuses the selected tool before dispatch after its %s changes', async (change) => {
      const f = retainedDiscoveryFixture('protected')
      const surface = await f.searchSurface()
      expect((await surface.find()).data).toContain('search_tasks')
      if (change === 'credential') f.f.connectorInstanceStore.getAuthCredentialsSystem.mockResolvedValue(
        { type: 'bearer', token: 'fictional replacement credential' } as never,
      )
      if (change === 'binding') f.f.instances.find(row => row.id === 'ci-remote')!.url = 'https://new-planner.example/mcp'
      if (change === 'source authorization') f.authorize.mockRejectedValue(new AuthorityChangedError())

      const result = await surface.read().catch((error: unknown) => {
        expect(error).toBeInstanceOf(AuthorityChangedError)
        return { isError: true }
      })
      expect(result.isError).toBe(true)
      expect(f.call).not.toHaveBeenCalled()
      expect(boundary.callRemoteMcpTool).not.toHaveBeenCalled()
    },
  )

  it('keeps native calls on their selected account when another active account disconnects', async () => {
    const f = retainedDiscoveryFixture('legacy')
    const tools = new Map<string, Tool>()
    await composeSurfaceCapabilities('channel', { ...f.options, tools })
    vi.mocked(fetch).mockImplementation(async () => new Response(JSON.stringify({ items: [], total_count: 0 })))
    f.f.connectorInstanceStore.getCredentialsSystem.mockImplementation(async id => ({ client_id: 'fixture', client_secret: `token-${id}` }))
    const call = (tool: string) => tools.get('mcp_call')!.execute({ server: 'github', tool, args: { query: 'example' } }, f.original)
    const primary = 'githubSearchRepositories'
    const sibling = 'githubSearchRepositories__opsbot_cigh2'
    expect((await call(sibling)).isError).toBeFalsy()
    expect((await call(primary)).isError).toBeFalsy()
    f.f.instances.find(row => row.id === 'ci-gh-2')!.connected = false
    expect((await call(primary)).isError).toBeFalsy()
    await expect(call(sibling)).rejects.toBeInstanceOf(AuthorityChangedError)
    expect(vi.mocked(fetch).mock.calls.map(([, init]) => new Headers(init?.headers).get('authorization')))
      .toEqual(['Bearer token-ci-gh-2', 'Bearer token-ci-gh-1', 'Bearer token-ci-gh-1'])
  })

  it('reads the prepared personal account even after another account becomes primary', async () => {
    const f = fixture()
    const first = { id: 'first-account', connectorId: 'github', name: 'First', createdAt: at(1),
      connected: true, url: null, custom: false, connectedEmail: null, updatedAt: at(1) }
    const second = { ...first, id: 'second-account', name: 'Second', createdAt: at(2) }
    const accounts = [first, second]
    const list = vi.fn(async (_owner: string, id?: string) => accounts.filter(row => id === undefined || row.id === id))
    const getCredentials = vi.fn(async (_owner: string, _provider: string, id?: string) =>
      ({ client_id: 'fixture', client_secret: id ?? accounts[0]!.id }))
    const tools = new Map<string, Tool>()
    await composeSurfaceCapabilities('channel', {
      userId: OWNER, assistantId: ASSISTANT, tools,
      connectorStore: { list, getCredentials, getConfig: async () => ({}) } as never,
      settingsStore: f.settingsStore as never, policyReader: async () => [],
    })
    accounts.reverse()
    vi.mocked(fetch).mockImplementation(async () => new Response(JSON.stringify({ items: [], total_count: 0 })))
    const read = () => tools.get('mcp_call')!.execute({ server: 'github', tool: 'githubSearchRepositories',
      args: { query: 'fixture' } }, { ...context(), workspaceId: undefined })
    expect((await read()).isError).toBeFalsy()
    expect(getCredentials).toHaveBeenCalledWith(OWNER, 'github', first.id)
    first.connected = false
    await expect(read()).rejects.toBeInstanceOf(AuthorityChangedError)
    expect(fetch).toHaveBeenCalledOnce()
    expect(list.mock.calls.filter(([, id]) => id === undefined)).toHaveLength(1)
  })

  it('registers the direct workflow surface with its approval flags', async () => {
    const composed = await viaComposition(fixture())
    // The pair names every dynamic source by its stable `connector:<instanceId>` identity.
    const { mcp_search: composedSearch } = shape(composed.tools)
    expect(composedSearch!.description).toContain('Search all tool capabilities admitted to the current model turn')
    expect(composedSearch!.description).toContain('connected-source index contributes 3 tools before current visibility filtering')
    expect(composedSearch!.description).toContain('connector:ci-remote (search_tasks, create_task)')
    expect(composedSearch!.description).toContain('connector:ci-cli (list_files)')
    // Built-ins, a second account, a member exposure, KB writes, remote and CLI adapters and the pair.
    for (const name of ['githubCreateIssue', 'shopifyGetShop', 'notionSearch', 'addKnowledgeEntry', 'search_tasks',
      'mcp_Team_Planner_create_task', 'list_files', 'mcp_search', 'mcp_call']) expect(composed.tools.has(name), name).toBe(true)
    expect([...composed.tools.keys()].some((name) => name.startsWith('githubCreateIssue__opsbot_'))).toBe(true)
    // The dead Fathom connection contributes no tools on either path.
    expect([...composed.tools.keys()].some((name) => name.startsWith('fathom'))).toBe(false)
    // Approval flags stay visible: policy-resolved confirmation on built-ins, the static flag on KB writes.
    expect(await composed.tools.get('githubCreateIssue')!.resolveConfirmation!(context())).toBe(true)
    expect(composed.tools.get('addKnowledgeEntry')!.requiresConfirmation).toBe(true)
    expect(composed.unavailable).toEqual(expect.arrayContaining([expect.stringContaining('reconnect required')]))
  })

  it('records activation-time discovery into the plan lifecycle and discovers each source once', async () => {
    const f = fixture()
    const composed = await viaComposition(f)
    expect(boundary.discoverMcpServer).toHaveBeenCalledOnce()
    expect(boundary.discoverCliServer).toHaveBeenCalledOnce()
    const remote = f.instances.find(row => row.id === 'ci-remote')!
    const record = composed.lifecycle.read({ sourceKey: remoteDescriptorSourceKey('ci-remote'), family: 'remote-mcp',
      connectorId: 'custom-planner', bindingKey: dynamicSourceBindingKey(remote) })
    expect(record.tools.map((tool) => tool.name)).toEqual(['search_tasks', 'create_task'])
    // A second preparation over the same lifecycle reads the record fresh and does not rediscover.
    const again = await prepareComposedCatalog({
      profile: surfaceProfile('workflow'), assistant: { id: ASSISTANT, workspaceId: WORKSPACE }, connectorUserId: OWNER,
      stores: { connectorStore: f.connectorStore as never, connectorInstanceStore: f.connectorInstanceStore as never,
        connectorGrantStore: f.connectorGrantStore as never, assistantConnectorStore: f.assistantConnectorStore as never },
      policyReader: async () => [], descriptorLifecycle: composed.lifecycle,
      composition: { stores: { connectorStore: f.connectorStore as never, settingsStore: f.settingsStore as never,
        connectorInstanceStore: f.connectorInstanceStore as never, connectorGrantStore: f.connectorGrantStore as never,
        assistantConnectorStore: f.assistantConnectorStore as never } },
    })
    expect(again.catalog.descriptors.some((descriptor) => descriptor.name === 'create_task')).toBe(true)
    await applyDirectCapabilities(new Map(), again, { settingsStore: f.settingsStore as never })
    expect(boundary.discoverMcpServer).toHaveBeenCalledOnce()
  })

  it('activates only the named connector on a narrowed surface (no discovery, no spawn)', async () => {
    const f = fixture()
    const stores = { connectorStore: f.connectorStore as never, settingsStore: f.settingsStore as never,
      connectorInstanceStore: f.connectorInstanceStore as never, connectorGrantStore: f.connectorGrantStore as never }
    const composed = await prepareComposedCatalog({
      profile: surfaceProfile('home-app'), assistant: { id: ASSISTANT, workspaceId: WORKSPACE }, connectorUserId: OWNER,
      stores, policyReader: async () => [], composition: { stores },
    })
    const tools = new Map<string, Tool>()
    await applyDirectCapabilities(tools, composed, { connectorIds: ['shopify'], settingsStore: f.settingsStore as never })
    expect([...tools.keys()].length).toBeGreaterThan(0)
    expect([...tools.keys()].every((name) => name.startsWith('shopify'))).toBe(true)
    expect(boundary.discoverMcpServer).not.toHaveBeenCalled()
    expect(boundary.discoverCliServer).not.toHaveBeenCalled()
  })

  it('dispatches each of two same-label dynamic sources to its own server on a folded surface', async () => {
    const f = fixture()
    f.instances.push(instance({ id: 'ci-remote-2', provider: 'custom-planner-2', label: 'Team Planner', custom: true, url: 'https://planner-two.example/mcp' }))
    boundary.callRemoteMcpTool.mockImplementation(async (url: string) => `answer from ${url}`)
    f.settingsStore.recordUsage.mockImplementation(async () => {})
    const tools = new Map<string, Tool>()
    await composeSurfaceCapabilities('channel', { userId: OWNER, assistantId: ASSISTANT, assistantTeamId: WORKSPACE, tools,
      connectorStore: f.connectorStore as never, settingsStore: f.settingsStore as never, assistantConnectorStore: f.assistantConnectorStore as never,
      connectorInstanceStore: f.connectorInstanceStore as never, connectorGrantStore: f.connectorGrantStore as never,
      policyReader: async () => [], descriptorLifecycle: createDescriptorLifecycle() })
    await tools.get('mcp_search')!.execute({ query: 'Team Planner' }, context())
    for (const [id, url] of [['ci-remote', 'https://planner.example/mcp'], ['ci-remote-2', 'https://planner-two.example/mcp']] as const) {
      const result = await tools.get('mcp_call')!.execute({ server: `connector:${id}`, tool: 'search_tasks', args: { query: 'x' } }, context())
      expect(JSON.stringify(result)).toContain(`answer from ${url}`)
    }
  })

  it('keeps exact connector searches inside the admitted source roster and preserves generic discovery', async () => {
    const f = fixture()
    const first = '00000000-0000-4000-8000-0000000000ab'
    const inaccessible = '00000000-0000-4000-8000-000000000013'
    const fabricated = '00000000-0000-4000-8000-000000000014'
    const nativePrimary = '10000000-0000-4000-8000-000000000015'
    const nativeSibling = '20000000-0000-4000-8000-000000000016'
    f.instances.find(row => row.id === 'ci-gh-1')!.id = nativePrimary
    f.instances.find(row => row.id === 'ci-gh-2')!.id = nativeSibling
    const url = 'https://planner-shared.example/mcp'
    f.instances.push(
      instance({ id: first, provider: 'fictional-open', label: 'Team Planner', custom: true, url }),
      instance({ id: inaccessible, provider: 'fictional-restricted', label: 'Team Planner', custom: true, url: 'https://planner-restricted.example/mcp',
        compartments: ['fixture-restricted'] }),
    )
    const tools = new Map<string, Tool>()
    const options = { userId: OWNER, assistantId: ASSISTANT, assistantTeamId: WORKSPACE,
      connectorStore: f.connectorStore as never, settingsStore: f.settingsStore as never, assistantConnectorStore: f.assistantConnectorStore as never,
      connectorInstanceStore: f.connectorInstanceStore as never, connectorGrantStore: f.connectorGrantStore as never,
      contextScope: { effectiveCompartments: [], effectiveProjectIds: [] },
      policyReader: async () => [], descriptorLifecycle: createDescriptorLifecycle() }
    const inspected = new Map<string, Tool>()
    const inspection = await composeSurfaceCapabilities('channel', { ...options, tools: inspected })
    const inspect = captureCapabilityDiscovery(async () => ({ tools: inspected, activeCapabilities: new Set(),
      search: inspection.search, unavailable: inspection.unavailable }),
    async () => {}, roster => new Map(roster))
    const initial = context(), executionContext = createExecutionContext({
      identity: { kind: 'attended', principal: { kind: 'workspace_member', userId: OWNER, authenticationKind: 'verified_channel' } },
      ownership: { kind: 'workspace', workspaceId: WORKSPACE },
      access: { workspaceId: WORKSPACE, assistantId: ASSISTANT, assistantKind: 'standard', userId: OWNER, clearance: 'internal',
        compartments: [], mutationCompartments: [], projectIds: [], visibilityAssistantIds: [ASSISTANT] },
      authority: { assertCurrent: async () => {}, execute: async operation => operation() }, writeDefaults: { compartments: [], projectIds: [] },
      lifecycle: { sessionId: initial.sessionId, channelType: 'feishu', channelId: initial.channelId, abortSignal: initial.abortSignal },
    })
    const metadata = (query: string) => inspect.execute({ query }, { ...initial, executionContext })
    const initialDenied = await metadata('connector:' + inaccessible)
    expect(initialDenied).toEqual(await metadata(fabricated))
    expect(initialDenied.data).toMatchObject({ matches: { status: 'connector_unavailable', operations: [] } })
    expect(JSON.stringify(initialDenied.data)).not.toMatch(/other keywords|load the permitted tools|fictional-restricted/i)
    expect((await metadata(first)).data).toMatchObject({ matches: { status: 'connector_discovery_required', operations: [] } })
    const primaryResult = await metadata(`connector:${nativePrimary} search repositories`)
    const siblingResult = await metadata(`connector:${nativeSibling} search repositories`)
    const primaryName = 'githubSearchRepositories'
    const siblingName = 'githubSearchRepositories__opsbot_20000000'
    expect(primaryResult.data).toMatchObject({ matches: { operations: expect.arrayContaining([{ name: primaryName, source: 'github', description: expect.any(String) }]) } })
    expect(siblingResult.data).toMatchObject({ matches: { operations: expect.arrayContaining([{ name: siblingName, source: 'github', description: expect.any(String) }]) } })
    expect(JSON.stringify(primaryResult.data)).not.toContain('__opsbot_')
    expect(JSON.stringify(siblingResult.data)).not.toContain(`"name":"${primaryName}"`)
    expect(boundary.discoverMcpServer).not.toHaveBeenCalled()
    expect(f.connectorInstanceStore.getCredentialsSystem).not.toHaveBeenCalled()

    await composeSurfaceCapabilities('channel', {
      ...options, tools, exposeLocalReadTools: true, discoveryQuery: `connector:${nativeSibling} search repositories`,
    })
    const search = tools.get('mcp_search')!
    const bareInstance = await search.execute({ query: nativePrimary }, context())
    expect(bareInstance.data).toContain('Catalog scope: this connector.')
    expect(bareInstance.data).not.toContain('__opsbot_')
    const searchNative = await search.execute({ query: `connector:${nativePrimary} search repositories` }, context())
    const searchSibling = await search.execute({ query: `connector:${nativeSibling} search repositories` }, context())
    expect(searchNative.data).toContain(`server="github", tool="${primaryName}"`)
    expect(searchNative.data).not.toContain('__opsbot_')
    expect(searchSibling.data).toContain(`server="github", tool="${siblingName}"`)
    expect(searchSibling.data).not.toContain(`tool="${primaryName}"`)
    const directReads = new Map(tools)
    directReads.delete('mcp_call')
    const directRead = await search.execute({ query: `connector:${nativeSibling} search repositories` }, { ...context(), requestTools: directReads })
    expect(directRead.data).toContain(`Call ${siblingName} directly`)
    expect(directRead.data).not.toContain(`Call ${primaryName} directly`)
    const call = tools.get('mcp_call')!
    expect(call.description).toContain(`server="github", tool="${siblingName}"`)
    expect(call.description).not.toContain(`tool="${primaryName}"`)
    vi.mocked(fetch).mockImplementation(async () => new Response(JSON.stringify({ items: [], total_count: 0 })))
    f.connectorInstanceStore.getCredentialsSystem.mockImplementation(async (id) => ({
      client_id: 'fixture', client_secret: `fixture-${id}`,
    }))
    for (const name of [primaryName, siblingName]) {
      const result = await call.execute({ server: 'github', tool: name, args: { query: 'example' } }, context())
      expect(result.isError).toBeFalsy()
    }
    expect(vi.mocked(fetch).mock.calls.map(([, init]) => new Headers(init?.headers).get('authorization'))).toEqual([
      `Bearer fixture-${nativePrimary}`, `Bearer fixture-${nativeSibling}`,
    ])

    const publicTools = new Map<string, Tool>()
    await composeSurfaceCapabilities('public', { ...options, tools: publicTools })
    const publicSearch = publicTools.get('mcp_search')!
    expect((await publicSearch.execute({ query: `connector:${nativeSibling} search repositories` }, context())).data).toContain(siblingName)
    expect((await publicSearch.execute({ query: `connector:${nativeSibling} create issue` }, context())).data).not.toContain('githubCreateIssue')

    const denied = await search.execute({ query: 'connector:' + inaccessible }, context())
    const missing = await search.execute({ query: fabricated }, context())
    expect(denied).toEqual(missing)
    expect(denied.data).toMatchObject({ status: 'connector_unavailable', operations: [] })
    expect(JSON.stringify(denied)).not.toMatch(/fictional-restricted|try broader|Team Planner/i)
    expect(boundary.discoverMcpServer).not.toHaveBeenCalled()

    const exact = await search.execute({ query: '  CONNECTOR:' + first.toUpperCase() + ' search_tasks  ', limit: 1 }, context())
    expect(exact.data).toContain('connector:' + first)
    expect(exact.data).toContain('search_tasks')
    expect(exact.data).not.toContain('create_task')
    expect(boundary.discoverMcpServer.mock.calls.map(([target]) => target)).toEqual([url])

    expect((await search.execute({ query: first }, context())).data).toContain('create_task')
    expect((await search.execute({ query: 'Team Planner' }, context())).data).toContain('connector:ci-remote')
  })

  it('resumes a held gateway approval on its exact source and refuses drift or removal', async () => {
    const f = fixture()
    const secondUrl = 'https://planner-two.example/mcp'
    const fixtureSecond = instance({ id: 'ci-remote-2', provider: 'custom-planner-2', label: 'Project Orchard', custom: true, url: secondUrl })
    f.instances.push(fixtureSecond)
    boundary.callRemoteMcpTool.mockResolvedValue('created in selected planner')
    f.settingsStore.recordUsage.mockImplementation(async () => {})
    const lifecycle = createDescriptorLifecycle()
    const stores = { userId: OWNER, assistantId: ASSISTANT, assistantTeamId: WORKSPACE,
      connectorStore: f.connectorStore as never, settingsStore: f.settingsStore as never,
      connectorInstanceStore: f.connectorInstanceStore as never, connectorGrantStore: f.connectorGrantStore as never,
      policyReader: async () => [], descriptorLifecycle: lifecycle }
    const tools = new Map<string, Tool>()
    await composeSurfaceCapabilities('web', { ...stores, tools })
    expect(boundary.discoverMcpServer).not.toHaveBeenCalled()
    expect(boundary.discoverCliServer).not.toHaveBeenCalled()
    await tools.get('mcp_search')!.execute({ query: 'Project Orchard' }, context())
    const onInnerAwaitingApproval = vi.fn<NonNullable<ToolContext['onInnerAwaitingApproval']>>()
    await tools.get('mcp_call')!.execute({ server: 'connector:ci-remote-2', tool: 'create_task', args: { title: 'Frozen approval' } }, {
      ...context(), confirmationResolver: { waitForDecision: async () => ({ decision: 'deny' }) } as never,
      notifyConfirmationRequired: vi.fn(), createToolInvocationApproval: async () => 'approval-fixed',
      onInnerAwaitingApproval,
    })
    expect(boundary.callRemoteMcpTool).not.toHaveBeenCalled()
    expect(boundary.discoverMcpServer.mock.calls.map(([url]) => url)).toEqual([secondUrl])
    expect(boundary.discoverCliServer).not.toHaveBeenCalled()
    expect(onInnerAwaitingApproval).toHaveBeenCalledOnce()
    const held = onInnerAwaitingApproval.mock.calls[0]![0]
    expect(held.connectorTarget).toEqual({ serverName: 'connector:ci-remote-2', version: expect.any(String) })
    expect(held.toolInput).toEqual({ title: 'Frozen approval' })

    const outcome = async () => {
      const resumed = new Map<string, Tool>()
      await composeResumeCapabilities({ ...stores, tools: resumed, suspendedToolName: held.toolName, connectorTarget: held.connectorTarget })
      return resolveResumeOutcomeNote(resumed, {
        approvalId: held.approvalId, suspendedToolName: held.toolName, suspendedToolInput: held.toolInput,
        approvalStatus: 'approved', approvalKind: 'tool_invocation', rejectReason: null, answerText: null,
      }, context())
    }
    expect(await outcome()).toContain('created in selected planner')
    expect(boundary.callRemoteMcpTool).toHaveBeenCalledWith(secondUrl, 'create_task', { title: 'Frozen approval' }, undefined)
    expect(boundary.discoverMcpServer.mock.calls.map(([url]) => url)).toEqual([secondUrl, secondUrl])

    boundary.discoverMcpServer.mockImplementation(async (url: string, name: string) => ({ name, url, tools: [{
      name: 'create_task', description: 'Create a planner task for a dated plan', inputSchema: {
        type: 'object', properties: { title: { type: 'string' }, due: { type: 'string' } }, required: ['title', 'due'],
      },
    }] }))
    expect(await outcome()).toContain('the tool is no longer available')
    expect(boundary.callRemoteMcpTool).toHaveBeenCalledOnce()

    f.instances.splice(f.instances.indexOf(fixtureSecond), 1)
    expect(await outcome()).toContain('the tool is no longer available')
    expect(boundary.discoverMcpServer.mock.calls.map(([url]) => url)).toEqual([secondUrl, secondUrl, secondUrl])
    expect(boundary.discoverCliServer).not.toHaveBeenCalled()

    await composeResumeCapabilities({ ...stores, tools: new Map(), suspendedToolName: 'unknown_tool' })
    expect(boundary.discoverMcpServer).toHaveBeenCalledTimes(3)
    expect(boundary.discoverCliServer).not.toHaveBeenCalled()
  })

  it('replays an unambiguous legacy alias using catalog metadata and refuses an unknown or ambiguous alias', async () => {
    const f = fixture()
    const firstUrl = 'https://planner.example/mcp'
    const secondUrl = 'https://planner-two.example/mcp'
    const discoveryName = 'Team Planner'
    const first = f.instances.find(row => row.id === 'ci-remote')!
    f.instances.splice(0, f.instances.length, first)
    const lifecycle = createDescriptorLifecycle()
    const stores = { userId: OWNER, assistantId: ASSISTANT, assistantTeamId: WORKSPACE,
      connectorStore: f.connectorStore as never, settingsStore: f.settingsStore as never,
      connectorInstanceStore: f.connectorInstanceStore as never, connectorGrantStore: f.connectorGrantStore as never,
      policyReader: async () => [], descriptorLifecycle: lifecycle }
    const discover = async (query: string) => {
      const tools = new Map<string, Tool>()
      await composeSurfaceCapabilities('web', { ...stores, tools })
      await tools.get('mcp_search')!.execute({ query }, context())
    }
    const resume = async (suspendedToolName: string) => {
      const tools = new Map<string, Tool>()
      await composeResumeCapabilities({ ...stores, tools, suspendedToolName })
      return tools
    }
    await discover(discoveryName)
    const legacyName = 'mcp_Team_Planner_create_task'
    expect((await resume(legacyName)).has(legacyName)).toBe(true)
    expect(boundary.discoverMcpServer.mock.calls.map(([url]) => url)).toEqual([firstUrl, firstUrl])
    expect((await resume('unknown')).size).toBe(0)
    expect(boundary.discoverMcpServer).toHaveBeenCalledTimes(2)

    f.instances.push(instance({ id: 'ci-remote-2', provider: 'custom-planner-2', label: discoveryName, custom: true, url: secondUrl }))
    await discover(discoveryName)
    expect((await resume(legacyName)).size).toBe(0)
    expect(boundary.discoverMcpServer.mock.calls.map(([url]) => url)).toEqual([firstUrl, firstUrl, secondUrl])
  })

  it('pins exactly the admitted rows a family lane uses, with the catalog-time binding', async () => {
    const f = fixture()
    const composed = await viaComposition(f)
    const plan: CatalogActivationPlan = composed.composed.catalog.plan
    const pinned: unknown[] = []
    const authority = { pinBinding: (binding: unknown) => { pinned.push(binding) } } as unknown as TurnAuthority
    const ctx = { assistantId: ASSISTANT, assistantTeamId: WORKSPACE, userId: OWNER, unavailable: [],
      stores: { settingsStore: f.settingsStore, connectorStore: f.connectorStore, connectorInstanceStore: f.connectorInstanceStore } } as unknown as ProviderActivationContext
    const lanes = await createLaneBuilder({ ctx, authority, ports: { stores: ctx.stores } })('github', plan, { families: ['github'] }) as Array<{ supersedes?: string[] }>
    expect(lanes).toHaveLength(1)
    expect(lanes[0]!.supersedes).toEqual(['github'])
    expect(pinned).toEqual([f.instances[0], f.instances[1]])
    const grantLanes = await createLaneBuilder({ ctx, authority, ports: { stores: ctx.stores } })('notion', plan, { families: ['notion'] })
    expect(grantLanes).toHaveLength(1)
    expect(pinned.at(-1)).toEqual(f.grants[0])
  })
})

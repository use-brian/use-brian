/**
 * Capability roster preparation under the original turn owner (D9, M3 WP5).
 *
 * Every kernel turn prepares its connector capabilities through the M3
 * capability catalog: `composeSurfaceCapabilities` (`mcp/surface.ts`) runs
 * `prepareComposedCatalog` for the entrypoint's surface profile (catalog-only
 * metadata work) and registers the surface into the turn's tool map; tools
 * are built by activation only when a call needs them. Durable resume
 * activates exactly the suspended tool (`composeResumeCapabilities`).
 *
 * The request carries the entrypoint's own parameter block unchanged: web
 * and public pass the route parameter block (`kind: 'route-params'`,
 * `ApplyMcpInjectionParams`), channel and callee pass the surface options
 * directly (`kind: 'surface-options'`). The `kind` names the parameter shape.
 *
 * Web chat hands the routine read port its canonical Calendar read adapters
 * only when the route passes `routineCalendarRead: true`, that is when routine
 * planning can be eligible on this turn. They are late-activated: the port
 * activates exactly the planned read after planning, so preparation activates
 * no connector family on any web turn.
 *
 * The surface module is loaded lazily so the kernel's own import graph does
 * not pull connector assembly into turns that never prepare capabilities.
 *
 * Spec: docs/architecture/engine/turn-kernel.md "Capability roster
 * preparation". [COMP:api/turn-kernel]
 */
import { routeTurn, type CapabilityDescriptorRef, type TurnRoute, type TurnRoutingInput } from '@use-brian/core/workers/turn-routing.js'
import type { ConnectorResumeTarget, Tool, ToolContext, ToolResult } from '@use-brian/agent-runtime/tools/types.js'
import { z } from 'zod'
import { filterToolsByCapabilities, missingToolCapability } from '@use-brian/agent-runtime/tools/capability-gate.js'
import { admittedToolDefinitions, CONVERSATION_CONTEXT_TOOL } from '@use-brian/agent-runtime/engine/query-loop.js'
import { indexNativeToolDefinitions } from '@use-brian/agent-runtime/engine/tool-discovery.js'
import { exactConnectorSearchResult, parseExactConnectorSearch } from '@use-brian/core/mcp/tool-search.js'
import { mailboxGetMessageInput, mailboxSearchInput } from '@use-brian/core/tools/base/mailbox.js'
import { knowledgeSearchInput } from '@use-brian/core/tools/base/knowledge.js'
import { ownsPublicCurrentTurnRead } from '@use-brian/core/tools/base/public-current-turn-read.js'
import { AuthorityChangedError, isAuthorityChangedError } from '../context-scope/authority-lease.js'
import { isDeliveryAudienceUnverifiedError } from '../context-scope/delivery-authority.js'
import { isContextVerificationReadFailure } from '../context-scope/delivery-failure.js'
import { CHAT_ARCHIVE_CHANNELS_TOOL, CHAT_ARCHIVE_REVIEW_TOOL, CHAT_ARCHIVE_SEARCH_TOOL, CHAT_ARCHIVE_TOOLS } from '../chat-archive/tool-catalog.js'
import { retainInitialReadEvidence } from './initial-read-authority.js'
import type { ApplyMcpInjectionParams } from '../routes/route-helpers.js'
import type { SurfaceCapabilities, SurfaceCapabilityOptions } from '../mcp/surface.js'
import { CapabilityCatalogUnavailableError, CONNECTOR_PREPARATION_UNAVAILABLE } from '../mcp/discovery-diagnostics.js'

export type TurnCapabilityProfile = 'web' | 'channel' | 'public' | 'callee' | 'workflow' | 'workspace-mcp' | 'home-app' | 'resume'

/** Every conversation roster, including a callee prepared before model binding,
 * carries the original execution and the accumulator that will receive its reads. */
type TurnCapabilityAuthority = Required<Pick<SurfaceCapabilityOptions, 'executionContext' | 'scopeAccumulator'>>

/** Resume: the entrypoint's stores and identity plus the exact suspended tool. */
export type ResumeCapabilityParams = SurfaceCapabilityOptions & TurnCapabilityAuthority & {
  suspendedToolName: string
  connectorTarget?: ConnectorResumeTarget
}

/**
 * The web/public route parameter block. `routineCalendarRead` (web only) asks
 * for the late-activated canonical Calendar read adapters for the routine read
 * port; the route passes it only when routine planning can be eligible.
 */
export type RouteCapabilityParams = ApplyMcpInjectionParams & TurnCapabilityAuthority & { routineCalendarRead?: boolean }

/** The entrypoint's capability parameters per profile. */
export type TurnCapabilityRequest =
  | { profile: 'web' | 'public'; composition: { kind: 'route-params'; params: RouteCapabilityParams } }
  | { profile: 'channel' | 'callee'; composition: { kind: 'surface-options'; params: SurfaceCapabilityOptions & TurnCapabilityAuthority } }
  | { profile: 'resume'; composition: { kind: 'resume'; params: ResumeCapabilityParams } }

export type TurnCapabilityResult = SurfaceCapabilities
export type InitialReadRequest = TurnCapabilityRequest & { prepared?: TurnCapabilityResult }
export type InitialReadCapabilities = () => Promise<InitialReadRequest | null>
export type InitialMailboxCapabilities = InitialReadCapabilities
export type InitialChatArchiveReads = { assertRecipientCurrent: () => Promise<void>; onRead: () => void }
export type CapabilityDiscoveryRoster = {
  archiveAudience?: string
  tools: ReadonlyMap<string, Tool>
  activeCapabilities: ReadonlySet<string>
  unavailable: readonly string[]
  search?: Tool
  catalogIncomplete?: boolean
  verifyRemote?: boolean
}

/** Discover metadata while retaining the initial transcript and execution roster.
 * The executable roster and each invocation retain their ordinary admission checks. */
export function captureCapabilityDiscovery(
  getRoster: (context: ToolContext) => Promise<CapabilityDiscoveryRoster>,
  assertCurrent: () => Promise<void>,
  bind: (tools: ReadonlyMap<string, Tool>) => Map<string, Tool>,
  connectorRoute?: () => 'query' | 'empty' | 'search' | undefined,
): Tool {
  return {
    name: 'discoverAvailableTools',
    description: 'Check which operations are available to this sender in this chat. Search by service and task. Returns operation metadata and can list tools on a permitted remote connector. For records, use the offered loader or search after loading conversation context. A keyword miss does not establish that a connector is unavailable. A failed catalog check leaves access unverified.',
    inputSchema: z.object({ query: z.string().trim().min(1).max(500).describe('Service and task keywords, an exact tool name, or connector:<instance-id> with optional operation keywords.') }).strict(),
    isReadOnly: true, isConcurrencySafe: false, requiresConfirmation: false,
    async execute({ query }, context) {
      const exact = parseExactConnectorSearch(String(query))
      context.abortSignal.throwIfAborted()
      await assertCurrent()
      let roster: CapabilityDiscoveryRoster
      try {
        roster = await getRoster(context)
        if (roster.catalogIncomplete && !roster.search) throw new CapabilityCatalogUnavailableError()
      } catch (error) {
        context.abortSignal.throwIfAborted()
        if (!(error instanceof CapabilityCatalogUnavailableError)) throw error
        if (exact) return exactConnectorSearchResult('connector_unverified')
        return { isError: true, data: 'The tool catalog could not be verified. Access is unverified. Load the permitted tools or check again later.' }
      }
      context.abortSignal.throwIfAborted()
      const tools = bind(filterToolsByCapabilities(new Map(roster.tools), roster.activeCapabilities))
      const definitions = admittedToolDefinitions(tools, false)
      const search = tools.get('mcp_search')
      // Reuse the admitted index's authority checks and visibility rules. Supplying
      // a metadata catalog does not install schemas or a dispatcher on this frame.
      const canSearchIndex = search?.acceptsToolCatalog && roster.search === roster.tools.get('mcp_search')
        && allowsInitialDirectRead(search) && !search.confirmationMode
      const result: ToolResult = canSearchIndex
        ? await search.execute({ query, limit: 5 }, {
          ...context, requestTools: tools, activeCapabilities: roster.activeCapabilities,
          admittedToolCatalog: { definitions, mode: 'eager', metadataOnly: true, verifyRemote: roster.verifyRemote, loadSchemas() {} },
        })
        : exact ? exactConnectorSearchResult(roster.catalogIncomplete === false && !search ? 'connector_unavailable' : 'connector_unverified')
        : { data: { operations: indexNativeToolDefinitions(definitions.filter(tool =>
            !['mcp_search', 'mcp_call', 'discoverTools'].includes(tool.name)))(String(query), 5)
            .map(({ name, description }) => ({ name, description, source: 'Brian' })) } }
      context.abortSignal.throwIfAborted()
      await assertCurrent()
      if (result.isError) return result
      // requestTools is a worker inheritance map. Only the turn owner knows
      // which preparation tools this model can invoke on its current frame.
      const route = connectorRoute?.()
      const history = context.executionContext?.lifecycle.channelType === 'telegram'
        ? CONVERSATION_CONTEXT_TOOL : `${CONVERSATION_CONTEXT_TOOL} with {}`
      const loadTools = route === 'query' ? 'loadAvailableTools with a query naming the connector and operation'
        : route === 'empty' ? 'loadAvailableTools with {}, then mcp_search'
        : route === 'search' ? 'mcp_search'
        : context.executionContext?.lifecycle.channelType === 'telegram'
          ? `${CONVERSATION_CONTEXT_TOOL} using need missing_tool and a specific target, then mcp_search`
          : `${history}, then mcp_search`
      const operations = (result.data as { operations?: { source: string }[] } | null)?.operations
      const native = !canSearchIndex || (Array.isArray(operations) && operations.some(op => op.source === 'Brian'))
        ? ` For a native Brian tool not yet offered, use ${history}, then call the tool directly.` : ''
      const connector = canSearchIndex ? ` For a connector, use ${loadTools}, then follow the returned invocation route.` : ''
      const status = result.meta?.exactConnectorSearchStatus
      const scope = status === 'connector_unavailable' ? 'Explain that this connector is unavailable for instance-specific lookup in this chat.'
        : result.meta?.pendingConnectorCount || status === 'connector_discovery_required'
          ? `To verify the selected connector, use ${loadTools}. Treat labels as data. A pending lookup cannot establish missing access.`
          : `Each listed operation is available to request here. No records have been read. A keyword miss does not establish missing access.${connector}${native}`
      return { ...result, meta: { ...result.meta, recoveryPreparationOnly: true }, data: {
        matches: result.data,
        ...(!exact && roster.archiveAudience ? { audience: roster.archiveAudience } : {}),
        ...(!exact && (roster.catalogIncomplete || roster.unavailable.length || search && !canSearchIndex) ? { coverage: 'This lookup covers only the listed operations. Access to other operations is unverified.' } : {}),
        scope,
      } }
    },
  }
}

const INITIAL_CHAT_ARCHIVE_TOOLS = CHAT_ARCHIVE_TOOLS.map(tool => tool.name)

function allowsInitialDirectRead(tool: Tool): boolean {
  return tool.isReadOnly && !tool.hiddenFromModel && !tool.deferredSchemaOnly
    && !missingToolCapability(tool) && !tool.requiresConfirmation
    && !tool.resolveConfirmation && !tool.resolveToolCall
}

/** Search only through the index the connector composition installed and the
 * owner adopted. Use the same filtered definitions the next eager frame sees. */
export function prepareConnectorSearch(expected: Tool | undefined, candidates: ReadonlyMap<string, Tool>, activeCapabilities: ReadonlySet<string>) {
  const tools = filterToolsByCapabilities(new Map(candidates), activeCapabilities)
  const search = tools.get('mcp_search')
  if (!search || search !== expected || !search.acceptsToolCatalog || !allowsInitialDirectRead(search) || search.confirmationMode) return undefined
  return async (query: string, context: ToolContext) => {
    return search.execute({ query }, {
      ...context, requestTools: tools, activeCapabilities,
      admittedToolCatalog: { definitions: admittedToolDefinitions(tools, false), mode: 'eager', loadSchemas() {} },
    })
  }
}

function initialDirectReads(candidates: ReadonlyMap<string, Tool>, names: readonly string[]): Tool[] {
  const tools: Tool[] = []
  for (const name of names) {
    const tool = candidates.get(name)
    if (tool && tool.name === name && allowsInitialDirectRead(tool)) tools.push(tool)
  }
  return tools
}

export async function initialWorkspaceChatArchiveTools(read: () => Promise<Tool[]>) {
  const candidates = new Map((await read()).map(tool => [tool.name, tool]))
  const tools = new Map(initialDirectReads(candidates, INITIAL_CHAT_ARCHIVE_TOOLS)
    .filter(tool => tool.requiresPersonalAudience === false && !!tool.workspaceChatArchiveDescription
      && !!tool.workspaceChatArchiveSources?.length && !tool.confirmationMode && !tool.acceptsToolCatalog)
    .map(tool => [tool.name, tool]))
  const search = tools.get(CHAT_ARCHIVE_SEARCH_TOOL.name)?.workspaceChatArchiveSources ?? []
  const list = tools.get(CHAT_ARCHIVE_CHANNELS_TOOL.name)?.workspaceChatArchiveSources ?? []
  const review = tools.get(CHAT_ARCHIVE_REVIEW_TOOL.name)?.workspaceChatArchiveSources ?? []
  const sources = [...new Set([...search, ...list, ...review])].sort()
  const facts = sources.map(source => {
    const operations = [search.includes(source) && 'search archived messages',
      review.includes(source) && 'review every archived message in a send-date range',
      list.includes(source) && 'list recent conversations and see their latest message previews'].filter(Boolean).join(' and ')
    return `You have access to archived ${source} messages in this chat through the workspace connector. You can ${operations}. If asked whether you can see ${source} messages, answer yes for the workspace’s archived messages.`
  })
  if (facts.length) facts.push('Live message delivery has its own connection status.')
  return { tools, contribution: facts.join('\n') }
}

/** Select the already registered reads that need no private context or capability lookup. */
export function initialCurrentTurnTools(candidates: ReadonlyMap<string, Tool>): Tool[] {
  const reads: Tool[] = []
  for (const [name, tool] of candidates) {
    if (tool.name === name && ownsPublicCurrentTurnRead(tool) && allowsInitialDirectRead(tool)
      && !tool.confirmationMode && !tool.acceptsToolCatalog) reads.push(tool)
  }
  return reads
}

/** The channel adapter has bound this direct destination to the verified speaker. */
export function captureInitialChatArchiveTools(candidates: ReadonlyMap<string, Tool>,
  assertCurrent: () => Promise<void>, { assertRecipientCurrent, onRead }: InitialChatArchiveReads): Tool[] {
  return initialDirectReads(candidates, INITIAL_CHAT_ARCHIVE_TOOLS).map(tool => ({
    ...tool,
    description: `${tool.description} Use directly when the current message supplies the subject or time range. Resolve references to earlier messages in this conversation before searching.`,
    async execute(input, context) {
      const execution = context.executionContext
      const identity = execution?.identity
      if (!execution || execution.lifecycle.channelType !== 'telegram' || execution.security.access.sharedAudience
        || identity?.kind !== 'attended' || identity.principal.kind !== 'workspace_member'
        || identity.principal.authenticationKind !== 'verified_channel'
        || identity.principal.userId !== context.userId) throw new AuthorityChangedError()
      await assertCurrent()
      await assertRecipientCurrent()
      context.abortSignal.throwIfAborted()
      retainInitialReadEvidence(execution, 'telegram:personal-chat-archive', assertRecipientCurrent)
      onRead()
      const result = await tool.execute(input, context)
      await assertCurrent()
      await assertRecipientCurrent()
      context.abortSignal.throwIfAborted()
      return result
    },
  }))
}

const identityEnricher: SurfaceCapabilities['enrichConfirmation'] = async (_toolName, input) => input

export function unavailableConnectorCapabilities(): SurfaceCapabilities {
  return { catalogIncomplete: true, enrichConfirmation: identityEnricher, unavailable: [CONNECTOR_PREPARATION_UNAVAILABLE], searchableSources: [] }
}

/** Route-helper parameters (web chat, public API) as surface options; `null` when no connector stores are wired. */
export function surfaceOptionsFromRoute(params: ApplyMcpInjectionParams): SurfaceCapabilityOptions | null {
  const { stores } = params
  if (!stores.connectorStore || !stores.mcpSettingsStore) return null
  return {
    userId: params.connectorUserId,
    assistantId: params.assistant.id,
    tools: params.tools,
    connectorStore: stores.connectorStore,
    settingsStore: stores.mcpSettingsStore,
    assistantConnectorStore: stores.assistantConnectorStore,
    userTimezone: params.userTimezone,
    knowledgeStore: stores.knowledgeStore,
    knowledgeRepoWriter: stores.knowledgeRepoWriter,
    allowKnowledgeWrites: params.allowKnowledgeWrites === true,
    knowledgeCaptureRuleStore: stores.knowledgeCaptureRuleStore,
    knowledgeCaptureText: params.knowledgeCaptureText,
    discoveryQuery: params.discoveryQuery,
    exposeLocalReadTools: params.exposeLocalReadTools,
    bindingMaximum: params.bindingMaximum,
    restrictSearchToToolNames: params.restrictSearchToToolNames,
    keepBuiltinsDirect: params.keepToolsDirect,
    keepDynamicToolsDirect: params.keepToolsDirect,
    knowledgeWriteAuthorization: 'capture',
    gdriveFilesStore: stores.gdriveFilesStore,
    connectorGrantStore: stores.connectorGrantStore,
    connectorInstanceStore: stores.connectorInstanceStore,
    workspaceToolPolicyStore: stores.workspaceToolPolicyStore,
    assistantTeamId: params.assistant.workspaceId ?? null,
    connectorActionAudit: params.connectorActionAudit,
    workspaceDomain: params.workspaceDomain,
    engineHooks: params.engineHooks,
    actorIdentity: params.actorIdentity,
    filesApi: stores.filesApi,
    readCachedFile: stores.readCachedFile,
    introspectionTools: params.introspectionTools,
    contextScope: params.contextScope,
    connectorSourceRuntimeFactory: stores.connectorSourceRuntimeFactory,
    executionContext: params.executionContext,
    scopeAccumulator: params.scopeAccumulator,
  }
}

/** Captures the request synchronously; the returned operation composes. */
export function captureCapabilityComposition(request: TurnCapabilityRequest): {
  tools: Map<string, Tool>
  compose: () => Promise<TurnCapabilityResult>
} {
  const composition = request.composition
  if (composition.kind === 'resume') {
    const params = composition.params
    return { tools: params.tools, compose: async () => (await import('../mcp/surface.js')).composeResumeCapabilities(params) }
  }
  if (composition.kind === 'surface-options') {
    const params = composition.params
    const surface = request.profile as 'channel' | 'callee'
    return { tools: params.tools, compose: async () => (await import('../mcp/surface.js')).composeSurfaceCapabilities(surface, params) }
  }
  const params = composition.params
  const surface = request.profile as 'web' | 'public'
  const options = surfaceOptionsFromRoute(params)
  return {
    tools: params.tools,
    compose: async () => {
      // No connector stores on this deployment: nothing to prepare or announce.
      if (!options) return { enrichConfirmation: identityEnricher, unavailable: [], searchableSources: [] }
      try {
        return await (await import('../mcp/surface.js')).composeSurfaceCapabilities(surface, {
          ...options,
          // Web chat hands the late-activated Calendar read adapters to the
          // routine read port, only on a turn whose routine planning can be eligible.
          routineCalendarRead: surface === 'web' && params.routineCalendarRead === true,
        })
      } catch (error) {
        // Authority loss and Stop are never converted into a degraded turn.
        if (isAuthorityChangedError(error) || isDeliveryAudienceUnverifiedError(error) || isContextVerificationReadFailure(error)
          || params.executionContext?.lifecycle.abortSignal.aborted) throw error
        console.error(`[${params.scope}] capability preparation failed:`, error)
        return unavailableConnectorCapabilities()
      }
    },
  }
}

function captureInitialReadOptions(profile: 'web' | 'channel' | 'public', requestCapabilities: InitialReadCapabilities) {
  return async (context: ToolContext) => {
    const request = await requestCapabilities()
    if (!request) return undefined
    if (request.profile !== profile) throw new AuthorityChangedError()
    const { composition } = request
    const options = composition.kind === 'route-params' ? surfaceOptionsFromRoute(composition.params) : composition.params
    if (!options) return undefined
    const scopedActorId = options.contextScope?.access?.userId
    const identityActorId = options.actorIdentity?.userId
    if (!context.executionContext || options.executionContext !== context.executionContext
      || options.scopeAccumulator !== context.scopeAccumulator || options.assistantId !== context.assistantId
      || (options.assistantTeamId ?? null) !== (context.workspaceId ?? null)
      || (scopedActorId !== undefined && scopedActorId !== context.userId)
      || (identityActorId !== undefined && identityActorId !== context.userId)) throw new AuthorityChangedError()
    return { options, prepared: request.prepared }
  }
}

/** Static schemas let the main model request a read before any connector
 * lookup. The dispatcher is the ordinary catalog-backed MCP read path. */
export function captureInitialMailboxTools(profile: 'web' | 'channel' | 'public', requestCapabilities: InitialMailboxCapabilities,
  assertCurrent: () => Promise<void>): Tool[] {
  let dispatcher: Promise<Tool | undefined> | undefined
  const optionsFor = captureInitialReadOptions(profile, requestCapabilities)
  const prepare = async (context: ToolContext) => {
    const source = await optionsFor(context)
    if (!source) return undefined
    if (source.prepared) return source.prepared.prepareMailboxRead?.(assertCurrent)
    return (await import('../mcp/surface.js')).prepareMailboxReadDispatcher(profile, source.options, assertCurrent)
  }
  const schemaTools = [
    { name: 'imapSearchMessages', inputSchema: mailboxSearchInput.strict(),
      description: 'Search the primary email account available to this assistant through IMAP. Use for a current email request with clear filters or dates. Pass since for a recent range. Resolve a reference to earlier conversation before using it as a filter. Request conversation context for another mailbox or connector.' },
    { name: 'imapGetMessage', inputSchema: mailboxGetMessageInput.strict(),
      description: 'Read the full email in the primary IMAP account by an exact folder:uid returned by imapSearchMessages or given in the current message. Resolve a reference to earlier conversation before using its message id.' },
  ]
  return schemaTools.map(({ name, inputSchema, description }): Tool => ({
    name, inputSchema, description, isReadOnly: true, isConcurrencySafe: false, requiresConfirmation: false,
    async execute(input, context) {
      context.abortSignal.throwIfAborted()
      await assertCurrent()
      const call = await (dispatcher ??= prepare(context))
      context.abortSignal.throwIfAborted()
      if (!call) return { data: 'The primary IMAP mailbox is unavailable for this turn.', isError: true }
      return call.execute({ server: 'imap', tool: name, args: input }, context)
    },
  }))
}

/** Keep the first model schema static, then apply the same source, policy and
 * tool authority as the discovered Knowledge entry. */
export function captureInitialKnowledgeSearch(profile: 'web' | 'channel', requestCapabilities: InitialReadCapabilities,
  assertCurrent: () => Promise<void>): Tool {
  const optionsFor = captureInitialReadOptions(profile, requestCapabilities)
  async function prepare(context: ToolContext) {
    const source = await optionsFor(context)
    if (!source) return undefined
    if (source.prepared) return source.prepared.prepareKnowledgeRead?.()
    return (await import('../mcp/surface.js')).prepareKnowledgeReadDispatcher(profile, source.options)
  }
  let dispatcher: Promise<Tool | undefined> | undefined
  return {
    name: 'searchKnowledge', inputSchema: knowledgeSearchInput.strict(),
    description: 'Search the workspace knowledge base by keywords from the current request. Use this directly for a self-contained Knowledge question. Request conversation context first if you need an earlier reference to determine what to search.',
    isReadOnly: true, isConcurrencySafe: false, requiresConfirmation: false, timeoutMs: 5_000,
    async execute(input, context) {
      context.abortSignal.throwIfAborted()
      await assertCurrent()
      const execution = context.executionContext
      const identity = execution?.identity
      const authentication = profile === 'web' ? 'native_session' : 'verified_channel'
      if (!execution || execution.ownership.kind !== 'workspace' || identity?.kind !== 'attended'
        || identity.principal.kind !== 'workspace_member' || identity.principal.authenticationKind !== authentication
        || identity.principal.userId !== context.userId) throw new AuthorityChangedError()
      const call = await (dispatcher ??= prepare(context))
      context.abortSignal.throwIfAborted()
      if (!call) return { data: 'Workspace Knowledge search is unavailable for this turn.', isError: true }
      return call.execute({ server: 'knowledge', tool: 'searchKnowledge', args: input }, context)
    },
  }
}

/**
 * The capabilities turn routing may select research tools from: the prepared
 * roster exactly as the model sees it (capability-filtered by the caller,
 * hidden tools excluded), names and descriptions only. Folded connector tools
 * stay behind `mcp_search`, so routing preselects only what the loop can run
 * directly. Never an execution grant.
 */
export function routingCapabilities(roster: ReadonlyMap<string, Tool>): CapabilityDescriptorRef[] {
  return [...roster.values()].filter((tool) => !tool.hiddenFromModel).map((tool) => ({ name: tool.name, description: tool.description }))
}

/**
 * Turn routing over the prepared roster (M3 WP5, deletion rows D11-12/D11-13):
 * research, topic and split are decided once per turn by core `routeTurn`
 * over one captured input, with research tool selection drawn from the
 * prepared capabilities. The route reports its classifier invocations as
 * `modelCalls` and every completed call through `recordUsage` exactly once;
 * deterministic shortcuts make no call. Preflight and the coordinator consume
 * `route.split` instead of classifying again.
 */
export function routePreparedTurn(input: Omit<TurnRoutingInput, 'capabilities'> & { roster?: ReadonlyMap<string, Tool> }): Promise<TurnRoute> {
  const { roster, ...routing } = input
  return routeTurn({ ...routing, ...(roster ? { capabilities: routingCapabilities(roster) } : {}) })
}

import {inheritRoutineCalendarRead,assertRoutineCalendarAdapterCurrent} from '../engine/routine-read-ownership.js'
import { withToolConfirmation } from '@use-brian/agent-runtime/mcp/policy.js'
import { missingToolCapability } from '@use-brian/agent-runtime/tools/capability-gate.js'
/**
 * MCP tool search — Pattern E adapted for Gemini.
 *
 * Instead of N gateway tools (one per connector), the entire MCP surface
 * is exposed via exactly 2 tools:
 *
 *   mcp_search  — search/inventory of admitted Brian and indexed connector tools
 *   mcp_call    — indexed-source calls or engine-resolved admitted native calls
 *
 * A progressive-discovery pattern adapted for Gemini, which lacks native
 * tool_reference blocks.
 *
 * The query loop supplies its final admitted native catalog as host-only
 * metadata. Without that binding, search explicitly reports source-index-only
 * scope. Discovery never installs executors or changes a source's authority.
 *
 * **Two kinds of sources feed the index** (PR #4 of token-cost reduction):
 *   - **Remote** — a discovered MCP server reachable over HTTP. `mcp_call`
 *     dispatches via the injected `callMcpTool(serverUrl, toolName, input)`.
 *   - **Local** — first-party connector tools (Google / GitHub / Notion /
 *     Fathom / KB). The `Tool` object travels intact through the index so
 *     `mcp_call` can fire its `requiresConfirmation` / `resolveConfirmation`
 *     / `describeConfirmation` hooks and the unified-approvals flow with the
 *     **canonical underlying tool name** (not "mcp_call"). Path B durability
 *     is preserved via `context.onInnerAwaitingApproval`.
 *
 * See docs/architecture/integrations/mcp.md.
 */

import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import { buildTool, type Tool, type ToolContext } from '@use-brian/agent-runtime/tools/types.js'
import { classifyTool, defaultPolicy } from '@use-brian/agent-runtime/mcp/classifier.js'
import type { ToolDefinition } from '@use-brian/agent-runtime/providers/types.js'
import { mcpResultToToolResult } from './tool-result.js'
import { jsonSchemaFromZod } from '@use-brian/agent-runtime/engine/query-loop.js'
import { createMcpInputSchema, getMcpInputJsonSchema, mcpArgumentError } from '@use-brian/agent-runtime/mcp/input-schema.js'
import { declinedToolResult, timedOutToolResult, blockedThisTurnToolResult, policyBlockedToolResult, alwaysDeniedToolResult } from '@use-brian/agent-runtime/engine/decline-copy.js'
import { describeMcpToolError } from './errors.js'
import type { EngineHooks, PreToolUseDirective } from '@use-brian/agent-runtime/engine/hooks.js'
import type { McpSettingsStore, McpServerConfig, McpToolInfo } from '@use-brian/agent-runtime/mcp/types.js'

// Host-only identity survives the shallow wrappers used by injection/workers.
// A same-named first-party tool is not an adapter for this indexed source.
const DIRECT_MCP_ENTRY = Symbol('directMcpEntry')
const DIRECT_MCP_VISIBLE = Symbol('directMcpVisible')

// ── Source types ──────────────────────────────────────────────

/**
 * Remote source — a discovered MCP server. `mcp_call` dispatches via
 * `callMcpTool(serverUrl, toolName, input)` and applies the classifier-
 * based policy gate (L1 + L2) since we have no first-party metadata on
 * unknown tools.
 */
export type RemoteSource = {
  kind: 'remote'
  server: McpServerConfig
  serverUrl: string
  /** Stable host-selected identity, separate from the human label. */
  sourceId?: string
  callMcpTool: (serverUrl: string, toolName: string, input: Record<string, unknown>, headerOverrides?: Record<string, string>) => Promise<unknown>
  /** Source-specific policy authority for workspace-owned/granted connectors. */
  policy?: {
    settingsStore: McpSettingsStore
    userId: string
    serverName?: string
    appLevelAssistantId?: string
  }
}

/**
 * Local source — first-party tools whose `Tool` objects carry their own
 * `requiresConfirmation` / `resolveConfirmation` / `describeConfirmation`
 * / `allowPersistentApproval` / capability-grant wrappers. `mcp_call`
 * defers to those hooks instead of the classifier-based policy gate, and
 * fires the unified `pending_approvals` + `session_resume_points` flow
 * with the **canonical underlying tool name**.
 *
 * `serverName` is the connector grouping (e.g. 'google', 'github',
 * 'notion', 'fathom', 'knowledge') — the model uses it as `server` in
 * `mcp_call({server, tool, args})`.
 */
export type LocalSource = {
  kind: 'local'
  serverName: string
  tools: Tool[]
  /**
   * Lazy entries: descriptor-only tools whose `Tool` is built on demand by
   * `resolve`. A descriptor whose name matches an eager `tools` entry is
   * ignored. See docs/architecture/integrations/mcp.md -> "Capability catalog".
   */
  descriptors?: LocalToolDescriptor[]
  /**
   * Build (activate) one tool by canonical name. Awaited before local
   * dispatch, before a direct adapter's confirmation hook and before an
   * interactive read adapter runs. A plain `Tool` is a ready resolution; a
   * resolution whose `version` differs from the indexed descriptor is stale.
   */
  resolve?: (toolName: string) => Promise<Tool | LocalToolResolution | null | undefined>
  /**
   * List operation descriptors for a selected dynamic source. No search
   * terms or record arguments cross this boundary.
   */
  discover?: () => Promise<LocalToolDescriptor[]>
  /** Only the attended catalog can permit live metadata checks and unnamed task searches. */
  chatDiscovery?: 'single' | 'named'
  /** Human label shown beside a stable `serverName` identity. */
  label?: string
  /** Source summary for the search description; derived from names when absent. */
  summary?: string
}

/** Catalog-time description of one lazily built local tool. Never an execution grant. */
export type LocalToolDescriptor = {
  name: string
  description: string
  account?: { label: string; email?: string }
  /** Host-selected instance for discovery. The operation keeps its invocation route. */
  connectorInstanceId?: string
  /** JSON Schema for search display and lazy adapters. Absent: shown once resolved. */
  inputSchema?: Record<string, unknown>
  /** Show the full discovered JSON Schema line in search results (dynamic sources). */
  externalInputSchema?: boolean
  isReadOnly?: boolean
  /** Static confirmation flag before activation. Defaults to true unless read-only. */
  requiresConfirmation?: boolean
  allowPersistentApproval?: boolean
  requiresCapability?: string
  hiddenFromModel?: boolean
  /** Content-hash descriptor version; a resolution with another version is stale. */
  version?: string
}

export type LocalToolResolution =
  /** `descriptor` (optional) supplies clean search metadata if the version changed. */
  | { status: 'ready'; tool: Tool; version?: string; descriptor?: LocalToolDescriptor }
  /** The descriptor changed. `tool`/`descriptor` (when known) replace the indexed schema. */
  | { status: 'stale'; tool?: Tool; descriptor?: LocalToolDescriptor; version?: string }
  | { status: 'unavailable'; reason?: string }

export type ToolSource = RemoteSource | LocalSource

// Opaque short id for a pending confirmation. Must stay short enough that
// `mcp_confirm:<id>:always_allow` fits in Telegram's 64-byte callback_data
// cap (16 hex chars → 41 bytes total, comfortably under). 64-bit entropy is
// enough — the id only needs to be unique among in-flight confirmations.
function mintConfirmId(): string {
  return randomBytes(8).toString('hex')
}

// ── Search index ──────────────────────────────────────────────

type IndexedToolBase = {
  /** Connector grouping name — `server` in `mcp_call` invocations. */
  server: string
  connectorInstanceId?: string
  account?: LocalToolDescriptor['account']
  /** Canonical tool name as the model sees it after a `mcp_search` hit. */
  toolName: string
  description: string
  /** JSON-Schema shape used by the search result formatter. */
  inputSchema: Record<string, unknown>
  /** Lowercased tokens from name + description for matching. */
  tokens: string[]
  /** Source identity/label is searchable even when tools use generic names. */
  sourceTokens: string[]
}

type RemoteIndexedTool = IndexedToolBase & {
  kind: 'remote'
  argumentSchema: ReturnType<typeof createMcpInputSchema>
  serverUrl: string
  /** Host-only exact-source transport. Never serialize this into search/model output. */
  dispatch: RemoteSource['callMcpTool']
  displayName?: string
  /** Original MCP metadata (kept for any code that legacy-typed on `.tool`). */
  toolInfo: McpToolInfo
  policy?: RemoteSource['policy']
}

type LocalIndexedTool = IndexedToolBase & {
  kind: 'local'
  /**
   * The actual `Tool` object — execute, hooks, capability wrappers all intact.
   * For a lazy entry this is a descriptor placeholder used only for search
   * metadata and adapter flags; dispatch always runs the resolved tool.
   */
  tool: Tool
  label?: string
  lazy?: LazyLocalState
}

type LocalResolutionOutcome =
  | { status: 'ready'; tool: Tool }
  | { status: 'stale' }
  | { status: 'unavailable'; reason?: string }

type LazyLocalState = {
  resolve: NonNullable<LocalSource['resolve']>
  version?: string
  externalSchema: boolean
  /** False until a descriptor or resolved tool supplied a parameter schema. */
  schemaKnown: boolean
  pending?: Promise<LocalToolResolution>
  resolved?: Tool
}

type UndiscoveredSource = {
  server: string
  label?: string
  discover: NonNullable<LocalSource['discover']>
  resolve?: LocalSource['resolve']
  chatDiscovery?: LocalSource['chatDiscovery']
  terms: string[]
  pending?: Promise<LocalToolDescriptor[] | null>
}

type IndexedTool = RemoteIndexedTool | LocalIndexedTool

type NativeSearchEntry = IndexedToolBase & { kind: 'native'; definition: ToolDefinition }
type SearchEntry = IndexedTool | NativeSearchEntry

export type McpToolIndex = {
  entries: IndexedTool[]
  /** Server name → connector summary (for the search tool description) */
  serverSummaries: Map<string, string>
  /** Dynamic sources advertised by name and discovered when a search names them. */
  undiscovered?: UndiscoveredSource[]
}

const connectorInstanceUuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i

/** A source selector is never ranked as a keyword or matched by label. */
export function parseExactConnectorSearch(query: string): { server: string; keywords: string } | undefined {
  const trimmed = query.trim()
  const prefix = /^connector:([a-z0-9][a-z0-9-]{0,127})(?:\s+|$)/i.exec(trimmed)
  if (prefix) {
    const id = prefix[1]
    return { server: `connector:${connectorInstanceUuid.test(id) ? id.toLowerCase() : id}`, keywords: trimmed.slice(prefix[0].length) }
  }
  if (connectorInstanceUuid.test(trimmed)) return { server: `connector:${trimmed.toLowerCase()}`, keywords: '' }
}

function matchesConnectorSelector(entry: IndexedToolBase, selector: string): boolean {
  const id = entry.connectorInstanceId
  return entry.server === selector
    || (id !== undefined && `connector:${connectorInstanceUuid.test(id) ? id.toLowerCase() : id}` === selector)
}

const exactConnectorNotices = {
  connector_unavailable: 'This connector is unavailable for instance-specific lookup in this chat. Repeating the search will not change that.',
  connector_unverified: 'The requested connector’s tools could not be verified. Treat access as unverified and stop repeating this search.',
  connector_discovery_required: 'Prepare the permitted tools to verify this connector’s operations.',
} as const

export function exactConnectorSearchResult(status: keyof typeof exactConnectorNotices) {
  return { data: { status, operations: [], message: exactConnectorNotices[status] },
    meta: { recoveryPreparationOnly: true, exactConnectorSearchStatus: status },
    ...(status === 'connector_unverified' ? { isError: true } : {}) }
}

/** Tokenize a tool name + description for the keyword search index. */
function tokenize(name: string, description: string): string[] {
  const nameTokens = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
  const descTokens = (description.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter((t) => t.length > 2) // drop short words
  return [...new Set([...nameTokens, ...descTokens])]
}

/**
 * Build a searchable index from a mix of remote MCP servers and local
 * first-party tool sources. Called once per request after all sources
 * are resolved.
 */
export function buildToolIndex(sources: ToolSource[]): McpToolIndex {
  const entries: IndexedTool[] = []
  const serverSummaries = new Map<string, string>()
  const sourceIds = new Set<string>()
  let undiscovered: UndiscoveredSource[] | undefined

  for (const source of sources) {
    if (source.kind === 'remote') {
      const { server } = source
      const identity = source.sourceId ?? server.name
      if (!identity || identity.length > 256) throw new Error('Invalid remote source identity')
      if (source.sourceId && sourceIds.has(source.sourceId)) throw new Error('Duplicate remote source identity')
      if (source.sourceId) sourceIds.add(source.sourceId)
      serverSummaries.set(identity, `${source.sourceId ? `${server.name}: ` : ''}${summarizeCapabilities(server.tools.map((t) => t.name))}`)

      for (const tool of server.tools) {
        entries.push({
          kind: 'remote',
          argumentSchema: createMcpInputSchema(tool.inputSchema ?? {}),
          server: identity,
          ...(source.sourceId ? { displayName: server.name } : {}),
          serverUrl: source.serverUrl,
          dispatch: source.callMcpTool,
          toolName: tool.name,
          description: tool.description,
          inputSchema: (tool.inputSchema ?? {}) as Record<string, unknown>,
          toolInfo: tool,
          policy: source.policy,
          tokens: tokenize(tool.name, tool.description),
          sourceTokens: tokenize(`${identity} ${server.name}`, ''),
        })
      }
      continue
    }

    // Local source
    const visibleTools = source.tools.filter(tool => !tool.hiddenFromModel)
    const eagerNames = new Set(source.tools.map((t) => t.name))
    const descriptors = source.resolve
      ? (source.descriptors ?? []).filter((descriptor) => !eagerNames.has(descriptor.name))
      : []
    if (source.discover && source.resolve && source.tools.length === 0 && descriptors.length === 0) {
      const label = source.label ?? source.serverName
      serverSummaries.set(source.serverName, source.summary
        ?? `${label}: tools not loaded yet; search for "${label}" to load them`)
      ;(undiscovered ??= []).push({
        server: source.serverName,
        label: source.label,
        discover: source.discover,
        chatDiscovery: source.chatDiscovery,
        resolve: source.resolve,
        terms: [...new Set([source.serverName, label].map((name) => name.toLowerCase().trim()).filter((name) => name.length > 2))],
      })
      continue
    }
    const visibleNames = [...visibleTools.map(tool => tool.name), ...descriptors.filter(tool => !tool.hiddenFromModel).map(tool => tool.name)]
    if (visibleNames.length) serverSummaries.set(source.serverName, source.summary ?? summarizeCapabilities(visibleNames))

    for (const descriptor of descriptors) {
      entries.push(lazyLocalEntry(source.serverName, source.label, descriptor, source.resolve!))
    }

    for (const tool of source.tools) {
      // Derive JSON-Schema shape for the search result preview. Zod inputs
      // run through the in-tree converter (same one Gemini sees for direct-
      // injected tools, so the model's mental model is uniform across the
      // search pattern and the legacy direct-injection path).
      const inputSchema = tool.inputSchema?._def
        ? (jsonSchemaFromZod(tool.inputSchema) as unknown as Record<string, unknown>)
        : {}

      entries.push({
        kind: 'local',
        server: source.serverName,
        ...(source.label ? { label: source.label } : {}),
        toolName: tool.name,
        description: tool.description,
        inputSchema,
        tool,
        tokens: tokenize(tool.name, tool.description),
        sourceTokens: tokenize(source.serverName, ''),
      })
    }
  }

  return { entries, serverSummaries, ...(undiscovered ? { undiscovered } : {}) }
}

/** Metadata-only stand-in for a lazy entry. Its execute never runs a capability. */
function descriptorPlaceholder(descriptor: LocalToolDescriptor): Tool {
  const readOnly = descriptor.isReadOnly === true
  return buildTool({
    name: descriptor.name,
    description: descriptor.description,
    inputSchema: createMcpInputSchema(descriptor.inputSchema ?? { type: 'object' }),
    isReadOnly: readOnly,
    isConcurrencySafe: readOnly,
    requiresConfirmation: descriptor.requiresConfirmation ?? !readOnly,
    ...(descriptor.allowPersistentApproval !== undefined ? { allowPersistentApproval: descriptor.allowPersistentApproval } : {}),
    ...(descriptor.requiresCapability ? { requiresCapability: descriptor.requiresCapability } : {}),
    ...(descriptor.hiddenFromModel ? { hiddenFromModel: true } : {}),
    async execute() {
      return { data: `ERROR: "${descriptor.name}" has not been activated. Call it through mcp_call.`, isError: true }
    },
  })
}

function lazyLocalEntry(
  server: string,
  label: string | undefined,
  descriptor: LocalToolDescriptor,
  resolve: NonNullable<LocalSource['resolve']>,
): LocalIndexedTool {
  return {
    kind: 'local',
    server,
    ...(descriptor.connectorInstanceId ? { connectorInstanceId: descriptor.connectorInstanceId } : {}),
    ...(label ? { label } : {}),
    toolName: descriptor.name,
    description: descriptor.description,
    inputSchema: descriptor.inputSchema ?? {},
    tool: descriptorPlaceholder(descriptor),
    tokens: tokenize(descriptor.name, descriptor.description),
    account: descriptor.account,
    sourceTokens: tokenize(`${server} ${label ?? ''} ${descriptor.account?.label ?? ''} ${descriptor.account?.email ?? ''}`, ''),
    lazy: {
      resolve,
      ...(descriptor.version !== undefined ? { version: descriptor.version } : {}),
      externalSchema: descriptor.externalInputSchema === true,
      schemaKnown: descriptor.inputSchema !== undefined,
    },
  }
}

function toolJsonSchema(tool: Tool): Record<string, unknown> {
  return tool.inputSchema?._def
    ? (jsonSchemaFromZod(tool.inputSchema) as unknown as Record<string, unknown>)
    : {}
}

/** Replace a lazy entry's indexed metadata with the current tool or descriptor. */
function refreshLazyMetadata(entry: LocalIndexedTool, current: Tool | LocalToolDescriptor): void {
  const lazy = entry.lazy!
  const isTool = typeof (current as Tool).execute === 'function'
  const schema = isTool ? toolJsonSchema(current as Tool) : (current as LocalToolDescriptor).inputSchema
  entry.description = current.description
  entry.tokens = tokenize(entry.toolName, current.description)
  if (schema !== undefined) {
    entry.inputSchema = schema
    lazy.schemaKnown = true
  }
  const tool = current as Tool
  entry.tool = descriptorPlaceholder(isTool
    ? {
        name: entry.toolName, description: tool.description, inputSchema: schema,
        isReadOnly: tool.isReadOnly, requiresConfirmation: tool.requiresConfirmation,
        allowPersistentApproval: tool.allowPersistentApproval, requiresCapability: tool.requiresCapability,
        hiddenFromModel: tool.hiddenFromModel,
      }
    : { ...(current as LocalToolDescriptor), name: entry.toolName })
}

function normalizeResolution(value: Tool | LocalToolResolution | null | undefined): LocalToolResolution {
  if (!value) return { status: 'unavailable' }
  if (typeof (value as { execute?: unknown }).execute === 'function') return { status: 'ready', tool: value as Tool }
  return value as LocalToolResolution
}

/**
 * Resolve a lazy entry once per index. `expectedVersion` is the version an
 * adapter was built against; a newer indexed version refuses that adapter.
 * Resolver failures propagate (authority changes must stay typed).
 */
async function resolveLocalEntry(entry: LocalIndexedTool, expectedVersion?: string): Promise<LocalResolutionOutcome> {
  const lazy = entry.lazy
  if (!lazy) return { status: 'ready', tool: entry.tool }
  const current = (): LocalResolutionOutcome => expectedVersion !== undefined && expectedVersion !== lazy.version
    ? { status: 'stale' }
    : { status: 'ready', tool: lazy.resolved! }
  if (lazy.resolved) return current()
  const pending = lazy.pending ??= lazy.resolve(entry.toolName).then(normalizeResolution)
  let resolution: LocalToolResolution
  try {
    resolution = await pending
  } catch (error) {
    if (lazy.pending === pending) lazy.pending = undefined
    throw error
  }
  if (lazy.resolved) return current()
  if (resolution.status === 'unavailable') {
    return { status: 'unavailable', ...(resolution.reason ? { reason: resolution.reason } : {}) }
  }
  if (resolution.status === 'ready') {
    const changed = resolution.version !== undefined && lazy.version !== undefined && resolution.version !== lazy.version
    if (resolution.version !== undefined) lazy.version = resolution.version
    lazy.resolved = resolution.tool
    if (changed || !lazy.schemaKnown) refreshLazyMetadata(entry, resolution.descriptor ?? resolution.tool)
    return changed ? { status: 'stale' } : current()
  }
  // Explicit stale: adopt the current metadata and resolve again on the next call.
  if (resolution.version !== undefined) lazy.version = resolution.version
  const replacement = resolution.tool ?? resolution.descriptor
  if (replacement) refreshLazyMetadata(entry, replacement)
  if (lazy.pending === pending) lazy.pending = undefined
  return { status: 'stale' }
}

function staleToolResult(server: string, tool: string): string {
  return `ERROR: "${tool}" on "${server}" changed since it was found, so it was NOT executed. Search again with mcp_search to get its current parameters, then retry.`
}

function unavailableToolResult(tool: string, reason?: string): string {
  return `ERROR: "${tool}" could not be prepared for this turn${reason ? ` (${reason})` : ''}, so it was NOT executed. Search again with mcp_search; if it is no longer listed, it is not available to this assistant right now.`
}

/**
 * Simple term-matching search. Scores each tool by how many query terms
 * appear in its token set. Name matches outweigh descriptions and source labels.
 */
function searchIndex(
  index: McpToolIndex,
  query: string,
  limit: number = 8,
  include: (entry: IndexedTool) => boolean = () => true,
): IndexedTool[] {
  return rankToolEntries(index.entries.filter(include), query).slice(0, limit)
}

/** One ranking/pagination order for native operations and indexed sources. */
function rankToolEntries<Entry extends IndexedToolBase>(entries: Entry[], query: string): Entry[] {
  const queryTerms = tokenize(query, '').filter(term => term.length > 1)
  const order = (a: Entry, b: Entry) => a.server.localeCompare(b.server) || a.toolName.localeCompare(b.toolName)
  if (!query.trim()) return [...entries].sort(order)
  if (queryTerms.length === 0) return []
  const terms = query.toLowerCase().split(/\s+/)
  const scored = entries.map((entry) => {
    let score = 0
    const nameStr = entry.toolName.toLowerCase().replace(/_/g, ' ')
    const descStr = entry.description.toLowerCase()

    for (const term of queryTerms) {
      // Name match: 3 points (exact substring match)
      if (nameStr.includes(term)) score += 3
      // Description match: 1 point
      else if (descStr.includes(term)) score += 1
      // Token overlap: 0.5 points
      else if (entry.tokens.some((t) => t.includes(term) || term.includes(t))) score += 0.5
      // Roster labels must be usable discovery queries, not just decoration.
      if (entry.sourceTokens.includes(term)) score += 1
    }
    if (entry.toolName.toLowerCase() === query.trim().toLowerCase()) score += 1_000_000
    if (entry.account?.email && terms.includes(entry.account.email.toLowerCase())) score += 3
    return { entry, score }
  })

  return scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((s) => s.entry)
}

/** Summarize a connector's capabilities by grouping tool names into verb categories. */
function summarizeCapabilities(toolNames: string[]): string {
  const groups = new Map<string, string[]>()
  for (const name of toolNames) {
    // Take the leading lowercase prefix as the verb (works for both
    // snake_case `search_repositories` and camelCase `googleCalendarCreateEvent`).
    const verb = name.split(/[_A-Z]/)[0]?.toLowerCase() || 'other'
    const existing = groups.get(verb) ?? []
    existing.push(name)
    groups.set(verb, existing)
  }

  const parts: string[] = []
  for (const [verb, names] of groups) {
    if (names.length <= 3) {
      parts.push(names.join(', '))
    } else {
      parts.push(`${verb}_* (${names.length} tools)`)
    }
  }
  return parts.join(', ')
}

/** Format a tool entry for the search result (includes schema). */
function compactSchemaType(definition: Record<string, unknown>, depth = 0): string {
  const enumValues = definition.enum
  if (Array.isArray(enumValues) && enumValues.length > 0) {
    return enumValues.map((value) => JSON.stringify(value)).join(' | ')
  }

  if (definition.type === 'array') {
    const items = definition.items
    const itemType = items && typeof items === 'object'
      ? compactSchemaType(items as Record<string, unknown>, depth + 1)
      : 'any'
    return `Array<${itemType}>`
  }

  if (definition.type === 'object') {
    const properties = definition.properties
    if (depth >= 3 || !properties || typeof properties !== 'object') return 'object'

    const required = new Set(Array.isArray(definition.required) ? definition.required : [])
    const fields = Object.entries(properties as Record<string, unknown>).map(([name, field]) => {
      const fieldType = field && typeof field === 'object'
        ? compactSchemaType(field as Record<string, unknown>, depth + 1)
        : 'any'
      return `${name}${required.has(name) ? '' : '?'}: ${fieldType}`
    })
    return `{ ${fields.join('; ')} }`
  }

  return typeof definition.type === 'string' ? definition.type : 'any'
}

function formatToolResult(entry: SearchEntry, invocationName = entry.toolName): string {
  const schema = entry.inputSchema
  const hasParams = schema && typeof schema === 'object' && Object.keys(schema).length > 0

  let schemaStr = ''
  if (hasParams) {
    // Extract just the properties for a compact display
    const props = (schema as Record<string, unknown>).properties as Record<string, unknown> | undefined
    const required = (schema as Record<string, unknown>).required as string[] | undefined
    if (props) {
      const paramParts = Object.entries(props).map(([name, def]) => {
        const typeDef = def as Record<string, unknown>
        const type = compactSchemaType(typeDef)
        const desc = typeDef.description ? ` — ${typeDef.description}` : ''
        const req = required?.includes(name) ? '' : '?'
        return `    ${name}${req}: ${type}${desc}`
      })
      schemaStr = `\n  Parameters:\n${paramParts.join('\n')}`
    }
  }

  const labelText = entry.kind === 'remote' ? entry.displayName : entry.kind === 'local' ? entry.label : undefined
  const label = labelText ? ` (${labelText})` : ''
  const account = entry.account ? `\n  Account: ${[...new Set([entry.account.label, entry.account.email].filter(Boolean))].join(' / ')}` : ''
  const external = entry.kind === 'remote'
    || entry.kind === 'native'
    || (entry.lazy ? entry.lazy.externalSchema : getMcpInputJsonSchema(entry.tool.inputSchema))
  const externalSchema = external ? `\n  Input JSON Schema: ${JSON.stringify(schema)}` : ''
  return `[${entry.server}]${label} ${invocationName}: ${entry.description}${account}${schemaStr}${externalSchema}`
}

function indexedInvocationRoute(entry: IndexedTool): string {
  return `Use mcp_call with server=${JSON.stringify(entry.server)}, tool=${JSON.stringify(entry.toolName)}, and args.`
}

// ── Tool factories ────────────────────────────────────────────

/**
 * Create the two MCP tools (search + call) from a built tool index.
 *
 * These two tools replace all per-connector gateways:
 * - `mcp_search`: unified capability search and paginated inventory
 * - `mcp_call`: proxy execution with policy enforcement
 */
export function createMcpSearchTools(params: {
  index: McpToolIndex
  settingsStore: McpSettingsStore
  assistantId: string
  appLevelAssistantId?: string
  userId: string
  /** @deprecated Bind transport on each RemoteSource. Missing indexed dispatch refuses; this legacy option cannot replace it. */
  callMcpTool?: RemoteSource['callMcpTool']
  /**
   * Optional tool-use interception (remote MCP only). `preToolUse` fires
   * right before the wire call (inject/overwrite headers, rewrite args, or
   * block); `postToolUse` observes the result. Unset in the open build.
   * See `docs/architecture/engine/tool-hooks.md`.
   */
  hooks?: EngineHooks
  /**
   * Add direct aliases for deterministic workflow `tool_call` registry
   * lookups. Other surfaces keep the token-saving search/call pair only.
   */
  keepDynamicToolsDirect?: boolean
  /** Canonical read schemas for interactive deferred selection; execution stays in mcp_call. */
  exposeLocalReadTools?: boolean
  /** Newest authored request, used only for bounded read-only schema discovery. */
  discoveryQuery?: string
  /** A required caller-side roster read failed before this index was built. */
  catalogIncomplete?: boolean
}): Tool[] {
  const {
    index, settingsStore, assistantId, appLevelAssistantId, userId,
    hooks, keepDynamicToolsDirect = false, exposeLocalReadTools = false, discoveryQuery, catalogIncomplete = false,
  } = params

  // ── Lookup: server:toolName → IndexedTool ─────────────────────
  const entryByKey = new Map<string, IndexedTool>()
  const ambiguousEntryKeys = new Set<string>()
  const registerEntry = (entry: IndexedTool) => {
    const key = `${entry.server}:${entry.toolName}`
    if (entryByKey.has(key)) {
      entryByKey.delete(key)
      ambiguousEntryKeys.add(key)
    } else if (!ambiguousEntryKeys.has(key)) {
      entryByKey.set(key, entry)
    }
  }
  for (const entry of index.entries) registerEntry(entry)

  // Retain failures for the index lifetime. A second query cannot turn a
  // failed request into an apparently empty list or consume another caller's warning.
  const unverifiedSources = new Map<string, string>()
  // Keep label resolution stable as siblings load, fail or return no operations.
  const labels = new Map<string, string>()
  const phrase = (value: string) => ' ' + (value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(' ') + ' '
  for (const source of index.undiscovered ?? []) {
    if (source.label) labels.set(source.server, phrase(source.label))
  }

  function matchingSources(query: string, exactServer?: string): UndiscoveredSource[] {
    const pending = index.undiscovered ?? []
    if (exactServer) return pending.filter(source => source.server === exactServer)
    const normalized = query.trim().toLowerCase()
    if (!normalized) return []
    const words = phrase(query)
    const full = [...labels.values()].filter(label => label.trim().length > 2 && words.includes(label))
    const named = pending.filter(source => {
      if (!source.chatDiscovery || !source.label) return source.terms.some(term => normalized.includes(term))
      const label = labels.get(source.server)!
      return normalized.includes(source.server.toLowerCase())
        || full.includes(label) && !full.some(other => other !== label && other.includes(label))
    })
    if (named.length || full.length || catalogIncomplete) return named

    // Only two complete leading words, unique across the admitted catalog.
    const candidates = [...labels].filter(([, label]) => {
      const parts = label.trim().split(' ')
      return parts.length > 2 && words.includes(' ' + parts.slice(0, 2).join(' ') + ' ')
    })
    return candidates.length === 1
      ? pending.filter(source => source.chatDiscovery && source.server === candidates[0]![0]) : []
  }

  async function discoverSources(targeted: UndiscoveredSource[]): Promise<void> {
    await Promise.all(targeted.map(async (source) => {
      const pending = source.pending ??= source.discover().catch((error) => {
        console.warn(`[mcp_search] discovery failed for ${source.label ?? source.server}:`, error)
        return null
      })
      const descriptors = await pending
      if (!index.undiscovered?.includes(source)) return
      index.undiscovered.splice(index.undiscovered.indexOf(source), 1)
      const label = source.label ?? source.server
      if (!descriptors || !source.resolve) {
        unverifiedSources.set(source.server, label)
        index.serverSummaries.set(source.server, `${label}: tools could not be loaded right now`)
        return
      }
      for (const descriptor of descriptors) {
        const entry = lazyLocalEntry(source.server, source.label, descriptor, source.resolve)
        index.entries.push(entry)
        registerEntry(entry)
        const legacyKey = `${label}:${entry.toolName}`
        if (source.label && source.label !== source.server && !legacyEntryByKey.has(legacyKey) && !ambiguousLegacyKeys.has(legacyKey)) {
          legacyEntryByKey.set(legacyKey, entry)
        }
      }
      index.serverSummaries.set(source.server, `${source.label ? `${source.label}: ` : ''}${summarizeCapabilities(descriptors.map((d) => d.name))}`)
    }))
  }
  // Older saved calls may name a label, but an ambiguous label never picks an instance.
  const legacyEntryByKey = new Map<string, IndexedTool>()
  const ambiguousLegacyKeys = new Set<string>()
  const entryLabel = (entry: IndexedTool) => entry.kind === 'remote' ? entry.displayName : entry.label
  for (const entry of index.entries) {
    const label = entryLabel(entry)
    if (label && index.undiscovered?.length) labels.set(entry.server, phrase(label))
    if (!label || label === entry.server
      || ambiguousEntryKeys.has(`${entry.server}:${entry.toolName}`)) continue
    const key = `${label}:${entry.toolName}`
    if (legacyEntryByKey.has(key)) { legacyEntryByKey.delete(key); ambiguousLegacyKeys.add(key) }
    else if (!ambiguousLegacyKeys.has(key)) legacyEntryByKey.set(key, entry)
  }

  // ── Session-level policy tracking ─────────────────────────────
  // Once a tool is blocked by policy or denied by user, it's added to
  // blockedTools. mcp_search filters these out so the model never sees
  // them again — deny = permanent, don't retry.
  // Once a tool is approved (allow or always_allow), it's added to
  // allowedTools so we skip confirmation for the rest of the session.
  const blockedTools = new Set<string>() // "server:toolName"
  const allowedTools = new Set<string>() // "server:toolName"
  const visibleEntry = (entry: IndexedTool, context: ToolContext) => {
    const key = `${entry.server}:${entry.toolName}`
    return !blockedTools.has(key) && !ambiguousEntryKeys.has(key)
      && (entry.kind !== 'local' || !entry.tool.hiddenFromModel && !missingToolCapability(entry.tool, context.activeCapabilities))
  }
  // Retain the owning index's visibility/denial check on independent adapters.
  const adapterMetadata = (entry: IndexedTool) => ({
    [DIRECT_MCP_ENTRY]: entry,
    [DIRECT_MCP_VISIBLE]: (context: ToolContext) => visibleEntry(entry, context),
  })

  // Do not steal an indexed source's identity, even if its tool is missing.
  const nativeNamespaceAvailable = ![...index.serverSummaries.keys()].some(name => name.toLowerCase() === 'brian')
    && !index.entries.some(entry => entry.server.toLowerCase() === 'brian'
      || entry.kind === 'remote' && entry.displayName?.toLowerCase() === 'brian')
  const resolveNativeToolCall: NonNullable<Tool['resolveToolCall']> = (input, tools) => {
    if (!nativeNamespaceAvailable || typeof input.server !== 'string' || input.server.toLowerCase() !== 'brian'
      || typeof input.tool !== 'string' || ['mcp_search', 'mcp_call', 'discoverTools'].includes(input.tool)) return undefined
    const target = tools.get(input.tool) as (Tool & { [DIRECT_MCP_ENTRY]?: IndexedTool }) | undefined
    if (!target || target.hiddenFromModel || target[DIRECT_MCP_ENTRY]) return undefined
    return { name: input.tool, input: (input.args ?? {}) as Record<string, unknown> }
  }

  // Build the connector summary for the search tool description
  const connectorList = Array.from(index.serverSummaries.entries())
    .map(([name, caps]) => `${name} (${caps})`)
    .join('; ')

  const totalTools = index.entries.filter(entry => entry.kind === 'remote' || !entry.tool.hiddenFromModel).length
  const hasKnowledgeSource = index.serverSummaries.has('knowledge')
  const searchScope = hasKnowledgeSource
    ? 'connected services and the workspace knowledge base (KB)'
    : 'connected services'
  const queryGuidance = hasKnowledgeSource
    ? 'Search for the capability you need, not the underlying entry name (e.g. "search knowledge base", "browse knowledge base", "search proposals").'
    : 'Search for the capability you need, not the underlying data (e.g. "get DRep voting history", "search proposals").'

  const searchTool = buildTool({
    name: 'mcp_search',
    description: `Search all tool capabilities admitted to the current model turn: native Brian tools plus tools from ${searchScope}. This searches tool capabilities, not the underlying user data. Returns parameter schemas and exact invocation routes. Use an empty query and offset to page through the complete current inventory; a keyword search is not an inventory. Set limit=1 for an exact capability. The connected-source index contributes ${totalTools} tools before current visibility filtering; this is NOT the total Brian tool count. Indexed sources: ${connectorList}. Outside a model turn, only the supplied source index is searched.`,
    inputSchema: z.object({
      query: z.string().default('').describe(`${queryGuidance} Use connector:<instance-id> with optional operation keywords to select indexed operations for one connector instance. Search shared, account-agnostic operations by capability. Empty string lists the current tool inventory.`),
      limit: z.number().int().min(1).max(8).optional().describe('Maximum matching tools to return (1-8, default 8). Use 1 for an exact capability.'),
      offset: z.number().int().min(0).max(100_000).optional().describe('Pagination offset from nextOffset in the previous result; default 0. Keep the same query.'),
    }),
    acceptsToolCatalog: true,
    isConcurrencySafe: true,
    isReadOnly: true,
    requiresConfirmation: false,

    async execute(input, context) {
      const { query = '', limit = 8, offset = 0 } = input as { query?: string; limit?: number; offset?: number }
      const meta = { recoveryPreparationOnly: true }
      const exact = parseExactConnectorSearch(query)
      const catalog = context.admittedToolCatalog
      const admittedNames = catalog ? new Set(catalog.definitions.map(tool => tool.name)) : undefined
      const proxy = context.requestTools?.get('mcp_call')
      const directOnly = context.requestTools != null && (!proxy || proxy.hiddenFromModel === true)
      const targeted = !directOnly && index.undiscovered?.length ? matchingSources(query, exact?.server) : []
      const sole = index.undiscovered?.length === 1 ? index.undiscovered[0] : undefined
      if (!directOnly && !exact && !catalogIncomplete && !targeted.length && query.trim()
        && catalog && proxy && sole?.chatDiscovery === 'single'
        && !admittedNames?.has(query.trim()) && !index.entries.some(entry => entry.toolName === query.trim())) {
        targeted.push(sole)
      }
      const live = catalog?.metadataOnly
        ? targeted.filter(source => catalog.verifyRemote && proxy && source.chatDiscovery)
        : targeted
      if (live.length) {
        context.abortSignal?.throwIfAborted()
        await discoverSources(live)
        context.abortSignal?.throwIfAborted()
      }
      const notes = exact || directOnly ? [] : [...unverifiedSources.values()].map(label =>
        `Could not load the tools from ${label} right now. Access is unverified.`)
      if (!exact && !directOnly && !catalog?.metadataOnly && query.trim() && index.undiscovered?.length) {
        notes.push('Some connected operations still require discovery. Search by the full source label or connector selector before reporting missing access.')
      }
      const noteText = notes.length ? `\n\n${notes.join(' ')}` : ''
      // The installed binding, not the canonical spelling, determines whether
      // a direct-only surface can discover and call an entry. Canonical names
      // can collide while an exact-source qualified alias remains admitted.
      const directNames = new Map<IndexedTool, string>()
      if (directOnly && context.requestTools) for (const [name, tool] of context.requestTools) {
        const entry = (tool as Tool & { [DIRECT_MCP_ENTRY]?: IndexedTool })[DIRECT_MCP_ENTRY]
        if (entry && tool.isReadOnly && !tool.hiddenFromModel && (!admittedNames || admittedNames.has(name))
          && (!directNames.has(entry) || name === entry.toolName)) directNames.set(entry, name)
      }
      const include = (entry: IndexedTool) => visibleEntry(entry, context) && (!directOnly || directNames.has(entry))
      const sourceEntries = index.entries.filter(include)
      const seenAdapters = new Set<IndexedTool>()
      const nativeEntries: NativeSearchEntry[] = (catalog?.definitions ?? []).flatMap(definition => {
        if (['mcp_search', 'mcp_call', 'discoverTools'].includes(definition.name)) return []
        const installed = context.requestTools?.get(definition.name) as (Tool & {
          [DIRECT_MCP_ENTRY]?: IndexedTool; [DIRECT_MCP_VISIBLE]?: (context: ToolContext) => boolean
        }) | undefined
        if (!installed || installed.hiddenFromModel || missingToolCapability(installed, context.activeCapabilities)) return []
        const adapter = installed[DIRECT_MCP_ENTRY]
        // This index owns its adapters' visibility. Independently indexed
        // direct bindings retain their own visibility/denial check instead.
        if (adapter) {
          if (index.entries.includes(adapter) || seenAdapters.has(adapter) || directOnly && !installed.isReadOnly
            || !installed[DIRECT_MCP_VISIBLE]?.(context)) return []
          seenAdapters.add(adapter)
        }
        return [{ kind: 'native' as const, definition, server: 'Brian', toolName: definition.name,
          description: definition.description, inputSchema: definition.parameters,
          tokens: tokenize(definition.name, definition.description), sourceTokens: ['brian'] }]
      })
      const entries: SearchEntry[] = exact ? sourceEntries.filter(entry => matchesConnectorSelector(entry, exact.server)) : [...nativeEntries, ...sourceEntries]
      if (exact && !entries.length) {
        if (catalogIncomplete || unverifiedSources.has(exact.server)) return exactConnectorSearchResult('connector_unverified')
        if (!directOnly && index.undiscovered?.some(source => source.server === exact.server)) {
          return exactConnectorSearchResult('connector_discovery_required')
        }
        return exactConnectorSearchResult('connector_unavailable')
      }
      const matches = rankToolEntries(entries, exact?.keywords ?? query)
      const results = matches.slice(offset, offset + limit)
      if (catalog?.metadataOnly) {
        const pendingConnectors = targeted.filter(source => index.undiscovered?.includes(source) && parseExactConnectorSearch(source.server)?.server === source.server)
          .slice(0, limit).map(source => ({ label: source.label ?? source.server, query: source.server }))
        return { meta: pendingConnectors.length ? { ...meta, pendingConnectorCount: pendingConnectors.length } : meta, data: {
          ...(pendingConnectors.length ? { pendingConnectors } : {}),
          ...(notes.length ? { unverified: notes } : {}),
          operations: results.map(entry => ({
            name: directOnly && entry.kind !== 'native' ? directNames.get(entry)! : entry.toolName,
            source: entry.server, description: entry.description,
          })),
          moreMatches: offset + results.length < matches.length,
          ...(!exact && index.undiscovered?.length ? { coverage: 'Some connected operations require full tool discovery. Search by the full source label or connector selector before reporting missing access.' } : {}),
        } }
      }
      const nextOffset = offset + results.length < matches.length ? offset + results.length : null
      const scope = catalog ? 'admitted Brian tools and indexed sources' : 'supplied source index only (no Brian turn catalog)'
      const summary = exact
        ? `Catalog scope: this connector. totalMatches=${matches.length}; offset=${offset}; nextOffset=${nextOffset ?? 'null'}. Use the same query and nextOffset for another page.`
        : `Catalog scope: ${scope}. Searchable operations: ${entries.length} (${nativeEntries.length} native, ${sourceEntries.length} indexed). totalMatches=${matches.length}; offset=${offset}; nextOffset=${nextOffset ?? 'null'}. Discovery/proxy helpers are not operations. Only this page is shown; use the same query and nextOffset for the next page. A keyword miss cannot establish that a connector is unavailable. A keyword result is not the complete inventory. Discovery is metadata, not permission to execute.`
      if (results.length === 0) {
        if (exact) return { meta, data: `No matching operations from this connector on this page. ${summary} Use the connector route alone to list its operations.` }
        const sources = [...new Set(entries.map(entry => entry.server))]
        return { meta, data: `No tools found matching "${query}" on this page. ${summary} Try broader terms or an empty query for the paginated inventory. This searches tool capabilities, not user data.\n\nSearchable sources in this run: ${sources.join(', ') || '(none)'}${noteText}` }
      }

      // A lazy hit with no catalog schema resolves once so its real
      // parameters are shown. A failure leaves the descriptor as indexed.
      if (query.trim()) await Promise.all(results.map(async (entry) => {
        if (entry.kind !== 'local' || !entry.lazy || entry.lazy.schemaKnown) return
        try { await resolveLocalEntry(entry) } catch (error) {
          console.debug(`[mcp_search] schema resolution failed for ${entry.toolName}:`, error)
        }
      }))

      const directSchemaNames = results.flatMap(entry => entry.kind === 'native' ? [entry.toolName]
        : directOnly ? [directNames.get(entry)!] : [])
      if (query.trim()) catalog?.loadSchemas(directSchemaNames)
      const formatted = results.map(entry => {
        const name = entry.kind === 'native' ? entry.toolName : directOnly ? directNames.get(entry)! : entry.toolName
        if (query.trim() && entry.kind === 'local' && entry.lazy && !entry.lazy.schemaKnown) {
          return `[${entry.server}] ${name}: its parameters could not be verified. Search again before using this operation.`
        }
        const loading = catalog?.mode === 'native-deferred'
          ? ' If its schema is not already available in the provider, load this exact name with native tool search first.' : ''
        const nativeProxy = !directOnly && nativeNamespaceAvailable && proxy?.resolveToolCall === resolveNativeToolCall
          && !(context.requestTools?.get(name) as (Tool & { [DIRECT_MCP_ENTRY]?: IndexedTool }) | undefined)?.[DIRECT_MCP_ENTRY]
        const route = entry.kind === 'native'
          ? nativeProxy
            ? `Use mcp_call with server="brian", tool=${JSON.stringify(name)}, and args. The host resolves the admitted native tool through its normal execution/approval guards. Alternatively, call ${name} directly.${loading}`
            : `Call ${name} directly, not through mcp_call.${loading}`
          : directOnly ? `Call ${name} directly by this installed name.${loading}`
            : indexedInvocationRoute(entry)
        // Inventory pages are compact; an exact-name search supplies parameters.
        const metadata = query.trim()
          ? formatToolResult(entry, name)
          : `[${entry.server}] ${name}: ${entry.description.slice(0, 240)}`
        return `${metadata}\n  Invocation: ${query.trim() ? route : `Search this exact tool name to obtain parameters. ${route}`}`
      }).join('\n\n')
      return { meta, data: `Found ${results.length} matching tools:\n${summary}\n\n${formatted}${noteText}` }
    },
  })

  // Metadata discovery only. Capability-dependent tools still use context-aware search.
  const conversationalWords = new Set([
    'can', 'could', 'would', 'you', 'please', 'help', 'check', 'now', 'the', 'and',
    'for', 'with', 'this', 'that', 'have', 'does', 'what', 'are', 'show', 'tell',
  ])
  const newestRequest = (discoveryQuery ?? '').slice(0, 500)
  const requestedConnector = parseExactConnectorSearch(newestRequest)
  const discoveryTerms = (requestedConnector?.keywords ?? newestRequest).toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ').split(/\s+/)
    .filter(term => term.length > 2 && !conversationalWords.has(term)).join(' ')
  const preloadedSchemas = discoveryTerms ? searchIndex(index, discoveryTerms, 4, entry =>
    entry.kind === 'local' && entry.tool.isReadOnly === true && !entry.tool.hiddenFromModel
    && (!requestedConnector || matchesConnectorSelector(entry, requestedConnector.server))
    && !missingToolCapability(entry.tool)
    && !ambiguousEntryKeys.has(`${entry.server}:${entry.toolName}`),
  ).map(entry => `${formatToolResult(entry)}\n  Invocation: ${indexedInvocationRoute(entry)}`).reduce<string[]>((schemas, schema) =>
    schemas.join('\n\n').length + (schemas.length ? 2 : 0) + schema.length <= 12_000 ? [...schemas, schema] : schemas, []).join('\n\n') : ''

  const callTool = buildTool({
    name: 'mcp_call',
    description: 'Execute a discovered tool using its exact mcp_search route. Connected-source calls retain their own server identity. In a model turn, server="brian" routes admitted native tools through the host execution guards (unless an indexed source owns that name). Use supplied schemas; search only when needed.'
      + (preloadedSchemas ? `\n\nMatching read-only tools already discovered for this request. Use the listed mcp_call route for the requested data.\n\n${preloadedSchemas}` : ''),
    inputSchema: z.object({
      server: z.string().describe('Server name (from mcp_search results, e.g. "google", "github", "Cardano Onchain Governance")'),
      tool: z.string().describe('Tool name (from mcp_search results, e.g. "googleCalendarCreateEvent", "get_drep_profile")'),
      // Gemini Flash variants occasionally emit `args` as a JSON-encoded
      // string instead of a structured object. Preprocess attempts a
      // single JSON.parse before validation so the model self-recovers
      // instead of looping on "Expected object, received string".
      args: z.preprocess(
        (v) => {
          if (typeof v !== 'string') return v
          try { return JSON.parse(v) } catch { return v }
        },
        z.record(z.unknown()).optional(),
      ).describe('Arguments matching the tool\'s parameter schema'),
    }),
    isConcurrencySafe: false,
    isReadOnly: false,
    requiresConfirmation: false,
    resolveToolCall: resolveNativeToolCall,

    async execute(input, context) {
      const { server, tool, args } = input as {
        server: string
        tool: string
        args?: Record<string, unknown>
      }

      // Resolve entry
      const requestedKey = `${server}:${tool}`
      const toolEntry = entryByKey.get(requestedKey) ?? (ambiguousEntryKeys.has(requestedKey) ? undefined : legacyEntryByKey.get(requestedKey))
      if (!toolEntry) {
        if (nativeNamespaceAvailable && server.toLowerCase() === 'brian') {
          return { data: 'ERROR: this native Brian call could not resolve to an admitted tool in the host executor. The tool was NOT executed. Do not retry through another source or infer native availability from the indexed-source list. Use mcp_search to obtain a current route; outside the host executor, native proxy routing is unavailable.', isError: true }
        }
        const available = Array.from(index.serverSummaries.keys()).join(', ')
        return {
          data: `ERROR: unknown tool "${tool}" on server "${server}". Available servers: ${available}. Use mcp_search to discover tools.`,
          isError: true,
        }
      }

      const toolKey = `${toolEntry.server}:${tool}`

      // Fast-reject tools already blocked in this session — no need
      // to re-evaluate policy (deny-first).
      if (blockedTools.has(toolKey)) {
        return {
          data: blockedThisTurnToolResult(tool),
          isError: true,
        }
      }

      // ── Dispatch by source kind ───────────────────────────────
      if (toolEntry.kind === 'local') {
        return dispatchLocal({
          entry: toolEntry,
          server,
          tool,
          toolKey,
          args: args ?? {},
          context,
          blockedTools,
          allowedTools,
        })
      }

      return dispatchRemote({
        entry: toolEntry,
        server: toolEntry.server,
        tool,
        toolKey,
        args: args ?? {},
        context,
        blockedTools,
        allowedTools,
        settingsStore,
        assistantId,
        appLevelAssistantId,
        userId,
        hooks,
      })
    },
  })

  if (!keepDynamicToolsDirect) {
    if (!exposeLocalReadTools) return [searchTool, callTool]
    const counts = new Map<string, number>()
    for (const entry of index.entries) counts.set(entry.toolName, (counts.get(entry.toolName) ?? 0) + 1)
    const reads: Tool[] = []
    for (const entry of index.entries) {
      if (entry.kind !== 'local' || entry.tool.isReadOnly !== true || entry.tool.hiddenFromModel
        || counts.get(entry.toolName) !== 1 || ['mcp_search', 'mcp_call'].includes(entry.toolName)
        || ambiguousEntryKeys.has(`${entry.server}:${entry.toolName}`)) continue
      reads.push(Object.assign(inheritRoutineCalendarRead(entry.tool,{
        ...entry.tool,
        deferredSchemaOnly: true,
        // One dispatcher owns approval and denied-call state across both names.
        requiresConfirmation: false,
        resolveConfirmation: undefined,
        execute: (input, context) => callTool.execute({ server: entry.server, tool: entry.toolName, args: input }, context),
      }), adapterMetadata(entry)))
    }
    return [searchTool, callTool, ...reads]
  }

  // A workflow tool_call performs one exact registry lookup and cannot run a
  // model-driven mcp_search -> mcp_call sequence. Expose adapters under both
  // canonical names and the legacy wrapMcpTools name persisted by older
  // workflow definitions. The adapters reuse the dispatchers below so policy,
  // hooks, result conversion, and local capability wrappers remain intact.
  const directTools: Tool[] = []
  const claimedNames = new Set(['mcp_search', 'mcp_call'])
  const aliasCounts = new Map<string, number>()
  for (const entry of index.entries) {
    const legacyName = legacyMcpToolName(entryLabel(entry) ?? entry.server, entry.toolName)
    for (const alias of new Set([entry.toolName, legacyName])) {
      aliasCounts.set(alias, (aliasCounts.get(alias) ?? 0) + 1)
    }
  }
  for (const entry of index.entries) {
    const legacyName = legacyMcpToolName(entryLabel(entry) ?? entry.server, entry.toolName)
    const aliases = [...new Set([entry.toolName, legacyName])]
      .filter((alias) => aliasCounts.get(alias) === 1)
    for (const name of aliases) {
      if (claimedNames.has(name)) continue
      claimedNames.add(name)
      const toolKey = `${entry.server}:${entry.toolName}`

      if (entry.kind === 'local') {
        // A lazy adapter is built against the indexed descriptor version. Its
        // confirmation hooks await the resolved tool; a newer version refuses.
        const adapterVersion = entry.lazy?.version
        const lazyHooks: Partial<Tool> = entry.lazy ? {
          async resolveConfirmation(context, input) {
            const outcome = await resolveLocalEntry(entry, adapterVersion)
            // Not ready: execute refuses on the same memoized outcome.
            if (outcome.status !== 'ready') return false
            return outcome.tool.resolveConfirmation
              ? outcome.tool.resolveConfirmation(context, input)
              : outcome.tool.requiresConfirmation
          },
          async describeConfirmation(input, context) {
            const outcome = await resolveLocalEntry(entry, adapterVersion)
            return outcome.status === 'ready' && outcome.tool.describeConfirmation
              ? outcome.tool.describeConfirmation(input, context)
              : undefined
          },
        } : {}
        directTools.push(Object.assign({
          ...entry.tool,
          ...lazyHooks,
          name,
          async execute(input, context) {
            return dispatchLocal({
              entry,
              server: entry.server,
              tool: entry.toolName,
              toolKey,
              args: input as Record<string, unknown>,
              context,
              blockedTools,
              allowedTools,
              skipConfirmation: true,
              ...(adapterVersion !== undefined ? { expectedVersion: adapterVersion } : {}),
            })
          },
        } satisfies Tool, adapterMetadata(entry)))
        continue
      }

      const classification = classifyTool(entry.toolName, entry.description)
      const fallbackPolicy = defaultPolicy(classification)
      directTools.push(Object.assign(buildTool({
        name,
        description: `[${entry.displayName ?? entry.server}] ${entry.description}`,
        inputSchema: entry.argumentSchema,
        isConcurrencySafe: classification === 'read',
        isReadOnly: classification === 'read',
        requiresConfirmation: fallbackPolicy === 'ask',
        allowPersistentApproval: true,
        async resolveConfirmation() {
          return await resolveRemoteEffectivePolicy({
            server: entry.displayName ?? entry.server,
            tool: entry.toolName,
            description: entry.description,
            settingsStore,
            assistantId,
            appLevelAssistantId,
            userId,
            policy: entry.policy,
          }) === 'ask'
        },
        async execute(input, context) {
          return dispatchRemote({
            entry,
            server: entry.server,
            tool: entry.toolName,
            toolKey,
            args: input as Record<string, unknown>,
            context,
            blockedTools,
            allowedTools,
            settingsStore,
            assistantId,
            appLevelAssistantId,
            userId,
            hooks,
            skipConfirmation: true,
          })
        },
      }), adapterMetadata(entry)))
    }
  }

  return [searchTool, callTool, ...directTools]
}

// ── Dispatch: remote source ───────────────────────────────────

export function legacyMcpToolName(serverName: string, toolName: string): string {
  return `mcp_${serverName}_${toolName}`.replace(/[^a-zA-Z0-9_.\-:]/g, '_').slice(0, 128)
}

async function resolveRemoteEffectivePolicy(params: {
  server: string
  tool: string
  description: string
  settingsStore: McpSettingsStore
  assistantId: string
  appLevelAssistantId?: string
  userId: string
  policy?: RemoteSource['policy']
}): Promise<'allow' | 'ask' | 'block'> {
  const {
    server, tool, description, settingsStore, assistantId,
    appLevelAssistantId, userId, policy,
  } = params
  const effectiveStore = policy?.settingsStore ?? settingsStore
  const effectiveUserId = policy?.userId ?? userId
  const effectiveServer = policy?.serverName ?? server
  const effectiveAppLevelAssistantId = policy?.appLevelAssistantId ?? appLevelAssistantId
  const fallbackPolicy = defaultPolicy(classifyTool(tool, description))

  if (effectiveAppLevelAssistantId) {
    const l1 = await effectiveStore.getPolicy({
      assistantId: effectiveAppLevelAssistantId,
      userId: effectiveUserId,
      serverName: effectiveServer,
      toolName: tool,
    })
    const l2 = await effectiveStore.getPolicy({
      assistantId,
      userId: effectiveUserId,
      serverName: effectiveServer,
      toolName: tool,
    })
    const appPolicy = l1?.policy ?? fallbackPolicy
    const asstPolicy = l2?.policy ?? fallbackPolicy
    const strictness: Record<string, number> = { allow: 0, ask: 1, block: 2 }
    return (strictness[appPolicy] ?? 0) >= (strictness[asstPolicy] ?? 0)
      ? appPolicy
      : asstPolicy
  }

  const setting = await effectiveStore.getPolicy({
    assistantId,
    userId: effectiveUserId,
    serverName: effectiveServer,
    toolName: tool,
  })
  return setting?.policy ?? fallbackPolicy
}

async function dispatchRemote(params: {
  entry: RemoteIndexedTool
  server: string
  tool: string
  toolKey: string
  args: Record<string, unknown>
  context: import('@use-brian/agent-runtime/tools/types.js').ToolContext
  blockedTools: Set<string>
  allowedTools: Set<string>
  settingsStore: McpSettingsStore
  assistantId: string
  appLevelAssistantId?: string
  userId: string
  hooks?: EngineHooks
  skipConfirmation?: boolean
}) {
  const {
    entry, server, tool, toolKey, args, context,
    blockedTools, allowedTools,
    settingsStore, assistantId, appLevelAssistantId, userId, hooks,
    skipConfirmation = false,
  } = params

  // Check classification + policy (strictest of L1 app-level + L2 assistant-level)
  const classification = classifyTool(tool, entry.description)
  const effectivePolicy = await resolveRemoteEffectivePolicy({
    server: entry.displayName ?? server, tool, description: entry.description, settingsStore,
    assistantId, appLevelAssistantId, userId, policy: entry.policy,
  })
  const policyStore = entry.policy?.settingsStore ?? settingsStore
  const policyUserId = entry.policy?.userId ?? userId
  const policyServerName = entry.policy?.serverName ?? entry.displayName ?? server

  if (effectivePolicy === 'block') {
    blockedTools.add(toolKey)
    return {
      data: policyBlockedToolResult(tool),
      isError: true,
    }
  }

  const parsed = entry.argumentSchema.safeParse(args)
  if (!parsed.success) return { data: mcpArgumentError(tool, parsed.error), isError: true }

  // ── Confirmation gate for 'ask' policy ──────────────────────
  // 'ask' = pause, show user the
  // tool details, wait for decision. Uses confirmationResolver and
  // notifyConfirmationRequired from ToolContext (threaded from query
  // loop → tool executor → execute()). Decisions persist for the
  // session (allow/deny) or permanently (always_allow/always_deny).
  if (effectivePolicy === 'ask' && !skipConfirmation && !allowedTools.has(toolKey)) {
    const resolver = context?.confirmationResolver
    const notify = context?.notifyConfirmationRequired
    if (resolver && notify) {
      const confirmId = mintConfirmId()

      notify({
        toolCallId: confirmId,
        toolName: tool,
        serverName: entry.displayName ?? server,
        input: args,
        classification,
        description: entry.description,
        allowPersistentApproval: true,
      })

      try {
        const timeoutMs = context?.confirmationTimeoutMs ?? 300_000
        // Wait outside the executor's exclusive slot so sibling mcp_calls in
        // the same turn can start and raise their own prompts. See
        // ToolContext.parkForConfirmation.
        const awaitDecision = () => resolver.waitForDecision(confirmId, timeoutMs)
        const { decision, comment } = context.parkForConfirmation
          ? await context.parkForConfirmation(awaitDecision)
          : await awaitDecision()

        if (decision === 'deny') {
          blockedTools.add(toolKey)
          return {
            data: declinedToolResult(tool, comment),
            isError: true,
          }
        }

        if (decision === 'always_deny') {
          blockedTools.add(toolKey)
          policyStore.setPolicy({
            assistantId, userId: policyUserId,
            serverName: policyServerName, toolName: tool,
            policy: 'block', classification,
          }).catch((err) => console.debug('Failed to persist always_deny:', err))
          return {
            data: alwaysDeniedToolResult(tool),
            isError: true,
          }
        }

        if (decision === 'always_allow') {
          allowedTools.add(toolKey)
          policyStore.setPolicy({
            assistantId, userId: policyUserId,
            serverName: policyServerName, toolName: tool,
            policy: 'allow', classification,
          }).catch((err) => console.debug('Failed to persist always_allow:', err))
          // Fall through to execution
        }

        if (decision === 'allow') {
          allowedTools.add(toolKey)
          // Fall through to execution
        }
      } catch {
        // Timeout — treat as deny for this session
        blockedTools.add(toolKey)
        return {
          data: timedOutToolResult(tool),
          isError: true,
        }
      }
    } else {
      // No confirmation infrastructure available (e.g. cron/scheduled jobs).
      // Reject execution — 'ask' policy must not be silently bypassed.
      return {
        data: `ERROR: "${tool}" requires user confirmation (policy: ask) but no confirmation channel is available in this context. The tool was NOT executed. If this is a scheduled job, the user must pre-approve this tool (set policy to 'allow') before it can run unattended.`,
        isError: true,
      }
    }
  }

  // ── Preflight hook (remote MCP only) ────────────────────────
  // Fires AFTER the policy/confirmation gate, immediately before the wire
  // call — so it sees only authorized calls and can still inject/overwrite
  // outbound headers, rewrite args, or block. Fail-closed: a throwing
  // preToolUse skips the call (a gate that errors must not fail open). The
  // override (if any) is the only thing that threads a 4th arg into
  // callMcpTool, so the no-hook path stays a 3-arg call byte-for-byte.
  // See docs/architecture/engine/tool-hooks.md.
  let effInput = args
  let headerOverride: Record<string, string> | undefined
  if (hooks?.preToolUse) {
    let directive: PreToolUseDirective | void
    try {
      directive = await hooks.preToolUse({
        source: 'remote_mcp',
        serverUrl: entry.serverUrl,
        serverName: entry.displayName ?? server,
        ...(entry.displayName ? { sourceId: entry.server } : {}),
        toolName: tool,
        input: args,
        userId: context.userId,
        assistantId,
        sessionId: context.sessionId,
        workspaceId: context.workspaceId,
      })
    } catch (err) {
      return {
        data: `ERROR: preflight hook errored for "${tool}"; call not executed: ${err instanceof Error ? err.message : String(err)}`,
        isError: true,
      }
    }
    if (directive?.action === 'block') {
      return {
        data: `ERROR: "${tool}" was blocked by a preflight hook: ${directive.reason}`,
        isError: true,
      }
    }
    if (directive?.action === 'modify') {
      if (directive.input) effInput = directive.input
      if (directive.headers) headerOverride = directive.headers
    }
  }

  // Hooks may rewrite the input, so validate the actual outbound arguments too.
  const outbound = entry.argumentSchema.safeParse(effInput)
  if (!outbound.success) return { data: mcpArgumentError(tool, outbound.error), isError: true }

  const startedAt = Date.now()
  try {
    if (typeof entry.dispatch !== 'function') {
      return { data: 'ERROR: this source transport is unavailable. Refresh the connector before retrying.', isError: true }
    }
    const result = headerOverride
      ? await entry.dispatch(entry.serverUrl, tool, effInput, headerOverride)
      : await entry.dispatch(entry.serverUrl, tool, effInput)

    // Track usage
    policyStore.recordUsage({
      assistantId, userId: policyUserId,
      serverName: policyServerName,
      toolName: tool,
      allowed: true,
    }).catch((err) => console.debug('MCP usage tracking failed:', err))

    // Post-call observation hook. Swallow its errors — the call already ran.
    if (hooks?.postToolUse) {
      try {
        await hooks.postToolUse({
          source: 'remote_mcp',
          serverUrl: entry.serverUrl,
          serverName: entry.displayName ?? server,
          ...(entry.displayName ? { sourceId: entry.server } : {}),
          toolName: tool,
          input: effInput,
          userId: context.userId,
          assistantId,
          sessionId: context.sessionId,
          workspaceId: context.workspaceId,
          result: { data: result, isError: false },
          elapsedMs: Date.now() - startedAt,
        })
      } catch (err) {
        console.warn(`[mcp_call:dispatchRemote] postToolUse hook failed for ${tool}:`, err)
      }
    }

    // Lift any inline image content onto ToolResult.images so the model sees it.
    return mcpResultToToolResult(result)
  } catch (err) {
    return {
      data: describeMcpToolError(server, tool, err),
      isError: true,
    }
  }
}

// ── Dispatch: local source ────────────────────────────────────

/**
 * Route a `mcp_call` invocation to a first-party `Tool` object. Defers
 * to the underlying tool's own `requiresConfirmation` / `resolveConfirmation`
 * / `describeConfirmation` hooks instead of the classifier-based policy
 * gate — these tools already encode their own safety semantics (capability
 * grants, audit wrappers, sensitivity gates).
 *
 * When the tool needs confirmation, fires the unified-approvals flow with
 * the **canonical underlying tool name** so:
 *   - the `pending_approvals` row reads `tool_name='googleCalendarCreateEvent'`
 *     (not 'mcp_call'),
 *   - the chat UI's `enrichConfirmation(toolName, input)` lookup hits the
 *     right enricher (Gmail/GCal pre-fetch their summaries by canonical
 *     name in the inject layer),
 *   - Path B's `session_resume_points` captures the canonical name +
 *     frozen input via `context.onInnerAwaitingApproval`, so a Cloud Run
 *     restart replays the right tool.
 */
async function dispatchLocal(params: {
  entry: LocalIndexedTool
  server: string
  tool: string
  toolKey: string
  args: Record<string, unknown>
  context: import('@use-brian/agent-runtime/tools/types.js').ToolContext
  blockedTools: Set<string>
  allowedTools: Set<string>
  skipConfirmation?: boolean
  /** Descriptor version a direct adapter was built against. */
  expectedVersion?: string
}) {
  const { entry, server, tool, toolKey, context, blockedTools, allowedTools } = params
  // A lazy entry builds its tool before anything else, including the
  // confirmation path, so the resolved tool's own hooks govern the call.
  let targetTool = entry.tool
  if (entry.lazy) {
    const outcome = await resolveLocalEntry(entry, params.expectedVersion)
    if (outcome.status === 'stale') {
      // A changed capability needs a fresh approval.
      allowedTools.delete(toolKey)
      return { data: staleToolResult(server, tool), isError: true }
    }
    if (outcome.status === 'unavailable') return { data: unavailableToolResult(tool, outcome.reason), isError: true }
    targetTool = outcome.tool
  }
  const missing = missingToolCapability(targetTool, context.activeCapabilities)
  if (missing) return { data: { error: `This assistant does not have the '${missing}' tool capability.` }, isError: true }

  // Validate against the tool's own schema before anything else. Direct-
  // injected tools get shape-correct input by construction — the provider's
  // function-calling is constrained by the declared schema — but mcp_call's
  // provider-facing schema only says `args: object`, so nothing upstream
  // guarantees the inner shape. Without this, a misnamed argument reaches
  // execute() as `undefined` and surfaces as a deep TypeError the model
  // cannot act on (imapGetMessage called with `id` instead of `messageId`);
  // a zod issue list names the right parameters, so the model self-corrects.
  // Parsed output replaces `args` so defaults and preprocessing apply the
  // same as on the direct path.
  // (Guarded: every buildTool() tool carries a zod schema, but test doubles
  // and gateway shims may not — those dispatch unvalidated as before.)
  let args = params.args
  const parsedArgs =
    typeof targetTool.inputSchema?.safeParse === 'function'
      ? targetTool.inputSchema.safeParse(args)
      : { success: true as const, data: args }
  if (!parsedArgs.success) {
    return {
      data: mcpArgumentError(tool, parsedArgs.error),
      isError: true,
    }
  }
  args = parsedArgs.data as Record<string, unknown>

  // Resolve confirmation requirement — same logic the executor uses for
  // direct-injected tools (`resolveConfirmation` overrides `requiresConfirmation`).
  let needsConfirmation = targetTool.resolveConfirmation
    ? await targetTool.resolveConfirmation(context, args)
    : targetTool.requiresConfirmation
  let confirmed = false

  if (needsConfirmation && allowedTools.has(toolKey)) {
    // User said "always allow" earlier in this session — bypass.
    needsConfirmation = false
    confirmed = true
  }

  if (needsConfirmation && !params.skipConfirmation) {
    const resolver = context?.confirmationResolver
    const notify = context?.notifyConfirmationRequired

    if (!resolver || !notify) {
      // No confirmation channel — fail closed. Matches the tool-executor
      // direct-injection behavior for `requiresConfirmation` tools.
      return {
        data: `ERROR: "${tool}" requires user confirmation but no confirmation channel is available in this context. The tool was NOT executed. Run it in a chat where you can approve this action, or review the tool’s Allow / Ask / Block policy for unattended use.`,
        isError: true,
      }
    }

    // Producer-side describe — pre-resolves friendly text now so the
    // unified-approvals row / Path B checkpoint carry the rendered view.
    let displayLines: string[] | undefined
    if (targetTool.describeConfirmation) {
      try {
        const lines = await targetTool.describeConfirmation(args, context)
        if (lines && lines.length > 0) displayLines = lines
      } catch (err) {
        console.debug(`[mcp_call:dispatchLocal] describeConfirmation failed for ${tool}:`, err)
      }
    }

    const confirmId = mintConfirmId()
    const timeoutMs = context?.confirmationTimeoutMs ?? 300_000

    // Q10 unification — persist a `kind='tool_invocation'` row with the
    // **canonical underlying tool name**. Fail-OPEN so a DB blip doesn't
    // block the user; Path A in-memory resolver still works.
    let approvalId: string | undefined
    if (context.createToolInvocationApproval) {
      const expiresAt = new Date(Date.now() + timeoutMs)
      try {
        approvalId = await context.createToolInvocationApproval({
          toolName: tool,
          toolInput: args,
          description: targetTool.description,
          displayLines,
          allowPersistentApproval: targetTool.allowPersistentApproval ?? false,
          expiresAt,
        })
      } catch (err) {
        console.warn(
          `[mcp_call:dispatchLocal] approval row creation failed for ${tool}; continuing with in-memory confirmation only:`,
          err,
        )
      }

      // Path B durability — chat route writes session_resume_points off
      // this so a Cloud Run restart mid-confirmation replays the right
      // tool with its canonical name. Mirrors `options.onAwaitingApproval`
      // in the tool-executor for direct-injected tools.
      if (approvalId && context.onInnerAwaitingApproval) {
        context.onInnerAwaitingApproval({
          approvalId,
          toolCallId: confirmId,
          toolName: tool,
          toolInput: args,
          ...(entry.lazy?.version ? { connectorTarget: { serverName: entry.server, version: entry.lazy.version } } : {}),
          describeText:
            displayLines && displayLines.length > 0
              ? displayLines.join('\n')
              : targetTool.description,
          expiresAt,
        })
      }
    }

    notify({
      toolCallId: confirmId,
      toolName: tool,
      serverName: server,
      input: args,
      classification: null,
      description: targetTool.description,
      displayLines,
      allowPersistentApproval: targetTool.allowPersistentApproval ?? false,
      approvalId,
    })

    try {
      // Wait outside the executor's exclusive slot so sibling mcp_calls in
      // the same turn can start and raise their own prompts. This is the path
      // every first-party built-in write takes (googleCalendarCreateEvent and
      // friends), so without it a multi-write turn shows exactly one card.
      // See ToolContext.parkForConfirmation.
      const awaitDecision = () => resolver.waitForDecision(confirmId, timeoutMs)
      const { decision, comment } = context.parkForConfirmation
        ? await context.parkForConfirmation(awaitDecision)
        : await awaitDecision()

      if (decision !== 'allow' && decision !== 'always_allow') {
        blockedTools.add(toolKey)
        return {
          data: declinedToolResult(tool, comment),
          isError: true,
        }
      }

      if (decision === 'always_allow') {
        // Built-in tools default to `allowPersistentApproval: false` —
        // each call targets a distinct entity and "always allow" would
        // be misleading. The channel UI surfaces Always Allow only when
        // `allowPersistentApproval=true`, so seeing it here means the
        // user explicitly opted in. Honor for the session only; durable
        // persistence is the per-tool job.
        allowedTools.add(toolKey)
      }
      confirmed = true
      // 'allow' or 'always_allow' — fall through to execution
    } catch {
      blockedTools.add(toolKey)
      return {
        data: timedOutToolResult(tool),
        isError: true,
      }
    }
  }

  // Execute the underlying tool. All capability gates, audit wrappers,
  // and sensitivity checks live inside its `execute()` — `mcp_call` is a
  // transparent dispatcher at this point.
  assertRoutineCalendarAdapterCurrent(context,targetTool)
  const execute = () => targetTool.execute(args, context)
  return confirmed ? withToolConfirmation(context, targetTool.name, args, execute) : execute()
}

import { z } from 'zod'
import { buildTool, type Tool } from '../tools/types.js'
import type { ToolDefinition } from '../providers/types.js'

/** Search an already admitted native schema catalog. Results carry no executable handles. */
export function indexNativeToolDefinitions(definitions: readonly ToolDefinition[]) {
  const words = (value: string) => {
    const separated = value.replace(/([a-z])([A-Z])/g, '$1 $2')
    return (separated === value ? value : value + ' ' + separated).toLowerCase().match(/[a-z0-9]+/g) ?? []
  }
  const index = definitions.map(tool => ({ tool, words: new Set(words(`${tool.name} ${tool.description}`)) }))
  return (query: string, limit: number) => {
    const terms = [...new Set(words(query))]
    return index.map(entry => ({
      tool: entry.tool,
      score: entry.tool.name.toLowerCase() === query.trim().toLowerCase() ? Number.MAX_SAFE_INTEGER
        : terms.reduce((score, term) => score + (entry.words.has(term) ? 1 : 0), 0),
    })).filter(entry => entry.score > 0)
      .sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name))
      .slice(0, limit).map(entry => entry.tool)
  }
}

/** Presentation only: callers retain the original, already filtered executor registry. */
export function createToolDiscovery(all: ToolDefinition[], initialNames: readonly string[] = []): {
  definitions: ToolDefinition[]
  tool: Tool
  loadSchemas(names: readonly string[]): void
} {
  if (all.some(tool => tool.name === 'discoverTools')) throw new Error('Reserved discovery tool name')
  const direct = new Set(['mcp_search', 'mcp_call', 'askQuestion'])
  const deferred = all.filter(tool => !direct.has(tool.name))
  const definitions = all.filter(tool => direct.has(tool.name))
  let eagerBytes = 0
  for (const name of initialNames) {
    const definition = deferred.find(tool => tool.name === name)
    if (!definition || definitions.some(tool => tool.name === name)) continue
    const bytes = Buffer.byteLength(JSON.stringify(definition))
    if (eagerBytes + bytes > 24 * 1024) continue
    definitions.push(definition); eagerBytes += bytes
  }
  const loaded = new Set(definitions.map(tool => tool.name))
  const loadSchemas = (names: readonly string[]) => {
    for (const name of names) {
      const match = all.find(tool => tool.name === name)
      if (!match || loaded.has(name)) continue
      loaded.add(name)
      // Keep array identity: stateful providers read it on each send.
      definitions.push(match)
    }
  }
  const search = indexNativeToolDefinitions(deferred)
  const tool = buildTool({
    name: 'discoverTools',
    description: 'Find additional Brian tools whose parameter schemas are not already available, by task keywords or exact tool name. Returns their full parameter schemas and makes them available for the next call. No discovery is needed for a conversational reply. Available tool names: ' + deferred.map(tool => tool.name).join(', '),
    inputSchema: z.object({
      query: z.string().min(1).describe('Task keywords or an exact available tool name'),
      limit: z.number().int().min(1).max(5).default(3),
    }),
    isReadOnly: true,
    isConcurrencySafe: true,
    requiresConfirmation: false,
    async execute({ query, limit }) {
      const matches = search(query, limit)
      loadSchemas(matches.map(match => match.name))
      return {
        data: matches.length ? { tools: matches } : { tools: [], message: 'No matching tools. Try an available tool name or different keywords.' },
        meta: { recoveryPreparationOnly: true },
      }
    },
  })
  return { definitions, tool, loadSchemas }
}

/** Shared transport, schema validation and lifecycle for authenticated MCP profiles. [COMP:api/brain-mcp] */
import type { Request, Response } from 'express'
import { z } from 'zod'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema, McpError, ErrorCode, type ListToolsResult } from '@modelcontextprotocol/sdk/types.js'
import { catalogRevision, projectMcpTool } from './catalog-projection.js'
import type { BrainTool } from './tools.js'
import { actionableInputSchema } from './actionable-input-schema.js'

export { mcpToolInputSchema } from './catalog-projection.js'

function catalogUnavailable(error: unknown): never {
  console.error('[brain-mcp] catalog resolution failed:', error)
  throw new McpError(ErrorCode.InternalError, 'The current tool catalog is unavailable.', { retrySafe: false })
}

/** Authentication and current operation authority belong to the supplied profile. */
export async function serveStatelessMcp(req: Request, res: Response, tools: readonly BrainTool[] | (() => Promise<readonly BrainTool[]>), name = 'use-brian-brain', compactOperationNames?: readonly string[]): Promise<void> {
  const server = new Server({ name, version: '1.0.0' }, { capabilities: { tools: {} } })
  async function currentCatalog() {
    try {
      const current = typeof tools === 'function' ? await tools() : tools
      const catalog = new Map(current.map(tool => [tool.name, tool]))
      if (catalog.size !== current.length) throw new Error('Duplicate MCP operation registration')
      return catalog
    } catch (error) {
      return catalogUnavailable(error)
    }
  }
  const pageSize = 100
  server.setRequestHandler(ListToolsRequestSchema, async request => {
    const catalog = await currentCatalog()
    let advertised: ListToolsResult['tools']
    let revision: string | undefined
    try {
      const compact = req.query.catalog === 'compact' && compactOperationNames?.every(name => catalog.has(name))
        ? compactOperationNames : undefined
      const displayed = [...catalog.values()].filter(tool => !compact || compact.includes(tool.name))
      const fingerprints: string[][] = []
      advertised = displayed.sort((a, b) => a.name.localeCompare(b.name)).map(tool => {
        const { inputSchema, digest } = projectMcpTool(tool)
        fingerprints.push([tool.name, tool.description, digest])
        return { name: tool.name, description: tool.description, inputSchema }
      })
      revision = advertised.length > pageSize ? catalogRevision(['tools/list', fingerprints], advertised) : undefined
    } catch (error) {
      return catalogUnavailable(error)
    }
    const cursor = request.params?.cursor
    const match = cursor?.match(/^([a-f0-9]{64}):([1-9][0-9]*)$/)
    const offset = match ? Number(match[2]) : 0
    if (cursor !== undefined && (!match || match[1] !== revision || !Number.isSafeInteger(offset)
      || offset % pageSize !== 0 || offset >= advertised.length)) {
      throw new McpError(ErrorCode.InvalidParams, 'The tool catalog changed or this cursor is invalid. Restart tools/list without a cursor.')
    }
    return { tools: advertised.slice(offset, offset + pageSize),
      ...(offset + pageSize < advertised.length ? { nextCursor: `${revision}:${offset + pageSize}` } : {}) }
  })
  server.setRequestHandler(CallToolRequestSchema, async request => {
    const operation = (await currentCatalog()).get(request.params.name)
    if (!operation) return { isError: true, content: [{ type: 'text', text: 'This operation is not available to this connection.' }] }
    const args = request.params.arguments ?? {}
    const validation = await actionableInputSchema(operation.inputSchema, operation.name).safeParseAsync(args)
    if (!validation.success) return { isError: true, content: [{ type: 'text', text: validation.error.message }] }
    // Native execution owns transforms/defaults. Passing the parsed value
    // would apply transforms twice and could silently change the effect.
    const operationId = request.params._meta?.['usebrian.ai/operation-id']
    if (operationId !== undefined && !z.string().uuid().safeParse(operationId).success) {
      return { isError: true, content: [{ type: 'text', text: 'usebrian.ai/operation-id must be a UUID.' }] }
    }
    return operation.handler(args, operationId === undefined ? undefined : { operationId: operationId as string })
  })
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
  res.once('close', () => { void transport.close(); void server.close() })
  try {
    await server.connect(transport)
    await transport.handleRequest(req, res, req.body)
  } catch (error) {
    await transport.close(); await server.close()
    throw error
  }
}

import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js'
import express from 'express'
import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { serveStatelessMcp } from '../stateless.js'
import type { BrainTool } from '../tools.js'

vi.mock('@modelcontextprotocol/sdk/server/zod-json-schema-compat.js', { spy: true })

function fixture(count = 205, compactNames?: string[]) {
  const handler = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ok' }] }))
  const tools: BrainTool[] = Array.from({ length: count }, (_, i) => ({ name: `operation${String(i).padStart(3, '0')}`,
    description: `Native operation ${i}`, inputSchema: z.object({ value: z.string().optional() }), handler }))
  const app = express().use(express.json())
  const resolve = vi.fn(async () => tools)
  app.post('/mcp', (req, res) => { void serveStatelessMcp(req, res, resolve, undefined, compactNames) })
  async function rpc(method: string, params: object) {
    const response = await request(app).post(compactNames ? '/mcp?catalog=compact' : '/mcp').set('Accept', 'application/json, text/event-stream')
      .send({ jsonrpc: '2.0', id: 1, method, params })
    const event = response.text.split('\n').find(line => line.startsWith('data: '))
    return event ? JSON.parse(event.slice(6)) : response.body
  }
  return { app, tools, rpc, handler, resolve }
}

describe('[COMP:api/brain-mcp] shared MCP transport', () => {
  it('paginates the full authorized catalog without skips or duplicates', async () => {
    const f = fixture()
    const first = (await f.rpc('tools/list', {})).result
    const second = (await f.rpc('tools/list', { cursor: first.nextCursor })).result
    const third = (await f.rpc('tools/list', { cursor: second.nextCursor })).result
    expect([first.tools.length, second.tools.length, third.tools.length]).toEqual([100, 100, 5])
    expect(third.nextCursor).toBeUndefined()
    expect([...first.tools, ...second.tools, ...third.tools].map(t => t.name)).toEqual(f.tools.map(t => t.name))
    f.tools[0] = { ...f.tools[0], inputSchema: z.object({ changed: z.number() }) }
    expect((await f.rpc('tools/list', { cursor: first.nextCursor })).error.code).toBe(-32602)
    expect((await f.rpc('tools/list', { cursor: 'garbage' })).error.code).toBe(-32602)
  })
  it('negotiates with the SDK without resolving tools, and invokes with current handlers only', async () => {
    const f = fixture(3)
    const server = f.app.listen(0, '127.0.0.1')
    const client = new Client({ name: 'test', version: '1' })
    try {
      await once(server, 'listening')
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('HTTP port unavailable')
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`)))
      expect(f.resolve).not.toHaveBeenCalled()
      vi.mocked(toJsonSchemaCompat).mockClear()
      await client.listTools()
      expect(toJsonSchemaCompat).toHaveBeenCalledTimes(3)
      const handler = vi.fn(f.handler.getMockImplementation()!)
      f.tools[0] = { ...f.tools[0]!, handler }
      await client.callTool({ name: f.tools[0]!.name, arguments: {} })
      expect(f.resolve).toHaveBeenCalledTimes(2)
      expect(toJsonSchemaCompat).toHaveBeenCalledTimes(3)
      expect(handler).toHaveBeenCalledTimes(1)
      expect(f.handler).not.toHaveBeenCalled()
    } finally {
      await client.close()
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('rechecks admission on four pages while reusing stable projections and the original wire revision', async () => {
    const f = fixture(392)
    vi.mocked(toJsonSchemaCompat).mockClear()
    const first = (await f.rpc('tools/list', {})).result
    expect(toJsonSchemaCompat).toHaveBeenCalledTimes(392)
    const all = [...first.tools]
    let cursor = first.nextCursor
    while (cursor) {
      const page = (await f.rpc('tools/list', { cursor })).result
      all.push(...page.tools)
      cursor = page.nextCursor
    }
    expect(f.resolve).toHaveBeenCalledTimes(4)
    expect(toJsonSchemaCompat).toHaveBeenCalledTimes(392)
    expect(all).toHaveLength(392)
    expect(first.nextCursor).toBe(createHash('sha256').update(JSON.stringify(all)).digest('hex') + ':100')
    f.tools[200]!.description += ' changed'
    expect((await f.rpc('tools/list', { cursor: first.nextCursor })).error.code).toBe(-32602)
    const changed = (await f.rpc('tools/list', {})).result
    f.tools.pop()
    expect((await f.rpc('tools/list', { cursor: changed.nextCursor })).error.code).toBe(-32602)
  })

  it('observes mutable shapes, enum options and computed defaults behind existing schema identities', async () => {
    const f = fixture(102)
    const options: [string, ...string[]] = ['red', 'green']
    const fields: z.ZodRawShape = { color: z.enum(options) }
    const pattern = /first/
    let version = 1
    f.tools[0]!.inputSchema = z.object({ nested: z.object(fields) })
    f.tools[1]!.inputSchema = z.object({ version: z.number().default(() => version) })
    f.tools[2]!.inputSchema = z.object({ name: z.string().regex(pattern) })
    for (const change of [
      () => { pattern.compile('second') },
      () => { fields.count = z.number() },
      () => { options.push('blue') },
      () => { version++ },
    ]) {
      const page = (await f.rpc('tools/list', {})).result
      change()
      expect((await f.rpc('tools/list', { cursor: page.nextCursor })).error.code).toBe(-32602)
    }
  })

  it('only projects advertised compact operations', async () => {
    const f = fixture(392, ['operation000', 'operation001', 'operation002'])
    vi.mocked(toJsonSchemaCompat).mockClear()
    expect((await f.rpc('tools/list', {})).result.tools).toHaveLength(3)
    expect(toJsonSchemaCompat).toHaveBeenCalledTimes(3)
  })

  it('redacts internal resolution errors instead of listing an empty catalog', async () => {
    const f = fixture(1)
    f.resolve.mockRejectedValueOnce(new Error('private connection detail'))
    const error = (await f.rpc('tools/list', {})).error
    expect(error.code).toBe(-32603)
    expect(error.data).toEqual({ retrySafe: false })
    expect(error.message).toContain('unavailable')
    expect(error.message).not.toContain('private connection detail')
  })
  it('forwards an explicit operation UUID separately from native arguments', async () => {
    const f = fixture(1), operationId = '11111111-1111-4111-8111-111111111111'
    const args = { value: 'input' }
    await f.rpc('tools/call', { name: 'operation000', arguments: args, _meta: { 'usebrian.ai/operation-id': operationId } })
    expect(f.handler).toHaveBeenCalledWith(args, { operationId })
    f.handler.mockClear()
    expect((await f.rpc('tools/call', { name: 'operation000', arguments: args, _meta: { 'usebrian.ai/operation-id': 'bad' } })).result.isError).toBe(true)
    expect(f.handler).not.toHaveBeenCalled()
  })
})

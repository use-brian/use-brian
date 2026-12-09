import { describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import { externalServiceCanonicalRoutes } from './canonical.js'
import type { ExternalServiceContext } from './context.js'
import type { ExecutionContext } from '@use-brian/agent-runtime/security/execution-context.js'
import { ApplicationPlatformError } from '@use-brian/shared'
import { bindPoolConnectContext, instrumentPoolClient } from '../db/client.js'

const serviceId = '10000000-0000-4000-8000-000000000001'
const context = { version: 1, serviceId, workspaceId: '10000000-0000-4000-8000-000000000002',
  userId: '10000000-0000-4000-8000-000000000003', authorizationId: '10000000-0000-4000-8000-000000000004', scope: 'read_write', revision: '1' } as ExternalServiceContext
function fixture(scope: 'read' | 'read_write' = 'read_write', discovery: {
  searchFiles?: () => Promise<unknown[]>
} = {}) {
  const authority = { assertCurrent: vi.fn(async () => {}) }
  const execution = { security: { authority } } as unknown as ExecutionContext
  const authenticate = vi.fn(async () => ({ ...context, scope }))
  const resolve = vi.fn(async () => execution)
  const service = { query: vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ records: [] })), command: vi.fn(async () => ({ effect: 'committed' })),
    reconcile: vi.fn(async () => ({ state: 'uncertain' })) }
  const app = express(); app.use('/api/external-services/:serviceId', externalServiceCanonicalRoutes({ authenticate, resolve, service, ...discovery } as never))
  const post = (mode: string, body: object) => request(app).post(`/api/external-services/${serviceId}/canonical/${mode}`).set('Authorization', 'Bearer oat_fixture').send(body)
  return { app, post, service, authenticate, resolve, execution, authority }
}
describe('[COMP:api/external-services] canonical service transport', () => {
  it('uses current OAuth identity for canonical owners without admitting caller modules or identity', async () => {
    const f = fixture()
    expect((await f.post('query', { key: 'query', input: { type: 'company', query: {} } })).status).toBe(200)
    expect(f.service.query).toHaveBeenCalledWith(f.execution, 'native', 'query', { type: 'company', query: {} })
    expect((await f.post('query', { key: 'query', input: {}, moduleKey: 'erp', userId: context.userId })).status).toBe(400)
    expect(f.service.query).toHaveBeenCalledTimes(1)
  })
  it('rejects absent credentials, revoked contexts and a different service audience before owner access', async () => {
    const f = fixture()
    expect((await request(f.app).post(`/api/external-services/${serviceId}/canonical/query`).send({ key: 'get', input: {} })).status).toBe(401)
    f.authenticate.mockResolvedValueOnce(null as never)
    expect((await f.post('query', { key: 'get', input: {} })).status).toBe(401)
    f.authenticate.mockResolvedValueOnce({ ...context, serviceId: context.workspaceId })
    expect((await f.post('query', { key: 'get', input: {} })).status).toBe(401)
    expect(f.resolve).not.toHaveBeenCalled(); expect(f.service.query).not.toHaveBeenCalled()
  })
  it('logs allowlisted HTTP operations and database timings for success and refusal', async () => {
    const f = fixture()
    const sql = 'SELECT private_value WHERE private_id = $1'
    const dbError = new Error('private database message')
    class Client {
      async query(_sql: string, _params: string[]) { throw dbError }
    }
    const client = new Client()
    class Pool {
      async connect() { return client }
    }
    const pool = new Pool()
    instrumentPoolClient(client as unknown as Parameters<typeof instrumentPoolClient>[0], 'app')
    bindPoolConnectContext(pool as unknown as Parameters<typeof bindPoolConnectContext>[0], 'app')
    f.service.query.mockImplementationOnce(async () => {
      await (await pool.connect()).query(sql, [context.workspaceId])
      return { records: [] }
    })
    const log = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      expect((await f.post('query', { key: 'get', input: { type: 'file', id: context.workspaceId, fields: ['private_field'] } })).status).toBe(403)
      const command = { key: 'patch_contact', command: { idempotencyKey: 'private_key', input: { name: 'Private Name' } } }
      expect((await f.post('command', command)).status).toBe(200)
      expect((await f.post('reconcile', command)).status).toBe(200)
      f.service.query.mockRejectedValueOnce(new ApplicationPlatformError('invalid_value', 'Invalid private_type'))
      expect((await f.post('query', { key: 'get', input: { type: 'private_type' } })).status).toBe(400)
      expect((await request(f.app).post(`/api/external-services/${serviceId}/canonical/query`).send({ key: 'private_key' })).status).toBe(401)
      expect((await f.post('query', { key: 'private_key' })).status).toBe(400)
      expect((await request(f.app).post(`/api/external-services/${serviceId}/canonical/mcp`)).status).toBe(401)

      const entry = { component: 'external-service-canonical', elapsedMs: expect.any(Number) }
      expect(log.mock.calls.map(([message]) => JSON.parse(message))).toEqual([
        { ...entry, mode: 'query', operation: 'get', recordKind: 'file', status: 403,
          db_app_checkout_count: 1, db_app_checkout_failed_count: 0,
          db_app_checkout_ms: expect.any(Number), db_app_checkout_max_ms: expect.any(Number),
          db_app_query_count: 1, db_app_query_failed_count: 1,
          db_app_query_ms: expect.any(Number), db_app_query_max_ms: expect.any(Number) },
        { ...entry, mode: 'command', operation: 'patch_contact', recordKind: 'person', status: 200 },
        { ...entry, mode: 'reconcile', operation: 'patch_contact', recordKind: 'person', status: 200 },
        { ...entry, mode: 'query', operation: 'get', recordKind: 'unknown', status: 400 },
        { ...entry, mode: 'query', operation: 'unknown', recordKind: 'unknown', status: 401 },
        { ...entry, mode: 'query', operation: 'unknown', recordKind: 'unknown', status: 400 },
      ])
    } finally {
      log.mockRestore()
    }
  })
  it('requires write consent for mutations and reconciliation and rejects non-CRM commands', async () => {
    const f = fixture('read'), body = { key: 'create_company', command: { idempotencyKey: 'fixture', input: { name: 'Fictional' } } }
    expect((await f.post('command', body)).status).toBe(403)
    expect((await f.post('reconcile', body)).status).toBe(403)
    expect(f.service.command).not.toHaveBeenCalled(); expect(f.service.reconcile).not.toHaveBeenCalled()
    const writer = fixture()
    expect((await writer.post('command', { ...body, key: 'create_task' })).status).toBe(400)
    expect((await writer.post('command', body)).status).toBe(200)
    expect(writer.service.command).toHaveBeenCalledWith(writer.execution, 'native', body.key, body.command)
  })
  it('preserves a committed effect when access changes after the canonical owner returns', async () => {
    const f = fixture()
    f.authority.assertCurrent.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new ApplicationPlatformError('access_unavailable', 'Changed'))
    const response = await f.post('command', { key: 'create_company', command: { idempotencyKey: 'fixture', input: { name: 'Fictional' } } })
    expect(response.status).toBe(403); expect(response.body).toMatchObject({ effect: 'committed', retrySafe: false })
  })
  it('exposes equivalent read-only MCP discovery with no mutation tools', async () => {
    const f = fixture('read')
    const response = await request(f.app).post(`/api/external-services/${serviceId}/canonical/mcp`)
      .set('Authorization', 'Bearer oat_fixture').set('Accept', 'application/json, text/event-stream')
      .set('MCP-Protocol-Version', '2025-03-26').send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
    expect(response.status).toBe(200)
    expect(response.text).toContain('canonicalQuery'); expect(response.text).not.toContain('canonicalCommand')
    expect(response.text).toContain('get_files')
    const input = {ids: [context.workspaceId]}
    expect((await f.post('query', {key: 'get_files', input})).status).toBe(200)
    expect(f.service.query).toHaveBeenCalledWith(f.execution, 'native', 'get_files', input)
  })
  it('advertises bounded canonical file candidates through the shared MCP query vocabulary',async()=>{
    const f=fixture('read')
    const response=await request(f.app).post(`/api/external-services/${serviceId}/canonical/mcp`).set('Authorization','Bearer oat_fixture').set('Accept','application/json, text/event-stream').send({jsonrpc:'2.0',id:1,method:'tools/list'})
    expect(response.status).toBe(200);expect(response.text).toContain('file_candidates')
    expect((await f.post('query',{key:'file_candidates',input:{query:'file',limit:101}})).status).toBe(400)
  })
  it('keeps file discovery order and verifies the complete cohort without exposing the internal query', async () => {
    const ids = [context.userId, context.workspaceId]
    const searchFiles = vi.fn(async () => ids.map(id => ({id,name:'Discovery-only metadata'})))
    const f = fixture('read', {searchFiles})
    const records = ids.map(id => ({ref:{id,typeKey:'file',version:'1'},
      values:{name:'Canonical name',mimeType:'application/pdf',sizeBytes:23},policyVersion:'version-1'}))
    f.service.query.mockResolvedValue({records})
    const input = {query:'agreement',limit:10}
    const response = await f.post('query',{key:'file_candidates',input})
    expect(response.status).toBe(200)
    expect(response.body).toEqual({records})
    expect(f.service.query.mock.calls).toEqual([[f.execution,'native','external_candidate_records',{type:'file',ids}]])
    expect((await f.post('query',{key:'external_candidate_records',input:{type:'file',ids}})).status).toBe(400)
    f.service.query.mockResolvedValueOnce({records:[...records].reverse()})
    const changed = await f.post('query',{key:'file_candidates',input})
    expect(changed.status).toBe(403)
    expect(changed.body.records).toBeUndefined()
  })
  it('keeps the exact file projection for a single candidate', async () => {
    const id = context.userId
    const f = fixture('read', {searchFiles:async()=>[{id}]})
    const record = {ref:{id,typeKey:'file',version:'1'},values:{name:'Exact candidate'},policyVersion:'version-1'}
    f.service.query.mockResolvedValue(record)
    const response = await f.post('query',{key:'file_candidates',input:{limit:1}})
    expect(response.status).toBe(200)
    expect(response.body).toEqual({records:[record]})
    expect(f.service.query.mock.calls).toEqual([[f.execution,'native','get',{type:'file',id,fields:['name','mimeType','sizeBytes']}]])
  })
  it('withholds batched file candidates if access changes after the owner returns', async () => {
    const ids = [context.userId, context.workspaceId]
    const f = fixture('read', {searchFiles:async()=>ids.map(id=>({id}))})
    f.service.query.mockImplementationOnce(async () => {
      f.authority.assertCurrent.mockRejectedValueOnce(new ApplicationPlatformError('access_unavailable', 'Access changed'))
      return {records:ids.map(id=>({ref:{id,typeKey:'file',version:'1'},policyVersion:'version-1'}))}
    })
    const response = await f.post('query',{key:'file_candidates',input:{limit:10}})
    expect(response.status).toBe(403)
    expect(response.body).toMatchObject({error:'access_unavailable',effect:'none'})
    expect(response.body.records).toBeUndefined()
  })

})

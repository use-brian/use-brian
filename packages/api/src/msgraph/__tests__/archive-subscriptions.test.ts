import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'
import express from 'express'
import request from 'supertest'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTeamsArchiveWebhook, reconcileTeamsArchiveSubscriptions } from '../archive-subscriptions.js'

const { sql } = vi.hoisted(() => ({ sql: vi.fn() }))
vi.mock('../../db/client.js', () => ({ getPool: () => ({ query: sql }) }))

describe('[COMP:msgraph/archive-subscriptions] chat subscription lifecycle', () => {
  const db = new PGlite()
  const generation = randomUUID()
  const workspace = randomUUID()
  const owner = randomUUID()
  const instance = randomUUID()
  const tenant = randomUUID()
  const chat = '19:project@example.test'
  const auth = vi.fn(async () => 'example-token')
  const callback = 'https://app.example.test/webhook/msgraph/archive'
  const app = express().use(express.json()).use('/webhook/msgraph/archive', createTeamsArchiveWebhook())
  const route = new URL(callback).pathname
  let creation: Record<string,string>
  let nextRemoteId = 'sub-1'
  const fetchGraph = vi.fn<typeof fetch>(async (_url, init) => {
    const data = JSON.parse(String(init?.body ?? '{}'))
    if (init?.method === 'POST') creation = data
    if (init?.method === 'DELETE') return new Response(null, { status: 204 })
    return Response.json({ id: nextRemoteId, expirationDateTime: data.expirationDateTime })
  })
  const run = () => reconcileTeamsArchiveSubscriptions({
    notificationUrl: callback, credentialKey: Buffer.alloc(32, 1), getAccessToken: auth, fetchImpl: fetchGraph,
  })
  const notify = (...events: object[]) => request(app).post(route).query({ selection: generation }).send({ value: events })
  const event = (extra: object = {}) => ({
    subscriptionId: nextRemoteId, tenantId: tenant, clientState: creation.clientState,
    changeType: 'deleted', resource: `chats('${chat}')/messages('message-1')`, ...extra,
  })
  beforeAll(async () => {
    await db.exec(`CREATE ROLE app_user;
      CREATE TABLE connector_instance(id uuid PRIMARY KEY);
      CREATE TABLE ingest_outbox(source_cursor jsonb, status text, source text);
      CREATE TABLE users(id uuid PRIMARY KEY);
      CREATE TABLE workspaces(id uuid PRIMARY KEY);`)
    for (const migration of ['8364_msgraph_archive_chats','8365_msgraph_archive_subscriptions']) {
      await db.exec(await readFile(new URL(`../../../migrations/${migration}.sql`, import.meta.url), 'utf8'))
    }
    await db.query('INSERT INTO connector_instance VALUES($1)', [instance])
    await db.query('INSERT INTO users VALUES($1)', [owner])
    await db.query('INSERT INTO workspaces VALUES($1)', [workspace])
    await db.query('INSERT INTO msgraph_archive_accounts VALUES($1,$2,$3,$4,$5)', [instance,workspace,owner,tenant,'guest'])
    sql.mockImplementation((query: string, args: unknown[]) => db.query(query, args))
  })
  beforeEach(async () => {
    fetchGraph.mockClear()
    nextRemoteId = 'sub-1'
    await db.exec('TRUNCATE msgraph_archive_subscriptions,msgraph_archive_chats CASCADE')
    await db.query(`INSERT INTO msgraph_archive_chats
      (id,instance_id,workspace_id,owner_user_id,tenant_id,account_id,chat_id,next_sync_at,display_name,include_history)
      VALUES($1,$2,$3,$4,$5,'guest',$6,now()+interval '1 day','Example',true)`,
      [generation, instance, workspace, owner, tenant, chat])
  })
  afterAll(() => db.close())

  it('validates the endpoint and authenticates the subscription, tenant, resource and live selection before each durable wake', async () => {
    const validation = await request(app).post(route).query({validationToken: 'Graph + test'}).expect(200)
    expect(validation.headers['content-type']).toMatch(/^text\/plain/)
    expect(validation.text).toBe('Graph + test')
    await run()
    expect(creation).toMatchObject({ resource: `/chats/${encodeURIComponent(chat)}/messages`, includeResourceData: false,
      changeType:'created,updated,deleted', lifecycleNotificationUrl: `${callback}?selection=${generation}` })
    await notify(event({subscriptionId:'other'}), event({tenantId:'other'}), event({clientState:'wrong'}),
      event({resource:"chats('other')/messages('message-2')"})).expect(202)
    expect((await db.query("SELECT next_sync_at>now() AS idle FROM msgraph_archive_chats")).rows).toEqual([{idle:true}])
    expect((await db.query('SELECT message_id FROM msgraph_archive_deletions')).rows).toEqual([])
    await notify(event(),event()).expect(202)
    expect((await db.query('SELECT message_id FROM msgraph_archive_deletions')).rows).toEqual([{message_id:'message-1'}])
    expect((await db.query('SELECT next_sync_at<=now() AS awake FROM msgraph_archive_chats')).rows).toEqual([{awake:true}])

    await db.exec('DELETE FROM msgraph_archive_chats')
    await notify(event()).expect(202)
    await run()
    expect(fetchGraph.mock.calls.at(-1)?.[1]?.method).toBe('DELETE')
    expect((await db.query('SELECT * FROM msgraph_archive_subscriptions')).rows).toHaveLength(0)
  })
  it('renews on reauthorization, recreates on removal and ignores stale subscription events', async () => {
    await run()
    await run()
    expect(fetchGraph).toHaveBeenCalledTimes(1)
    await notify(event({changeType:undefined,resource:undefined,lifecycleEvent:'reauthorizationRequired'})).expect(202)
    await run()
    expect(fetchGraph.mock.calls.at(-1)?.[1]?.method).toBe('PATCH')
    await notify(event({changeType:undefined,resource:undefined,lifecycleEvent:'subscriptionRemoved'})).expect(202)
    nextRemoteId = 'sub-2'
    await run()
    expect(fetchGraph.mock.calls.at(-1)?.[1]?.method).toBe('POST')
    await notify(event({subscriptionId:'sub-1'})).expect(202)
    expect((await db.query('SELECT message_id FROM msgraph_archive_deletions')).rows).toHaveLength(0)
  })
  it('recovers a lost create response without adopting another callback and retries a missing renewal by creating anew', async () => {
    fetchGraph.mockImplementationOnce(async (_url, init) => {
      creation = JSON.parse(String(init?.body))
      throw new Error('response lost')
    })
    await run()
    await db.exec('UPDATE msgraph_archive_subscriptions SET retry_at=now()')
    fetchGraph.mockResolvedValueOnce(new Response(null,{status:409}))
    fetchGraph.mockResolvedValueOnce(Response.json({ value:[
      {...creation, id:'foreign', notificationUrl:callback}, {...creation, id:'original'},
    ]}))
    await run()
    expect((await db.query('SELECT subscription_id FROM msgraph_archive_subscriptions')).rows).toEqual([{subscription_id:'original'}])
    await db.exec('UPDATE msgraph_archive_subscriptions SET renew_at=now()')
    fetchGraph.mockResolvedValueOnce(new Response(null,{status:404}))
    await run()
    expect(fetchGraph.mock.calls.slice(-2).map(call => call[1]?.method)).toEqual(['PATCH','POST'])
  })
})

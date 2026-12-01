// [COMP:msgraph/archive-access]
import { randomUUID } from 'node:crypto'
import express from 'express'
import type { Pool } from 'pg'
import request from 'supertest'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { encryptCredentials } from '../../db/credential-crypto.js'
import { createTeamsArchiveAccountResolver } from '../archive-account.js'
import { createTeamsArchiveGraph } from '../archive-graph.js'
import { teamsArchiveRoutes } from '../archive-routes.js'
import { packMsGraphTokens } from '../token.js'

const workspaceId = randomUUID(), instanceId = randomUUID(), ownerUserId = randomUUID()
const accountId = randomUUID(), tenantId = randomUUID()
const scope = { workspaceId, instanceId, ownerUserId }
const chatId = '19:archive-chat@thread.v2'
const graphPrefix = 'https://graph.microsoft.com/v1.0'

describe('[COMP:msgraph/archive-access] archive selection and delegated Graph reads', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('pages past meeting chats, labels unnamed DMs and confines subsequent reads to the selected chat', async () => {
    const next = graphPrefix + '/me/chats?$skiptoken=more'
    const transport = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ value: [{ id: 'meeting', chatType: 'meeting' }], '@odata.nextLink': next }))
      .mockResolvedValueOnce(Response.json({ value: [{ id: chatId, chatType: 'oneOnOne', members: [
        { userId: accountId, displayName: 'Myself' }, { displayName: 'Colleague' },
      ] }] }))
      .mockResolvedValueOnce(Response.json({ value: [] }))
    const graph = createTeamsArchiveGraph({ getAccessToken: async () => 'test-token', fetchImpl: transport })
    expect(await graph.list(accountId)).toEqual({ chats: [], nextCursor: next })
    expect((await graph.list(accountId, next)).chats).toEqual([{ id: chatId, label: 'Colleague' }])
    await graph.readPage(chatId, { nextLink: null, modifiedSince: '2026-01-01T00:00:00Z' })
    const url = new URL(String(transport.mock.calls[2][0]))
    expect(url.searchParams.get('$filter')).toBe('lastModifiedDateTime gt 2026-01-01T00:00:00.000Z')
    for (const nextLink of [graphPrefix + '/chats/other/messages', 'https://other.example.test/v1.0/me/chats']) {
      await expect(graph.readPage(chatId, { nextLink, modifiedSince: null })).rejects.toThrow('Invalid page')
    }
    expect(transport).toHaveBeenCalledTimes(3)
  })

  it('distinguishes deleted messages from lost access to the parent chat', async () => {
    const transport = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ id: chatId, chatType: 'group' }))
    const graph = createTeamsArchiveGraph({ getAccessToken: async () => 'test-token', fetchImpl: transport })
    await expect(graph.readOne(chatId, 'msg')).rejects.toMatchObject({ status: 403 })
    expect(await graph.readOne(chatId, 'msg')).toBeNull()
  })

  it('binds a fresh credential to the selected identity and rejects account replacement', async () => {
    const key = Buffer.alloc(32, 1)
    const credentials = encryptCredentials({ client_id: 'msgraph_oauth', client_secret: packMsGraphTokens({
      accessToken: 'local-fixture', refreshToken: 'refresh', expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      tenantId, objectId: accountId,
    }) }, key)
    const query = vi.fn().mockResolvedValue({ rows: [{ credentials }] })
    const resolve = createTeamsArchiveAccountResolver({ query } as unknown as Pool, key)
    expect((await resolve(scope, { tenantId, accountId })).accountId).toBe(accountId)
    await expect(resolve(scope, { tenantId, accountId: randomUUID() })).rejects.toMatchObject({ status: 409 })
    query.mockResolvedValueOnce({ rows: [] })
    await expect(resolve(scope)).rejects.toMatchObject({ status: 403 })
  })

  it('discards a refreshed token when a reconnect changes the stored grant mid-request', async () => {
    const key = Buffer.alloc(32, 1)
    function credentials(objectId: string, expiresAt: string) {
      return encryptCredentials({ client_id: 'msgraph_oauth', client_secret: packMsGraphTokens({
        accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt, objectId, tenantId,
        appClientId: 'fixture-app', appClientSecret: 'fixture-secret',
      }) }, key)
    }
    const original = credentials(accountId, new Date(0).toISOString())
    const replacement = credentials(randomUUID(), new Date(Date.now() + 3_600_000).toISOString())
    const query = vi.fn().mockResolvedValueOnce({ rows: [{ credentials: original }] })
      .mockResolvedValueOnce({ rowCount: 0 }).mockResolvedValueOnce({ rows: [{ credentials: replacement }] })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({
      access_token: 'refreshed-old-account', refresh_token: 'rotated', expires_in: 3600,
    })))
    const resolve = createTeamsArchiveAccountResolver({ query } as unknown as Pool, key)
    await expect(resolve(scope, { tenantId, accountId })).rejects.toMatchObject({ status: 409 })
    expect(query.mock.calls[1][1][4]).toEqual(original)
  })

  it('checks ownership before discovery, verifies the chat with Microsoft before opt-in, and can stop offline', async () => {
    const graph = createTeamsArchiveGraph({ getAccessToken: async () => 'token',
      fetchImpl: vi.fn().mockResolvedValueOnce(Response.json({ id: chatId, chatType: 'group', topic: 'Client project' }))
        .mockResolvedValueOnce(new Response(null, { status: 403 })) })
    const selections = { list: vi.fn(async () => []), add: vi.fn(), remove: vi.fn() }
    const mayManage = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true)
    const resolve = vi.fn(async () => ({ graph, token: 'token', accountId, tenantId }))
    const app = express().use(express.json()).use((req, _res, next) => { req.userId = ownerUserId; next() })
      .use('/archive', teamsArchiveRoutes({ selections, mayManage, resolve }))
    const path = '/archive/' + instanceId + '/selections?workspaceId=' + workspaceId
    const choice = { chatId, includeHistory: true }
    await request(app).put(path).send(choice).expect(404)
    expect(resolve).not.toHaveBeenCalled()
    await request(app).put(path).send(choice).expect(204)
    expect(selections.add).toHaveBeenCalledWith({ ...scope, tenantId, accountId }, { ...choice, label: 'Client project' })
    await request(app).put(path).send(choice).expect(403)
    expect(selections.add).toHaveBeenCalledTimes(1)
    await request(app).delete(path).send({ chatId }).expect(204)
    expect(selections.remove).toHaveBeenCalledWith(scope, chatId)
    expect(resolve).toHaveBeenCalledTimes(2)
  })
})

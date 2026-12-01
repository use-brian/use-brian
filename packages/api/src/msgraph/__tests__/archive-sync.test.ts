import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'
import type pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTeamsArchiveSelections, createTeamsArchiveSync, TeamsArchiveBindingError } from '../archive-sync.js'
import type { IngestSinkStore } from '../../db/ingest-sink-store.js'
import type { IngestOutboxStore } from '../../db/ingest-outbox-store.js'
import { normalizeTeamsArchiveMessage } from '../archive-message.js'
import { MsGraphTokenError } from '../token.js'

describe('[COMP:msgraph/archive-sync] personal Teams archive', () => {
  const db = new PGlite()
  const scope = {
    instanceId: randomUUID(), ownerUserId: randomUUID(), workspaceId: randomUUID(),
    tenantId: randomUUID(), accountId: randomUUID(),
  }
  const choice = { chatId: 'group@example.test', label: 'Delivery group', includeHistory: true }
  const client = { query: async (sql: string, args?: unknown[]) => {
    const res = await db.query(sql, args)
    return { rows: res.rows, rowCount: res.rows.length || res.affectedRows }
  }, release() {} }
  const pool = { ...client, connect: async () => client } as unknown as pg.Pool
  const selections = createTeamsArchiveSelections(pool)
  const readPage = vi.fn<Parameters<typeof createTeamsArchiveSync>[0]['readPage']>()
  const readOne = vi.fn<Parameters<typeof createTeamsArchiveSync>[0]['readOne']>()
  const sink = vi.fn().mockResolvedValue({ id: randomUUID() })
  const archive = vi.fn().mockResolvedValue({})
  const worker = () => createTeamsArchiveSync({ pool, endpointUrl: 'http://127.0.0.1:4100/append', secret: 'fixture',
    sinks: { ensureManagedLocalChatArchive: sink } as Pick<IngestSinkStore,'ensureManagedLocalChatArchive'>,
    outbox: { enqueue: archive } as Pick<IngestOutboxStore,'enqueue'>,
    readPage, readOne, fetchImpl: vi.fn(async () => Response.json({ teams_chat_archive:'v1' })),
  })
  const message = (id: string) => ({ id, chatId:choice.chatId, from:{user:{id:scope.accountId,displayName:'Participant'}},
    createdDateTime:'2024-03-01T12:00:00Z', body:{contentType:'html',content:'<p>hello &amp; welcome</p>'} })
  beforeAll(async () => {
    await db.exec(`CREATE ROLE app_user; CREATE TABLE users(id uuid PRIMARY KEY);
      CREATE TABLE workspaces(id uuid PRIMARY KEY);
      CREATE TABLE workspace_members(workspace_id uuid,user_id uuid);
      CREATE TABLE ingest_outbox(source text,source_cursor jsonb,status text);
      CREATE TABLE connector_instance(id uuid PRIMARY KEY,scope text,user_id uuid,provider text,connected boolean);`)
    await db.exec(await readFile(new URL('../../../migrations/8364_msgraph_archive_chats.sql', import.meta.url),'utf8'))
    await db.query('INSERT INTO users VALUES($1)', [scope.ownerUserId])
    await db.query('INSERT INTO workspaces VALUES($1)', [scope.workspaceId])
    await db.query('INSERT INTO workspace_members VALUES($1,$2)', [scope.workspaceId,scope.ownerUserId])
    await db.query("INSERT INTO connector_instance VALUES($1,'user',$2,'msgraph',true)", [scope.instanceId,scope.ownerUserId])
  })
  beforeEach(async () => {
    vi.clearAllMocks()
    await db.exec('TRUNCATE msgraph_archive_accounts, ingest_outbox CASCADE')
  })
  afterAll(() => db.close())

  it('resumes each page across restarts, and commits to the owner-scoped local sink', async () => {
    await selections.add(scope,choice)
    readPage.mockResolvedValueOnce({value:[message('1')],nextLink:'next'}).mockResolvedValueOnce({value:[message('2')],nextLink:null})
    await worker().runOnce()
    await worker().runOnce()
    expect(readPage.mock.calls.map(([,p])=>p)).toEqual([{nextLink:null,modifiedSince:null},{nextLink:'next',modifiedSince:null}])
    expect(archive).toHaveBeenCalledTimes(2)
    expect(archive.mock.calls[0]?.[0]).toMatchObject({connectorInstanceId:scope.instanceId, ownerUserId:scope.ownerUserId,
      workspaceId:scope.workspaceId, source:'msgraph', messages:[{body_text:'hello & welcome',direction:'outbound',raw_provider_blob:{chatId:choice.chatId}}]})
    expect(sink.mock.calls[0]?.[0].endpointUrl).toBe('http://127.0.0.1:4100/append/msgraph-v1')
    expect(await selections.list(scope)).toEqual([expect.objectContaining({chatId:choice.chatId,lastError:null,status:'listening'})])
    await db.exec('UPDATE msgraph_archive_chats SET next_sync_at=now()')
    readPage.mockResolvedValueOnce({value:[],nextLink:null})
    await worker().runOnce()
    expect(readPage.mock.calls[2]?.[1].modifiedSince).toEqual(expect.any(String))
  })
  it('reports queued and dead relay work for the exact selection until the sidecar acknowledges it', async () => {
    await selections.add(scope,choice)
    await db.exec(`UPDATE msgraph_archive_chats SET last_sync_at=now();
      INSERT INTO ingest_outbox SELECT 'msgraph',jsonb_build_object('selectionId',id),'pending' FROM msgraph_archive_chats`)
    expect((await selections.list(scope))[0]?.status).toBe('syncing')
    await db.exec("UPDATE ingest_outbox SET status='dead'")
    expect((await selections.list(scope))[0]?.status).toBe('error')
    await db.exec("UPDATE ingest_outbox SET status='delivered'")
    expect((await selections.list(scope))[0]?.status).toBe('listening')
    await db.exec('UPDATE connector_instance SET connected=false')
    expect((await selections.list(scope))[0]?.status).toBe('error')
    expect(await worker().runOnce()).toBe(false)
    await db.exec('UPDATE connector_instance SET connected=true')
  })
  it('asks the owner to reconnect when Microsoft revokes the delegated grant', async () => {
    await selections.add(scope, choice)
    readPage.mockRejectedValueOnce(new MsGraphTokenError('invalid_grant', 'revoked'))
    await worker().runOnce()
    expect(await selections.list(scope)).toEqual([expect.objectContaining({ status: 'error', lastError: 'teams_access_required' })])
    expect(archive).not.toHaveBeenCalled()
  })
  it('preserves the checkpoint on a failed enqueue, and fences deselected or newly reselected chats', async () => {
    await selections.add(scope,choice)
    readPage.mockResolvedValueOnce({value:[message('1')],nextLink:'next'})
    archive.mockRejectedValueOnce(new Error('outbox unavailable'))
    await worker().runOnce()
    expect(await selections.list(scope)).toEqual([expect.objectContaining({status:'error',lastSyncAt:null})])
    await db.exec('UPDATE msgraph_archive_chats SET next_sync_at=now()')
    readPage.mockImplementationOnce(async (_scope,page) => {
      expect(page.nextLink).toBeNull()
      await selections.remove(scope,choice.chatId)
      await selections.add(scope,choice)
      return {value:[message('2')],nextLink:null}
    })
    await worker().runOnce()
    expect(archive).toHaveBeenCalledTimes(1)
    expect(await selections.list(scope)).toEqual([expect.objectContaining({status:'syncing',lastSyncAt:null})])
  })
  it('checks the private account binding and honors the new-messages-only cutoff on edited messages', async () => {
    await expect(selections.add({...scope,ownerUserId:randomUUID()},choice)).rejects.toBeInstanceOf(TeamsArchiveBindingError)
    await selections.add(scope,{...choice,includeHistory:false})
    await expect(selections.add({...scope,accountId:randomUUID()},choice)).rejects.toBeInstanceOf(TeamsArchiveBindingError)
    readPage.mockResolvedValueOnce({value:[{...message('old'),lastModifiedDateTime:new Date().toISOString()}],nextLink:null})
    await worker().runOnce()
    expect(archive).not.toHaveBeenCalled()
    expect(normalizeTeamsArchiveMessage(message('old'),{...scope,chatId:choice.chatId}).provider_message_id).not.toBe(
      normalizeTeamsArchiveMessage({...message('old'),chatId:'another'},{...scope,chatId:'another'}).provider_message_id)
  })
  it('rebinds a cleared account while preserving prior archive identities', async () => {
    const next = {...scope,tenantId:randomUUID(),accountId:randomUUID(),workspaceId:randomUUID()}
    await db.query('INSERT INTO workspaces VALUES($1)',[next.workspaceId])
    await db.query('INSERT INTO workspace_members VALUES($1,$2)',[next.workspaceId,scope.ownerUserId])
    await selections.add(scope,choice)
    await expect(selections.add(next,choice)).rejects.toBeInstanceOf(TeamsArchiveBindingError)
    await selections.remove(scope,choice.chatId)
    await selections.add(next,choice)
    expect(await selections.list(scope)).toEqual([])
    expect(await selections.list(next)).toHaveLength(1)
    const original = normalizeTeamsArchiveMessage(message('1'),{...scope,chatId:choice.chatId})
    const rebound = normalizeTeamsArchiveMessage(message('1'),{...next,chatId:choice.chatId})
    expect(original.conversation_id).not.toBe(rebound.conversation_id)
    expect(original.provider_message_id).not.toBe(rebound.provider_message_id)
  })
  it('uses the current message state for deleted notifications, including a confirmed missing message', async () => {
    await selections.add(scope,choice)
    await db.exec("INSERT INTO msgraph_archive_deletions(selection_id,message_id) SELECT id,'deleted' FROM msgraph_archive_chats")
    readOne.mockResolvedValueOnce(null)
    await worker().runOnce()
    expect(archive.mock.calls[0]?.[0].messages[0]).toMatchObject({body_text:null,raw_provider_blob:{id:'deleted',deleted:true}})
    expect((await db.query('SELECT * FROM msgraph_archive_deletions')).rows).toEqual([])
    expect(readPage).not.toHaveBeenCalled()
  })
})

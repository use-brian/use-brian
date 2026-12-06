import { describe, expect, it, vi } from 'vitest'
import { createChatArchiveTools } from '../chat-tools.js'
import { MessageStoreClient, WORKSPACE_SEARCH_CONTRACT_V1 } from '../message-store-client.js'

function fakeClient(overrides: Partial<MessageStoreClient> = {}): MessageStoreClient {
  return {
    search: vi.fn(async () => ({ hits: [], embedding_coverage: { partial: false, pending: 0, capped: false, note: 'complete for the selected filters' } })),
    listChannels: vi.fn(async () => []),
    ...overrides,
  } as unknown as MessageStoreClient
}

const context = { userId: 'alice', workspaceId: 'w1', assistantId: 'a1' } as never

describe('[COMP:tools/chat-archive] chat archive tools', () => {
  it('exposes search and its channel resolver', () => {
    const names = createChatArchiveTools({ client: fakeClient() }).map((tool) => tool.name)
    // Without a resolver a model can only narrow a search using a handle lifted
    // from an earlier result, which it has no way to obtain first.
    expect(names).toEqual(['searchChatHistory', 'listChatChannels', 'reviewChatHistory'])
  })

  it('binds the owner from tool context, never from model input', async () => {
    const search = vi.fn(async () => ({ hits: [], embedding_coverage: { partial: false, pending: 0, capped: false, note: 'ok' } }))
    const [searchTool] = createChatArchiveTools({ client: fakeClient({ search }) })

    await searchTool!.execute({ query: 'invoice' } as never, context)

    expect(search).toHaveBeenCalledWith(expect.objectContaining({ ownerUserId: 'alice', query: 'invoice' }))
    // The schema must offer no way to express whose archive to read.
    const shape = (searchTool!.inputSchema as never as { shape: Record<string, unknown> }).shape
    expect(Object.keys(shape)).not.toContain('ownerUserId')
    expect(Object.keys(shape)).not.toContain('userId')
  })

  const workspaceChatArchive = { workspaceId: 'w1', ownerUserId: 'archive-owner',
    instances: [{ instanceId: 'first', source: 'whatsapp' }, { instanceId: 'second', source: 'slack' }] }
  const sharedContext = { userId: 'group-speaker', workspaceId: 'w1', workspaceChatArchive } as never

  it('binds shared reads to the connector owner, workspace and granted instances on the wire', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ hits: [], channels: [] }))
    const [search, list] = createChatArchiveTools({
      client: new MessageStoreClient({ baseUrl: 'http://archive.test', secret: 'fixture', fetchImpl }),
    })
    const injected = { ownerUserId: 'stranger', workspaceId: 'wrong', instances: [{ instanceId: 'personal', source: 'slack' }] }
    await search!.execute({ ...injected, query: 'invoice', channel: 'first:billing' }, sharedContext)
    await list!.execute({ ...injected, limit: 3 }, sharedContext)

    const [searchRequest, listRequest] = fetchImpl.mock.calls
    expect(new URL(String(searchRequest![0])).pathname).toBe('/workspace/search')
    expect(JSON.parse(String(searchRequest![1]?.body))).toEqual({
      contract: WORKSPACE_SEARCH_CONTRACT_V1, owner_user_id: 'archive-owner', workspace_id: 'w1',
      instances: [{ instance_id: 'first', source: 'whatsapp' }, { instance_id: 'second', source: 'slack' }], query: 'invoice', channel: 'first:billing',
    })
    const listUrl = new URL(String(listRequest![0]))
    expect(listUrl.pathname).toBe('/workspace/channels')
    expect([...listUrl.searchParams]).toEqual([
      ['owner_user_id', 'archive-owner'], ['workspace_id', 'w1'], ['instance', 'first:whatsapp'], ['instance', 'second:slack'], ['limit', '3'],
    ])
  })

  it('never falls back to personal reads on an old store or returns out-of-scope rows', async () => {
    for (const response of [
      () => new Response('unknown route', { status: 404 }),
      () => Response.json({ hits: [{ instance_id: 'first', source: 'slack', segment_text: 'private contents' }], channels: [{ instance_id: 'first', source: 'slack', last_message_preview: 'private contents' }] }),
    ]) {
      const fetchImpl = vi.fn<typeof fetch>(async () => response())
      const [search, list] = createChatArchiveTools({
        client: new MessageStoreClient({ baseUrl: 'http://archive.test', secret: 'fixture', fetchImpl }),
      })
      for (const result of [await search!.execute({ query: 'invoice' }, sharedContext), await list!.execute({}, sharedContext)]) {
        expect(result.isError).toBe(true)
        expect(JSON.stringify(result)).not.toContain('private contents')
      }
      expect(fetchImpl.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(['/workspace/search', '/workspace/channels'])
    }
  })

  it('refuses incomplete grants and grants from another workspace before contacting the store', async () => {
    const client = fakeClient()
    for (const scope of [{ ...workspaceChatArchive, workspaceId: 'elsewhere' }, { ...workspaceChatArchive, instances: [] }]) {
      const tools = createChatArchiveTools({ client })
      for (const tool of tools) {
        const result = await tool.execute({ query: 'invoice' }, { workspaceId: 'w1', workspaceChatArchive: scope } as never)
        expect(result.isError).toBe(true)
      }
    }
    expect(client.search).not.toHaveBeenCalled()
    expect(client.listChannels).not.toHaveBeenCalled()
  })

  it('hands back a reusable channel handle on every hit', async () => {
    const search = vi.fn(async () => ({
      hits: [{ instance_id: 'i1', conversation_id: 'c1@g.us', segment_text: 'hi' }],
      embedding_coverage: { partial: false, pending: 0, capped: false, note: 'ok' },
    }))
    const [searchTool] = createChatArchiveTools({ client: fakeClient({ search: search as never }) })

    const result = await searchTool!.execute({ query: 'hi' } as never, context) as { data: { hits: Array<{ channel: string }> } }

    // Pairing the two ids for the caller stops a conversation id being reused
    // against the wrong connected account.
    expect(result.data.hits[0]!.channel).toBe('i1:c1@g.us')
  })

  it('projects original Telegram provider and reply ids while retaining stable archive references', async () => {
    const search = vi.fn(async () => ({
      hits: [
        { source: 'telegram', instance_id: 'i1', conversation_id: '-100101:topic:7',
          message_id: 'archive-row-1', provider_message_id: 'telegram:v1:-100101:1',
          reply_to_provider_id: 'telegram:v1:-100101:2', media_sha256: 'a'.repeat(64) },
        { source: 'telegram', instance_id: 'i1', conversation_id: '-100202',
          message_id: 'archive-row-2', provider_message_id: '1', reply_to_provider_id: '2' },
      ],
      embedding_coverage: { partial: false, pending: 0, capped: false, note: 'ok' },
    }))
    const [searchTool] = createChatArchiveTools({ client: fakeClient({ search: search as never }) })
    const result = await searchTool!.execute({ query: 'example' } as never, context) as {
      data: { hits: Array<{ provider_message_id: string; reply_to_provider_id: string; message_id: string; media_sha256?: string }> }
    }
    expect(result.data.hits.map(hit => hit.provider_message_id)).toEqual(['1', '1'])
    expect(result.data.hits.map(hit => hit.reply_to_provider_id)).toEqual(['2', '2'])
    expect(result.data.hits.map(hit => hit.message_id)).toEqual(['archive-row-1', 'archive-row-2'])
    expect(result.data.hits[0].media_sha256).toBe('a'.repeat(64))
  })

  it('surfaces coverage so a thin result set can be told from a blind search', async () => {
    const search = vi.fn(async () => ({
      hits: [],
      embedding_coverage: { partial: true, pending: 5000, capped: true, note: 'at least 5000 segments pending' },
    }))
    const [searchTool] = createChatArchiveTools({ client: fakeClient({ search: search as never }) })

    const result = await searchTool!.execute({ query: 'x' } as never, context) as { data: { embeddingCoverage: string } }

    expect(result.data.embeddingCoverage).toContain('5000')
  })

  it('rejects a zoneless timestamp rather than resolving it against the server clock', () => {
    const [searchTool] = createChatArchiveTools({ client: fakeClient() })
    const schema = searchTool!.inputSchema as never as { safeParse(v: unknown): { success: boolean } }

    expect(schema.safeParse({ query: 'x', since: '2026-08-14' }).success).toBe(true)
    expect(schema.safeParse({ query: 'x', since: '2026-08-14T09:00:00Z' }).success).toBe(true)
    expect(schema.safeParse({ query: 'x', since: '2026-08-14T09:00:00' }).success).toBe(false)
    expect(schema.safeParse({ query: 'x', since: '2026' }).success).toBe(false)
  })

  it('reports a store failure as a tool error instead of throwing', async () => {
    const search = vi.fn(async () => { throw new Error('store unreachable') })
    const [searchTool] = createChatArchiveTools({ client: fakeClient({ search: search as never }) })

    const result = await searchTool!.execute({ query: 'x' } as never, context) as { isError?: true }

    expect(result.isError).toBe(true)
  })

  // docs/architecture/engine/tool-executor.md → "Failure copy". The old
  // wrapper was `searchChatHistory failed: ${err.message}` — the provider's
  // sentence and nothing else, so a store error read as "there is no history".
  it('a store failure names the tool, the query, a next step and the retry verdict', async () => {
    const search = vi.fn(async () => { throw new Error('relation "chat_messages" does not exist') })
    const [searchTool] = createChatArchiveTools({ client: fakeClient({ search: search as never }) })
    const result = await searchTool!.execute({ query: 'deposit' } as never, context)
    expect(result.isError).toBe(true)
    const body = String(result.data)
    expect(body).toContain('searchChatHistory')
    expect(body).toContain('query "deposit"')
    expect(body).toContain('relation "chat_messages" does not exist')
    expect(body).toContain('NOT an empty result')
    expect(body).toContain('never present a public-web answer as if it came from')
  })

  it('a transient store blip is marked retryable rather than "fix your arguments"', async () => {
    const search = vi.fn(async () => { throw new Error('Connection terminated unexpectedly') })
    const [searchTool] = createChatArchiveTools({ client: fakeClient({ search: search as never }) })
    const result = await searchTool!.execute({ query: 'deposit' } as never, context)
    expect(result.isError).toBe(true)
    const body = String(result.data)
    expect(body).toContain('transient infrastructure error')
    expect(body).toContain('Retry once')
  })
})

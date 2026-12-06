import { describe, expect, it, vi } from 'vitest'
import { renderToolResultData } from '@use-brian/agent-runtime/engine/tool-executor.js'
import { estimateStringTokens } from '@use-brian/agent-runtime/compaction/compact.js'
import type { ToolContext } from '@use-brian/agent-runtime/tools/types.js'
import { createChatArchiveTools } from '../chat-tools.js'
import { MessageStoreClient, type ArchivedMessage } from '../message-store-client.js'

const input = { since: '2026-11-22', until: '2026-12-07', source: 'whatsapp', question: 'What events happen December 7–13?' }

const row = (n: number): ArchivedMessage => ({
  message_id: 'row-' + n, provider_message_id: 'provider-' + n, instance_id: 'instance', conversation_id: 'chat',
  source: 'whatsapp', sender_id: 'sender', sent_at: new Date(Date.parse('2026-12-01T02:00:00Z') + n).toISOString(), direction: 'inbound',
  kind: 'text', body_text: 'Unrelated note about supplies ' + n,
})
function context(run: NonNullable<ToolContext['modelRead']>['run'], options: Partial<ToolContext> = {}): ToolContext {
  return { userId: 'verified-user', workspaceId: 'workspace', userTimezone: 'Asia/Hong_Kong',
    abortSignal: new AbortController().signal, modelRead: { run, inputTokenLimit: 32_768 }, ...options } as ToolContext
}
const noFindings = async () => '{"findings":[]}'
type Batch = { earlier: { detail: string }[]; messages: { message_id: string; text: string; lastPart: boolean }[] }

function fixture(fetchImpl: typeof fetch, assertReviewBudget?: (ctx: ToolContext) => Promise<void>) {
  const client = new MessageStoreClient({ baseUrl: 'http://archive.test', secret: 'fictional', fetchImpl })
  return createChatArchiveTools({ client, assertReviewBudget }).find(tool => tool.name === 'reviewChatHistory')!
}

describe('[COMP:tools/chat-archive] exhaustive archive review', () => {
  it('reads all 5,865 messages including a late confirmation, carrying previous evidence between private model calls', async () => {
    const count = 5865
    const visited = new Set<string>()
    const search = vi.fn(async (url, init) => {
      expect(new URL(url).pathname).toBe('/messages')
      const args = JSON.parse(String(init.body))
      expect(args).toMatchObject({ contract: 'ub.chat.messages.v1', owner_user_id: 'verified-user',
        source: 'whatsapp', since: '2026-11-21T16:00:00.000Z', until: '2026-12-06T16:00:00.000Z' })
      expect(args).not.toHaveProperty('instances')
      const start = Number(args.cursor ?? 0)
      const messages = Array.from({ length: Math.min(100, count - start) }, (_, i) => {
        const n = start + i
        if (n === 50) return { ...row(n), body_text: 'Proposal for Monday the 7th at noon.' }
        if (n === 5864) return { ...row(n), body_text: 'See you then.', reply_to_provider_id: 'provider-50' }
        return row(n)
      })
      return Response.json({ messages, next_cursor: start + messages.length < count ? String(start + messages.length) : null })
    })
    const run = vi.fn(async (_prompt: string, data: string) => {
      const { earlier, messages }: Batch = JSON.parse(data)
      expect(data.length).toBeLessThan(80_000)
      for (const message of messages) {
        expect(visited.has(message.message_id)).toBe(false)
        visited.add(message.message_id)
      }
      if (messages.some(message => message.message_id === 'row-50')) {
        return JSON.stringify({ findings: [{ messageIds: ['row-50'], detail: 'Monday noon proposed' }] })
      }
      if (messages.some(message => message.message_id === 'row-5864')) {
        expect(earlier).toContainEqual({ messageIds: ['row-50'], detail: 'Monday noon proposed' })
        return JSON.stringify({ findings: [{ messageIds: ['row-50', 'row-5864'], detail: 'Monday noon is confirmed' }] })
      }
      return noFindings()
    })
    const review = fixture(search)
    const result = await review.execute({ ...input, source: ' WhatsApp ', workspaceChatArchive: { ownerUserId: 'injected' } }, context(run))
    expect(result.data).toMatchObject({ coverage: { complete: true, exhausted: true, reviewedMessages: 5865 }, findings: [
      { detail: 'Monday noon proposed' }, { detail: 'Monday noon is confirmed' },
    ] })
    expect(search).toHaveBeenCalledTimes(59)
    expect(visited.size).toBe(5865)
    expect(run.mock.calls.length).toBeGreaterThan(10)
  })

  it('binds every shared page and refuses wrong grants before sending a row to the reviewer', async () => {
    const run = vi.fn(noFindings)
    const grant = { workspaceId: 'workspace', ownerUserId: 'connector-owner', instances: [{ instanceId: 'instance', source: 'whatsapp' }] }
    const fetchImpl = vi.fn(async (url, init) => {
      const args = JSON.parse(String(init.body))
      expect(new URL(url).pathname).toBe('/workspace/messages')
      expect(args).toMatchObject({ contract: 'ub.chat.workspace-messages.v1', owner_user_id: 'connector-owner',
        workspace_id: 'workspace', instances: [{ instance_id: 'instance', source: 'whatsapp' }] })
      return Response.json(args.cursor
        ? { messages: [{ ...row(2), instance_id: 'wrong', body_text: 'forbidden' }], next_cursor: null }
        : { messages: [row(1)], next_cursor: 'next' })
    })
    const result = await fixture(fetchImpl).execute(input, context(run, { workspaceChatArchive: grant }))
    expect(result.data).toMatchObject({ coverage: { complete: false, exhausted: false, fetchedMessages: 1 } })
    expect(JSON.stringify(result)).not.toContain('forbidden')
    expect(run).not.toHaveBeenCalled()
  })

  it('denies unavailable workspace source or instance filters before any fetch or model call', async () => {
    const fetchImpl = vi.fn(async () => Response.json({ messages: [], next_cursor: null }))
    const run = vi.fn(noFindings)
    const grant = { workspaceId: 'workspace', ownerUserId: 'connector-owner', instances: [{ instanceId: 'instance', source: 'whatsapp' }] }
    for (const filter of [{ source: 'Slack' }, { channel: 'another-instance:chat' }]) {
      const result = await fixture(fetchImpl).execute({ ...input, ...filter }, context(run, { workspaceChatArchive: grant }))
      expect(result.isError).toBe(true)
      expect(result.data).toMatch(/outside the workspace connector grant/)
    }
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()
  })

  it('finishes all rows and reports omitted findings when a dense result exceeds the reply budget', async () => {
    const messages = Array.from({ length: 100 }, (_, n) => row(n))
    const review = fixture(async () => Response.json({ messages, next_cursor: null }))
    const result = await review.execute(input, context(async (_prompt, data, schema) => {
      expect(schema).toMatchObject({ additionalProperties: false, properties: { findings: { items: { additionalProperties: false } } } })
      const batch: Batch = JSON.parse(data)
      return JSON.stringify({ findings: batch.messages.map(row => ({ messageIds: [row.message_id], detail: '🌏預約連絡 Details '.repeat(200) })) })
    }))
    expect(result.data).toMatchObject({ coverage: { exhausted: true, complete: false, reviewedMessages: 100 } })
    const wire = renderToolResultData(result.data, false)
    expect(Buffer.byteLength(wire)).toBeLessThanOrEqual(30_000)
    expect(estimateStringTokens(wire)).toBeLessThanOrEqual(7500)
    const { coverage, findings } = JSON.parse(wire) as { coverage: { complete: boolean; omittedFindings: number }; findings: unknown[] }
    expect(coverage.complete).toBe(false)
    expect(coverage.omittedFindings).toBeGreaterThan(0)
    expect(coverage.omittedFindings + findings.length).toBe(100)
  })

  it('rejects a repeated row or continuation without reporting the range exhausted', async () => {
    const page = { messages: [row(1)], next_cursor: 'fixed' }
    const review = fixture(async () => Response.json(page))
    const result = await review.execute(input, context(noFindings))
    expect(result.data).toMatchObject({ coverage: { complete: false, exhausted: false, fetchedMessages: 1 } })
  })

  it('uses local midnight across a daylight-saving transition and respects submillisecond UTC bounds', async () => {
    const fetchImpl = vi.fn(async (_url, init) => {
      expect(JSON.parse(String(init.body))).toMatchObject({ since: '2026-11-01T04:00:00.000Z', until: '2026-11-02T05:00:00.000Z' })
      return Response.json({ messages: [], next_cursor: null })
    })
    const result = await fixture(fetchImpl).execute({ ...input, since: '2026-11-01', until: '2026-11-02' },
      context(noFindings, { userTimezone: 'America/New_York' }))
    expect(result.data).toMatchObject({ coverage: { complete: true } })
    const instant = '2026-12-01T02:00:00.000001Z'
    const precise = await fixture(async () => Response.json({ messages: [{ ...row(1), sent_at: instant }], next_cursor: null }))
      .execute({ ...input, since: instant, until: '2026-12-01T02:00:00.000002Z' }, context(noFindings))
    expect(precise.data).toMatchObject({ coverage: { complete: true, reviewedMessages: 1 } })
  })

  it('includes every part of an oversize attachment while identifying unavailable media separately', async () => {
    const text = '🌏予定'.repeat(12_000)
    let received = ''
    const review = fixture(async () => Response.json({ messages: [
      { ...row(1), kind: 'file', body_text: '', extraction_text: text, media_status: 'ready' },
      { ...row(2), kind: 'voice', body_text: '', media_status: 'pending' },
    ], next_cursor: null }))
    const result = await review.execute(input, context(async (_prompt, data) => {
      const { messages }: Batch = JSON.parse(data)
      for (const part of messages.filter(item => item.message_id === 'row-1')) received += part.text
      return noFindings()
    }))
    expect(received).toBe('Attachment text:\n' + text)
    expect(result.data).toMatchObject({ coverage: { exhausted: true, complete: false, reviewedMessages: 2, unavailableAttachments: 1 } })
  })

  it('keeps coverage partial on a mid-review failure, old store or missing cursor', async () => {
    const first = Array.from({ length: 100 }, (_, i) => ({ ...row(i), body_text: 'f'.repeat(600) }))
    const fetchImpl = vi.fn(async (_url, init) => JSON.parse(String(init.body)).cursor
      ? new Response('service unavailable', { status: 503 })
      : Response.json({ messages: first, next_cursor: 'continue' }))
    const result = await fixture(fetchImpl).execute(input, context(noFindings))
    expect(result.data).toMatchObject({ coverage: { complete: false, exhausted: false, fetchedMessages: 100 } })
    expect((result.data as {coverage:{reviewedMessages:number}}).coverage.reviewedMessages).toBeGreaterThan(0)
    for (const response of [new Response('', { status: 404 }), Response.json({ messages: [] })]) {
      const failed = await fixture(async () => response).execute(input, context(noFindings))
      expect(failed.isError).toBe(true)
      expect(failed.data).toMatchObject({ coverage: { complete: false, reviewedMessages: 0 } })
    }
  })

  it('rechecks the workspace model budget and refuses an unsupported citation', async () => {
    const read = vi.fn(async () => Response.json({ messages: [row(1)], next_cursor: null }))
    const run = vi.fn(async () => '{"findings":[{"detail":"fake","messageIds":["other"]}]}')
    const gated = await fixture(read, async () => { throw new Error('The workspace has reached its model usage limit.') }).execute(input, context(run))
    expect(gated.data).toMatchObject({ coverage: { complete: false, reviewedMessages: 0 } })
    expect(run).not.toHaveBeenCalled()
    const failed = await fixture(read).execute(input, context(run))
    expect(failed.data).toMatchObject({ coverage: { complete: false, reviewedMessages: 0 }, findings: [] })
  })
})

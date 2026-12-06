import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { createTelegramAdapter, parseTopicChannelId, configureTelegramTextDeliveryObserver, type TelegramAdapterConfig, type TelegramTextDelivery } from '../telegram/adapter.js'
import { createTelegramApi, isTelegramThreadNotFoundError, describeTelegramDownloadFailure, TELEGRAM_BOT_COMMANDS, TelegramApiError } from '../telegram/api.js'
import { chunkText } from '../chunking.js'
import { createDedupBuffer } from '../dedup.js'
import { createTelegramWebhookHandler, verifyTelegramWebhook } from '../telegram/webhook.js'
import { escapeHtml, markdownToTelegramHTML, stripMarkdown } from '../telegram/markdown.js'

describe('[COMP:channels/telegram] provider-confirmed text delivery recording', () => {
  it('captures immutable integration and identity generation before provider I/O', async () => {
    const origin={integrationId:'fictional-integration',generation:2}
    const receipts:TelegramTextDelivery[]=[]
    vi.stubGlobal('fetch',vi.fn(async()=>({ok:true,json:async()=>({ok:true,result:{message_id:3,text:'Visible reply'}})})))
    try {
      const adapter=createTelegramAdapter({token:'12345:fictional',deliveryOrigin:origin,onTextDelivered:receipt=>{receipts.push(receipt)}})
      origin.generation=9
      await adapter.sendMessage('-1000000001:topic:21',{text:'Visible reply'})
      expect(receipts[0].origin).toEqual({integrationId:'fictional-integration',generation:2})
    } finally { vi.unstubAllGlobals() }
  })

  async function run(options: { failAt?: number; recorderFails?: boolean; fallbackTopic?: boolean } = {}) {
    const deliveries: TelegramTextDelivery[] = []
    let sends = 0
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (!url.endsWith('/sendMessage')) return { ok: true, json: async () => ({ ok: true, result: true }) }
      sends++
      if (options.failAt === sends || options.fallbackTopic && sends === 1) return {
        ok: true, json: async () => ({ ok: false, error_code: 400,
          description: options.fallbackTopic ? 'Bad Request: message thread not found' : 'Bad Request' }),
      }
      return { ok: true, json: async () => ({ ok: true, result: { message_id: sends, text: `Published ${sends}` } }) }
    }))
    // Runtime lookup covers send-only adapters constructed before API boot.
    const adapter = createTelegramAdapter({ token: '12345:fictional', botUsername: 'fictional_bot' })
    configureTelegramTextDeliveryObserver(async receipt => {
      deliveries.push(receipt)
      if (options.recorderFails) throw new Error('fictional recorder failure')
    })
    try {
      const send = adapter.sendMessage('-1000000001:topic:21', { text: 'a'.repeat(options.fallbackTopic ? 10 : 8000) })
      if (options.failAt) await expect(send).rejects.toThrow('Bad Request')
      else await expect(send).resolves.toBe('2')
      return { deliveries, sends, errors: error.mock.calls.length }
    } finally {
      configureTelegramTextDeliveryObserver()
      error.mockRestore()
      vi.unstubAllGlobals()
    }
  }
  it('reports each provider-confirmed chunk, exact visible text, id and topic', async () => {
    const result = await run()
    expect(result.sends).toBe(2)
    expect(result.deliveries).toEqual([1,2].map(id => ({ channelId: '-1000000001:topic:21',
      providerMessageId: String(id), text: `Published ${id}`, botId: '12345', botUsername: 'fictional_bot' })))
  })
  it('does not report a failed first send', async () => {
    expect((await run({ failAt: 1 })).deliveries).toEqual([])
  })
  it('keeps the successful chunk when a later chunk fails', async () => {
    const result = await run({ failAt: 2 })
    expect(result.deliveries.map(row => row.providerMessageId)).toEqual(['1'])
  })
  it('reports recording failures without resending or hiding provider success', async () => {
    const result = await run({ recorderFails: true })
    expect(result.sends).toBe(2)
    expect(result.deliveries).toHaveLength(2)
    expect(result.errors).toBe(2)
  })
  it('reports the actual bare conversation after a deleted-topic fallback', async () => {
    const result = await run({ fallbackTopic: true })
    expect(result.deliveries).toMatchObject([{ channelId: '-1000000001',providerMessageId: '2' }])
  })
  it('lets an instance override the process observer', async () => {
    const global = vi.fn(), local = vi.fn()
    configureTelegramTextDeliveryObserver(global)
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true,
      json: async () => ({ ok: true,result: { message_id: 1,text: 'Published' } }) })))
    try {
      await createTelegramAdapter({ token: 'fixture',onTextDelivered: local }).sendMessage('-1000000001', { text: 'Published' })
      expect(local).toHaveBeenCalledOnce()
      expect(global).not.toHaveBeenCalled()
    } finally { configureTelegramTextDeliveryObserver(); vi.unstubAllGlobals() }
  })
  it('excludes explicitly provisional tool status and typing UI from recording', async () => {
    const recorder = vi.fn()
    configureTelegramTextDeliveryObserver(recorder)
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true,
      json: async () => ({ ok: true,result: { message_id: 1,text: 'Provisional status' } }) })))
    try {
      const adapter = createTelegramAdapter({ token: 'fixture' })
      await adapter.sendMessage('-1000000001', { text: 'Provisional status',ephemeral: true,collapsibleDetails: 'Private tool arguments' })
      await adapter.sendStatus('-1000000001', 'Thinking...')
      expect(recorder).not.toHaveBeenCalled()
    } finally { configureTelegramTextDeliveryObserver(); vi.unstubAllGlobals() }
  })
})

// ── Chunking ───────────────────────────────────────────────────

describe('[COMP:channels/chunking] chunkText', () => {
  it('returns single chunk for short text', () => {
    expect(chunkText('Hello world', 100)).toEqual(['Hello world'])
  })

  it('splits at paragraph boundaries', () => {
    const text = 'First paragraph.\n\nSecond paragraph.\n\nThird paragraph.'
    const chunks = chunkText(text, 30)
    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks[0]).toBe('First paragraph.')
  })

  it('splits at sentence boundaries when no paragraph break', () => {
    const text = 'First sentence. Second sentence. Third sentence. Fourth sentence.'
    const chunks = chunkText(text, 40)
    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks[0]).toContain('First sentence.')
  })

  it('hard splits when no good break point', () => {
    const text = 'a'.repeat(100)
    const chunks = chunkText(text, 30)
    expect(chunks.length).toBe(4)
  })
})

// ── Deduplication ──────────────────────────────────────────────

describe('[COMP:channels/dedup] createDedupBuffer', () => {
  it('detects duplicates', () => {
    const dedup = createDedupBuffer()
    expect(dedup.isDuplicate('1')).toBe(false)
    expect(dedup.isDuplicate('1')).toBe(true)
    expect(dedup.isDuplicate('2')).toBe(false)
  })

  it('evicts oldest when full', () => {
    const dedup = createDedupBuffer()
    for (let i = 0; i < 1001; i++) {
      dedup.isDuplicate(String(i))
    }
    // Entry "0" should have been evicted
    expect(dedup.isDuplicate('0')).toBe(false)
    // Entry "1000" should still be there
    expect(dedup.isDuplicate('1000')).toBe(true)
  })
})

// ── Webhook verification ───────────────────────────────────────

describe('[COMP:channels/telegram] verifyTelegramWebhook', () => {
  it('accepts matching secret token', () => {
    expect(verifyTelegramWebhook('my-secret', 'my-secret')).toBe(true)
  })

  it('rejects mismatched token', () => {
    expect(verifyTelegramWebhook('my-secret', 'wrong-secret')).toBe(false)
  })

  it('rejects undefined header', () => {
    expect(verifyTelegramWebhook('my-secret', undefined)).toBe(false)
  })
})

describe('[COMP:channels/telegram] createTelegramWebhookHandler (fail-closed)', () => {
  function makeHandler(secretToken?: string) {
    const handleWebhook = vi.fn()
    const handler = createTelegramWebhookHandler({
      adapter: { deduplicateId: () => null, handleWebhook } as never,
      secretToken,
      onMessage: () => {},
    })
    const call = (headers: Record<string, string | undefined>) => {
      let status = 0
      handler.middleware(
        { body: { update_id: 1 }, headers },
        { status: (code: number) => { status = code; return { json: () => {}, end: () => {} } } },
      )
      return status
    }
    return { call, handleWebhook }
  }

  it('rejects EVERY update when no secretToken is configured (fail closed)', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { call, handleWebhook } = makeHandler(undefined)
      expect(call({ 'x-telegram-bot-api-secret-token': 'anything' })).toBe(401)
      expect(call({})).toBe(401)
      expect(handleWebhook).not.toHaveBeenCalled()
      // The missing-secret misconfiguration logs once, not per update.
      expect(errSpy).toHaveBeenCalledTimes(1)
    } finally {
      errSpy.mockRestore()
    }
  })

  it('accepts a correct secret header and delegates to the adapter', () => {
    const { call, handleWebhook } = makeHandler('s3cret')
    expect(call({ 'x-telegram-bot-api-secret-token': 's3cret' })).toBe(200)
    expect(handleWebhook).toHaveBeenCalledTimes(1)
  })

  it('rejects a wrong or missing secret header', () => {
    const { call, handleWebhook } = makeHandler('s3cret')
    expect(call({ 'x-telegram-bot-api-secret-token': 'nope' })).toBe(401)
    expect(call({})).toBe(401)
    expect(handleWebhook).not.toHaveBeenCalled()
  })
})

// ── Markdown → HTML ────────────────────────────────────────────

describe('[COMP:channels/telegram] escapeHtml', () => {
  it('escapes &, <, > for HTML parse_mode', () => {
    expect(escapeHtml('a & b < c > d')).toBe('a &amp; b &lt; c &gt; d')
  })
})

describe('[COMP:channels/telegram] markdownToTelegramHTML', () => {
  it('converts ### headers to <b> lines', () => {
    // Headers are Telegram's #1 rendering failure — LLMs emit them constantly
    // and Telegram has no header tag.
    expect(markdownToTelegramHTML('### 1. Section')).toBe('<b>1. Section</b>')
    expect(markdownToTelegramHTML('# Title')).toBe('<b>Title</b>')
  })

  it('converts **bold** / *italic* / ~~strike~~', () => {
    expect(markdownToTelegramHTML('**bold** and *italic*')).toBe('<b>bold</b> and <i>italic</i>')
    expect(markdownToTelegramHTML('~~gone~~')).toBe('<s>gone</s>')
    expect(markdownToTelegramHTML('***both***')).toBe('<b><i>both</i></b>')
  })

  it('converts `*   ` bullet markers to • ', () => {
    // The real-world Telegram bug: the model emits `*   Votee AI: ...`
    // and Telegram renders the raw asterisk. `•` reads cleanly instead.
    const input = '*   Votee AI: a HK-based leader\n*   Huawei Cloud: infra provider'
    const expected = '• Votee AI: a HK-based leader\n• Huawei Cloud: infra provider'
    expect(markdownToTelegramHTML(input)).toBe(expected)
  })

  it('converts markdown links to <a href>, preserving safe schemes', () => {
    expect(markdownToTelegramHTML('[Google](https://google.com)'))
      .toBe('<a href="https://google.com">Google</a>')
    expect(markdownToTelegramHTML('[mail](mailto:a@b.com)'))
      .toBe('<a href="mailto:a@b.com">mail</a>')
  })

  it('degrades unsafe link schemes to plain text', () => {
    // `javascript:` must never reach Telegram's href parser.
    expect(markdownToTelegramHTML('[click](javascript:alert(1))'))
      .toBe('click (javascript:alert(1))')
  })

  it('escapes HTML in plain text and inside code', () => {
    expect(markdownToTelegramHTML('x < y & z > 0')).toBe('x &lt; y &amp; z &gt; 0')
    expect(markdownToTelegramHTML('`<b>raw</b>`')).toBe('<code>&lt;b&gt;raw&lt;/b&gt;</code>')
  })

  it('wraps fenced code blocks in <pre>', () => {
    const out = markdownToTelegramHTML('```ts\nconst x = 1\n```')
    expect(out).toBe('<pre><code class="language-ts">const x = 1</code></pre>')
  })

  it('converts > blockquotes', () => {
    expect(markdownToTelegramHTML('> quoted line\n> second line'))
      .toBe('<blockquote>quoted line\nsecond line</blockquote>\n')
  })

  it('converts tables to key-value blocks with bold labels', () => {
    const input = '| Model | Speed |\n|---|---|\n| A | fast |\n| B | slow |'
    const out = markdownToTelegramHTML(input)
    expect(out).toContain('<b>Model:</b> A')
    expect(out).toContain('<b>Speed:</b> fast')
    expect(out).toContain('<b>Model:</b> B')
  })

  it('converts the real Telegram failure case cleanly', () => {
    // Repro from the screenshot in the bug report: `###` + asterisk bullets +
    // bold headers. Pre-fix the user saw literal `###` and `*   ` in the chat.
    const input = [
      '### 1. Cantonese LLM & Enterprise Integration',
      '*   **Votee AI**: A HK-based leader.',
      '*   **Huawei Cloud**: Provides infra.',
    ].join('\n')
    const out = markdownToTelegramHTML(input)
    expect(out).toContain('<b>1. Cantonese LLM &amp; Enterprise Integration</b>')
    expect(out).toContain('• <b>Votee AI</b>: A HK-based leader.')
    expect(out).toContain('• <b>Huawei Cloud</b>: Provides infra.')
    expect(out).not.toContain('###')
    expect(out).not.toMatch(/^\*   /m)
  })
})

describe('[COMP:channels/telegram] stripMarkdown', () => {
  it('preserves empty comparison cells without shifting later column labels', () => {
    const input = '| Task | Owner | Deadline |\n|---|---|---|\n| Setup | | Friday |'
    expect(stripMarkdown(input)).toBe('Task: Setup\nOwner: \nDeadline: Friday\n')
    expect(markdownToTelegramHTML(input)).toBe('<b>Task:</b> Setup\n<b>Owner:</b> \n<b>Deadline:</b> Friday\n')
  })

  it('keeps table comparisons vertical after an HTML rejection', () => {
    const input = '| Item | Shoe A | Shoe B |\n|---|---|---|\n| Use | Daily | Speed |'
    expect(stripMarkdown(input)).toBe('Item: Use\nShoe A: Daily\nShoe B: Speed\n')
  })

  it('preserves code literals while normalising surrounding tables', () => {
    const code = '| Field | Value |\n|---|---|\n| bold | **literal** |'
    const input = '```txt\n' + code + '\n```\n\n`**literal**`\n\n' + code
    expect(stripMarkdown(input)).toBe(code + '\n\n\n**literal**\n\nField: bold\nValue: literal\n')
  })

  it('strips bold, italic, strike, links', () => {
    expect(stripMarkdown('**bold** and *italic* and ~~gone~~')).toBe('bold and italic and gone')
    expect(stripMarkdown('[click here](https://example.com)')).toBe('click here (https://example.com)')
  })

  it('strips headers and bullet markers as last-ditch fallback', () => {
    // Pre-fix, `stripMarkdown` only handled inline markers — so when the HTML
    // send failed the user saw raw `###` / `*   `. Guard against regression.
    expect(stripMarkdown('### Heading')).toBe('Heading')
    expect(stripMarkdown('*   item one\n*   item two')).toBe('• item one\n• item two')
  })
})

// ── Telegram adapter parsing ───────────────────────────────────

describe('[COMP:channels/telegram] createTelegramAdapter', () => {
  const onMessage = vi.fn()
  const adapter = createTelegramAdapter({
    token: 'test-token',
    botUsername: 'testbot',
    onMessage,
  })

  it('attests only directly authored group text, including a forum topic marker', () => {
    const base = { message_id: 7, date: 1700000000, from: { id: 42 }, chat: { id: -100, type: 'supergroup', is_forum: true },
      text: '@testbot status', entities: [{ type: 'mention', offset: 0, length: 8 }], message_thread_id: 3, is_topic_message: true }
    const parse = (extra: object) => adapter.parseIncoming({ message: { ...base, ...extra } })
    expect(parse({})?.telegramAuthoredText).toBe('status')
    expect(parse({ reply_to_message: { message_id: 3, forum_topic_created: { name: 'Topic' } } })?.telegramAuthoredText).toBe('status')
    for (const extra of [{ forward_origin: { type: 'user' } }, { forward_date: 1 }, { sender_chat: { id: -100 } },
      { reply_to_message: { message_id: 3, text: 'Earlier post' } }, { quote: { text: 'Earlier post' } },
      { external_reply: {} }, { document: { file_id: 'file' } }, { via_bot: { id: 12 } }, { new_provider_content: {} }]) {
      expect(parse(extra)?.telegramAuthoredText).toBeUndefined()
    }
  })

  it('parses a DM text message', () => {
    const update = {
      update_id: 1,
      message: {
        message_id: 100,
        from: { id: 42, first_name: 'Alice' },
        chat: { id: 42, type: 'private' },
        date: 1700000000,
        text: 'Hello bot',
      },
    }

    const msg = adapter.parseIncoming(update)
    expect(msg).not.toBeNull()
    expect(msg!.userId).toBe('42')
    expect(msg!.channelId).toBe('42')
    expect(msg!.text).toBe('Hello bot')
    expect(msg!.isGroupChat).toBe(false)
  })

  it('extracts dedup ID from update', () => {
    const update = { update_id: 123 }
    expect(adapter.deduplicateId(update)).toBe('123')
  })

  it('ignores group messages without mention', () => {
    const update = {
      update_id: 2,
      message: {
        message_id: 101,
        from: { id: 42, first_name: 'Alice' },
        chat: { id: -100, type: 'group' },
        date: 1700000000,
        text: 'Hello everyone',
      },
    }

    const msg = adapter.parseIncoming(update)
    expect(msg).toBeNull()
  })

  it('parses group messages with bot mention', () => {
    const update = {
      update_id: 3,
      message: {
        message_id: 102,
        from: { id: 42, first_name: 'Alice' },
        chat: { id: -100, type: 'supergroup' },
        date: 1700000000,
        text: '@testbot what time is it?',
        entities: [{ type: 'mention', offset: 0, length: 8 }],
      },
    }

    const msg = adapter.parseIncoming(update)
    expect(msg).not.toBeNull()
    expect(msg!.text).toBe('what time is it?')
    expect(msg!.isGroupChat).toBe(true)
    expect(msg!.isMentioned).toBe(true)
  })

  it('accepts /ask as an explicit group invocation', () => {
    const msg = adapter.parseIncoming({
      update_id: 31,
      message: {
        message_id: 103,
        from: { id: 42, first_name: 'Alice' },
        chat: { id: -100, type: 'supergroup' },
        date: 1700000000,
        text: '/ask what time is it?',
        entities: [{ type: 'bot_command', offset: 0, length: 4 }],
      },
    })
    expect(msg).toMatchObject({ text: 'what time is it?', isMentioned: true })
  })

  it('accepts /ask addressed to this bot and strips the full command', () => {
    const msg = adapter.parseIncoming({
      update_id: 32,
      message: {
        message_id: 104,
        from: { id: 42, first_name: 'Alice' },
        chat: { id: -100, type: 'supergroup' },
        date: 1700000000,
        text: '/ask@TestBot what time is it?',
        entities: [{ type: 'bot_command', offset: 0, length: 12 }],
      },
    })
    expect(msg).toMatchObject({ text: 'what time is it?', isMentioned: true })
  })

  it('accepts skill and workflow commands as explicit group invocations', () => {
    for (const text of ['/skill goal register it', '/workflow daily-digest now']) {
      const result = adapter.parseIncoming({
        update_id: 200 + text.length,
        message: {
          message_id: 200 + text.length,
          from: { id: 42, first_name: 'Alice' },
          chat: { id: -100, type: 'group' },
          date: 1700000000,
          text,
          entities: [{ type: 'bot_command', offset: 0, length: text.indexOf(' ') }],
        },
      })
      expect(result?.text).toBe(text)
      expect(result?.isMentioned).toBe(true)
    }
  })

  it('preserves a direct skill command while removing its bot suffix', () => {
    const result = adapter.parseIncoming({
      update_id: 299,
      message: {
        message_id: 299,
        from: { id: 42, first_name: 'Alice' },
        chat: { id: -100, type: 'group' },
        date: 1700000000,
        text: '/goal@TestBot register it',
        entities: [{ type: 'bot_command', offset: 0, length: 13 }],
      },
    })
    expect(result?.text).toBe('/goal register it')
  })

  it('preserves a generated native workflow command for shared dispatch', () => {
    const result = adapter.parseIncoming({
      update_id: 300,
      message: {
        message_id: 300,
        from: { id: 42, first_name: 'Alice' },
        chat: { id: -100, type: 'group' },
        date: 1700000000,
        text: '/workflow_daily_digest@TestBot region=apac',
        entities: [{ type: 'bot_command', offset: 0, length: 30 }],
      },
    })
    expect(result?.text).toBe('/workflow_daily_digest region=apac')
  })

  it('rejects /ask addressed to another bot even when mention filtering is off', () => {
    const openAdapter = createTelegramAdapter({
      token: 'test-token',
      botUsername: 'testbot',
      config: { requireMention: false },
    })
    const msg = openAdapter.parseIncoming({
      update_id: 33,
      message: {
        message_id: 105,
        from: { id: 42, first_name: 'Alice' },
        chat: { id: -100, type: 'supergroup' },
        date: 1700000000,
        text: '/ask@otherbot what time is it?',
        entities: [{ type: 'bot_command', offset: 0, length: 13 }],
      },
    })
    expect(msg).toBeNull()
  })

  it('does not trust slash text without Telegram bot_command metadata', () => {
    const msg = adapter.parseIncoming({
      update_id: 34,
      message: {
        message_id: 106,
        from: { id: 42, first_name: 'Alice' },
        chat: { id: -100, type: 'supergroup' },
        date: 1700000000,
        text: '/ask what time is it?',
      },
    })
    expect(msg).toBeNull()
  })

  it('accepts /ask in a media caption through caption_entities', () => {
    const msg = adapter.parseIncoming({
      update_id: 35,
      message: {
        message_id: 107,
        from: { id: 42, first_name: 'Alice' },
        chat: { id: -100, type: 'supergroup' },
        date: 1700000000,
        caption: '/ask@TestBot inspect this',
        caption_entities: [{ type: 'bot_command', offset: 0, length: 12 }],
        photo: [{ file_id: 'photo-id' }],
      },
    })
    expect(msg).toMatchObject({ text: 'inspect this', mediaUrl: 'photo-id', isMentioned: true })
  })

  it('rejects a caption command addressed to another bot when filtering is off', () => {
    const openAdapter = createTelegramAdapter({
      token: 'test-token',
      botUsername: 'testbot',
      config: { requireMention: false },
    })
    const msg = openAdapter.parseIncoming({
      update_id: 36,
      message: {
        message_id: 108,
        from: { id: 42, first_name: 'Alice' },
        chat: { id: -100, type: 'supergroup' },
        date: 1700000000,
        caption: '/ask@otherbot inspect this',
        caption_entities: [{ type: 'bot_command', offset: 0, length: 13 }],
        photo: [{ file_id: 'photo-id' }],
      },
    })
    expect(msg).toBeNull()
  })

  it('parses photo messages', () => {
    const update = {
      update_id: 4,
      message: {
        message_id: 103,
        from: { id: 42, first_name: 'Alice' },
        chat: { id: 42, type: 'private' },
        date: 1700000000,
        caption: 'Check this out',
        photo: [
          { file_id: 'small_id' },
          { file_id: 'large_id' },
        ],
      },
    }

    const msg = adapter.parseIncoming(update)
    expect(msg).not.toBeNull()
    expect(msg!.text).toBe('Check this out')
    expect(msg!.mediaUrl).toBe('large_id')
    expect(msg!.mediaType).toBe('photo')
    // Telegram re-encodes all photos to JPEG — the adapter populates the hint
    // so the route can build an `image` content block without an extra round trip.
    expect(msg!.mediaMime).toBe('image/jpeg')
  })

  it('parses document messages with mime + filename hints', () => {
    const update = {
      update_id: 5,
      message: {
        message_id: 104,
        from: { id: 42, first_name: 'Alice' },
        chat: { id: 42, type: 'private' },
        date: 1700000000,
        document: {
          file_id: 'doc_id',
          mime_type: 'application/pdf',
          file_name: 'invoice.pdf',
        },
      },
    }

    const msg = adapter.parseIncoming(update)
    expect(msg).not.toBeNull()
    expect(msg!.mediaType).toBe('document')
    expect(msg!.mediaUrl).toBe('doc_id')
    expect(msg!.mediaMime).toBe('application/pdf')
    expect(msg!.mediaName).toBe('invoice.pdf')
  })

  // Audio tracks ("as audio", music-note UI) were previously unhandled and
  // silently dropped. Regression for the "1h45m recording" footgun —
  // see docs/architecture/media/transcription.md Phase 1.
  it('parses an audio track (msg.audio) with duration, size, and name', () => {
    const update = {
      update_id: 51,
      message: {
        message_id: 150,
        from: { id: 42, first_name: 'Alice' },
        chat: { id: 42, type: 'private' },
        date: 1700000000,
        audio: {
          file_id: 'audio_id',
          mime_type: 'audio/mp4',
          file_name: 'The ground recording.m4a',
          duration: 6197,
          file_size: 60_000_000,
        },
      },
    }

    const msg = adapter.parseIncoming(update)
    expect(msg).not.toBeNull()
    expect(msg!.mediaType).toBe('audio')
    expect(msg!.mediaUrl).toBe('audio_id')
    expect(msg!.mediaMime).toBe('audio/mp4')
    expect(msg!.mediaName).toBe('The ground recording.m4a')
    expect(msg!.mediaDurationSec).toBe(6197)
    expect(msg!.mediaSizeBytes).toBe(60_000_000)
  })

  it('derives an audio name from performer/title when file_name is absent', () => {
    const update = {
      update_id: 52,
      message: {
        message_id: 151,
        from: { id: 42, first_name: 'Alice' },
        chat: { id: 42, type: 'private' },
        date: 1700000000,
        audio: { file_id: 'a2', duration: 30, performer: 'Acme', title: 'Q3 call' },
      },
    }

    const msg = adapter.parseIncoming(update)
    expect(msg!.mediaType).toBe('audio')
    expect(msg!.mediaName).toBe('Acme - Q3 call')
    expect(msg!.mediaMime).toBe('audio/mpeg') // default when payload omits mime
  })

  it('captures voice-note duration and size for surcharge routing', () => {
    const update = {
      update_id: 53,
      message: {
        message_id: 152,
        from: { id: 42, first_name: 'Alice' },
        chat: { id: 42, type: 'private' },
        date: 1700000000,
        voice: { file_id: 'v1', duration: 12, file_size: 40000 },
      },
    }

    const msg = adapter.parseIncoming(update)
    expect(msg!.mediaType).toBe('voice')
    expect(msg!.mediaDurationSec).toBe(12)
    expect(msg!.mediaSizeBytes).toBe(40000)
  })

  it('drops group @mentions when botUsername is missing (regression for BYO bot silence)', () => {
    // Repro: BYO Telegram bot in a supergroup forum topic. The user writes
    // `@gm_bro_bot hello` which Telegram tags as a mention entity — but if
    // the adapter was constructed without a botUsername (e.g. a legacy
    // channel_integrations row predating migration 064), isBotMentioned()
    // short-circuits to false and the message is silently dropped.
    // See docs/architecture/channels/adapter-pattern.md → "Telegram group mentions".
    const unnamedAdapter = createTelegramAdapter({ token: 'test-token' })
    const update = {
      update_id: 99,
      message: {
        message_id: 999,
        from: { id: 42, first_name: 'Hinson' },
        chat: { id: -100, type: 'supergroup' },
        date: 1700000000,
        text: '@gm_bro_bot hello',
        entities: [{ type: 'mention', offset: 0, length: 11 }],
        message_thread_id: 2,
      },
    }
    expect(unnamedAdapter.parseIncoming(update)).toBeNull()
  })

  it('parses supergroup forum-topic @mentions when botUsername is set', () => {
    // Same update as above, now with botUsername present — the fix.
    const update = {
      update_id: 100,
      message: {
        message_id: 1000,
        from: { id: 42, first_name: 'Hinson' },
        chat: { id: -100, type: 'supergroup' },
        date: 1700000000,
        text: '@testbot hello',
        entities: [{ type: 'mention', offset: 0, length: 8 }],
        message_thread_id: 2,
      },
    }
    const msg = adapter.parseIncoming(update)
    expect(msg).not.toBeNull()
    expect(msg!.text).toBe('hello')
    expect(msg!.isGroupChat).toBe(true)
    expect(msg!.isMentioned).toBe(true)
  })

  it('downloadMedia resolves file_id to bytes + mime via getFile + downloadFile', async () => {
    // Two-step Telegram flow: getFile returns a file_path; downloadFile fetches
    // the bytes from a different host. Adapter stitches both calls together
    // and falls back to extension-derived mime when no hint is supplied.
    const calls: string[] = []
    const fetchMock = vi.fn(async (url: string) => {
      calls.push(url)
      if (url.endsWith('/getFile')) {
        return {
          ok: true,
          json: async () => ({ ok: true, result: { file_path: 'photos/file_42.jpg' } }),
        } as unknown as Response
      }
      // Second call: downloadFile against the file host
      return {
        ok: true,
        arrayBuffer: async () => new Uint8Array([0xff, 0xd8, 0xff]).buffer,
      } as unknown as Response
    })
    vi.stubGlobal('fetch', fetchMock)
    try {
      const downloader = createTelegramAdapter({ token: 'test-token' })
      const got = await downloader.downloadMedia('large_id')
      expect(got.buffer.length).toBe(3)
      expect(got.mime).toBe('image/jpeg')
      expect(got.name).toBe('file_42.jpg')
      // hint wins over extension inference
      const got2 = await downloader.downloadMedia('large_id', { mimeHint: 'image/png' })
      expect(got2.mime).toBe('image/png')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('resolveFileUrl builds the authenticated file host URL from getFile (no download)', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      expect(url).toContain('/getFile')
      return {
        ok: true,
        json: async () => ({ ok: true, result: { file_path: 'documents/report_7.pdf' } }),
      } as unknown as Response
    })
    vi.stubGlobal('fetch', fetchMock)
    try {
      const adapter = createTelegramAdapter({ token: 'test-token' })
      const url = await adapter.resolveFileUrl('doc_id')
      expect(url).toBe('https://api.telegram.org/file/bottest-token/documents/report_7.pdf')
      expect(fetchMock).toHaveBeenCalledOnce()
      // Missing file_path is a loud error, not a silent empty URL.
      vi.stubGlobal('fetch', vi.fn(async () => ({
        ok: true,
        json: async () => ({ ok: true, result: {} }),
      }) as unknown as Response))
      await expect(adapter.resolveFileUrl('gone')).rejects.toThrow(/no file_path/)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('ignores service messages', () => {
    const update = {
      update_id: 5,
      message: {
        message_id: 104,
        from: { id: 42, first_name: 'Alice' },
        chat: { id: -100, type: 'group' },
        date: 1700000000,
        new_chat_members: [{ id: 99 }],
      },
    }

    const msg = adapter.parseIncoming(update)
    expect(msg).toBeNull()
  })
})

// ── Telegram adapter inline keyboards ─────────────────────────

describe('[COMP:channels/telegram] sendMessage actions', () => {
  function setupFetchMock() {
    const calls: Array<{ method: string; body: Record<string, unknown> }> = []
    const mock = vi.fn(async (_url: string, init?: { method?: string; body?: string }) => {
      const parsed = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {}
      // Infer method from URL suffix (sendMessage / editMessageText / etc).
      const method = typeof _url === 'string' ? _url.split('/').pop() ?? '' : ''
      calls.push({ method, body: parsed })
      return {
        ok: true,
        json: async () => ({ ok: true, result: { message_id: 1 } }),
      } as unknown as Response
    })
    return { calls, mock }
  }

  it('emits web_app inline-keyboard button for web_app actions', async () => {
    const { calls, mock } = setupFetchMock()
    vi.stubGlobal('fetch', mock)
    try {
      const adapter = createTelegramAdapter({ token: 'test-token' })
      await adapter.sendMessage('42', {
        text: 'Welcome',
        actions: [{ kind: 'web_app', label: 'Sign in', url: 'https://app.example/tg-link' }],
      })

      const editCall = calls.find((c) => c.method === 'editMessageReplyMarkup')
      expect(editCall, 'button-bearing edit call').toBeDefined()
      const replyMarkup = editCall!.body.reply_markup as {
        inline_keyboard: Array<Array<Record<string, unknown>>>
      }
      expect(replyMarkup.inline_keyboard[0][0]).toEqual({
        text: 'Sign in',
        web_app: { url: 'https://app.example/tg-link' },
      })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('emits callback_data inline-keyboard button for legacy actions without kind', async () => {
    const { calls, mock } = setupFetchMock()
    vi.stubGlobal('fetch', mock)
    try {
      const adapter = createTelegramAdapter({ token: 'test-token' })
      await adapter.sendMessage('42', {
        text: 'Choose',
        actions: [{ id: 'yes', label: 'Yes', data: 'confirm:yes' }],
      })

      const editCall = calls.find((c) => c.method === 'editMessageReplyMarkup')
      expect(editCall).toBeDefined()
      const replyMarkup = editCall!.body.reply_markup as {
        inline_keyboard: Array<Array<Record<string, unknown>>>
      }
      expect(replyMarkup.inline_keyboard[0][0]).toEqual({
        text: 'Yes',
        callback_data: 'confirm:yes',
      })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('puts each web_app action on its own row so descriptive labels do not truncate', async () => {
    const { calls, mock } = setupFetchMock()
    vi.stubGlobal('fetch', mock)
    try {
      const adapter = createTelegramAdapter({ token: 'test-token' })
      await adapter.sendMessage('42', {
        text: 'Which service?',
        actions: [
          { kind: 'web_app', label: 'Google Calendar', url: 'https://a/1' },
          { kind: 'web_app', label: 'Gmail', url: 'https://a/2' },
          { kind: 'web_app', label: 'Notion', url: 'https://a/3' },
          { kind: 'web_app', label: 'Google Docs', url: 'https://a/4' },
          { kind: 'web_app', label: 'GitHub', url: 'https://a/5' },
        ],
      })

      const editCall = calls.find((c) => c.method === 'editMessageReplyMarkup')
      const replyMarkup = editCall!.body.reply_markup as {
        inline_keyboard: Array<Array<Record<string, unknown>>>
      }
      expect(replyMarkup.inline_keyboard).toHaveLength(5)
      for (const row of replyMarkup.inline_keyboard) expect(row).toHaveLength(1)
      expect(replyMarkup.inline_keyboard[0][0]).toEqual({
        text: 'Google Calendar',
        web_app: { url: 'https://a/1' },
      })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('keeps callback actions packed together on one row (Allow/Deny pattern)', async () => {
    const { calls, mock } = setupFetchMock()
    vi.stubGlobal('fetch', mock)
    try {
      const adapter = createTelegramAdapter({ token: 'test-token' })
      await adapter.sendMessage('42', {
        text: 'Allow this action?',
        actions: [
          { id: 'allow', label: 'Allow', data: 'mcp_confirm:x:allow' },
          { id: 'deny', label: 'Deny', data: 'mcp_confirm:x:deny' },
        ],
      })

      const editCall = calls.find((c) => c.method === 'editMessageReplyMarkup')
      const replyMarkup = editCall!.body.reply_markup as {
        inline_keyboard: Array<Array<Record<string, unknown>>>
      }
      expect(replyMarkup.inline_keyboard).toHaveLength(1)
      expect(replyMarkup.inline_keyboard[0]).toHaveLength(2)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

// ── Outbound documents ────────────────────────────────────────

describe('[COMP:channels/telegram] expandable action details', () => {
  function mockApi(rejectExpandable = false) {
    const calls: Array<{ method: string; body: Record<string, unknown> }> = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: { body: string }) => {
      const method = url.split('/').pop()!
      const body = JSON.parse(init.body)
      calls.push({ method, body })
      const rejected = rejectExpandable && body.parse_mode === 'HTML'
      return { json: async () => rejected
        ? { ok: false, error_code: 400, description: 'unsupported quote' }
        : { ok: true, result: { message_id: calls.length } } }
    }))
    return calls
  }

  it('collapses email details, escapes literal HTML, and preserves them when replacing approval buttons', async () => {
    const calls = mockApi()
    try {
      const adapter = createTelegramAdapter({ token: 'test-token' })
      const id = await adapter.sendMessage('-100:topic:42', {
        text: 'Send email\nAllow this action?',
        collapsibleDetails: 'Watch more\nTo: recipient@example.com\nBody: Hello <team> & friends.\nAttachment: receipt.pdf',
        actions: [{ id: 'allow', label: 'Allow', data: 'mcp_confirm:mail:allow' }],
      })
      const sent = calls[0].body
      expect(sent.parse_mode).toBe('HTML')
      expect(sent.text).toContain('<blockquote expandable>Watch more')
      expect(sent.text).toContain('Hello &lt;team&gt; &amp; friends.')
      expect(sent.text).toContain('Attachment: receipt.pdf</blockquote>')
      expect(sent.message_thread_id).toBe(42)
      await adapter.setMessageActions('-100:topic:42', id, [{ id: 'decision', label: 'Allowed', data: 'mcp_decision:allow' }])
      expect(calls.slice(1).map((c) => c.method)).toEqual(['editMessageReplyMarkup', 'editMessageReplyMarkup'])
      expect(calls[2].body).toEqual({ chat_id: '-100', message_id: Number(id), reply_markup: {
        inline_keyboard: [[{ text: 'Allowed', callback_data: 'mcp_decision:allow' }]],
      } })
    } finally { vi.unstubAllGlobals() }
  })

  it('unfolds all details and still attaches buttons if expandable quotes are rejected', async () => {
    const calls = mockApi(true)
    try {
      await createTelegramAdapter({ token: 'test-token' }).sendMessage('42', {
        text: 'Send email', collapsibleDetails: 'Watch more\nBody: Hello <team>.',
        actions: [{ id: 'allow', label: 'Allow', data: 'mcp_confirm:mail:allow' }],
      })
      expect(calls[1].body.text).toContain('Watch more\nBody: Hello <team>.')
      expect(String(calls[1].body.text).startsWith('Send email\n\n')).toBe(true)
      expect(calls[1].body.parse_mode).toBeUndefined()
      expect(calls[2].method).toBe('editMessageReplyMarkup')
    } finally { vi.unstubAllGlobals() }
  })

  it('keeps the entire long email across expandable chunks with approval on the last chunk', async () => {
    const calls = mockApi()
    const details = 'Watch more\n' + 'a'.repeat(9000) + '\nAttachment: receipt.pdf'
    try {
      await createTelegramAdapter({ token: 'test-token' }).sendMessage('42', {
        text: 'Send email', collapsibleDetails: details,
        actions: [{ id: 'allow', label: 'Allow', data: 'mcp_confirm:mail:allow' }],
      })
      const sends = calls.filter((call) => call.method === 'sendMessage')
      const parts = sends.map((call) => String(call.body.text).match(/<blockquote expandable>([\s\S]*)<\/blockquote>/)![1])
      expect(parts.join('')).toBe(details)
      expect(parts.every((part) => part.length + 'Send email\n\n'.length <= 4000)).toBe(true)
      expect(calls.at(-1)?.method).toBe('editMessageReplyMarkup')
      expect(calls.at(-1)?.body.message_id).toBe(sends.length)
    } finally { vi.unstubAllGlobals() }
  })

  it('keeps the timeline expandable when editing a status message', async () => {
    const calls = mockApi()
    try {
      await createTelegramAdapter({ token: 'test-token' }).editMessage('42', '10', {
        text: '⏳ Sending email', collapsibleDetails: 'Watch more\n✓ Search',
      })
      expect(calls[0].body.parse_mode).toBe('HTML')
      expect(calls[0].body.text).toContain('<blockquote expandable>Watch more\n✓ Search</blockquote>')
    } finally { vi.unstubAllGlobals() }
  })
})

describe('[COMP:channels/telegram] sendMessage documents', () => {
  type RecordedCall = { method: string; json?: Record<string, unknown>; form?: FormData }

  function setupFetchMock(failDocument = false) {
    const calls: RecordedCall[] = []
    const mock = vi.fn(async (_url: string, init?: { method?: string; body?: string | FormData }) => {
      const method = typeof _url === 'string' ? _url.split('/').pop() ?? '' : ''
      const call: RecordedCall = { method }
      if (init?.body instanceof FormData) {
        call.form = init.body
      } else if (typeof init?.body === 'string') {
        call.json = JSON.parse(init.body) as Record<string, unknown>
      }
      calls.push(call)
      if (method === 'sendDocument' && failDocument) {
        return {
          ok: true,
          json: async () => ({ ok: false, error_code: 400, description: 'Bad Request: file too big' }),
        } as unknown as Response
      }
      return {
        ok: true,
        json: async () => ({ ok: true, result: { message_id: method === 'sendDocument' ? 99 : 1 } }),
      } as unknown as Response
    })
    return { calls, mock }
  }

  it('delivers text first, then each document via sendDocument multipart', async () => {
    const { calls, mock } = setupFetchMock()
    vi.stubGlobal('fetch', mock)
    try {
      const adapter = createTelegramAdapter({ token: 'test-token' })
      const messageId = await adapter.sendMessage('42', {
        text: 'Here is the report.',
        documents: [
          { filename: 'q1-recap.md', mime: 'text/markdown', data: new TextEncoder().encode('# Q1'), caption: 'Q1 recap' },
        ],
      })

      expect(calls.map((c) => c.method)).toEqual(['sendMessage', 'sendDocument'])
      const docCall = calls[1]
      expect(docCall.form).toBeDefined()
      expect(docCall.form!.get('chat_id')).toBe('42')
      expect(docCall.form!.get('caption')).toBe('Q1 recap')
      const blob = docCall.form!.get('document') as File
      expect(blob.name).toBe('q1-recap.md')
      expect(blob.type).toBe('text/markdown')
      // The returned id anchors the channel-id round-trip — it must be the
      // TEXT message's id, not the document's.
      expect(messageId).toBe('1')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('sends a "Could not attach" notice instead of failing when a document errors', async () => {
    const { calls, mock } = setupFetchMock(true)
    vi.stubGlobal('fetch', mock)
    try {
      const adapter = createTelegramAdapter({ token: 'test-token' })
      const messageId = await adapter.sendMessage('42', {
        text: 'Here is the report.',
        documents: [
          { filename: 'big.pdf', mime: 'application/pdf', data: new Uint8Array(8) },
        ],
      })

      // Text → failed sendDocument → plain-text notice. No throw.
      expect(messageId).toBe('1')
      const notice = calls.filter((c) => c.method === 'sendMessage').at(-1)
      expect(notice?.json?.text).toBe('Could not attach big.pdf.')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

// ── Telegram API retry on 429 ─────────────────────────────────

describe('[COMP:channels/telegram] api 429 retry', () => {
  function make429(retryAfter?: number) {
    return {
      ok: false,
      error_code: 429,
      description: 'Too Many Requests: retry after 0',
      parameters: retryAfter === undefined ? undefined : { retry_after: retryAfter },
    }
  }

  it('retries on 429 with retry_after=0 and eventually succeeds', async () => {
    let calls = 0
    const responses = [
      make429(0),
      make429(0),
      { ok: true, result: { message_id: 42 } },
    ]
    const mock = vi.fn(async () => {
      const body = responses[calls++]
      return { ok: true, json: async () => body } as unknown as Response
    })
    vi.stubGlobal('fetch', mock)
    try {
      const api = createTelegramApi({ token: 'test-token' })
      const result = await api.sendMessage('42', 'hi')
      expect(result).toEqual({ message_id: 42 })
      expect(calls).toBe(3)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it.each([
    { method: 'sendMessage', revoked: true },
    { method: 'sendMessage', revoked: false },
    { method: 'sendDocument', revoked: true },
    { method: 'sendDocument', revoked: false },
  ])('rechecks guarded $method after retry_after with revocation $revoked', async ({ method, revoked }) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const mock = vi.fn<(_: string, init?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(Response.json(make429(1), { status: 429 }))
      .mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 42 } }))
    vi.stubGlobal('fetch', mock)
    const refused = new Error('Fictional topic permission revoked')
    let current = true
    const assertCurrent = vi.fn(async () => {})
    const assertRetryCurrent = vi.fn(async () => { if (!current) throw refused })
    const report = 'Fictional protected report'
    try {
      const adapter = createTelegramAdapter({ token: 'test-token' })
      const response = method === 'sendDocument'
        ? { text: '', documents: [{ filename: 'report.txt', mime: 'text/plain', data: new TextEncoder().encode(report) }] }
        : { text: report }
      const delivery = adapter.sendMessage('-1001234567890:topic:9999', { ...response, telegramDispatch: { assertCurrent, assertRetryCurrent } })
        .then(value => ({ value }), error => ({ error }))

      await vi.advanceTimersByTimeAsync(999)
      expect(mock).toHaveBeenCalledTimes(1)
      current = !revoked
      await vi.advanceTimersByTimeAsync(1)
      expect(await delivery).toEqual(revoked ? { error: refused } : { value: '42' })
      expect(assertCurrent).toHaveBeenCalledOnce()
      expect(assertRetryCurrent).toHaveBeenCalledOnce()
      expect(mock).toHaveBeenCalledTimes(revoked ? 1 : 2)

      for (const [url, request] of mock.mock.calls) {
        expect(url).toMatch(new RegExp(`/${method}$`))
        if (method === 'sendDocument') {
          expect(request?.body).toBeInstanceOf(FormData)
          const body = request!.body as FormData
          expect(body.get('chat_id')).toBe('-1001234567890')
          expect(body.get('message_thread_id')).toBe('9999')
          await expect((body.get('document') as File).text()).resolves.toBe(report)
        } else {
          expect(JSON.parse(String(request?.body))).toMatchObject({
            chat_id: '-1001234567890', message_thread_id: 9999, text: report,
          })
        }
      }
    } finally {
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })

  it('throws after exhausting retries on sustained 429', async () => {
    let calls = 0
    const mock = vi.fn(async () => {
      calls++
      return { ok: true, json: async () => make429(0) } as unknown as Response
    })
    vi.stubGlobal('fetch', mock)
    try {
      const api = createTelegramApi({ token: 'test-token' })
      await expect(api.sendMessage('42', 'hi')).rejects.toThrow(/Too Many Requests/)
      expect(calls).toBe(3) // MAX_RETRY_ATTEMPTS
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('does not retry on non-429 errors (so markdown fallback still fires)', async () => {
    let calls = 0
    const mock = vi.fn(async () => {
      calls++
      return {
        ok: true,
        json: async () => ({
          ok: false,
          error_code: 400,
          description: "Bad Request: can't parse entities",
        }),
      } as unknown as Response
    })
    vi.stubGlobal('fetch', mock)
    try {
      const api = createTelegramApi({ token: 'test-token' })
      await expect(api.sendMessage('42', 'hi', { parseMode: 'MarkdownV2' }))
        .rejects.toThrow(/can't parse entities/)
      expect(calls).toBe(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('does not retry sendChatAction (typing keepalive)', async () => {
    let calls = 0
    const mock = vi.fn(async () => {
      calls++
      return { ok: true, json: async () => make429(0) } as unknown as Response
    })
    vi.stubGlobal('fetch', mock)
    try {
      const api = createTelegramApi({ token: 'test-token' })
      await expect(api.sendChatAction('42', 'typing')).rejects.toThrow(/Too Many Requests/)
      expect(calls).toBe(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('[COMP:channels/telegram/voice] api transient retry', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }))
  afterEach(() => vi.useRealTimers())

  async function complete<T>(operation: Promise<T>): Promise<T> {
    // Attach rejection handling before advancing timers, including exhaustion.
    const outcome = operation.then(value => ({ value }), error => ({ error }))
    await vi.runAllTimersAsync()
    const result = await outcome
    if ('error' in result) throw result.error
    return result.value
  }
  // Telegram's own gateway, not our request. On 2026-08-17 a `getFile` came
  // back 504 and — because only 429 was retried — the voice note behind it was
  // lost outright. See docs/architecture/media/transcription.md → "The
  // download leg".
  function make5xx(code: number, description: string) {
    return { ok: false, error_code: code, description }
  }

  it('retries getFile on 504 and succeeds on a later attempt', async () => {
    let calls = 0
    const responses = [
      make5xx(504, 'Gateway Timeout'),
      make5xx(502, 'Bad Gateway'),
      { ok: true, result: { file_id: 'f', file_unique_id: 'u', file_path: 'voice/file_1.oga' } },
    ]
    const mock = vi.fn(async () => {
      const body = responses[calls++]
      return { ok: true, json: async () => body } as unknown as Response
    })
    vi.stubGlobal('fetch', mock)
    try {
      const api = createTelegramApi({ token: 'test-token' })
      const outcome = api.getFile('file-id').catch((error: unknown) => error)
      await vi.advanceTimersByTimeAsync(499)
      expect(calls).toBe(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(calls).toBe(2)
      await vi.advanceTimersByTimeAsync(999)
      expect(calls).toBe(2)
      await vi.advanceTimersByTimeAsync(1)
      expect(await outcome).toMatchObject({ file_path: 'voice/file_1.oga' })
      expect(calls).toBe(3)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('surfaces Telegram’s own status code after exhausting 5xx retries', async () => {
    let calls = 0
    const mock = vi.fn(async () => {
      calls++
      return { ok: true, json: async () => make5xx(504, 'Gateway Timeout') } as unknown as Response
    })
    vi.stubGlobal('fetch', mock)
    try {
      const api = createTelegramApi({ token: 'test-token' })
      const err = await complete(api.getFile('file-id')).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(TelegramApiError)
      expect((err as TelegramApiError).errorCode).toBe(504)
      expect((err as TelegramApiError).method).toBe('getFile')
      expect(calls).toBe(3)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('never replays a 4xx verdict on the request', async () => {
    let calls = 0
    const mock = vi.fn(async () => {
      calls++
      return {
        ok: true,
        json: async () => ({ ok: false, error_code: 400, description: 'Bad Request: file is too big' }),
      } as unknown as Response
    })
    vi.stubGlobal('fetch', mock)
    try {
      const api = createTelegramApi({ token: 'test-token' })
      await expect(complete(api.getFile('file-id'))).rejects.toThrow(/file is too big/)
      expect(calls).toBe(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('falls back to the HTTP status when the 5xx body is not JSON', async () => {
    let calls = 0
    const mock = vi.fn(async () => {
      calls++
      return {
        ok: false,
        status: 503,
        statusText: 'Service Unavailable',
        json: async () => { throw new SyntaxError('Unexpected token <') },
      } as unknown as Response
    })
    vi.stubGlobal('fetch', mock)
    try {
      const api = createTelegramApi({ token: 'test-token' })
      const err = await complete(api.getFile('file-id')).catch((e: unknown) => e)
      // The SyntaxError naming a stray '<' must never BE the explanation.
      expect((err as TelegramApiError).errorCode).toBe(503)
      expect((err as TelegramApiError).description).toBe('Service Unavailable')
      expect(calls).toBe(3)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('retries a transport failure, whose cause reaches the message', async () => {
    let calls = 0
    const mock = vi.fn(async () => {
      calls++
      const err = new TypeError('fetch failed')
      ;(err as Error & { cause?: unknown }).cause = Object.assign(new Error('other side closed'), {
        code: 'UND_ERR_SOCKET',
      })
      throw err
    })
    vi.stubGlobal('fetch', mock)
    try {
      const api = createTelegramApi({ token: 'test-token' })
      const err = await complete(api.getFile('file-id')).catch((e: unknown) => e)
      expect(calls).toBe(3)
      expect((err as TelegramApiError).message).toContain('other side closed')
      expect((err as TelegramApiError).message).toContain('UND_ERR_SOCKET')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('retries downloadFile — the second half of every voice note', async () => {
    let calls = 0
    const mock = vi.fn(async () => {
      calls++
      if (calls === 1) {
        return { ok: false, status: 502, statusText: 'Bad Gateway' } as unknown as Response
      }
      return {
        ok: true,
        arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
      } as unknown as Response
    })
    vi.stubGlobal('fetch', mock)
    try {
      const api = createTelegramApi({ token: 'test-token' })
      const buf = await complete(api.downloadFile('voice/file_1.oga'))
      expect(Array.from(buf)).toEqual([1, 2, 3])
      expect(calls).toBe(2)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('throws a TelegramApiError carrying the HTTP status when downloadFile keeps failing', async () => {
    let calls = 0
    const mock = vi.fn(async () => {
      calls++
      return { ok: false, status: 500, statusText: 'Internal Server Error' } as unknown as Response
    })
    vi.stubGlobal('fetch', mock)
    try {
      const api = createTelegramApi({ token: 'test-token' })
      const err = await complete(api.downloadFile('voice/file_1.oga')).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(TelegramApiError)
      expect((err as TelegramApiError).errorCode).toBe(500)
      expect(calls).toBe(3)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('[COMP:channels/telegram/voice] describeTelegramDownloadFailure', () => {
  // The regression: Telegram's "Gateway Timeout" used to reach
  // `describeTranscriptionFailure`, match its /timeout|abort/i branch, and come
  // out as "transcription timed out" — blaming the transcriber for a file it
  // was never handed.
  it('names Telegram and its status code for a 5xx', () => {
    const reason = describeTelegramDownloadFailure(
      new TelegramApiError('getFile', 'Gateway Timeout', 504),
    )
    expect(reason).toContain('504')
    expect(reason).toContain('Telegram')
    expect(reason).not.toMatch(/transcription timed out/)
  })

  it('clears the transcriber instead of blaming it', () => {
    const reason = describeTelegramDownloadFailure(
      new TelegramApiError('downloadFile', 'Service Unavailable', 503),
    )
    // The exact sentence the old path produced, in either tense.
    expect(reason).not.toMatch(/transcription (timed out|failed|is unavailable)/i)
    // And it must say WHY the transcriber is not the suspect.
    expect(reason).toMatch(/never reached the transcriber/i)
  })

  it('reports the bot download ceiling for an oversize file', () => {
    const reason = describeTelegramDownloadFailure(
      new TelegramApiError('getFile', 'Bad Request: file is too big', 400),
    )
    expect(reason).toMatch(/20 MB/)
  })

  it('reports an expired file reference for a 400/404', () => {
    const reason = describeTelegramDownloadFailure(
      new TelegramApiError('getFile', 'Bad Request: wrong file_id', 400),
    )
    expect(reason).toMatch(/send it again/)
    expect(reason).toContain('400')
  })

  it('stays honest about a non-Telegram error rather than inventing a cause', () => {
    const reason = describeTelegramDownloadFailure(new Error('boom'))
    expect(reason).toContain('boom')
    expect(reason).toContain('Telegram')
  })
})

describe('[COMP:channels/telegram] api command registration', () => {
  it('merges /ask into the existing command menu', async () => {
    let captured: Record<string, unknown> = {}
    const mock = vi.fn(async (url: string, init?: { body?: string }) => {
      if (url.endsWith('/getMyCommands')) {
        return {
          ok: true,
          json: async () => ({
            ok: true,
            result: [
              { command: 'start', description: 'Start the bot' },
              { command: 'ask', description: 'Old description' },
            ],
          }),
        } as unknown as Response
      }
      expect(url.endsWith('/setMyCommands')).toBe(true)
      captured = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {}
      return { ok: true, json: async () => ({ ok: true, result: true }) } as unknown as Response
    })
    vi.stubGlobal('fetch', mock)
    try {
      const api = createTelegramApi({ token: 'test-token' })
      await api.upsertMyCommands(TELEGRAM_BOT_COMMANDS)
      expect(captured).toEqual({
        commands: [
          { command: 'start', description: 'Start the bot' },
          { command: 'ask', description: 'Ask Brian anything' },
          { command: 'skill', description: 'Run a skill by slug' },
          { command: 'workflow', description: 'Run a workflow by ID or name' },
        ],
      })
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

// ── getChat metadata lookup ───────────────────────────────────

describe('[COMP:channels/telegram] api getChat', () => {
  it('posts chat_id and returns the chat metadata result', async () => {
    let captured: Record<string, unknown> = {}
    const mock = vi.fn(async (url: string, init?: { body?: string }) => {
      expect(url.endsWith('/getChat')).toBe(true)
      captured = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {}
      return {
        ok: true,
        json: async () => ({
          ok: true,
          result: { id: -100123, type: 'supergroup', title: 'Dev Work' },
        }),
      } as unknown as Response
    })
    vi.stubGlobal('fetch', mock)
    try {
      const api = createTelegramApi({ token: 'test-token' })
      const chat = await api.getChat('-100123')
      expect(captured).toEqual({ chat_id: '-100123' })
      expect(chat).toEqual({ id: -100123, type: 'supergroup', title: 'Dev Work' })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('throws TelegramApiError when the bot cannot see the chat', async () => {
    const mock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ ok: false, error_code: 400, description: 'Bad Request: chat not found' }),
    }) as unknown as Response)
    vi.stubGlobal('fetch', mock)
    try {
      const api = createTelegramApi({ token: 'test-token' })
      await expect(api.getChat('880211324')).rejects.toThrow(/chat not found/)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

// ── Chunked-reply truncation marker ───────────────────────────

describe('[COMP:channels/telegram] sendMessage truncation marker', () => {
  it('marks last successful chunk when a later chunk fails', async () => {
    // Build text that definitely splits into 2+ chunks (maxLength = 4000).
    const longText = 'a'.repeat(4000) + '\n\n' + 'b'.repeat(4000) + '\n\n' + 'c'.repeat(4000)
    const editCalls: Array<Record<string, unknown>> = []
    let sendCount = 0

    const mock = vi.fn(async (url: string, init?: { body?: string }) => {
      const method = url.split('/').pop() ?? ''
      const body = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {}
      if (method === 'sendMessage') {
        sendCount++
        if (sendCount === 2) {
          // Second chunk fails permanently — not 429, so no retries.
          return {
            ok: true,
            json: async () => ({ ok: false, error_code: 400, description: 'Bad Request' }),
          } as unknown as Response
        }
        return {
          ok: true,
          json: async () => ({ ok: true, result: { message_id: 100 + sendCount } }),
        } as unknown as Response
      }
      if (method === 'editMessageText') {
        editCalls.push(body)
        return {
          ok: true,
          json: async () => ({ ok: true, result: true }),
        } as unknown as Response
      }
      return { ok: true, json: async () => ({ ok: true, result: true }) } as unknown as Response
    })

    vi.stubGlobal('fetch', mock)
    try {
      const adapter = createTelegramAdapter({ token: 'test-token' })
      await expect(adapter.sendMessage('42', { text: longText })).rejects.toThrow(/Bad Request/)

      // First chunk succeeded (message_id 101); second failed.
      // The truncation marker should be an edit on the first chunk's message.
      expect(editCalls.length).toBeGreaterThan(0)
      const truncationEdit = editCalls.find((c) =>
        typeof c.text === 'string' && (c.text as string).includes('cut off'),
      )
      expect(truncationEdit, 'truncation edit').toBeDefined()
      expect(truncationEdit!.message_id).toBe(101)
      // Plain edit — no parse_mode so arbitrary content is safe.
      expect(truncationEdit!.parse_mode).toBeUndefined()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('does not add marker when the first chunk itself fails', async () => {
    const longText = 'z'.repeat(50) // one chunk
    const editCalls: Array<Record<string, unknown>> = []

    const mock = vi.fn(async (url: string, init?: { body?: string }) => {
      const method = url.split('/').pop() ?? ''
      const body = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {}
      if (method === 'sendMessage') {
        return {
          ok: true,
          json: async () => ({ ok: false, error_code: 400, description: 'Bad Request' }),
        } as unknown as Response
      }
      if (method === 'editMessageText') {
        editCalls.push(body)
      }
      return {
        ok: true,
        json: async () => ({ ok: true, result: true }),
      } as unknown as Response
    })

    vi.stubGlobal('fetch', mock)
    try {
      const adapter = createTelegramAdapter({ token: 'test-token' })
      await expect(adapter.sendMessage('42', { text: longText })).rejects.toThrow(/Bad Request/)
      // No prior chunk landed, so no truncation edit should have been attempted.
      expect(editCalls).toHaveLength(0)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

// ── Forum-topic support ───────────────────────────────────────
//
// See docs/architecture/channels/adapter-pattern.md → "Telegram forum topics".

describe('[COMP:channels/telegram] parseTopicChannelId', () => {
  it('unpacks topic-qualified channel ids', () => {
    expect(parseTopicChannelId('-1001234567890:topic:42')).toEqual({
      chatId: '-1001234567890',
      messageThreadId: 42,
    })
  })

  it('returns bare chat id and undefined topic for plain channel ids', () => {
    expect(parseTopicChannelId('-1001234567890')).toEqual({
      chatId: '-1001234567890',
      messageThreadId: undefined,
    })
    expect(parseTopicChannelId('42')).toEqual({ chatId: '42', messageThreadId: undefined })
  })
})

describe('[COMP:channels/telegram] forum-topic inbound channelId', () => {
  it('embeds :topic:<id> in channelId when chat.is_forum is true', () => {
    const adapter = createTelegramAdapter({ token: 'test-token', botUsername: 'testbot' })
    const msg = adapter.parseIncoming({
      update_id: 201,
      message: {
        message_id: 500,
        from: { id: 42, first_name: 'Hinson' },
        chat: { id: -1001234567890, type: 'supergroup', is_forum: true },
        date: 1700000000,
        text: '@testbot hi',
        entities: [{ type: 'mention', offset: 0, length: 8 }],
        message_thread_id: 42,
      },
    })
    expect(msg).not.toBeNull()
    expect(msg!.channelId).toBe('-1001234567890:topic:42')
  })

  it('embeds :topic:1 for the General topic in a forum group (sessions stay uniform)', () => {
    const adapter = createTelegramAdapter({ token: 'test-token', botUsername: 'testbot' })
    const msg = adapter.parseIncoming({
      update_id: 202,
      message: {
        message_id: 501,
        from: { id: 42, first_name: 'Hinson' },
        chat: { id: -1001234567890, type: 'supergroup', is_forum: true },
        date: 1700000000,
        text: '@testbot hi',
        entities: [{ type: 'mention', offset: 0, length: 8 }],
        message_thread_id: 1,
      },
    })
    expect(msg).not.toBeNull()
    expect(msg!.channelId).toBe('-1001234567890:topic:1')
  })

  it('omits :topic: for forum groups when message_thread_id is missing (General, pinned-like messages)', () => {
    const adapter = createTelegramAdapter({ token: 'test-token', botUsername: 'testbot' })
    const msg = adapter.parseIncoming({
      update_id: 203,
      message: {
        message_id: 502,
        from: { id: 42, first_name: 'Hinson' },
        chat: { id: -1001234567890, type: 'supergroup', is_forum: true },
        date: 1700000000,
        text: '@testbot hi',
        entities: [{ type: 'mention', offset: 0, length: 8 }],
      },
    })
    expect(msg).not.toBeNull()
    expect(msg!.channelId).toBe('-1001234567890')
  })

  it('uses bare channelId for non-forum supergroups even when message_thread_id is set (reply chains are not topics)', () => {
    const adapter = createTelegramAdapter({ token: 'test-token', botUsername: 'testbot' })
    const msg = adapter.parseIncoming({
      update_id: 204,
      message: {
        message_id: 503,
        from: { id: 42, first_name: 'Hinson' },
        chat: { id: -1001234567890, type: 'supergroup' }, // no is_forum
        date: 1700000000,
        text: '@testbot hi',
        entities: [{ type: 'mention', offset: 0, length: 8 }],
        message_thread_id: 7,
      },
    })
    expect(msg).not.toBeNull()
    expect(msg!.channelId).toBe('-1001234567890')
  })
})

describe('[COMP:channels/telegram] forum-topic outbound threading', () => {
  function setupSendCapture() {
    const calls: Array<{ method: string; body: Record<string, unknown> }> = []
    const mock = vi.fn(async (url: string, init?: { body?: string }) => {
      const method = url.split('/').pop() ?? ''
      const body = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {}
      calls.push({ method, body })
      return {
        ok: true,
        json: async () => ({ ok: true, result: { message_id: 1 } }),
      } as unknown as Response
    })
    return { calls, mock }
  }

  it('passes message_thread_id to Telegram sendMessage when channelId carries a topic', async () => {
    const { calls, mock } = setupSendCapture()
    vi.stubGlobal('fetch', mock)
    try {
      const adapter = createTelegramAdapter({ token: 'test-token' })
      await adapter.sendMessage('-1001234567890:topic:42', { text: 'hello' })
      const send = calls.find((c) => c.method === 'sendMessage')
      expect(send).toBeDefined()
      expect(send!.body.chat_id).toBe('-1001234567890')
      expect(send!.body.message_thread_id).toBe(42)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('omits message_thread_id for the General topic (id=1) because Telegram rejects it', async () => {
    const { calls, mock } = setupSendCapture()
    vi.stubGlobal('fetch', mock)
    try {
      const adapter = createTelegramAdapter({ token: 'test-token' })
      await adapter.sendMessage('-1001234567890:topic:1', { text: 'hello' })
      const send = calls.find((c) => c.method === 'sendMessage')
      expect(send).toBeDefined()
      expect(send!.body.chat_id).toBe('-1001234567890')
      expect(send!.body.message_thread_id).toBeUndefined()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('threads typing indicators into the topic', async () => {
    const { calls, mock } = setupSendCapture()
    vi.stubGlobal('fetch', mock)
    try {
      const adapter = createTelegramAdapter({ token: 'test-token' })
      await adapter.sendTypingIndicator('-1001234567890:topic:42')
      const action = calls.find((c) => c.method === 'sendChatAction')
      expect(action).toBeDefined()
      expect(action!.body.chat_id).toBe('-1001234567890')
      expect(action!.body.message_thread_id).toBe(42)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('routes editMessage, deleteMessage, reactToMessage to the real chat id (no thread param)', async () => {
    const { calls, mock } = setupSendCapture()
    vi.stubGlobal('fetch', mock)
    try {
      const adapter = createTelegramAdapter({ token: 'test-token' })
      await adapter.editMessage('-1001234567890:topic:42', '555', { text: 'updated' })
      await adapter.reactToMessage!('-1001234567890:topic:42', '555', '👍')
      await adapter.deleteMessage!('-1001234567890:topic:42', '555')
      const edit = calls.find((c) => c.method === 'editMessageText')
      const react = calls.find((c) => c.method === 'setMessageReaction')
      const del = calls.find((c) => c.method === 'deleteMessage')
      expect(edit!.body.chat_id).toBe('-1001234567890')
      expect(edit!.body.message_thread_id).toBeUndefined()
      expect(react!.body.chat_id).toBe('-1001234567890')
      expect(react!.body.message_thread_id).toBeUndefined()
      expect(del!.body.chat_id).toBe('-1001234567890')
      expect(del!.body.message_thread_id).toBeUndefined()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('keeps correlated questions inside their topic instead of retrying in General', async () => {
    const mock = vi.fn(async () => ({ ok: true, json: async () => ({
      ok: false, error_code: 400, description: 'Bad Request: message thread not found',
    }) } as Response))
    vi.stubGlobal('fetch', mock)
    try {
      const adapter = createTelegramAdapter({ token: 'test-token', strictTopic: true })
      await expect(adapter.sendMessage('-1001234567890:topic:9999', { text: 'Which?' })).rejects.toThrow('message thread not found')
      expect(mock).toHaveBeenCalledTimes(1)
    } finally { vi.unstubAllGlobals() }
  })

  it.each([true, false])('keeps a guarded Markdown reply in its exact topic when the topic disappears (live check: %s)', async liveCheck => {
    const mock = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({
      ok: false, error_code: 400, description: 'Bad Request: message thread not found',
    }, { status: 400 }))
    const assertCurrent = vi.fn(async () => {})
    const telegramDispatch = liveCheck ? { assertCurrent } : {}
    vi.stubGlobal('fetch', mock)
    try {
      const adapter = createTelegramAdapter({ token: 'test-token' })
      await expect(adapter.sendMessage('-1001234567890:topic:9999', {
        text: '**Fictional reply**', format: 'markdown', telegramDispatch,
      })).rejects.toThrow('message thread not found')
      expect(assertCurrent).toHaveBeenCalledTimes(liveCheck ? 1 : 0)
      expect(mock).toHaveBeenCalledTimes(1)
      const body = JSON.parse(String(mock.mock.calls[0][1]?.body))
      expect(body).toMatchObject({ chat_id: '-1001234567890', message_thread_id: 9999, parse_mode: 'HTML' })
    } finally { vi.unstubAllGlobals() }
  })

  it('rechecks current authority before retrying a guarded Markdown reply as plain text', async () => {
    const mock = vi.fn(async () => Response.json({
      ok: false, error_code: 400, description: "Bad Request: can't parse entities",
    }, { status: 400 }))
    const refused = new Error('Fictional delivery authority changed')
    const assertCurrent = vi.fn<() => Promise<void>>().mockResolvedValueOnce(undefined).mockRejectedValueOnce(refused)
    vi.stubGlobal('fetch', mock)
    try {
      const adapter = createTelegramAdapter({ token: 'test-token' })
      await expect(adapter.sendMessage('-1001234567890:topic:9999', {
        text: '**Fictional reply**', format: 'markdown', telegramDispatch: { assertCurrent },
      })).rejects.toBe(refused)
      expect(assertCurrent).toHaveBeenCalledTimes(2)
      expect(mock).toHaveBeenCalledTimes(1)
    } finally { vi.unstubAllGlobals() }
  })

  it('retries once without message_thread_id when Telegram rejects with "message thread not found"', async () => {
    const calls: Array<{ method: string; body: Record<string, unknown> }> = []
    let sendAttempts = 0
    const mock = vi.fn(async (url: string, init?: { body?: string }) => {
      const method = url.split('/').pop() ?? ''
      const body = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {}
      calls.push({ method, body })
      if (method === 'sendMessage') {
        sendAttempts++
        if (sendAttempts === 1) {
          return {
            ok: true,
            json: async () => ({
              ok: false,
              error_code: 400,
              description: 'Bad Request: message thread not found',
            }),
          } as unknown as Response
        }
        return {
          ok: true,
          json: async () => ({ ok: true, result: { message_id: 777 } }),
        } as unknown as Response
      }
      return {
        ok: true,
        json: async () => ({ ok: true, result: true }),
      } as unknown as Response
    })

    vi.stubGlobal('fetch', mock)
    try {
      const adapter = createTelegramAdapter({ token: 'test-token' })
      const msgId = await adapter.sendMessage('-1001234567890:topic:9999', { text: 'hi' })
      expect(msgId).toBe('777')
      const sends = calls.filter((c) => c.method === 'sendMessage')
      expect(sends).toHaveLength(2)
      expect(sends[0].body.message_thread_id).toBe(9999)
      expect(sends[1].body.message_thread_id).toBeUndefined()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('[COMP:channels/telegram] isTelegramThreadNotFoundError', () => {
  it('matches the Telegram description for a missing topic', () => {
    const err = new TelegramApiError('sendMessage', 'Bad Request: message thread not found', 400)
    expect(isTelegramThreadNotFoundError(err)).toBe(true)
  })

  it('does not match unrelated errors', () => {
    const bad = new TelegramApiError('sendMessage', 'Bad Request: chat not found', 400)
    expect(isTelegramThreadNotFoundError(bad)).toBe(false)
    expect(isTelegramThreadNotFoundError(new Error('boom'))).toBe(false)
  })
})

describe('[COMP:channels/telegram] text-fragment buffering partitions by topic', () => {
  it('does not merge fragments posted in different topics of the same forum chat', async () => {
    vi.useFakeTimers()
    const delivered: string[] = []
    const onMessage = vi.fn((msg: { channelId: string; text: string }) => {
      delivered.push(`${msg.channelId}::${msg.text}`)
    })
    const adapter = createTelegramAdapter({ token: 'test-token', botUsername: 'testbot', onMessage })

    const longA = 'A'.repeat(4001)
    const longB = 'B'.repeat(4001)

    adapter.handleWebhook({
      update_id: 1,
      message: {
        message_id: 100,
        from: { id: 42, first_name: 'Hinson' },
        chat: { id: -100, type: 'supergroup', is_forum: true },
        date: 1700000000,
        text: '@testbot ' + longA,
        entities: [{ type: 'mention', offset: 0, length: 8 }],
        message_thread_id: 42,
      },
    })
    adapter.handleWebhook({
      update_id: 2,
      message: {
        message_id: 101,
        from: { id: 42, first_name: 'Hinson' },
        chat: { id: -100, type: 'supergroup', is_forum: true },
        date: 1700000000,
        text: '@testbot ' + longB,
        entities: [{ type: 'mention', offset: 0, length: 8 }],
        message_thread_id: 99,
      },
    })

    // Flush both fragment buffers by advancing the fragment gap timer.
    await vi.advanceTimersByTimeAsync(2000)

    expect(delivered.some((d) => d.startsWith('-100:topic:42::'))).toBe(true)
    expect(delivered.some((d) => d.startsWith('-100:topic:99::'))).toBe(true)
    // Topic 42's text must not appear in topic 99's delivery, and vice versa.
    const deliveredA = delivered.find((d) => d.startsWith('-100:topic:42::'))!
    const deliveredB = delivered.find((d) => d.startsWith('-100:topic:99::'))!
    expect(deliveredA).not.toContain('B'.repeat(100))
    expect(deliveredB).not.toContain('A'.repeat(100))

    vi.useRealTimers()
  })
})

// ── Group mention overrides + chat observation ─────────────────

describe('[COMP:channels/telegram] requireMention overrides', () => {
  function buildGroupMessage(params: {
    chatId: number
    isForum: boolean
    threadId?: number
    text: string
    mention?: boolean
  }): Record<string, unknown> {
    const text = params.mention ? `@testbot ${params.text}` : params.text
    return {
      update_id: params.chatId + (params.threadId ?? 0),
      message: {
        message_id: 1,
        from: { id: 42, first_name: 'U' },
        chat: {
          id: params.chatId,
          type: 'supergroup',
          title: 'Team Chat',
          is_forum: params.isForum,
        },
        date: Math.floor(Date.now() / 1000),
        text,
        ...(params.mention
          ? { entities: [{ type: 'mention', offset: 0, length: 8 }] }
          : {}),
        ...(params.threadId != null ? { message_thread_id: params.threadId } : {}),
      },
    }
  }

  it('drops un-mentioned messages with default requireMention=true', () => {
    const seen: Array<{ channelId: string }> = []
    const adapter = createTelegramAdapter({
      token: 'tok',
      botUsername: 'testbot',
      config: { requireMention: true },
      onMessage: (m) => { seen.push({ channelId: m.channelId }) },
    })
    adapter.handleWebhook(
      buildGroupMessage({ chatId: -100, isForum: false, text: 'hi' }),
    )
    expect(seen).toEqual([])
  })

  it('delivers un-mentioned messages when an override flips the default for a whole chat', () => {
    const seen: Array<{ channelId: string }> = []
    const adapter = createTelegramAdapter({
      token: 'tok',
      botUsername: 'testbot',
      config: {
        requireMention: {
          default: true,
          overrides: [{ chatId: '-100', topicId: null }],
        },
      },
      onMessage: (m) => { seen.push({ channelId: m.channelId }) },
    })
    adapter.handleWebhook(
      buildGroupMessage({ chatId: -100, isForum: false, text: 'hi' }),
    )
    expect(seen).toEqual([{ channelId: '-100' }])
  })

  it('applies topic-scoped overrides only to the listed topic', () => {
    const seen: Array<{ channelId: string }> = []
    const adapter = createTelegramAdapter({
      token: 'tok',
      botUsername: 'testbot',
      config: {
        requireMention: {
          default: true,
          overrides: [{ chatId: '-100', topicId: 42 }],
        },
      },
      onMessage: (m) => { seen.push({ channelId: m.channelId }) },
    })
    // Topic 42 — flipped, should deliver.
    adapter.handleWebhook(
      buildGroupMessage({ chatId: -100, isForum: true, threadId: 42, text: 'hi' }),
    )
    // Topic 99 — not flipped, should be dropped.
    adapter.handleWebhook(
      buildGroupMessage({ chatId: -100, isForum: true, threadId: 99, text: 'hi' }),
    )
    expect(seen).toEqual([{ channelId: '-100:topic:42' }])
  })

  it('applies overlapping whole-chat and topic overrides cumulatively', () => {
    const seen: Array<{ channelId: string }> = []
    const adapter = createTelegramAdapter({
      token: 'tok',
      botUsername: 'testbot',
      config: {
        requireMention: {
          default: true,
          overrides: [
            { chatId: '-100', topicId: null },
            { chatId: '-100', topicId: 42 },
          ],
        },
      },
      onMessage: (m) => { seen.push({ channelId: m.channelId }) },
    })

    adapter.handleWebhook(
      buildGroupMessage({ chatId: -100, isForum: true, threadId: 42, text: 'hi' }),
    )

    expect(seen).toEqual([{ channelId: '-100:topic:42' }])
  })

  it('supports both-direction overrides: default=false with a mention-required override', () => {
    const seen: Array<{ channelId: string }> = []
    const adapter = createTelegramAdapter({
      token: 'tok',
      botUsername: 'testbot',
      config: {
        requireMention: {
          default: false,
          overrides: [{ chatId: '-100', topicId: null }],
        },
      },
      onMessage: (m) => { seen.push({ channelId: m.channelId }) },
    })
    // Global default = false → un-mentioned message delivers.
    adapter.handleWebhook(
      buildGroupMessage({ chatId: -200, isForum: false, text: 'hi' }),
    )
    // Override on -100 flips to true → un-mentioned is dropped.
    adapter.handleWebhook(
      buildGroupMessage({ chatId: -100, isForum: false, text: 'hi' }),
    )
    expect(seen.map((s) => s.channelId)).toEqual(['-200'])
  })
})

describe('[COMP:channels/telegram] replies address only the owning bot', () => {
  // The Claw Center rotating-replies incident: six BYO bots (one per forum
  // topic) all receive every group message; reply-based triggering let every
  // bot answer a reply to any bot's message. Exact identity matching lets the
  // owning bot answer while keeping every co-resident bot out.
  const BOT_ID = 7654321

  function buildReplyMessage(params: {
    repliedFrom: { id: number; is_bot?: boolean; username?: string }
    mention?: boolean
  }): Record<string, unknown> {
    const text = params.mention ? '@testbot follow-up question' : 'follow-up question'
    return {
      update_id: 1,
      message: {
        message_id: 20,
        from: { id: 42, first_name: 'U' },
        chat: { id: -100, type: 'supergroup', title: 'Team Chat', is_forum: true },
        date: Math.floor(Date.now() / 1000),
        text,
        ...(params.mention
          ? { entities: [{ type: 'mention', offset: 0, length: 8 }] }
          : {}),
        message_thread_id: 2,
        reply_to_message: { message_id: 19, from: params.repliedFrom },
      },
    }
  }

  function collect(config: TelegramAdapterConfig): { seen: string[]; adapter: ReturnType<typeof createTelegramAdapter> } {
    const seen: string[] = []
    const adapter = createTelegramAdapter({
      token: `${BOT_ID}:secret`,
      botUsername: 'testbot',
      config,
      onMessage: (m) => { seen.push(m.text ?? '') },
    })
    return { seen, adapter }
  }

  it('delivers a reply to the bot\'s own message under requireMention=true', () => {
    const { seen, adapter } = collect({ requireMention: true })
    adapter.handleWebhook(buildReplyMessage({ repliedFrom: { id: BOT_ID, is_bot: true } }))
    expect(seen).toEqual(['follow-up question'])
  })

  it('drops a reply to ANOTHER bot\'s message under requireMention=true', () => {
    const { seen, adapter } = collect({ requireMention: true })
    adapter.handleWebhook(buildReplyMessage({ repliedFrom: { id: 999999, is_bot: true } }))
    expect(seen).toEqual([])
  })

  it('matches the replied-to bot username when the token has no parseable ID', () => {
    const seen: string[] = []
    const adapter = createTelegramAdapter({
      token: 'opaque-token',
      botUsername: 'testbot',
      config: { requireMention: true },
      onMessage: (m) => { seen.push(m.text ?? '') },
    })
    adapter.handleWebhook(buildReplyMessage({
      repliedFrom: { id: BOT_ID, is_bot: true, username: 'TestBot' },
    }))
    expect(seen).toEqual(['follow-up question'])
  })

  it('does not trust a matching username when the token identifies another bot ID', () => {
    const { seen, adapter } = collect({ requireMention: true })
    adapter.handleWebhook(buildReplyMessage({
      repliedFrom: { id: 999999, is_bot: true, username: 'testbot' },
    }))
    expect(seen).toEqual([])
  })

  it('delivers a reply when the bot is @mentioned in it', () => {
    const { seen, adapter } = collect({ requireMention: true })
    adapter.handleWebhook(buildReplyMessage({ repliedFrom: { id: 999999, is_bot: true }, mention: true }))
    expect(seen).toEqual(['follow-up question'])
  })

  it('delivers a reply in a topic where an override flips requireMention off', () => {
    const { seen, adapter } = collect({
      requireMention: { default: true, overrides: [{ chatId: '-100', topicId: 2 }] },
    })
    adapter.handleWebhook(buildReplyMessage({ repliedFrom: { id: BOT_ID, is_bot: true } }))
    expect(seen).toEqual(['follow-up question'])
  })
})

describe('[COMP:channels/telegram] onChatSeen observation', () => {
  it('emits chatTitle and topic info for an inbound group message', () => {
    const events: Array<Record<string, unknown>> = []
    const adapter = createTelegramAdapter({
      token: 'tok',
      botUsername: 'testbot',
      config: { requireMention: false },
      onMessage: () => {},
      onChatSeen: (evt) => { events.push(evt as unknown as Record<string, unknown>) },
    })

    adapter.handleWebhook({
      update_id: 1,
      message: {
        message_id: 10,
        from: { id: 42, first_name: 'U' },
        chat: { id: -1001, type: 'supergroup', title: 'Eng', is_forum: true },
        date: Math.floor(Date.now() / 1000),
        text: 'hi',
        message_thread_id: 7,
      },
    })

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      chatId: '-1001',
      chatTitle: 'Eng',
      chatType: 'supergroup',
      isForum: true,
      topicId: 7,
      topicName: null,
    })
  })

  it('captures topic name from a forum_topic_edited service message', () => {
    const events: Array<Record<string, unknown>> = []
    const adapter = createTelegramAdapter({
      token: 'tok',
      botUsername: 'testbot',
      config: { requireMention: false },
      onMessage: () => {},
      onChatSeen: (evt) => { events.push(evt as unknown as Record<string, unknown>) },
    })

    adapter.handleWebhook({
      update_id: 2,
      message: {
        message_id: 11,
        from: { id: 42, first_name: 'U' },
        chat: { id: -1001, type: 'supergroup', title: 'Eng', is_forum: true },
        date: Math.floor(Date.now() / 1000),
        message_thread_id: 7,
        forum_topic_edited: { name: 'standups' },
      },
    })

    expect(events[0]).toMatchObject({ topicId: 7, topicName: 'standups' })
  })

  it('emits for my_chat_member in a group, with no topic', () => {
    const events: Array<Record<string, unknown>> = []
    const adapter = createTelegramAdapter({
      token: 'tok',
      botUsername: 'testbot',
      config: { requireMention: false },
      onMessage: () => {},
      onMyChatMember: () => {},
      onChatSeen: (evt) => { events.push(evt as unknown as Record<string, unknown>) },
    })

    adapter.handleWebhook({
      update_id: 3,
      my_chat_member: {
        chat: { id: -1002, type: 'supergroup', title: 'Ops' },
        from: { id: 42, first_name: 'U' },
        date: Math.floor(Date.now() / 1000),
        old_chat_member: { status: 'left', user: { id: 9, is_bot: true } },
        new_chat_member: { status: 'member', user: { id: 9, is_bot: true } },
      },
    })

    expect(events).toEqual([
      expect.objectContaining({ chatId: '-1002', chatTitle: 'Ops', topicId: null }),
    ])
  })

  it('does not emit for private chats', () => {
    const events: Array<unknown> = []
    const adapter = createTelegramAdapter({
      token: 'tok',
      botUsername: 'testbot',
      config: { requireMention: false },
      onMessage: () => {},
      onChatSeen: (evt) => events.push(evt),
    })

    adapter.handleWebhook({
      update_id: 4,
      message: {
        message_id: 12,
        from: { id: 42, first_name: 'U' },
        chat: { id: 42, type: 'private' },
        date: Math.floor(Date.now() / 1000),
        text: 'hi',
      },
    })

    expect(events).toEqual([])
  })
})

// ── Unaddressed group media + album merge ──────────────────────
//
// Regression cover for the 2026-08-07 silent drop: four uncaptioned `.md`
// files posted in a group vanished with no log and no reply, and the bot then
// answered a follow-up mention from an empty context. Two defects stacked —
// the mention gate returned `null` for media, and the album merge parsed only
// its first member. See docs/architecture/channels/adapter-pattern.md →
// "Unaddressed group media" and "Albums".

describe('[COMP:channels/telegram] unaddressed group media', () => {
  const build = () => {
    const onMessage = vi.fn()
    return {
      onMessage,
      adapter: createTelegramAdapter({ token: 'test-token', botUsername: 'testbot', onMessage }),
    }
  }

  const groupDoc = (extra: Record<string, unknown> = {}) => ({
    update_id: 900,
    message: {
      message_id: 700,
      from: { id: 42, first_name: 'Alice' },
      chat: { id: -100, type: 'supergroup' },
      date: 1700000000,
      document: { file_id: 'doc-1', mime_type: 'text/markdown', file_name: 'Cyberport CCMF HK Fund.md', file_size: 10_547 },
      ...extra,
    },
  })

  it('returns a capture-only message for an uncaptioned document in a group', () => {
    const { adapter } = build()
    const msg = adapter.parseIncoming(groupDoc())
    expect(msg).not.toBeNull()
    expect(msg!.captureOnly).toBe(true)
    expect(msg!.mediaType).toBe('document')
    expect(msg!.mediaName).toBe('Cyberport CCMF HK Fund.md')
    expect(msg!.mediaSizeBytes).toBe(10_547)
  })

  it('still drops an unaddressed group message carrying no media', () => {
    const { adapter } = build()
    const msg = adapter.parseIncoming({
      update_id: 901,
      message: {
        message_id: 701,
        from: { id: 42, first_name: 'Alice' },
        chat: { id: -100, type: 'supergroup' },
        date: 1700000000,
        text: 'lunch anyone?',
      },
    })
    expect(msg).toBeNull()
  })

  it('does not mark an addressed group document capture-only', () => {
    const { adapter } = build()
    const msg = adapter.parseIncoming(groupDoc({
      caption: '@testbot read this',
      caption_entities: [{ type: 'mention', offset: 0, length: 8 }],
    }))
    expect(msg!.captureOnly).toBeUndefined()
    expect(msg!.isMentioned).toBe(true)
  })

  it('does not mark a DM document capture-only', () => {
    const { adapter } = build()
    const msg = adapter.parseIncoming({
      update_id: 902,
      message: {
        message_id: 702,
        from: { id: 42, first_name: 'Alice' },
        chat: { id: 42, type: 'private' },
        date: 1700000000,
        document: { file_id: 'doc-2', mime_type: 'text/markdown', file_name: 'notes.md' },
      },
    })
    expect(msg!.captureOnly).toBeUndefined()
  })

  it('captures rather than drops media sent alongside a /ask aimed at another bot', () => {
    const { adapter } = build()
    const msg = adapter.parseIncoming(groupDoc({
      caption: '/ask@otherbot summarize',
      caption_entities: [{ type: 'bot_command', offset: 0, length: 14 }],
    }))
    expect(msg!.captureOnly).toBe(true)
  })

  it('drops a /ask aimed at another bot when it carries no media', () => {
    const { adapter } = build()
    expect(adapter.parseIncoming({
      update_id: 903,
      message: {
        message_id: 703,
        from: { id: 42, first_name: 'Alice' },
        chat: { id: -100, type: 'supergroup' },
        date: 1700000000,
        text: '/ask@otherbot summarize',
        entities: [{ type: 'bot_command', offset: 0, length: 14 }],
      },
    })).toBeNull()
  })
})

// ── Capture-only in a group shared by several BYO bots ─────────
//
// Regression cover for 2026-08-11. Telegram delivers every group message to
// every bot in the group. A workspace running one BYO bot per assistant, all
// added to one topic-organized supergroup, therefore had all eight bots take
// the capture-only exit for a CSV dropped in ONE topic: eight workspace-file
// copies of the same upload and seven stray "Filed" replies from assistants
// nobody addressed. The per-topic `requireMention` overrides are the user's
// own statement of topic ownership, so a topic-bound bot outside its topics
// keeps the pre-2026-08-07 drop. See adapter-pattern.md → "Unaddressed group
// media" → "Several bots in one group".

describe('[COMP:channels/telegram] capture-only with several bots in one group', () => {
  const CHAT_ID = -1004393075094

  const build = (overrides: Array<{ chatId: string; topicId?: number | null }>) =>
    createTelegramAdapter({
      token: 'test-token',
      botUsername: 'gymbro_bot',
      onMessage: vi.fn(),
      config: { requireMention: { default: true, overrides } },
    })

  const topicDoc = (topicId: number, extra: Record<string, unknown> = {}) => ({
    update_id: 910,
    message: {
      message_id: 710,
      from: { id: 42, first_name: 'Alice' },
      chat: { id: CHAT_ID, type: 'supergroup', is_forum: true },
      message_thread_id: topicId,
      date: 1700000000,
      document: { file_id: 'doc-csv', mime_type: 'text/csv', file_name: 'strong_workouts.csv', file_size: 254_159 },
      ...extra,
    },
  })

  it('drops an uncaptioned document posted in a topic this bot does not own', () => {
    const adapter = build([{ chatId: String(CHAT_ID), topicId: 222 }])
    expect(adapter.parseIncoming(topicDoc(37))).toBeNull()
  })

  it('answers normally for a document in the topic this bot owns', () => {
    const adapter = build([{ chatId: String(CHAT_ID), topicId: 222 }])
    const msg = adapter.parseIncoming(topicDoc(222))
    expect(msg).not.toBeNull()
    expect(msg!.captureOnly).toBeUndefined()
    expect(msg!.mediaName).toBe('strong_workouts.csv')
  })

  it('still captures when the bot holds no override for this chat', () => {
    // The 2026-08-07 shape: one bot in the group, no topic binding. Its
    // overrides name a different chat entirely, so it is not topic-bound here.
    const adapter = build([{ chatId: '-100999', topicId: 5 }])
    expect(adapter.parseIncoming(topicDoc(37))!.captureOnly).toBe(true)
  })

  it('still captures when the bot claims the whole chat (topicId null)', () => {
    const adapter = build([{ chatId: String(CHAT_ID), topicId: null }])
    // A whole-chat override inverts requireMention to false, so the message is
    // addressed outright rather than capture-only — either way, never dropped.
    const msg = adapter.parseIncoming(topicDoc(37))
    expect(msg).not.toBeNull()
    expect(msg!.mediaName).toBe('strong_workouts.csv')
  })

  it('still answers an explicit mention inside another bot\'s topic', () => {
    const adapter = build([{ chatId: String(CHAT_ID), topicId: 222 }])
    const msg = adapter.parseIncoming(topicDoc(37, {
      caption: '@gymbro_bot read this',
      caption_entities: [{ type: 'mention', offset: 0, length: 11 }],
    }))
    expect(msg).not.toBeNull()
    expect(msg!.captureOnly).toBeUndefined()
    expect(msg!.isMentioned).toBe(true)
  })

  it('drops another topic\'s text even when the bot normalizes passive room posts', () => {
    // Regression: the room path set `normalizePassive`, which skipped the
    // sibling-topic drop, so every topic-bound bot in the group turned "hi" in
    // one topic into a room post and posted its own room disclosure there.
    const adapter = createTelegramAdapter({
      token: 'test-token',
      botUsername: 'gymbro_bot',
      onMessage: vi.fn(),
      config: { normalizePassive: true, requireMention: { default: true, overrides: [{ chatId: String(CHAT_ID), topicId: 222 }] } },
    })
    const text = (topicId: number) => ({
      update_id: 912,
      message: {
        message_id: 712,
        from: { id: 42, first_name: 'Alice' },
        chat: { id: CHAT_ID, type: 'supergroup', is_forum: true },
        message_thread_id: topicId,
        date: 1700000000,
        text: 'hi',
      },
    })
    expect(adapter.parseIncoming(text(37))).toBeNull()
    expect(adapter.parseIncoming(text(222))).not.toBeNull()
  })

  it('drops the General topic of a forum chat where the bot is topic-bound', () => {
    // Deliberate: no `message_thread_id` means the General topic, which no
    // topic-bound bot claims. Documented in adapter-pattern.md.
    const adapter = build([{ chatId: String(CHAT_ID), topicId: 222 }])
    expect(adapter.parseIncoming({
      update_id: 911,
      message: {
        message_id: 711,
        from: { id: 42, first_name: 'Alice' },
        chat: { id: CHAT_ID, type: 'supergroup', is_forum: true },
        date: 1700000000,
        document: { file_id: 'doc-csv', mime_type: 'text/csv', file_name: 'strong_workouts.csv' },
      },
    })).toBeNull()
  })
})

describe('[COMP:channels/telegram] media group (album) merge', () => {
  const ALBUM_FILES = [
    { file_id: 'f1', mime_type: 'text/markdown', file_name: 'Cloud_Startup_Programs_Guide.md', file_size: 4_198 },
    { file_id: 'f2', mime_type: 'text/markdown', file_name: 'Cyberport CCMF HK Fund.md', file_size: 10_547 },
    { file_id: 'f3', mime_type: 'text/markdown', file_name: 'HKSTP Ideation.md', file_size: 12_390 },
    { file_id: 'f4', mime_type: 'text/markdown', file_name: 'PolyU Micro Fund.md', file_size: 18_841 },
  ]

  const sendAlbum = (
    adapter: ReturnType<typeof createTelegramAdapter>,
    opts: { chatType?: string; captionOn?: number } = {},
  ) => {
    ALBUM_FILES.forEach((doc, i) => {
      const captioned = opts.captionOn === i
      adapter.handleWebhook({
        update_id: 1000 + i,
        message: {
          message_id: 800 + i,
          from: { id: 42, first_name: 'Alice' },
          chat: { id: -100, type: opts.chatType ?? 'supergroup' },
          date: 1700000000,
          media_group_id: 'album-1',
          document: doc,
          ...(captioned
            ? { caption: '@testbot read these', caption_entities: [{ type: 'mention', offset: 0, length: 8 }] }
            : {}),
        },
      })
    })
  }

  const build = () => {
    const onMessage = vi.fn()
    return {
      onMessage,
      adapter: createTelegramAdapter({ token: 'test-token', botUsername: 'testbot', onMessage }),
    }
  }

  it('delivers every album member, not just the first', async () => {
    vi.useFakeTimers()
    try {
      const { adapter, onMessage } = build()
      sendAlbum(adapter, { captionOn: 0 })
      expect(onMessage).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(600)

      expect(onMessage).toHaveBeenCalledTimes(1)
      const merged = onMessage.mock.calls[0][0]
      expect(merged.files).toHaveLength(4)
      expect(merged.files.map((f: { name: string }) => f.name)).toEqual(
        ALBUM_FILES.map((f) => f.file_name),
      )
      expect(merged.files[3].sizeBytes).toBe(18_841)
    } finally {
      vi.useRealTimers()
    }
  })

  it('clears the single-media fields so one file cannot pass for the album', async () => {
    vi.useFakeTimers()
    try {
      const { adapter, onMessage } = build()
      sendAlbum(adapter, { captionOn: 0 })
      await vi.advanceTimersByTimeAsync(600)

      const merged = onMessage.mock.calls[0][0]
      expect(merged.mediaUrl).toBeUndefined()
      expect(merged.mediaType).toBeUndefined()
      expect(merged.mediaName).toBeUndefined()
      expect(merged.mediaSizeBytes).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('treats the album as addressed when the caption rides a later member', async () => {
    vi.useFakeTimers()
    try {
      const { adapter, onMessage } = build()
      sendAlbum(adapter, { captionOn: 2 })
      await vi.advanceTimersByTimeAsync(600)

      const merged = onMessage.mock.calls[0][0]
      expect(merged.captureOnly).toBeUndefined()
      expect(merged.isMentioned).toBe(true)
      expect(merged.files).toHaveLength(4)
    } finally {
      vi.useRealTimers()
    }
  })

  it('delivers an uncaptioned group album as capture-only instead of dropping it', async () => {
    vi.useFakeTimers()
    try {
      const { adapter, onMessage } = build()
      sendAlbum(adapter)
      await vi.advanceTimersByTimeAsync(600)

      expect(onMessage).toHaveBeenCalledTimes(1)
      const merged = onMessage.mock.calls[0][0]
      expect(merged.captureOnly).toBe(true)
      expect(merged.files).toHaveLength(4)
    } finally {
      vi.useRealTimers()
    }
  })

  it('merges a DM album without marking it capture-only', async () => {
    vi.useFakeTimers()
    try {
      const { adapter, onMessage } = build()
      sendAlbum(adapter, { chatType: 'private' })
      await vi.advanceTimersByTimeAsync(600)

      const merged = onMessage.mock.calls[0][0]
      expect(merged.captureOnly).toBeUndefined()
      expect(merged.files).toHaveLength(4)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('Telegram passive normalization mode', () => {
  const message = { message_id: 10, date: 1700000000, from: { id: 42, first_name: 'User' }, chat: { id: -100, type: 'supergroup' }, text: 'room chatter' }
  const normal = createTelegramAdapter({ token: 'token', botUsername: 'bot' })
  const passive = createTelegramAdapter({ token: 'token', botUsername: 'bot', config: { normalizePassive: true } })
  it.each([
    message,
    { ...message, text: undefined, photo: [{ file_id: 'photo', width: 1, height: 1 }] },
    { ...message, chat: { id: -100, type: 'channel' }, from: undefined },
  ])('normalizes passive text, media and posts without altering reply defaults', msg => {
    expect(normal.parseIncoming({ message: msg })).toBeNull()
    expect(passive.parseIncoming({ message: msg })).toMatchObject({ messageId: '10', timestamp: 1700000000000 })
  })
  it('keeps self/service/automatic-forward/callback exclusions', () => {
    for (const msg of [
      { ...message, from: { id: 1, is_bot: true } },
      { ...message, is_automatic_forward: true },
      { ...message, new_chat_members: [{ id: 1 }] },
    ]) expect(passive.parseIncoming({ message: msg })).toBeNull()
    expect(passive.parseIncoming({ callback_query: { message } })).toBeNull()
    expect(passive.parseIncoming({ message: { text: 'invalid' } })).toBeNull()
    expect(passive.parseIncoming({ message: { ...message, from: undefined } })).toBeNull()
    expect(passive.parseIncoming(null)).toBeNull()
  })
})

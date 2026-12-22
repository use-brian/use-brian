import { describe, expect, it, vi } from 'vitest'
import type { FeishuChannelFactory } from '../client.js'
import {
  createFeishuApi,
  FeishuApiError,
  feishuDomainForBrand,
  validateFeishuCredentials,
} from '../client.js'
import { sendPermission } from '../permissions.js'
import { copy, toolActivity, toolTimeline } from '../presentation.js'
import { FeishuTurnCard } from '../turn-card.js'
import { sdkTransport } from './sdk-transport.js'

function fakeFactory(response: unknown = {
  code: 0,
  bot: { open_id: 'ou_bot', app_name: 'Brian' },
}) {
  const channel = {
    send: vi.fn(async () => ({ messageId: 'om_sent' })),
    editMessage: vi.fn(async () => {}),
    addReaction: vi.fn(async () => 'reaction_1'),
    removeReactionByEmoji: vi.fn(async () => true),
    fetchMessage: vi.fn(async () => ({ chatId: 'oc_chat' })),
    downloadResourceWithMeta: vi.fn(async () => ({
      buffer: Buffer.from('hello'),
      contentType: 'text/plain',
    })),
    rawClient: {
      request: vi.fn(async () => response),
      im: { v1: { message: {
        update: vi.fn(async () => ({ code: 0, msg: 'ok' })),
        patch: vi.fn(async () => ({ code: 0 })),
        delete: vi.fn(async () => ({ code: 0 })),
      } } },
    },
  }
  const factory = vi.fn(() => channel) as unknown as FeishuChannelFactory
  return { factory, channel }
}

describe('[COMP:channels/feishu] reply context', () => {
  const target = { chatId: 'oc_chat', messageId: 'om_post', rootId: 'om_post', threadId: 'omt_thread', botOpenId: 'ou_bot' }
  const post = {
    chat_id: 'oc_chat', message_id: 'om_post', deleted: false,
    sender: { id_type: 'app_id', sender_type: 'app', id: 'cli_app' },
    msg_type: 'text', body: { content: JSON.stringify({ text: 'Moonstone' }) },
  }

  it('uses the receiving Lark app and reads only the named post through the real SDK', async () => {
    const { factory, request } = sdkTransport()
    request.mockResolvedValueOnce({ code: 0, data: { items: [post] } })
    const api = createFeishuApi({ appId: 'cli_app', appSecret: 'secret', brand: 'lark' }, factory)
    expect(await api.readBotPost(target)).toBe('Moonstone')
    expect(request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      url: 'https://open.larksuite.com/open-apis/im/v1/messages/om_post',
    }))
  })

  it('extracts a visible title and review link without image or action metadata', async () => {
    const body = { content: JSON.stringify({ title: '月石 | 第八集', content: [[
      { tag: 'a', text: 'Review', href: 'https://example.org/watch' }, { tag: 'img', image_key: 'private' },
    ]] }) }
    const { factory } = fakeFactory({ code: 0, data: { items: [{ ...post, msg_type: 'post', body,
      sender: { id_type: 'open_id', sender_type: 'app', id: 'ou_bot' } }] } })
    const api = createFeishuApi({ appId: 'cli_app', appSecret: 'secret', brand: 'feishu' }, factory)
    expect(await api.readBotPost(target)).toBe('月石 | 第八集\n[Review](https://example.org/watch)')
  })

  it.each([
    { chat_id: 'oc_unrelated' }, { message_id: 'om_wrong' }, { deleted: true },
    { root_id: 'om_other' }, { thread_id: 'omt_other' }, { msg_type: 'interactive' },
    { sender: { ...post.sender, id: 'cli_other' } }, { sender: { ...post.sender, sender_type: 'user' } },
    { body: { content: 'malformed' } },
  ])('rejects unverifiable or unsupported posts (%o)', async override => {
    const { factory } = fakeFactory({ code: 0, data: { items: [{ ...post, ...override }] } })
    const api = createFeishuApi({ appId: 'cli_app', appSecret: 'secret', brand: 'feishu' }, factory)
    expect(await api.readBotPost(target)).toBeNull()
  })
})

describe('[COMP:channels/feishu] protected REST dispatch', () => {
  const target = { replyTo: 'om_original', replyInThread: true }
  const credentials = { appId: 'cli_test', appSecret: 'test', brand: 'feishu' } as const

  it('keeps native format fallback on the same recipient and rejects a lost topic', async () => {
    const { factory, request } = sdkTransport()
    const assertCurrent = vi.fn(async () => {})
    const api = createFeishuApi(credentials, factory, { ...target, assertCurrent })
    request.mockRejectedValueOnce({ response: { status: 400, data: { code: 230001 } } })
    await expect(api.send('oc_chat', { markdown: 'answer' }, target)).resolves.toEqual({ messageId: 'om_reply' })
    expect(request.mock.calls.map(([call]) => [new URL(call.url).pathname, call.data])).toEqual([
      ['/open-apis/im/v1/messages/om_original/reply', expect.objectContaining({ msg_type: 'post', reply_in_thread: true })],
      ['/open-apis/im/v1/messages/om_original/reply', expect.objectContaining({ msg_type: 'text', reply_in_thread: true })],
    ])
    expect(assertCurrent).toHaveBeenCalledTimes(2)

    request.mockClear()
    request.mockRejectedValueOnce({ response: { status: 404, data: { code: 230020 } } })
    await expect(api.send('oc_chat', { markdown: 'answer' }, target)).rejects.toThrow('Feishu reply target changed')
    expect(request).toHaveBeenCalledOnce()
  })

  it('checks each attachment request after the approved file upload', async () => {
    const { factory, request } = sdkTransport()
    const revoked = new Error('delivery authorization changed')
    const assertCurrent = vi.fn(async () => {}).mockResolvedValueOnce(undefined).mockRejectedValueOnce(revoked)
    request.mockResolvedValueOnce({ code: 0, data: { file_key: 'file_uploaded' } })
    const api = createFeishuApi(credentials, factory, { ...target, assertCurrent })

    await expect(api.send('oc_chat', { file: { source: Buffer.from('file'), fileName: 'note.txt' } }, target)).rejects.toBe(revoked)
    expect(request.mock.calls.map(([call]) => new URL(call.url).pathname)).toEqual(['/open-apis/im/v1/files'])
    expect(assertCurrent).toHaveBeenCalledTimes(2)
  })

  const permission = { toolName: 'tool', toolCallId: 'call', serverName: 'server', description: 'details', input: {} }

  it('keeps all large permission details in bounded posts and retires them with the one prompt', async () => {
    const { factory, request } = sdkTransport()
    const api = createFeishuApi(credentials, factory, { ...target, assertCurrent: async () => {} })
    const body = '星'.repeat(2999) + '🌟\n' + '月'.repeat(9100)
    for (let i = 0; i < 6; i++) request.mockResolvedValueOnce({ code: 0, data: { message_id: `om_${i}` } })
    const prompt = await sendPermission(api, 'oc_chat', target, { ...permission, displayLines: [body] })
    expect(prompt.messageId).toBe('om_5')
    const messages = request.mock.calls.map(([call]) => call.data as { msg_type: string; content: string })
    expect(messages.map(m => m.msg_type)).toEqual(['post', 'post', 'post', 'post', 'post', 'interactive'])
    expect(messages.every(m => Buffer.byteLength(m.content) < 30_000)).toBe(true)
    expect(messages.slice(0, -1).map(m => JSON.parse(m.content).zh_cn.content[0][0].text).join('')).toBe(body)
    await prompt.retire()
    expect(request.mock.calls.filter(([call]) => call.method.toUpperCase() === 'DELETE')
      .map(([call]) => call.url.split('/').at(-1)).sort()).toEqual(['om_0', 'om_1', 'om_2', 'om_3', 'om_4', 'om_5'])
  })

  it('checks the original recipient on recall and a provider-denied recall fallback', async () => {
    const { factory, request } = sdkTransport()
    const assertCurrent = vi.fn(async () => {})
    const api = createFeishuApi(credentials, factory, { ...target, assertCurrent })
    request.mockResolvedValueOnce({ code: 0, data: { message_id: 'om_permission' } })
    const prompt = await sendPermission(api, 'oc_chat', target, permission)
    request.mockResolvedValueOnce({ code: 99991672 })
    await prompt.retire()
    expect(request.mock.calls.map(([call]) => [call.method.toUpperCase(), new URL(call.url).pathname])).toEqual([
      ['POST', '/open-apis/im/v1/messages/om_original/reply'],
      ['DELETE', '/open-apis/im/v1/messages/om_permission'],
      ['PATCH', '/open-apis/im/v1/messages/om_permission'],
    ])
    expect(assertCurrent).toHaveBeenCalledTimes(3)
    const sent = JSON.parse((request.mock.calls[0][0].data as { content: string }).content)
    expect(sent.config.update_multi).toBe(true)
    const updated = JSON.parse((request.mock.calls[2][0].data as { content: string }).content)
    expect(updated.config.update_multi).toBe(true)
    expect(updated.elements).toEqual([{ tag: 'markdown', content: copy.closed.en_us, i18n_content: copy.closed }])
  })

  it('keeps multilingual CardKit progress out of the single-string answer stream', async () => {
    vi.useFakeTimers()
    try {
      const { factory, request } = sdkTransport()
      request.mockResolvedValueOnce({ code: 0, data: { card_id: 'card_progress' } })
      const api = createFeishuApi(credentials, factory, { ...target, assertCurrent: vi.fn() })
      const card = await FeishuTurnCard.open(api, 'oc_chat', copy.thinking, target)
      card!.status(toolTimeline([{ label: toolActivity('webSearch', { query: 'café' }), done: false }]))
      await vi.advanceTimersByTimeAsync(600)
      await card!.finish('Original answer')
      const calls = request.mock.calls.map(([call]) => call)
      const initial = JSON.parse((calls[0].data as { data: string }).data)
      expect(initial.config.summary.i18n_content).toMatchObject({ zh_cn: '正在思考…', ja_jp: '考えています…' })
      const snapshot = JSON.parse((calls[2].data as { card: { data: string } }).card.data)
      expect(snapshot.config.streaming_mode).toBe(true)
      expect(snapshot.body.elements[0].i18n_content).toEqual({
        en_us: '⏳ Searching "café"', zh_cn: '⏳ 搜索网页 · café', zh_tw: '⏳ 搜尋網頁 · café',
        zh_hk: '⏳ 搜尋網頁 · café', ja_jp: '⏳ ウェブ検索 · café',
      })
      expect(calls[3]).toMatchObject({ url: expect.stringMatching(/elements\/turn\/content$/),
        data: { content: 'Original answer', sequence: 2 } })
      const final = JSON.parse((calls[4].data as { card: { data: string } }).card.data)
      expect(final.body.elements).toEqual([{ tag: 'markdown', element_id: 'turn', content: 'Original answer' }])
      expect(final.config.streaming_mode).toBe(false)
    } finally { vi.useRealTimers() }
  })

  it('checks a queued CardKit update after permission changes', async () => {
    vi.useFakeTimers()
    try {
      const { factory, request } = sdkTransport()
      const assertCurrent = vi.fn(async () => {})
      request.mockResolvedValueOnce({ code: 0, data: { card_id: 'card_progress' } })
      const api = createFeishuApi(credentials, factory, { ...target, assertCurrent })
      const card = await FeishuTurnCard.open(api, 'oc_chat', 'Thinking...', target)
      expect(card?.messageId).toBe('om_reply')
      card?.status('Running a protected read')
      assertCurrent.mockRejectedValue(new Error('delivery authorization changed'))

      await vi.advanceTimersByTimeAsync(600)

      expect(assertCurrent).toHaveBeenCalledTimes(3)
      expect(request.mock.calls.map(([call]) => new URL(call.url).pathname)).toEqual([
        '/open-apis/cardkit/v1/cards', '/open-apis/im/v1/messages/om_original/reply',
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it('checks each native SDK chunk in the provider-approved reply chain', async () => {
    const { factory, request } = sdkTransport()
    const revoked = new Error('delivery authorization changed')
    const assertCurrent = vi.fn(async () => {}).mockResolvedValueOnce(undefined).mockRejectedValueOnce(revoked)
    const api = createFeishuApi(credentials, factory, { ...target, assertCurrent })

    await expect(api.send('oc_chat', { text: 'a'.repeat(20_000) }, target)).rejects.toBe(revoked)
    expect(request.mock.calls.map(([call]) => new URL(call.url).pathname)).toEqual([
      '/open-apis/im/v1/messages/om_original/reply',
    ])
    expect(assertCurrent).toHaveBeenCalledTimes(2)
  })
})

describe('[COMP:channels/feishu] official SDK client', () => {
  it('creates, streams and finalizes a CardKit entity with explicit sequences and thread identity', async () => {
    const { factory, channel } = fakeFactory({ code: 0, data: { card_id: 'card_1' } })
    const api = createFeishuApi({ appId: 'cli', appSecret: 's', brand: 'feishu' }, factory)
    const result = await api.streamingCards!.open('oc_chat', 'Thinking...', { replyTo: 'om_current', replyInThread: true })
    expect(result).toEqual({ cardId: 'card_1', messageId: 'om_sent' })
    expect(channel.send).toHaveBeenCalledWith('oc_chat', { cardId: 'card_1' }, { replyTo: 'om_current', replyInThread: true })
    await api.streamingCards!.update('card_1', '✓ Task saved', 1)
    await api.streamingCards!.finish('card_1', '**Done**', 2)
    const calls = channel.rawClient.request.mock.calls as unknown as Array<[{
      url: string; method: string; data: Record<string, any>
    }]>
    expect(JSON.parse(calls[0][0].data.data).config.streaming_mode).toBe(true)
    expect(calls[1][0]).toMatchObject({ method: 'PUT', url: '/open-apis/cardkit/v1/cards/card_1/elements/turn/content', data: { content: '✓ Task saved', sequence: 1 } })
    const final = JSON.parse(calls[2][0].data.card.data)
    expect(final.config).toEqual({ streaming_mode: false, summary: { content: '**Done**' } })
    expect(final.body.elements[0].content).toBe('**Done**')
    expect(calls[2][0].data.sequence).toBe(2)
  })

  it('rejects nonzero CardKit responses so the route can deliver its fallback', async () => {
    const { factory } = fakeFactory({ code: 99991672, msg: 'Access denied' })
    const api = createFeishuApi({ appId: 'cli', appSecret: 's', brand: 'lark' }, factory)
    await expect(api.streamingCards!.open('oc_chat', 'Thinking...')).rejects.toMatchObject({ name: 'FeishuApiError', providerCode: 99991672 })
    await expect(api.streamingCards!.finish('card_1', 'Done', 1)).rejects.toMatchObject({ name: 'FeishuApiError', operation: 'finish_streaming_card' })
  })

  it('uses a closed brand-to-domain mapping', () => {
    expect(feishuDomainForBrand('feishu')).toBe('https://open.feishu.cn')
    expect(feishuDomainForBrand('lark')).toBe('https://open.larksuite.com')
  })

  it('creates an outbound-only SDK client without a WebSocket', async () => {
    const { factory, channel } = fakeFactory()
    const api = createFeishuApi({
      appId: 'cli_app',
      appSecret: 'secret',
      brand: 'lark',
    }, factory)

    await expect(api.send('oc_chat', { markdown: 'hello' }, {
      replyTo: 'om_parent',
      replyInThread: true,
    })).resolves.toEqual({ messageId: 'om_sent' })
    expect(factory).toHaveBeenCalledWith({
      appId: 'cli_app',
      appSecret: 'secret',
      domain: 'https://open.larksuite.com',
      transport: 'webhook',
      httpTimeoutMs: 15_000,
      source: 'use-brian',
    })
    expect(channel.send).toHaveBeenCalledWith('oc_chat', { markdown: 'hello' }, {
      replyTo: 'om_parent',
      replyInThread: true,
    })
  })

  it('sends rich-text edits through the typed message update API', async () => {
    const { factory, channel } = fakeFactory()
    const api = createFeishuApi({ appId: 'cli', appSecret: 's', brand: 'feishu' }, factory)

    await api.editPost('om_status', '**Formatted answer**')

    expect(channel.rawClient.im.v1.message.update).toHaveBeenCalledWith({
      path: { message_id: 'om_status' },
      data: {
        msg_type: 'post',
        content: JSON.stringify({
          zh_cn: { title: '', content: [[{ tag: 'md', text: '**Formatted answer**' }]] },
        }),
      },
    })
  })

  it('surfaces a rejected rich-text edit as a sanitized provider error', async () => {
    const { factory, channel } = fakeFactory()
    channel.rawClient.im.v1.message.update.mockResolvedValueOnce({
      code: 230001,
      msg: 'Message cannot be edited',
    })
    const api = createFeishuApi({ appId: 'cli', appSecret: 's', brand: 'feishu' }, factory)

    await expect(api.editPost('om_status', '**Answer**')).rejects.toMatchObject({
      name: 'FeishuApiError',
      operation: 'edit_post',
      providerCode: 230001,
      message: 'Message cannot be edited',
    })
  })

  it('forwards plain edits, cards, recall, reactions, message lookup, and resource downloads', async () => {
    const { factory, channel } = fakeFactory()
    const api = createFeishuApi({ appId: 'cli', appSecret: 's', brand: 'feishu' }, factory)
    await api.editMessage('om_1', 'updated')
    await api.updateCard('om_2', { elements: [] })
    await api.recallMessage('om_3')
    await api.addReaction('om_4', 'EYES')
    await api.removeReactionByEmoji('om_4', 'EYES')
    const chatId = await api.getMessageChatId('om_4')
    const downloaded = await api.downloadResource('om_5', 'file_1', 'file')

    expect(channel.editMessage).toHaveBeenCalledWith('om_1', 'updated')
    expect(channel.rawClient.im.v1.message.patch).toHaveBeenCalledWith({
      path: { message_id: 'om_2' }, data: { content: JSON.stringify({ elements: [] }) },
    })
    expect(channel.rawClient.im.v1.message.delete).toHaveBeenCalledWith({ path: { message_id: 'om_3' } })
    expect(channel.addReaction).toHaveBeenCalledWith('om_4', 'EYES')
    expect(channel.removeReactionByEmoji).toHaveBeenCalledWith('om_4', 'EYES')
    expect(channel.fetchMessage).toHaveBeenCalledWith('om_4')
    expect(chatId).toBe('oc_chat')
    expect(new TextDecoder().decode(downloaded.data)).toBe('hello')
    expect(downloaded.contentType).toBe('text/plain')
  })

  it('resolves an open_id to a normalized email through the Contact API', async () => {
    const { factory, channel } = fakeFactory({
      code: 0,
      data: { user: { email: 'Member@Company.Example', name: 'Workspace Member' } },
    })
    const api = createFeishuApi({ appId: 'cli', appSecret: 's', brand: 'feishu' }, factory)

    await expect(api.getUserProfile('ou_sender')).resolves.toEqual({
      email: 'member@company.example',
      displayName: 'Workspace Member',
    })
    expect(channel.rawClient.request).toHaveBeenCalledWith({
      url: '/open-apis/contact/v3/users/ou_sender?user_id_type=open_id',
      method: 'GET',
    })
  })

  it('surfaces a Contact API permission refusal as a sanitized provider error', async () => {
    const { factory } = fakeFactory({ code: 99991672, msg: 'Access denied' })
    const api = createFeishuApi({ appId: 'cli', appSecret: 's', brand: 'lark' }, factory)
    await expect(api.getUserProfile('ou_sender')).rejects.toMatchObject({
      name: 'FeishuApiError',
      operation: 'fetch_user_profile',
      providerCode: 99991672,
      message: 'Access denied',
    })
  })

  it('rethrows rejected SDK calls without credential-bearing request state', async () => {
    const { factory, channel } = fakeFactory()
    const transportError = Object.assign(new Error('Request failed with status code 400'), {
      config: {
        url: 'https://open.feishu.cn/open-apis/im/v1/messages/omt_topic/reply?tenant_access_token=query-secret',
        headers: { Authorization: 'Bearer header-secret' },
      },
      response: {
        status: 400,
        data: {
          code: 99992354,
          msg: 'open_message_id is invalid',
          log_id: '202609250001',
        },
      },
    })
    const rejected = Object.assign(new Error('open_message_id is invalid'), {
      name: 'LarkChannelError',
      code: 'format_error',
      cause: transportError,
      context: { to: 'oc_chat' },
    })
    channel.send.mockRejectedValueOnce(rejected)
    const api = createFeishuApi({ appId: 'cli', appSecret: 'app-secret', brand: 'feishu' }, factory)

    const error = await api.send('oc_chat', { text: 'hello' }, {
      replyTo: 'om_current',
      replyInThread: true,
    }).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(FeishuApiError)
    expect(error).toMatchObject({
      providerCode: 99992354,
      httpStatus: 400,
      logId: '202609250001',
      operation: 'send',
      endpoint: '/open-apis/im/v1/messages/:message_id/reply',
      message: 'open_message_id is invalid',
    })
    const serialized = JSON.stringify(error)
    expect(serialized).not.toContain('Authorization')
    expect(serialized).not.toContain('header-secret')
    expect(serialized).not.toContain('query-secret')
    expect(serialized).not.toContain('app-secret')
    expect(serialized).not.toContain('omt_topic')
    expect(serialized).toContain('99992354')
    expect(serialized).toContain('202609250001')
  })

  it('validates credentials with bot/v3/info and returns identity', async () => {
    const { factory, channel } = fakeFactory()
    await expect(validateFeishuCredentials({
      appId: 'cli',
      appSecret: 's',
      brand: 'feishu',
    }, factory)).resolves.toEqual({ botOpenId: 'ou_bot', botName: 'Brian' })
    expect(channel.rawClient.request).toHaveBeenCalledWith({
      url: '/open-apis/bot/v3/info',
      method: 'GET',
    })
  })

  it('rejects provider errors and malformed successful responses', async () => {
    await expect(validateFeishuCredentials(
      { appId: 'cli', appSecret: 'bad', brand: 'feishu' },
      fakeFactory({ code: 999, msg: 'invalid app secret' }).factory,
    )).rejects.toThrow('invalid app secret')

    await expect(validateFeishuCredentials(
      { appId: 'cli', appSecret: 'bad', brand: 'feishu' },
      fakeFactory({ code: 0, bot: {} }).factory,
    )).rejects.toThrow('bot.open_id')
  })
})

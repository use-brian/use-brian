/**
 * Official-SDK-backed Feishu/Lark REST client.
 *
 * The inbound WebSocket lives in apps/feishu-connector. This client is created
 * in the API process for validation and outbound delivery only; creating it
 * never opens a second event connection.
 *
 * [COMP:channels/feishu]
 */

import { createLarkChannel, LarkChannelError } from '@larksuite/channel'
import { z } from 'zod'
import { mapText, richPost as renderPost } from './presentation.js'
import type {
  FeishuApi,
  FeishuBrand,
  FeishuText,
  FeishuSendInput,
  FeishuSendOptions,
} from '@use-brian/channels'

export const FEISHU_API_DOMAINS: Readonly<Record<FeishuBrand, string>> = {
  feishu: 'https://open.feishu.cn',
  lark: 'https://open.larksuite.com',
}

export function feishuDomainForBrand(brand: FeishuBrand): string {
  return FEISHU_API_DOMAINS[brand]
}

export type FeishuAppCredentialsInput = {
  appId: string
  appSecret: string
  brand: FeishuBrand
}

type SdkChannel = {
  send(to: string, input: FeishuSendInput | { cardId: string }, opts?: FeishuSendOptions): Promise<{ messageId: string }>
  editMessage(messageId: string, text: string): Promise<void>
  addReaction(messageId: string, emojiType: string): Promise<string>
  removeReactionByEmoji(messageId: string, emojiType: string): Promise<boolean>
  fetchMessage(messageId: string): Promise<{ chatId: string } | undefined>
  downloadResourceWithMeta(
    messageId: string,
    fileKey: string,
    type: 'image' | 'file',
  ): Promise<{ buffer: Buffer; contentType?: string }>
  rawClient: {
    httpInstance?: FeishuHttpInstance
    im: { v1: { message: {
      delete(input: { path: { message_id: string } }): Promise<{ code?: number }>
      patch(input: { path: { message_id: string }; data: { content: string } }): Promise<{ code?: number }>
      update(input: {
        path: { message_id: string }
        data: { msg_type: 'post'; content: string }
      }): Promise<{ code?: number; msg?: string; log_id?: string }>
    } } }
    request(input: { url: string; method: 'GET' | 'POST' | 'PUT'; data?: unknown }): Promise<unknown>
  }
}

type FeishuHttpInstance = NonNullable<Parameters<typeof createLarkChannel>[0]['httpInstance']>

export type FeishuReplyDispatch = {
  replyTo: string
  replyInThread: boolean
  assertCurrent(): Promise<void>
  onProviderFailure?(): void
}

/** The SDK treats this as non-retryable. Preserve the original reason for Brian. */
class FeishuDispatchRefused extends LarkChannelError {
  readonly #refusal: unknown

  constructor(refusal: unknown) {
    super('permission_denied', 'Feishu delivery refused before provider dispatch')
    this.#refusal = refusal
  }

  get refusal(): unknown { return this.#refusal }
}

function guardReplyDispatch(channel: SdkChannel, domain: string, dispatch: FeishuReplyDispatch): void {
  const http = channel.rawClient.httpInstance
  if (!http) throw new Error('Feishu SDK REST transport is unavailable')
  const replyIds = new Set([dispatch.replyTo])
  const request: FeishuHttpInstance['request'] = async options => {
    const method = options.method?.toUpperCase() ?? 'GET'
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return http.request(options)
    const url = new URL(options.url ?? '', domain)
    const replyId = /^\/open-apis\/im\/v1\/messages\/([^/]+)\/reply$/.exec(url.pathname)?.[1]
    const isMessageCreate = method === 'POST' && url.pathname === '/open-apis/im/v1/messages'
    if (url.origin !== domain || isMessageCreate || replyId && (
      !replyIds.has(replyId) || asRecord(options.data)?.reply_in_thread !== dispatch.replyInThread
    )) throw new FeishuDispatchRefused(new Error('Feishu reply target changed'))

    try {
      await dispatch.assertCurrent()
    } catch (error) {
      throw new FeishuDispatchRefused(error)
    }
    const response = await http.request(options).catch(error => {
      dispatch.onProviderFailure?.()
      throw error
    })
    const body = asRecord(response)
    if (typeof body?.code === 'number' && body.code !== 0) dispatch.onProviderFailure?.()
    const messageId = asRecord(body?.data)?.message_id
    // The SDK chains split messages from the accepted previous reply. Every
    // chain member still starts at the exact inbound message for this turn.
    if (replyId && body?.code === 0 && typeof messageId === 'string') replyIds.add(messageId)
    return response
  }
  // The official SDK's handwritten and generated APIs share this per-client
  // transport. Delegate to the existing HTTP instance for timeouts and uploads.
  channel.rawClient.httpInstance = {
    request,
    get: (url, options) => http.get(url, options),
    head: (url, options) => http.head(url, options),
    options: (url, options) => http.options(url, options),
    post: (url, data, options) => request({ ...options, url, data, method: 'POST' }),
    put: (url, data, options) => request({ ...options, url, data, method: 'PUT' }),
    patch: (url, data, options) => request({ ...options, url, data, method: 'PATCH' }),
    delete: (url, options) => request({ ...options, url, method: 'DELETE' }),
  }
}

export type FeishuChannelFactory = (options: {
  appId: string
  appSecret: string
  domain: string
  transport: 'webhook'
  httpTimeoutMs: number
  source: string
}) => SdkChannel

const defaultFactory: FeishuChannelFactory = (options) => createLarkChannel(options) as SdkChannel

type UnknownRecord = Record<string, unknown>

export type FeishuApiErrorDetails = {
  name: 'FeishuApiError'
  message: string
  operation: string
  endpoint: string
  providerCode?: number | string
  httpStatus?: number
  logId?: string
}

function asRecord(value: unknown): UnknownRecord | undefined {
  return value !== null && typeof value === 'object'
    ? value as UnknownRecord
    : undefined
}

function errorChain(error: unknown): UnknownRecord[] {
  const chain: UnknownRecord[] = []
  let current = asRecord(error)
  const seen = new Set<UnknownRecord>()
  while (current && chain.length < 4 && !seen.has(current)) {
    seen.add(current)
    chain.push(current)
    current = asRecord(current.cause)
  }
  return chain
}

function safeErrorMessage(value: unknown): string {
  const source = typeof value === 'string' && value.trim()
    ? value.trim()
    : 'Feishu API request failed'
  return source
    .replace(/\b(Bearer|Basic)\s+[^\s,;]+/gi, '$1 [REDACTED]')
    .replace(
      /\b(authorization|cookie|app[_-]?secret|access[_-]?token|refresh[_-]?token)\b\s*[:=]\s*["']?[^\s,"'}]+/gi,
      '$1=[REDACTED]',
    )
    .replace(
      /([?&](?:access_token|tenant_access_token|app_secret)=)[^&#\s]+/gi,
      '$1[REDACTED]',
    )
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, 500)
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function detailsFromSdkError(
  error: unknown,
  operation: string,
  endpoint: string,
): FeishuApiErrorDetails {
  const chain = errorChain(error)
  let providerCode: number | string | undefined
  let classifiedCode: string | undefined
  let httpStatus: number | undefined
  let logId: string | undefined
  let providerMessage: string | undefined
  let fallbackMessage: string | undefined

  for (const item of chain) {
    const response = asRecord(item.response)
    const data = asRecord(response?.data) ?? asRecord(item.data)
    const nested = asRecord(data?.error)
    const headers = asRecord(response?.headers)

    providerCode ??= numberValue(data?.code)
      ?? stringValue(data?.code)
    classifiedCode ??= typeof item.code === 'string' && !/^E[A-Z]+$/.test(item.code)
      ? item.code
      : undefined
    httpStatus ??= numberValue(response?.status) ?? numberValue(item.status)
    logId ??= stringValue(data?.log_id)
      ?? stringValue(nested?.log_id)
      ?? stringValue(headers?.['x-tt-logid'])
      ?? stringValue(headers?.['x-tt-log-id'])
    providerMessage ??= stringValue(data?.msg)
      ?? stringValue(data?.message)
    fallbackMessage ??= stringValue(item.message)
  }

  providerCode ??= classifiedCode

  return {
    name: 'FeishuApiError',
    message: safeErrorMessage(providerMessage ?? fallbackMessage),
    operation,
    endpoint,
    ...(providerCode !== undefined ? { providerCode } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(logId !== undefined ? { logId: safeErrorMessage(logId) } : {}),
  }
}

/**
 * Credential-free replacement for SDK/Axios errors. The original error is
 * deliberately not retained as `cause`: it can carry Authorization headers,
 * app tokens, and the complete request config.
 */
export class FeishuApiError extends Error {
  readonly operation: string
  readonly endpoint: string
  readonly providerCode?: number | string
  readonly httpStatus?: number
  readonly logId?: string

  constructor(error: unknown, operation: string, endpoint: string) {
    const details = detailsFromSdkError(error, operation, endpoint)
    super(details.message)
    this.name = details.name
    this.operation = details.operation
    this.endpoint = details.endpoint
    this.providerCode = details.providerCode
    this.httpStatus = details.httpStatus
    this.logId = details.logId
  }

  toJSON(): FeishuApiErrorDetails {
    return {
      name: 'FeishuApiError',
      message: this.message,
      operation: this.operation,
      endpoint: this.endpoint,
      ...(this.providerCode !== undefined ? { providerCode: this.providerCode } : {}),
      ...(this.httpStatus !== undefined ? { httpStatus: this.httpStatus } : {}),
      ...(this.logId !== undefined ? { logId: this.logId } : {}),
    }
  }
}

export const FEISHU_PERMISSION_DENIED = '99991672'

/** Provider codes can be logged without including the SDK's message or request. */
export function feishuProviderErrorCode(error: unknown): string | undefined {
  if (!(error instanceof FeishuApiError) || error.providerCode === undefined) return undefined
  const code = String(error.providerCode)
  return /^[a-z0-9_-]{1,40}$/i.test(code) ? code : undefined
}

async function callFeishuSdk<T>(
  operation: string,
  endpoint: string,
  call: () => Promise<T>,
): Promise<T> {
  try {
    return await call()
  } catch (error) {
    const refusal = errorChain(error).find(item => item instanceof FeishuDispatchRefused)
    if (refusal instanceof FeishuDispatchRefused) throw refusal.refusal
    if (error instanceof FeishuApiError) throw error
    throw new FeishuApiError(error, operation, endpoint)
  }
}

function makeChannel(
  credentials: FeishuAppCredentialsInput,
  factory: FeishuChannelFactory,
): SdkChannel {
  return factory({
    appId: credentials.appId,
    appSecret: credentials.appSecret,
    domain: feishuDomainForBrand(credentials.brand),
    // Outbound/validation only. The webhook transport avoids constructing a
    // WebSocket client while retaining the official sender and raw REST client.
    transport: 'webhook',
    httpTimeoutMs: 15_000,
    source: 'use-brian',
  })
}

/** CardKit 2.0 body used for both the streaming and finalized entity. */
function turnCard(text: FeishuText, streaming: boolean): object {
  const content = typeof text === 'string' ? text : text.en_us
  const preview = (value: string) => value.replace(/\s+/g, ' ').slice(0, 100)
  return {
    schema: '2.0',
    config: {
      streaming_mode: streaming,
      summary: { content: preview(content), ...(typeof text !== 'string' && { i18n_content: mapText(text, preview) }) },
      ...(streaming ? { streaming_config: {
        print_frequency_ms: { default: 50 },
        print_step: { default: 2 },
        print_strategy: 'fast',
      } } : {}),
    },
    body: { elements: [{ tag: 'markdown', element_id: 'turn', content, ...(typeof text !== 'string' && { i18n_content: text }) }] },
  }
}

type BotPostTarget = {
  messageId: string
  chatId: string
  rootId?: string
  threadId?: string
  botOpenId?: string | null
}

const botPost = z.object({
  message_id: z.string(), chat_id: z.string(), deleted: z.literal(false),
  root_id: z.string().optional(), thread_id: z.string().optional(),
  msg_type: z.enum(['text', 'post']),
  sender: z.object({ sender_type: z.literal('app'), id_type: z.enum(['app_id', 'open_id']), id: z.string().min(1) }),
  body: z.object({ content: z.string().max(64 * 1024) }),
})
const richPost = z.object({
  title: z.string().optional(),
  content: z.array(z.array(z.object({
    tag: z.string(), text: z.string().optional(), href: z.string().optional(),
  }))),
})

/** Project only visible text and links. Never include resource keys or card actions. */
function visibleBotPost(item: z.infer<typeof botPost>): string | null {
  let body: unknown
  try { body = JSON.parse(item.body.content) } catch { return null }
  if (item.msg_type === 'text') return z.object({ text: z.string() }).safeParse(body).data?.text ?? null
  const post = richPost.safeParse(body).data
    ?? z.object({ zh_cn: richPost }).safeParse(body).data?.zh_cn
    ?? z.object({ en_us: richPost }).safeParse(body).data?.en_us
  if (!post) return null
  return [post.title, ...post.content.map(line => line.map(part => {
    if (part.tag === 'a' && part.href) return `[${part.text ?? part.href}](${part.href})`
    return ['text', 'md', 'a', 'code_block'].includes(part.tag) ? part.text : ''
  }).join(''))].join('\n')
}

export function createFeishuApi(
  credentials: FeishuAppCredentialsInput,
  factory: FeishuChannelFactory = defaultFactory,
  dispatch?: FeishuReplyDispatch,
): FeishuApi & { readBotPost(target: BotPostTarget): Promise<string | null> } {
  const channel = makeChannel(credentials, factory)
  if (dispatch) guardReplyDispatch(channel, feishuDomainForBrand(credentials.brand), dispatch)
  async function cardRequest(operation: string, endpoint: string, url: string, method: 'POST' | 'PUT', data: unknown) {
    return callFeishuSdk(operation, endpoint, async () => {
      const result = await channel.rawClient.request({ url, method, data }) as {
        code?: number; msg?: string; data?: { card_id?: string }
      }
      if (result.code !== 0) {
        throw new FeishuApiError({ response: { data: result } }, operation, endpoint)
      }
      return result.data
    })
  }
  // The SDK convenience methods discard provider codes, including a refused
  // recall. Read the response so the caller can disable the controls instead.
  function mutateMessage(operation: string, send: () => Promise<{ code?: number }>) {
    const endpoint = '/open-apis/im/v1/messages/:message_id'
    return callFeishuSdk(operation, endpoint, async () => {
      const result = await send()
      if (result.code != null && result.code !== 0) {
        throw new FeishuApiError({ response: { data: result } }, operation, endpoint)
      }
    })
  }
  async function replaceCard(cardId: string, text: FeishuText, sequence: number, streaming: boolean) {
    await cardRequest(streaming ? 'update_streaming_card' : 'finish_streaming_card', '/open-apis/cardkit/v1/cards/:card_id',
      `/open-apis/cardkit/v1/cards/${encodeURIComponent(cardId)}`, 'PUT', {
        card: { type: 'card_json', data: JSON.stringify(turnCard(text, streaming)) },
        sequence, uuid: `turn_${cardId}_${sequence}`,
      })
  }
  return {
    streamingCards: {
      async open(to, text, opts) {
        const endpoint = '/open-apis/cardkit/v1/cards'
        const data = await cardRequest('create_streaming_card', endpoint, endpoint, 'POST', {
          type: 'card_json', data: JSON.stringify(turnCard(text, true)),
        })
        if (!data?.card_id) throw new FeishuApiError(new Error('Missing card_id'), 'create_streaming_card', endpoint)
        const sent = await callFeishuSdk('send_streaming_card',
          opts?.replyTo ? '/open-apis/im/v1/messages/:message_id/reply' : '/open-apis/im/v1/messages',
          () => channel.send(to, { cardId: data.card_id! }, opts))
        return { cardId: data.card_id, messageId: sent.messageId }
      },
      async update(cardId, text, sequence) {
        // The typewriter endpoint accepts only a single string.
        if (typeof text !== 'string') return replaceCard(cardId, text, sequence, true)
        await cardRequest('stream_card_text', '/open-apis/cardkit/v1/cards/:card_id/elements/:element_id/content',
          `/open-apis/cardkit/v1/cards/${encodeURIComponent(cardId)}/elements/turn/content`, 'PUT', {
            content: text, sequence, uuid: `turn_${cardId}_${sequence}`,
          })
      },
      async finish(cardId, text, sequence) {
        return replaceCard(cardId, text, sequence, false)
      },
    },
    send(to, input, opts) {
      const endpoint = opts?.replyTo
        ? '/open-apis/im/v1/messages/:message_id/reply'
        : '/open-apis/im/v1/messages'
      return callFeishuSdk('send', endpoint, () => channel.send(to, input, opts))
    },
    editMessage(messageId, text) {
      return callFeishuSdk(
        'edit_message',
        '/open-apis/im/v1/messages/:message_id',
        () => channel.editMessage(messageId, text),
      )
    },
    editPost(messageId, markdown) {
      return mutateMessage('edit_post', () => channel.rawClient.im.v1.message.update({
        path: { message_id: messageId },
        data: { msg_type: 'post', content: JSON.stringify(renderPost(markdown)) },
      }))
    },
    updateCard(messageId, card) {
      return mutateMessage('update_card', () => channel.rawClient.im.v1.message.patch({
        path: { message_id: messageId }, data: { content: JSON.stringify(card) },
      }))
    },
    recallMessage(messageId) {
      return mutateMessage('recall_message', () => channel.rawClient.im.v1.message.delete({ path: { message_id: messageId } }))
    },
    addReaction(messageId, emojiType) {
      return callFeishuSdk(
        'add_reaction',
        '/open-apis/im/v1/messages/:message_id/reactions',
        () => channel.addReaction(messageId, emojiType),
      )
    },
    removeReactionByEmoji(messageId, emojiType) {
      return callFeishuSdk(
        'remove_reaction',
        '/open-apis/im/v1/messages/:message_id/reactions',
        () => channel.removeReactionByEmoji(messageId, emojiType),
      )
    },
    async readBotPost(target) {
      // SDK fetchMessage() reconstructs an event with a blank chat ID and
      // no sender type. Verify the original IM fields before reading the body.
      const endpoint = '/open-apis/im/v1/messages/:message_id'
      const response = await callFeishuSdk('fetch_bot_post', endpoint, () => channel.rawClient.request({
        url: `/open-apis/im/v1/messages/${encodeURIComponent(target.messageId)}`, method: 'GET',
      }))
      const result = z.object({ code: z.number(), data: z.object({ items: z.array(z.unknown()) }).optional() }).parse(response)
      if (result.code !== 0) throw new FeishuApiError({ response: { data: response } }, 'fetch_bot_post', endpoint)
      const item = botPost.safeParse(result.data?.items.length === 1 ? result.data.items[0] : null).data
      if (!item || item.message_id !== target.messageId || item.chat_id !== target.chatId
        || item.sender.id !== (item.sender.id_type === 'app_id' ? credentials.appId : target.botOpenId)
        || (target.rootId && item.root_id && item.root_id !== target.rootId)
        || (target.threadId && item.thread_id && item.thread_id !== target.threadId)) return null
      const text = visibleBotPost(item)?.trim()
      // Leave room for the full notification title, body and trailing link.
      return text ? (text.length > 4200 ? text.slice(0, 4200) + '…' : text) : null
    },
    async getMessageChatId(messageId) {
      const result = await callFeishuSdk(
        'fetch_message',
        '/open-apis/im/v1/messages/:message_id',
        () => channel.fetchMessage(messageId),
      )
      return result?.chatId ?? null
    },
    async getUserProfile(userId) {
      const endpoint = '/open-apis/contact/v3/users/:user_id'
      const response = await callFeishuSdk(
        'fetch_user_profile',
        endpoint,
        () => channel.rawClient.request({
          url: `/open-apis/contact/v3/users/${encodeURIComponent(userId)}?user_id_type=open_id`,
          method: 'GET',
        }),
      ) as {
        code?: number
        msg?: string
        data?: { user?: { email?: string; enterprise_email?: string; name?: string } }
      }
      if (response.code != null && response.code !== 0) {
        throw new FeishuApiError({ response: { data: response } }, 'fetch_user_profile', endpoint)
      }
      const user = response.data?.user
      const email = stringValue(user?.email) ?? stringValue(user?.enterprise_email)
      return {
        email: email?.toLowerCase() ?? null,
        displayName: stringValue(user?.name) ?? null,
      }
    },
    async downloadResource(messageId, fileKey, type) {
      const result = await callFeishuSdk(
        'download_resource',
        '/open-apis/im/v1/messages/:message_id/resources/:file_key',
        () => channel.downloadResourceWithMeta(messageId, fileKey, type),
      )
      return { data: new Uint8Array(result.buffer), contentType: result.contentType }
    },
  }
}

export type FeishuCredentialInfo = {
  botOpenId: string
  botName: string
}

/** Validate app credentials without opening a WebSocket connection. */
export async function validateFeishuCredentials(
  credentials: FeishuAppCredentialsInput,
  factory: FeishuChannelFactory = defaultFactory,
): Promise<FeishuCredentialInfo> {
  const channel = makeChannel(credentials, factory)
  const response = await callFeishuSdk(
    'validate_credentials',
    '/open-apis/bot/v3/info',
    () => channel.rawClient.request({
      url: '/open-apis/bot/v3/info',
      method: 'GET',
    }),
  ) as { code?: number; msg?: string; bot?: { open_id?: string; app_name?: string } }

  if (response.code != null && response.code !== 0) {
    throw new Error(`Feishu bot info failed (${response.code}): ${response.msg ?? 'unknown error'}`)
  }
  if (!response.bot?.open_id) {
    throw new Error('Feishu bot info response did not include bot.open_id')
  }
  return {
    botOpenId: response.bot.open_id,
    botName: response.bot.app_name?.trim() || 'Feishu bot',
  }
}

/** Explicit outbound application notification; provider rejection and uncertainty are distinct. */
export async function sendFeishuNotification(credentials: FeishuAppCredentialsInput,
  input: { id: string; openId: string; text: string }, factory: FeishuChannelFactory = defaultFactory): Promise<{
    status: 'delivered' | 'failed' | 'uncertain'; messageId?: string; errorCode?: string
  }> {
  try {
    const response = await makeChannel(credentials, factory).rawClient.request({
      method: 'POST', url: '/open-apis/im/v1/messages?receive_id_type=open_id',
      data: { receive_id: input.openId, msg_type: 'text', content: JSON.stringify({ text: input.text }), uuid: input.id },
    }) as { code?: number; data?: { message_id?: string } }
    if (typeof response.code === 'number' && response.code !== 0) return { status: 'failed', errorCode: `feishu_${response.code}` }
    if (response.code === 0 && response.data?.message_id) return { status: 'delivered', messageId: response.data.message_id }
    return { status: 'uncertain', errorCode: 'provider_invalid_receipt' }
  } catch { return { status: 'uncertain', errorCode: 'provider_uncertain' } }
}

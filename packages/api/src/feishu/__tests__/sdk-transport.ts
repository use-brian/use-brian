import { createLarkChannel } from '@larksuite/channel'
import { vi } from 'vitest'
import type { FeishuChannelFactory } from '../client.js'

/** Exercise the real SDK sender and REST routing without network or app tokens. */
export function sdkTransport() {
  const request = vi.fn(async (_request: { url: string; method: string; data?: unknown }): Promise<unknown> => ({
    code: 0, data: { message_id: 'om_reply' },
  }))
  const factory: FeishuChannelFactory = (options) => {
    const httpInstance = { request } as unknown as Parameters<typeof createLarkChannel>[0]['httpInstance']
    const channel = createLarkChannel({ ...options, httpInstance })
    channel.rawClient.disableTokenCache = true
    return channel as unknown as ReturnType<FeishuChannelFactory>
  }
  return { request, factory }
}

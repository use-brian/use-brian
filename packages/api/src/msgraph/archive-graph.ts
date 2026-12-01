import { z } from 'zod'
import { createMsGraphRequest, MsGraphError, type MsGraphClientDeps } from './client.js'

const graph = 'https://graph.microsoft.com/v1.0'
export const teamsChatId = z.string().min(1).max(1024).refine(
  id => !/[\x00-\x20\x7f/\\?#%]/.test(id) && id !== '.' && id !== '..',
)
const chat = z.object({
  id: teamsChatId,
  topic: z.string().nullish(),
  chatType: z.string(),
  members: z.array(z.object({ displayName: z.string().nullish(), userId: z.string().nullish() })).optional(),
})
const collection = z.object({
  value: z.array(z.unknown()),
  '@odata.nextLink': z.string().max(16384).optional(),
})

function describeChat(item: z.infer<typeof chat>, self: string) {
  const participants = item.members?.filter(m => m.userId !== self).map(m => m.displayName).filter(Boolean)
  const label = item.topic?.trim() || participants?.join(', ') || item.id
  return { id: item.id, label: label.slice(0, 1024) }
}

/** Graph supplies opaque paging tokens. Bind them to this collection before
 * attaching the credential, including pages persisted before a process restart. */
function continuation(link: string, path: string, aliases: string[] = []) {
  const url = new URL(link)
  const allowed = [path, ...aliases].map(p => new URL(graph + p))
  if (url.username || url.password || url.hash || !allowed.some(candidate =>
    candidate.origin === url.origin && decodeURIComponent(candidate.pathname) === decodeURIComponent(url.pathname))) {
    throw new MsGraphError(400, 'Invalid page cursor for this Teams collection')
  }
  return url.href
}

export function createTeamsArchiveGraph(deps: MsGraphClientDeps) {
  const request = createMsGraphRequest(deps)
  return {
    async list(accountId: string, cursor?: string) {
      const path = '/me/chats'
      const target = cursor ? continuation(cursor, path, ['/chats', `/users/${encodeURIComponent(accountId)}/chats`]) :
        graph + path + '?$expand=members&$top=50'
      const page = collection.parse(await request(target))
      const chats = page.value.map(value => chat.parse(value))
        .filter(item => item.chatType === 'group' || item.chatType === 'oneOnOne')
        .map(item => describeChat(item, accountId))
      return { chats, nextCursor: page['@odata.nextLink'] ?? null }
    },
    async getChat(chatId: string, accountId: string) {
      const item = chat.parse(await request(graph + '/chats/' + encodeURIComponent(teamsChatId.parse(chatId))))
      if (item.id !== chatId || !['group', 'oneOnOne'].includes(item.chatType)) {
        throw new MsGraphError(400, 'Select a one-to-one or group chat')
      }
      return describeChat(item, accountId)
    },
    async readPage(chatId: string, page: { nextLink: string | null; modifiedSince: string | null }) {
      const path = '/chats/' + encodeURIComponent(teamsChatId.parse(chatId)) + '/messages'
      const params = new URLSearchParams({ '$top': '50', '$orderby': 'lastModifiedDateTime desc' })
      if (page.modifiedSince) params.set('$filter', 'lastModifiedDateTime gt ' + new Date(page.modifiedSince).toISOString())
      const target = page.nextLink ? continuation(page.nextLink, path) : graph + path + '?' + params
      const result = collection.parse(await request(target))
      return { value: result.value, nextLink: result['@odata.nextLink'] ?? null }
    },
    async readOne(chatId: string, messageId: string) {
      const path = graph + '/chats/' + encodeURIComponent(teamsChatId.parse(chatId))
      try {
        return await request(path + '/messages/' + encodeURIComponent(teamsChatId.parse(messageId)))
      } catch (err) {
        if (!(err instanceof MsGraphError) || err.status !== 404) throw err
        // A missing chat or revoked account cannot prove that a message was deleted.
        const result = chat.parse(await request(path))
        if (result.id !== chatId) throw err
        return null
      }
    },
    async accountId() {
      return z.object({ id: z.string().uuid() }).parse(await request(graph + '/me?$select=id')).id
    },
  }
}

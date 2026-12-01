import { z } from 'zod'
import { msGraphBodyText } from '@use-brian/core/tools/base/msgraph.js'
import type { CanonicalIngestMessageV2 } from '@use-brian/shared'

const identity = z.object({ id: z.string().nullish(), displayName: z.string().nullish() })
const timestamp = z.string().datetime({ offset: true })
const graphMessage = z.object({
  id: z.string().min(1), chatId: z.string().nullish(), replyToId: z.string().nullish(),
  createdDateTime: timestamp, lastModifiedDateTime: timestamp.nullish(), deletedDateTime: timestamp.nullish(),
  messageType: z.string().nullish(),
  from: z.object({ user: identity.nullish(), application: identity.nullish(), device: identity.nullish() }).nullish(),
  body: z.object({ content: z.string().nullish(), contentType: z.string().nullish() }).nullish(),
  subject: z.string().nullish(),
  attachments: z.array(z.object({ id: z.string().nullish(), name: z.string().nullish(), contentType: z.string().nullish() })).nullish(),
  eventDetail: z.object({ '@odata.type': z.string().optional() }).passthrough().nullish(),
})

function providerId(chatId: string, id: string) {
  return 'msgraph:v1:' + encodeURIComponent(chatId) + ':' + encodeURIComponent(id)
}

/** Archive message content and attachment metadata, never transient Graph download URLs. */
export function normalizeTeamsArchiveMessage(value: unknown, scope: {
  chatId: string; workspaceId: string; tenantId: string; accountId: string
}): CanonicalIngestMessageV2 {
  const { chatId, workspaceId, tenantId, accountId } = scope
  // Graph IDs are scoped to an identity/tenant. Rebinding a connector after
  // deselection must not join the new archive to a previous customer's chat.
  const conversationId = [workspaceId, tenantId, accountId, chatId].map(encodeURIComponent).join(':')
  const m = graphMessage.parse(value)
  if (m.chatId && m.chatId !== chatId) throw new Error('Graph returned a message from another conversation')
  const sender = m.from?.user ?? m.from?.application ?? m.from?.device
  const deleted = Boolean(m.deletedDateTime)
  const attachments = deleted ? [] : m.attachments ?? []
  const attachment = attachments[0]
  const text = deleted ? null : [m.subject, msGraphBodyText(m.body ?? undefined)].filter(Boolean).join('\n') || null
  return {
    provider_message_id: providerId(conversationId, m.id), conversation_id: conversationId,
    sent_at: m.createdDateTime, sender_id: sender?.id ?? '', sender_display: sender?.displayName ?? null,
    direction: m.from?.user?.id === accountId ? 'outbound' : 'inbound',
    body_text: text, kind: attachment ? 'file' : 'text',
    media_ref: attachment ? { availability: 'missing', filename: attachment.name ?? '', mime: attachment.contentType ?? '', size_bytes: 0 } : null,
    reply_to_provider_id: m.replyToId ? providerId(conversationId, m.replyToId) : null,
    raw_provider_blob: {
      id: m.id, chatId, modifiedAt: m.lastModifiedDateTime ?? m.deletedDateTime ?? m.createdDateTime, deleted,
      ...(deleted ? {} : { messageType: m.messageType, eventDetail: m.eventDetail, attachments }),
    },
  }
}

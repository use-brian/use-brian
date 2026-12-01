/**
 * Native agent tools over the provider-neutral local chat archive.
 *
 * These are thin clients now. The archive owns its own database, embeds its own
 * segments and executes its own ranking, so the platform's job here is to bind
 * the caller's identity and pass raw query text across a versioned HTTP
 * contract.
 *
 * Owner identity comes from ToolContext on every call. It is deliberately absent
 * from the input schema: the model can narrow a channel or a time range, but
 * cannot express whose archive to read.
 *
 * [COMP:tools/chat-archive]
 */

import { z } from 'zod'
import { rawArchiveProviderMessageId } from './normalize.js'
import { toolFailure } from '@use-brian/agent-runtime/tools/tool-failure.js'
import { buildTool, type Tool, type ToolContext } from '@use-brian/agent-runtime/tools/types.js'
import { CHAT_ARCHIVE_CHANNELS_TOOL, CHAT_ARCHIVE_SEARCH_TOOL } from './tool-catalog.js'
import type { MessageStoreClient } from './message-store-client.js'

export type ChatArchiveToolDeps = {
  client: MessageStoreClient
}

function archiveAudience(context: ToolContext) {
  const scope = context.workspaceChatArchive
  if (!scope) return { ownerUserId: context.userId }
  if (scope.workspaceId !== context.workspaceId || !scope.instances.length || !scope.ownerUserId) {
    throw new Error('The workspace archive grant is unavailable in this conversation.')
  }
  return { workspaceChatArchive: scope }
}

/**
 * Accepts a full RFC 3339 timestamp or a bare calendar date.
 *
 * A zoneless datetime is refused rather than guessed at. The previous
 * implementation passed these to `new Date()`, which silently accepts "2026" and
 * "Jan 5" and resolves them against the server clock — so a query could quietly
 * search the wrong range and still look successful.
 */
const isoDateOrDateTime = z
  .string()
  .refine(
    (value) =>
      /^\d{4}-\d{2}-\d{2}$/.test(value) ||
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(value),
    {
      message:
        'must be a date (2026-08-14) or an RFC 3339 timestamp with an offset (2026-08-14T09:00:00Z); ' +
        'a time without a zone is ambiguous',
    },
  )

const channelFilter = z
  .string()
  .min(3)
  .optional()
  .describe(
    'Channel handle from listChatChannels or a prior hit, formatted "<instanceId>:<conversationId>". ' +
      'Omit to search every archived conversation.',
  )

export function createChatArchiveTools(deps: ChatArchiveToolDeps): Tool[] {
  const searchTool = buildTool({
    name: CHAT_ARCHIVE_SEARCH_TOOL.name,
    requiresPersonalAudience: true,
    workspaceChatArchiveDescription: 'Search the message archive for workspace chat connectors available in this conversation. Use a channel handle from listChatChannels to narrow the search to one conversation, or filter by date. Returns matching message text and attachment descriptions.',
    description: CHAT_ARCHIVE_SEARCH_TOOL.description,
    inputSchema: z.object({
      query: z.string().min(1).describe('What to find in chat history, in natural language.'),
      channel: channelFilter,
      since: isoDateOrDateTime.optional().describe('Lower time bound, inclusive.'),
      until: isoDateOrDateTime.optional().describe('Upper time bound, exclusive.'),
      topK: z.number().int().min(1).max(20).optional().describe('Results to return (default 8, max 20).'),
    }),
    isReadOnly: true,
    isConcurrencySafe: true,
    requiresConfirmation: false,
    timeoutMs: 30_000,
    async execute(input, context) {
      try {
        const result = await deps.client.search({
          ...archiveAudience(context),
          query: input.query,
          channel: input.channel,
          since: input.since,
          until: input.until,
          topK: input.topK,
        })
        return {
          data: {
            hits: result.hits.map((hit) => ({
              ...hit,
              // The store needs a chat-scoped Telegram namespace; consumers
              // retain the provider's original ids and the archive row UUID.
              provider_message_id: typeof hit.provider_message_id === 'string'
                ? rawArchiveProviderMessageId(hit.source, hit.conversation_id, hit.provider_message_id)
                : hit.provider_message_id,
              reply_to_provider_id: typeof hit.reply_to_provider_id === 'string'
                ? rawArchiveProviderMessageId(hit.source, hit.conversation_id, hit.reply_to_provider_id)
                : hit.reply_to_provider_id,
              // Handed back ready to reuse, so narrowing a follow-up search does
              // not require the model to reassemble the pair itself — and cannot
              // accidentally pair a conversation id with the wrong account.
              channel: `${hit.instance_id}:${hit.conversation_id}`,
            })),
            embeddingCoverage: result.embedding_coverage?.note ?? 'complete for the selected filters',
          },
        }
      } catch (err) {
        // A thrown search is a FAILURE, never an empty archive: the model must
        // not report "no matching chats" on the strength of it.
        return toolFailure(err, {
          tool: CHAT_ARCHIVE_SEARCH_TOOL.name,
          target: `query "${input.query}"`,
          next: context.workspaceChatArchive
            ? 'Archive lookup failed. Verify that the message store supports workspace connector reads before retrying.'
            : 'This is a failure of the archive lookup, NOT an empty result. The archive holds only chats synced for THIS user, so a `channel` handle that was never synced finds nothing to search — ' +
            'widen or drop the filter before deciding the history is empty, and never present a public-web answer as if it came from the user\'s own chats.',
        })
      }
    },
  })

  const channelsTool = buildTool({
    name: CHAT_ARCHIVE_CHANNELS_TOOL.name,
    requiresPersonalAudience: true,
    workspaceChatArchiveDescription: 'List recently active conversations and their latest message previews from the workspace message archive available here. Use this for latest messages or to find a channel handle for searchChatHistory. Narrow by sender, text, or date.',
    description: CHAT_ARCHIVE_CHANNELS_TOOL.description,
    inputSchema: z.object({
      query: z.string().min(1).optional().describe('Substring of a sender name or recent message text.'),
      since: isoDateOrDateTime.optional().describe('Only channels active at or after this time.'),
      until: isoDateOrDateTime.optional().describe('Only channels active before this time.'),
      limit: z.number().int().min(1).max(50).optional().describe('Channels to return (default 20, max 50).'),
    }),
    isReadOnly: true,
    isConcurrencySafe: true,
    requiresConfirmation: false,
    timeoutMs: 30_000,
    async execute(input, context) {
      try {
        const channels = await deps.client.listChannels({
          ...archiveAudience(context),
          query: input.query,
          since: input.since,
          until: input.until,
          limit: input.limit,
        })
        return { data: { channels } }
      } catch (err) {
        return toolFailure(err, {
          tool: CHAT_ARCHIVE_CHANNELS_TOOL.name,
          next: 'This is a failure of the archive lookup, NOT proof that no chats are archived — do not tell the user nothing is synced.',
        })
      }
    },
  })

  return [searchTool, channelsTool]
}

/** [COMP:api/feishu-route] Shared by conversational and scheduled approvals. */
import { buildFeishuCard, type FeishuApi, type FeishuSendOptions } from '@use-brian/channels'
import { buildConfirmationActions } from '@use-brian/core/mcp/confirmation-events.js'
import { getToolDisplayName } from '@use-brian/shared'
import { confirmationDetails } from '../routes/channel-interactions.js'
import type { FeishuTurnCard } from './turn-card.js'
import { copy, mapText, richPost } from './presentation.js'

export async function sendPermission(api: FeishuApi, chat: string, opts: FeishuSendOptions,
  request: Parameters<typeof confirmationDetails>[0]) {
  const details = [`**${getToolDisplayName(request.toolName)}**`, confirmationDetails(request)].filter(Boolean).join('\n\n')
  const card = buildFeishuCard(details, buildConfirmationActions(request.toolCallId, false), {
    question: copy.question, labels: { allow: copy.allow, deny: copy.deny },
  })
  try {
    const { messageId } = await api.send(chat, { card }, opts)
    return { messageId, card: true }
  } catch {
    const post = richPost(mapText(copy.question, question => `${details}\n\n${question}`))
    const { messageId } = await api.send(chat, { post }, opts)
    return { messageId, card: false }
  }
}

export async function retirePermission(api: FeishuApi, messageId: string, card: boolean | FeishuTurnCard) {
  if (!messageId) return
  try {
    await api.recallMessage(messageId)
  } catch {
    if (typeof card !== 'boolean') await card.finish(copy.closed)
    else if (card) await api.updateCard(messageId, {
      elements: [{ tag: 'markdown', content: copy.closed.en_us, i18n_content: copy.closed }],
    })
    else await api.editPost(messageId, copy.closed)
  }
}

/** [COMP:api/feishu-route] Shared by conversational and scheduled approvals. */
import { buildFeishuCard, type FeishuApi, type FeishuSendOptions } from '@use-brian/channels'
import { buildConfirmationActions } from '@use-brian/core/mcp/confirmation-events.js'
import { getToolDisplayName } from '@use-brian/shared'
import { confirmationDetails } from '../routes/channel-interactions.js'
import type { FeishuTurnCard } from './turn-card.js'
import { copy, mapText, richPost } from './presentation.js'

export async function sendPermission(api: FeishuApi, chat: string, opts: FeishuSendOptions,
  request: Parameters<typeof confirmationDetails>[0], authorize?: () => Promise<void>) {
  const title = `**${getToolDisplayName(request.toolName)}**`
  const body = confirmationDetails(request)
  const details = [title, body].filter(Boolean).join('\n\n')
  // The 30 KB post fallback repeats the details in two languages. Use
  // single-copy posts for large inputs and split only between code points.
  const separate = Buffer.byteLength(JSON.stringify(details)) > 12_000
  const receipts: { messageId: string; card: boolean }[] = []
  const retire = async () => {
    await Promise.all(receipts.map(async ({ messageId, card }) => {
      await authorize?.()
      await retirePermission(api, messageId, card)
    }))
  }
  try {
    if (separate) {
      for (const chunk of body.match(/.{1,3000}/gsu) ?? []) {
        await authorize?.()
        const { messageId } = await api.send(chat, { post: richPost(chunk) }, opts)
        receipts.push({ messageId, card: false })
      }
    }
    const prompt = await sendChoices(api, chat, opts, request.toolCallId, separate ? title : details, authorize)
    receipts.push(prompt)
    return { messageId: prompt.messageId, retire }
  } catch (error) {
    await retire().catch(() => console.warn('[feishu] permission detail cleanup failed'))
    throw error
  }
}

async function sendChoices(api: FeishuApi, chat: string, opts: FeishuSendOptions, toolCallId: string,
  details: string, authorize?: () => Promise<void>) {
  const card = buildFeishuCard(details, buildConfirmationActions(toolCallId, false), {
    question: copy.question, labels: { allow: copy.allow, deny: copy.deny },
  })
  await authorize?.()
  try {
    const { messageId } = await api.send(chat, { card }, opts)
    return { messageId, card: true }
  } catch {
    await authorize?.()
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
      config: { update_multi: true },
      elements: [{ tag: 'markdown', content: copy.closed.en_us, i18n_content: copy.closed }],
    })
    else await api.editPost(messageId, copy.closed)
  }
}

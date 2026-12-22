import type { IncomingMessage } from '@use-brian/channels'
import type { LinkedAccount } from '../db/linked-accounts.js'
import { findOrCreateSession } from '../db/sessions.js'
import { ContextNotAvailableError } from '../context-scope/resolve-turn-scope.js'
import type { LinkedChannelPrincipal } from '../workspace-access/session-create-admission.js'

/** One address for delivery, transcript storage and image-first admission. */
export type ChannelAddress = {
  channelType: 'whatsapp' | 'telegram' | 'slack' | 'discord' | 'email' | 'msteams' | 'wechat' | 'custom' | 'feishu'
  channelId: string
  sessionChannelId?: string
  channelIntegrationId?: string
  isGroupChat: boolean
  dmPrincipal?: LinkedChannelPrincipal
}

export type ChannelLink = Pick<LinkedAccount, 'id' | 'assistantId' | 'linkedAtGeneration' | 'providerMetadata'>

/** Only adapters that authenticated an explicit link can supply it. A profile
 * match, trusted guest or billing identity is not a Home Department claim. */
export function channelAddress(channelType: ChannelAddress['channelType'],
  incoming: Pick<IncomingMessage, 'channelId' | 'isGroupChat' | 'userId'>,
  options: Pick<ChannelAddress, 'channelIntegrationId' | 'sessionChannelId'> & { link?: ChannelLink },
): ChannelAddress {
  const { channelId, isGroupChat, userId: providerUserId } = incoming
  const { link, ...destination } = options
  const address = { channelType, channelId, isGroupChat: Boolean(isGroupChat), ...destination }
  const integrationId = destination.channelIntegrationId
  if (isGroupChat || !integrationId) return address
  if (channelType === 'wechat') return { ...address, dmPrincipal: { providerUserId, integrationId } }
  if (!link?.linkedAtGeneration || link.providerMetadata?.reason === 'email-discovery') return address
  return { ...address, dmPrincipal: { providerUserId, integrationId, accountLinkId: link.id,
    linkedAtGeneration: link.linkedAtGeneration, linkedAssistantId: link.assistantId } }
}

export type ChannelSessionInput = ChannelAddress & {
  userId: string; assistant: { id: string; workspaceId?: string | null }; credentialCurrent?: () => Promise<boolean>
}

export async function openChannelSession(input: ChannelSessionInput) {
  const { channelType, userId, assistant, isGroupChat, dmPrincipal } = input
  const address = { assistantId: assistant.id, userId, channelType, channelId: input.sessionChannelId ?? input.channelId }
  if (isGroupChat) return findOrCreateSession({ ...address, providerGroup: true })
  if (!dmPrincipal || !assistant.workspaceId) return findOrCreateSession(address)
  if (dmPrincipal.integrationId !== input.channelIntegrationId || (input.credentialCurrent && !await input.credentialCurrent())) {
    throw new ContextNotAvailableError('workspace', 'not_a_member')
  }
  return findOrCreateSession({ ...address, workspaceId: assistant.workspaceId }, dmPrincipal)
}

import { ChannelConfirmations, type ChannelInteractionScope } from '@use-brian/core/mcp/channel-confirmations.js'
import { buildConfirmationActions } from '@use-brian/core/mcp/confirmation-events.js'
import type { ToolConfirmationRequest } from '@use-brian/agent-runtime/mcp/types.js'
import type { OutgoingMessage } from '@use-brian/channels'
import { formatConfirmationInput, getToolDisplayName } from '@use-brian/shared'

/** One registry for every authenticated transport, including WhatsApp QR login. */
const scopeKey = (scope: ChannelInteractionScope) => JSON.stringify([
  scope.channelType, scope.integrationId, scope.conversationId, scope.senderId,
  scope.sessionId ?? scope.conversationId,
])
type ActiveTurn = { controller: AbortController; messageId?: string; onAbort: () => unknown }

/**
 * The sender slot of a channel room's interaction scope (unified-sessions
 * §4.4): a room's turn and its confirmations belong to the room, not to the
 * person who addressed it, so any reader can Stop it and the addresser or an
 * admin can answer its confirmation.
 */
export const ROOM_INTERACTION_SENDER = '*room*'

/** Rekey a provider interaction scope from its sender to the room. */
export function roomInteractionScope(scope: ChannelInteractionScope): ChannelInteractionScope {
  return { ...scope, senderId: ROOM_INTERACTION_SENDER }
}

const STOP_TEXT = /^\/?(?:stop|cancel|abort|nevermind|never\s+mind)$/i

export class ChannelInteractions extends ChannelConfirmations {
  private readonly turns = new Map<string, ActiveTurn>()
  /** Room turn key -> the provider sender id of the person who addressed it. */
  private readonly roomAddressers = new Map<string, string>()

  override register(...[scope, request, resolver, signal]: Parameters<ChannelConfirmations['register']>) {
    // Restrict both typed and native replies before the prompt goes on the wire.
    return super.register(scope, scope.channelType === 'feishu'
      ? { ...request, allowPersistentApproval: false } : request, resolver, signal)
  }

  registerTurn(scope: ChannelInteractionScope, controller: AbortController,
    options: { messageId?: string; onAbort: () => unknown; addresserId?: string }): () => void {
    const key = scopeKey(scope)
    const { addresserId, ...rest } = options
    const turn = { controller, ...rest }
    if (addresserId !== undefined) this.roomAddressers.set(key, addresserId)
    const dispose = () => {
      if (this.turns.get(key) === turn) {
        this.turns.delete(key)
        if (addresserId !== undefined && this.roomAddressers.get(key) === addresserId) this.roomAddressers.delete(key)
      }
      controller.signal.removeEventListener('abort', dispose)
    }
    if (!controller.signal.aborted) {
      this.turns.set(key, turn)
      controller.signal.addEventListener('abort', dispose, { once: true })
    }
    return dispose
  }

  /** Edits only interrupt the exact original message, without a stop acknowledgement. */
  abortForEdit(scope: ChannelInteractionScope, messageId: string | undefined): boolean {
    const turn = this.turns.get(scopeKey(scope))
    if (!messageId || turn?.messageId !== messageId) return false
    return this.stop(scope, false)
  }

  private stop(scope: ChannelInteractionScope, acknowledge: boolean): boolean {
    const key = scopeKey(scope)
    const turn = this.turns.get(key)
    if (!turn) return false
    this.turns.delete(key) // Consume before callbacks: duplicate deliveries cannot cancel twice.
    this.cancelScope(scope)
    turn.controller.abort()
    if (acknowledge) {
      // Delivery failures must not unwind admission or leave an unhandled rejection.
      try { void Promise.resolve(turn.onAbort()).catch(() => {}) } catch { /* best effort */ }
    }
    return true
  }

  /** Provider-authenticated recovery only: cancel an existing scoped turn.
   * Never interpret confirmation answers or start execution here. */
  handleStop(scope: ChannelInteractionScope, text: string): boolean {
    return STOP_TEXT.test(text.trim()) && this.stop(scope, true)
  }

  override handle(scope: ChannelInteractionScope, event: Parameters<ChannelConfirmations['handle']>[1]):
    ReturnType<ChannelConfirmations['handle']> {
    if (event.kind === 'text' && this.handleStop(scope, event.text)) return { handled: true, status: 'resolved', decision: 'deny' }
    return super.handle(scope, event)
  }

  /**
   * A room's interaction (`roomInteractionScope`): Stop from any reader; a
   * confirmation answer only from the person who addressed the turn or a
   * workspace admin (`sessionPolicy(kind).confirmations`). Anyone else's
   * "approve" is an ordinary message in the room.
   */
  async handleRoom(scope: ChannelInteractionScope, event: Parameters<ChannelConfirmations['handle']>[1],
    actor: { senderId: string; isAdmin: () => Promise<boolean> }): Promise<ReturnType<ChannelConfirmations['handle']>> {
    if (event.kind === 'text' && this.handleStop(scope, event.text)) return { handled: true, status: 'resolved', decision: 'deny' }
    if (scope.channelType === 'feishu' && event.kind === 'action') {
      const id = event.sourceMessageId
      const original = id && this.boundMessageScope(scope, id)
      if (!original) return { handled: false, status: 'message' }
      const addresser = this.roomAddressers.get(scopeKey(original))
      if (!addresser || (addresser !== actor.senderId && !await actor.isAdmin())
        || this.boundMessageScope(scope, id) !== original || this.roomAddressers.get(scopeKey(original)) !== addresser) {
        return { handled: true, status: 'unavailable' }
      }
      return this.handle(original, event)
    }
    const addresser = this.roomAddressers.get(scopeKey(scope))
    if (addresser !== undefined && addresser !== actor.senderId && !(await actor.isAdmin())) {
      return { handled: false, status: 'message' }
    }
    return this.handle(scope, event)
  }
}

export const channelConfirmations = new ChannelInteractions()
export type { ChannelInteractionScope }

export function confirmationDetails(request: Omit<ToolConfirmationRequest, 'classification'>): string {
  return request.displayLines?.join('\n') || formatConfirmationInput(request.input).join('\n') || request.description || ''
}

/** Business content is shared; adapters choose native actions or readable replies. */
export function confirmationMessage(request: Omit<ToolConfirmationRequest, 'classification'>,
  options?: { compactDetails?: boolean }): OutgoingMessage {
  const details = confirmationDetails(request)
  const title = getToolDisplayName(request.toolName)
  const question = `Allow this action?\nReply: approve / deny${request.allowPersistentApproval ? ' / always allow / always deny' : ''}`
  return {
    text: options?.compactDetails ? `${title}\n\n${question}` : `**${title}**\n\n${details}\n\n${question}`,
    ...(options?.compactDetails && details ? { collapsibleDetails: `Watch more\n${details}` } : {}),
    format: 'markdown',
    actions: buildConfirmationActions(request.toolCallId, request.allowPersistentApproval).map(action => ({
      ...action, replyText: action.id === 'always' ? 'always allow' : action.id === 'never' ? 'always deny' : action.id,
    })),
  }
}

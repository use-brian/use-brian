import { accessCeilingContains, type AccessCeiling } from '@use-brian/agent-runtime/security/access-ceiling.js'
import { maxSensitivity } from '@use-brian/agent-runtime/security/sensitivity.js'
import type { IncomingMessage } from '@use-brian/channels'
import type { DeliveryAudienceEnvelopeDecision } from '../context-scope/delivery-authority.js'
import { validateAudienceScopeEvidence } from '../context-scope/caller-evidence.js'
// [COMP:api/channel-room] How a turn in a converged room differs from a
// per-user group turn (unified-sessions §4.4, D1, D3). Pure, so every
// transport's pipeline turn is graded by one table.
//
// Spec: docs/architecture/channels/adapter-pattern.md -> "Channel rooms".

export type RoomTurnFacts = {
  /** The turn landed in a channel room (`resolveRoomBinding` matched). */
  inRoom: boolean
  isGroupChat: boolean
  /** The sender is a member of the assistant's workspace. */
  senderIsWorkspaceMember: boolean
  /** The sender's provider account is linked to their platform account. */
  senderLinkedIdentity: boolean
  /** The route classified the sender as an external guest. */
  externalGuest: boolean
  /** The member mode the sender's role implies. */
  memberMode: 'member' | 'external' | undefined
}

export type RoomTurnShape = {
  /**
   * The conversation-only external-guest lane. A room never takes it: a
   * non-member there is a GUEST answered at the room's clearance (D1).
   */
  externalGuest: boolean
  /**
   * Whose ceilings bound the turn. A room answers at the room's clearance
   * whoever addresses it (D1): the assistant's own ceilings, capped by the
   * group's approved audience envelope.
   */
  memberMode: 'member' | 'external' | 'assistant' | undefined
  /** Does the addresser's own personal context load? Never in a room (D3). */
  groupSpeaker: boolean
  /** A guest never gains a memory (D1): no memory-write tools, no extraction. */
  memoryWrites: boolean
  /** Attribute each stored row to its sender and label speakers at assembly. */
  attributeSenders: boolean
  /** Fold the room's un-addressed posts into the addressed turn. */
  coalesce: boolean
}

export function roomTurnShape(facts: RoomTurnFacts): RoomTurnShape {
  const guest = facts.inRoom && !facts.senderIsWorkspaceMember
  return {
    externalGuest: facts.externalGuest && !facts.inRoom,
    memberMode: facts.inRoom ? 'assistant' : facts.memberMode,
    groupSpeaker: !facts.inRoom && facts.isGroupChat && facts.senderIsWorkspaceMember && facts.senderLinkedIdentity,
    memoryWrites: !guest,
    attributeSenders: facts.inRoom,
    coalesce: facts.inRoom,
  }
}

/** Read admission is separate from reply capping. The whole shared transcript
 * is available only to a bot admitted to its audience requirements. */
export async function mayReadGroupContext(access: AccessCeiling, audience: AccessCeiling): Promise<boolean> {
  if (access.workspaceId !== audience.workspaceId) return false
  try {
    // The canonical label predicate also checks v2 Department tiers and
    // Project admission. Flat clearance/compartment containment cannot do so.
    await validateAudienceScopeEvidence({ sensitivity: audience.clearance,
      compartments: audience.compartments ?? [], projectIds: audience.projectIds ?? [] }, access)
    return true
  } catch {
    return false
  }
}

type GroupAudience = Extract<DeliveryAudienceEnvelopeDecision, { allowed: true }>
export type TelegramInputClassification = { ceiling: AccessCeiling; approvedAt: number }

/** Only exact authored bytes produced by the Telegram parser can receive the
 * separately approved classification. Old deliveries and richer inputs keep
 * at least the audience tier, including attachments and interactive answers. */
export function telegramRoomInput(audience: GroupAudience, incoming?: IncomingMessage): {
  ceiling: AccessCeiling; classification?: TelegramInputClassification
} {
  const { inputCeiling, inputApprovedAt } = audience
  if (!inputCeiling || audience.source !== 'binding') return { ceiling: audience.ceiling }
  if (incoming?.telegramAuthoredText && incoming.telegramAuthoredText === incoming.text
    && incoming.isGroupChat && !incoming.isEdit && !incoming.mediaType && !incoming.mediaUrl && !incoming.files?.length
    && inputApprovedAt !== undefined && incoming.timestamp >= inputApprovedAt) {
    return { ceiling: inputCeiling, classification: { ceiling: inputCeiling, approvedAt: inputApprovedAt } }
  }
  return { ceiling: { ...audience.ceiling, clearance: maxSensitivity(audience.ceiling.clearance, inputCeiling.clearance) } }
}

export function telegramInputClassificationCurrent(original: TelegramInputClassification, current: DeliveryAudienceEnvelopeDecision): boolean {
  return current.allowed && current.source === 'binding' && !!current.inputCeiling && original.approvedAt === current.inputApprovedAt
    && accessCeilingContains(original.ceiling, current.inputCeiling) && accessCeilingContains(current.inputCeiling, original.ceiling)
}

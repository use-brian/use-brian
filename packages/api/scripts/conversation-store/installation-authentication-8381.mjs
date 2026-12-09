// [COMP:api/portable-restore] Verified channel dialogue projection and its execute authority.
import { reviewedDialogueRelease } from './installation-authentication-8368.mjs'
import { currentInstallationAuthenticationSource as predecessor, scopeReviewInventoryClassification } from './installation-authentication-8380.mjs'

export const channelDialogueRelease = reviewedDialogueRelease(predecessor, '8381_conversation_dialogue_text.sql',
  '2b1be39c694b2ec96a86641679eb0c2c0d511fe08868e5b14f4c5ce997cf27c5',
  ['read_conversation_dialogue_text'],
  '90b20e38bcdc52186961b9f19de2787a389ba4d236a0e34ad2bb3806e3389e08')

export function channelDialogueClassification(classification) {
  const previous = scopeReviewInventoryClassification(classification)
  return { ...previous, ledgerCount: previous.ledgerCount + 1 }
}

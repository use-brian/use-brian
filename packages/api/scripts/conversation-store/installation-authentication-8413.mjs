// [COMP:api/portable-restore] Keep service access mode immutable across restores.
import { reviewedTelegramRecoveryRelease } from './installation-authentication-8374.mjs'
import { profileFallbackRelease } from './installation-authentication-8412.mjs'

export const serviceMembershipRelease = reviewedTelegramRecoveryRelease(
  profileFallbackRelease.currentInstallationAuthenticationSource, '8413_external_service_membership.sql',
  '1fc52508872b9a021a5078c7cd7b3e72c31387d265815a7b94dd78387cda1188',
  { functions: ['external_service_mode_guard'], tables: ['external_services'], types: [], triggers: ['external_service_mode_guard'] },
  '2ee87aa1a2c08b529342f9c9708e6541f8de97d9a1dab71638b8a9d1567b9fd0',
)

export function serviceMembershipClassification(previous) {
  return { ...previous, ledgerCount: previous.ledgerCount + 1 }
}

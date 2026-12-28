// [COMP:api/portable-restore] Bind directory email consent to the issuing membership.
import { reviewedTelegramRecoveryRelease } from './installation-authentication-8374.mjs'
import { serviceMembershipRelease } from './installation-authentication-8413.mjs'

export const directoryEmailRelease = reviewedTelegramRecoveryRelease(
  serviceMembershipRelease.currentInstallationAuthenticationSource, '8414_directory_email_consent.sql',
  '6d955d9fa0f38ad5149bd53b2b81c4ba13b80e861b4db6cac3c5a7c8c6ab15e8',
  { functions: ['directory_email_consent_guard'], tables: ['oauth_authorizations'], types: [], triggers: ['directory_email_consent_guard'] },
  'c124759f67e05813e372c39185b407d7a799b0293c67691716039625bdfa9a54',
)

export function directoryEmailClassification(previous) {
  return { ...previous, ledgerCount: previous.ledgerCount + 1 }
}

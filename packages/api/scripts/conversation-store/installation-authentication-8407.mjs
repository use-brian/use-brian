// [COMP:api/portable-restore] Custom model quota routing adds one nullable profile reference.
import { reviewedTelegramRecoveryRelease } from './installation-authentication-8374.mjs'
import { currentInstallationAuthenticationSource as privateMemorySource } from './installation-authentication-8406.mjs'

// The profile self-reference advances the ledger without adding tables.
export function quotaFallbackClassification(previous) {
  return { ...previous, ledgerCount: previous.ledgerCount + 1 }
}

export const quotaFallbackRelease = reviewedTelegramRecoveryRelease(
  privateMemorySource, '8407_custom_llm_quota_fallback.sql',
  '0918396371a14fb863dc6b06bf20dd555c868797d3254cc712b81a93e79dae2c',
  { functions: [], tables: ['workspace_custom_llm_profiles'], types: [], triggers: [] },
  'c6d8676500a927ae257c7e6afc7d529cbc15035484dec0cd96e95b8b6499f31f',
)

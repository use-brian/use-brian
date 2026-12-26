// [COMP:api/portable-restore] A restored installation needs new routing consent.
import { createHash } from 'node:crypto'
import { reviewedTelegramRecoveryRelease } from './installation-authentication-8374.mjs'
import { externalDependencyRelease } from './installation-authentication-8411.mjs'

const table = 'model_profile_fallbacks'
// Only the new release retires the quota column, its FK and partial index.
async function profilePredecessor(options) {
  const previous = await externalDependencyRelease.currentInstallationAuthenticationSource(options)
  const oldProfile = 'c6d8676500a927ae257c7e6afc7d529cbc15035484dec0cd96e95b8b6499f31f'
  const newProfile = 'ec35598d812cd8038dadff94283a840ce952ba83867b7559c39b2971d595ebf7'
  if (previous.additionalCatalogs.filter(entry => entry.sha256 === oldProfile).length !== 1) throw Error('model_profile_predecessor_changed')
  return {
    ...previous,
    additionalCatalogs: previous.additionalCatalogs.map(entry => entry.sha256 === oldProfile ? { ...entry, sha256: newProfile } : entry),
    sourceDigest: createHash('sha256').update(JSON.stringify([previous.sourceDigest, oldProfile, newProfile])).digest('hex'),
  }
}

export const profileFallbackRelease = reviewedTelegramRecoveryRelease(
  profilePredecessor, '8412_model_profile_fallback.sql',
  '967a7cbc5536af0cbb3e28b329af8a50a61f428b12d4db948f79583f2d6e219f',
  { functions: [], tables: [table, 'workspace_custom_llm_endpoints'], types: [], triggers: [] },
  '36ee145f182b3f52b4330e9fea16583cd56de97879c0229d202a40d4491d0dd2',
)
export function profileFallbackClassification(previous) {
  return { ...previous, ledgerCount: previous.ledgerCount + 1, tables: [...previous.tables, {
    schema: 'public', table, ownership: 'installation_derived',
    generatedColumns: [], identityColumns: [], forceRls: false, namedSlots: [],
  }] }
}

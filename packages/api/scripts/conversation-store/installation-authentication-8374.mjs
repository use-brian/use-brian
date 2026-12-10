// [COMP:api/portable-restore] Telegram input continuity and recorder identity are installation-bound.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { authenticateCrmSuccessor } from './crm-release-catalog.mjs'
import { currentInstallationAuthenticationSource as previousSource, selectorEvidenceClassification } from './installation-authentication-8372.mjs'

const sha = value => createHash('sha256').update(value).digest('hex')

export function reviewedTelegramRecoveryRelease(predecessor, migration, migrationSha, scope, catalogSha) {
  const catalog = { scope, sha256: catalogSha }
  async function currentInstallationAuthenticationSource({ sourceRoot = fileURLToPath(new URL('../../', import.meta.url)) } = {}) {
    const [previous, bytes] = await Promise.all([predecessor({sourceRoot}), readFile(resolve(sourceRoot, 'migrations', migration))])
    if (sha(bytes) !== migrationSha) throw Error('telegram_recovery_migration_changed: ' + migration)
    return {
      ...previous, migrationSha, additionalCatalogs: [...previous.additionalCatalogs, catalog],
      portableSuccessor: { ...previous.portableSuccessor, migrations: [...previous.portableSuccessor.migrations, migration] },
      sourceDigest: sha(JSON.stringify({ predecessor: previous.sourceDigest, migrationSha, catalog })),
    }
  }
  return { migration, currentInstallationAuthenticationSource, async authenticateConversationInstallation(owner, options) {
    return authenticateCrmSuccessor(owner, await currentInstallationAuthenticationSource(options))
  } }
}

export const inputContinuityRelease = reviewedTelegramRecoveryRelease(previousSource, '8373_telegram_group_input_continuity.sql',
  '1aac206f4ae773bf30fc2201005dc550cfec966f91f49394787a50aaf286681d',
  { functions: ['telegram_group_input_approval_set'], tables: ['telegram_group_input_continuity'], types: [], triggers: [] },
  'e0f2aca19fcbe91b8e6ed6901a671b74fbe82c168aa9f111588a211b79a4e145')
export const recorderIdentityRelease = reviewedTelegramRecoveryRelease(inputContinuityRelease.currentInstallationAuthenticationSource,
  '8374_telegram_recording_receipt_identity.sql', 'eb29143fabc2dc6982c4261e617b47c1828b87288871fdd22a04d7431e317a7a',
  { functions: [], tables: ['channel_recording_recovery_receipts'], types: [], triggers: [] },
  '6a267335462a1479e2bf2ddcfebe4dd531aed5f655ab85702547e71a39ef13b3')

export function telegramRecoveryClassification(classification) {
  const previous = selectorEvidenceClassification(classification)
  return { ...previous, ledgerCount: previous.ledgerCount + 2, tables: [...previous.tables, {
    schema: 'public', table: 'telegram_group_input_continuity', ownership: 'installation_derived',
    generatedColumns: [], identityColumns: [], forceRls: false, namedSlots: [],
  }] }
}

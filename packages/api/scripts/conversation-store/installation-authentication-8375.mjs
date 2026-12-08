// [COMP:api/portable-restore] Verify assistant and channel visibility policies and the Project principal guard.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { authenticateCrmSuccessor } from './crm-release-catalog.mjs'
import { recorderIdentityRelease, telegramRecoveryClassification } from './installation-authentication-8374.mjs'

export const migration = '8375_assistant_member_visibility.sql'
const migrationSha = 'b591ea2d57a231a90044de6cc54eeb26257b7b786146a6bf1b88e643c8669a90'
const catalog = {
  scope: { functions: ['assistant_visible_to_member', 'project_shared_check_principal'], tables: ['assistants', 'channel_assistants'], types: [], triggers: [] },
  sha256: '85bbaee833801c59acdb70ec66dbbea6f7ac4fba4d3e59c4e5485fe3319d6f22',
}
const sha = bytes => createHash('sha256').update(bytes).digest('hex')

export function assistantVisibilityClassification(classification) {
  const previous = telegramRecoveryClassification(classification)
  return { ...previous, ledgerCount: previous.ledgerCount + 1 }
}

export async function currentInstallationAuthenticationSource({ sourceRoot = fileURLToPath(new URL('../../', import.meta.url)) } = {}) {
  const [previous, bytes] = await Promise.all([
    recorderIdentityRelease.currentInstallationAuthenticationSource({ sourceRoot }),
    readFile(resolve(sourceRoot, 'migrations', migration)),
  ])
  if (sha(bytes) !== migrationSha) throw Error('assistant_member_visibility_migration_changed')
  return {
    ...previous, migrationSha,
    additionalCatalogs: [...previous.additionalCatalogs, catalog],
    portableSuccessor: { ...previous.portableSuccessor, migrations: [...previous.portableSuccessor.migrations, migration] },
    sourceDigest: sha(JSON.stringify({ predecessor: previous.sourceDigest, migrationSha, catalog })),
  }
}

export async function authenticateConversationInstallation(owner, options) {
  return authenticateCrmSuccessor(owner, await currentInstallationAuthenticationSource(options))
}

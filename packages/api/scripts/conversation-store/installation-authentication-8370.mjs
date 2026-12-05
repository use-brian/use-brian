// [COMP:api/portable-restore] Authenticate the Project participant addition signal and its trigger bindings.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { authenticateCrmSuccessor } from './crm-release-catalog.mjs'
import { currentInstallationAuthenticationSource as previousSource, departmentOwnerEdgeClassification } from './installation-authentication-8369.mjs'

export const migration = '8370_project_member_added_signal.sql'
const migrationSha = 'a615c44800e40f80d51427d67c5e023cdbb1dad131bb82eb3d2d1f2862c5b0c5'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const catalog = {
  scope: { functions: ['advance_admission_authority_policy'], tables: [], types: [], triggers: ['department_assistant_audience_changed', 'workspace_admission_authority'] },
  sha256: '0f9d725b6d59517df2a8ad5e68d007bc8f28bf41193f25fef65d36beff9ed6c7',
}

export function projectMemberSignalClassification(classification) {
  const previous = departmentOwnerEdgeClassification(classification)
  return { ...previous, ledgerCount: previous.ledgerCount + 1 }
}

export async function currentInstallationAuthenticationSource({ sourceRoot = fileURLToPath(new URL('../../', import.meta.url)) } = {}) {
  const [previous, bytes] = await Promise.all([
    previousSource({ sourceRoot }),
    readFile(resolve(sourceRoot, 'migrations', migration)),
  ])
  if (sha(bytes) !== migrationSha) throw Error('project_member_added_signal_migration_changed')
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

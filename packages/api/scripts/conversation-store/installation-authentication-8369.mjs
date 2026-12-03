// [COMP:api/portable-restore] Authenticate the workspace cascade behavior of the department owner-edge guard.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { authenticateCrmSuccessor } from './crm-release-catalog.mjs'
import { recentNativeDialogueRelease, recentDialogueClassification } from './installation-authentication-8368.mjs'

export const migration = '8369_department_owner_edge_cascade.sql'
const migrationSha = 'fd1778822e4eb89bab02ba49c9bde072eb3daac9a40dc3f4b568eb3eca443e2a'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const catalog = {
  scope: { functions: ['guard_department_owner_edge'], tables: [], types: [], triggers: ['department_edges_owner_guard'] },
  sha256: '25d339e19965055c100975b1a9d8a3178bd453e20d1e67aca4ef2439b883f343',
}

export function departmentOwnerEdgeClassification(classification) {
  const previous = recentDialogueClassification(classification)
  return { ...previous, ledgerCount: previous.ledgerCount + 1 }
}

export async function currentInstallationAuthenticationSource({ sourceRoot = fileURLToPath(new URL('../../', import.meta.url)) } = {}) {
  const [previous, bytes] = await Promise.all([
    recentNativeDialogueRelease.currentInstallationAuthenticationSource({ sourceRoot }),
    readFile(resolve(sourceRoot, 'migrations', migration)),
  ])
  if (sha(bytes) !== migrationSha) throw Error('department_owner_edge_cascade_migration_changed')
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

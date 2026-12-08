// [COMP:api/portable-restore] Verify the member-visible worker status reader and its execute authority.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { authenticateCrmSuccessor } from './crm-release-catalog.mjs'
import { currentInstallationAuthenticationSource as predecessor, assistantVisibilityClassification } from './installation-authentication-8375.mjs'

export const migration = '8376_member_worker_run_status.sql'
const migrationSha = '4309db04c11df25b4aacdb91cf4770fc6d84eb780d91be78645ef2a8dd5842cc'
const catalog = {
  scope: { functions: ['read_member_worker_status'], tables: [], types: [], triggers: [] },
  sha256: 'd6a8b6f46d370dfabe06ecd15958df72eca19d7ae91276a99e534f92eabb4812',
}
const sha = bytes => createHash('sha256').update(bytes).digest('hex')

export function workerStatusClassification(classification) {
  const previous = assistantVisibilityClassification(classification)
  return { ...previous, ledgerCount: previous.ledgerCount + 1 }
}

export async function currentInstallationAuthenticationSource({ sourceRoot = fileURLToPath(new URL('../../', import.meta.url)) } = {}) {
  const [previous, bytes] = await Promise.all([
    predecessor({ sourceRoot }),
    readFile(resolve(sourceRoot, 'migrations', migration)),
  ])
  if (sha(bytes) !== migrationSha) throw Error('member_worker_status_migration_changed')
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

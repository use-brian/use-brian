// [COMP:api/portable-restore] Authenticate the reviewed workflow firing-row retirement trigger.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { authenticateCrmSuccessor } from './crm-release-catalog.mjs'
import { currentInstallationAuthenticationSource as predecessor, workspaceFilePageAncestryClassification } from './installation-authentication-8363.mjs'

export const migration = '8364_workflow_schedule_review_firing_rows.sql'
const migrationSha = 'a3aef049d67b09c1cf113590fcb215bcd5c7db2fd1faabf52fb11523c671aa3e'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const retirement = 'retire_reviewed_workflow_firing_rows'
// Pin the installed definer routine (including owner and execution grants)
// and the trigger's exact binding, definition and enabled state.
const catalog = {
  scope: { functions: [retirement], tables: [], types: [], triggers: [retirement] },
  sha256: 'e00644602fb48ff811f10b354918d234e6b034f3e6626d0e7774a94483bd65b5',
}

export function workflowScheduleReviewFiringRowsClassification(classification) {
  const previous = workspaceFilePageAncestryClassification(classification)
  if (previous.ledgerCount !== 839) throw Error('portable_workflow_schedule_review_predecessor_changed')
  return { ...previous, ledgerCount: previous.ledgerCount + 1 }
}

export async function currentInstallationAuthenticationSource({ sourceRoot = fileURLToPath(new URL('../../', import.meta.url)) } = {}) {
  const [previous, bytes] = await Promise.all([
    predecessor({ sourceRoot }),
    readFile(resolve(sourceRoot, 'migrations', migration)),
  ])
  if (sha(bytes) !== migrationSha) throw Error('workflow_schedule_review_firing_rows_migration_changed')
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

// [COMP:api/portable-restore] Bounded private transcript and native dialogue readers.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { authenticateCrmSuccessor } from './crm-release-catalog.mjs'
import {
  currentInstallationAuthenticationSource as previousSource,
  workflowScheduleReviewFiringRowsClassification,
} from './installation-authentication-8366.mjs'

const sha = value => createHash('sha256').update(value).digest('hex')

// Installed definitions, overloads, owners and ACLs from the shipped chain on
// an ordinary-owner PG18 fixture, projected by readReviewedCrmCatalog.
export function reviewedRoutineRelease(predecessor, migration, migrationSha, functions, catalogSha, migrationError = 'recent_dialogue_migration_changed') {
  const catalog = { scope: { functions, tables: [], types: [], triggers: [] }, sha256: catalogSha }
  async function currentInstallationAuthenticationSource({ sourceRoot = fileURLToPath(new URL('../../', import.meta.url)) } = {}) {
    const [previous, sql] = await Promise.all([
      predecessor({ sourceRoot }),
      readFile(resolve(sourceRoot, 'migrations', migration)),
    ])
    if (sha(sql) !== migrationSha) throw Error(migrationError + ': ' + migration)
    return {
      ...previous,
      migrationSha,
      additionalCatalogs: [...previous.additionalCatalogs, catalog],
      portableSuccessor: { ...previous.portableSuccessor, migrations: [...previous.portableSuccessor.migrations, migration] },
      sourceDigest: sha(JSON.stringify({ predecessor: previous.sourceDigest, migrationSha, catalog })),
    }
  }
  return {
    migration, currentInstallationAuthenticationSource,
    async authenticateConversationInstallation(owner, options) {
      return authenticateCrmSuccessor(owner, await currentInstallationAuthenticationSource(options))
    },
  }
}

export const privateTranscriptRecentWindowRelease = reviewedRoutineRelease(previousSource, '8367_private_transcript_recent_window.sql',
  'a0fc9c36a54ca0c22b1be4aac1e916f057181e2eadbee689d359562ddbcf625e',
  ['capture_private_transcript', 'read_private_legacy_history', 'read_private_session_display'],
  'de4d5f18b58cb5759e0778269eab43c438aa89c9012899f37062d412886a82b9')

export const recentNativeDialogueRelease = reviewedRoutineRelease(privateTranscriptRecentWindowRelease.currentInstallationAuthenticationSource,
  '8368_recent_native_dialogue.sql', '92f5f2e7a3fd5b53c13860f8477d3c49d8bede5c10a85f05f898b20519db4aed',
  ['capture_recent_native_dialogue', 'recent_native_dialogue_content'],
  '6a2d2551d6fd2428eef8c1cce3b3b910aa841d34f74b8288083eda51bdb18d59')

export function recentDialogueClassification(classification) {
  const previous = workflowScheduleReviewFiringRowsClassification(classification)
  return { ...previous, ledgerCount: previous.ledgerCount + 2 }
}

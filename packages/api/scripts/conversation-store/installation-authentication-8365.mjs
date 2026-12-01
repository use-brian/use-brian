// [COMP:api/portable-restore] Delegated Teams archive selections and Graph registrations.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { authenticateCrmSuccessor } from './crm-release-catalog.mjs'
import { currentInstallationAuthenticationSource as previousSource, workspaceFilePageAncestryClassification } from './installation-authentication-8363.mjs'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const selectionTables = ['msgraph_archive_accounts', 'msgraph_archive_chats', 'msgraph_archive_deletions']
const subscriptionTables = ['msgraph_archive_subscriptions']

// Additional catalogs are projected from the shipped migrations on an
// ordinary-owner PG18 fixture. They include columns, grants, row policies,
// indexes and constraints in addition to the source migration digest.
function release(predecessor, migration, migrationSha, tables, catalogSha) {
  const catalog = { scope: { functions: [], tables, types: [], triggers: [] }, sha256: catalogSha }
  async function currentInstallationAuthenticationSource({ sourceRoot = fileURLToPath(new URL('../../', import.meta.url)) } = {}) {
    const [previous, sql] = await Promise.all([
      predecessor({ sourceRoot }), readFile(resolve(sourceRoot, 'migrations', migration)),
    ])
    if (sha(sql) !== migrationSha) throw Error('teams_archive_migration_changed: ' + migration)
    return {
      ...previous, migrationSha, additionalCatalogs: [...previous.additionalCatalogs, catalog],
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

export const archiveChatsRelease = release(previousSource, '8364_msgraph_archive_chats.sql',
  '748981a35881a4c40d45be949da377dbcccf1af14e0f98537caee9601bfe5d9d', ['ingest_outbox', ...selectionTables], 'bef0d11e347de9ecb866222f613918973f6275704508b4ecc809bd9319b04bfa')
export const archiveSubscriptionsRelease = release(archiveChatsRelease.currentInstallationAuthenticationSource, '8365_msgraph_archive_subscriptions.sql',
  'b2682f9c138ed8b6ab04c1250b9090d420b980fbf5b1f8c88b09f6d1ffdb7b4f', subscriptionTables, '6b8aa018f3a89ee57518a6eb9d88ae19c962e4af3967dbeb51a942f71cd3e513')

export function teamsArchiveClassification(classification) {
  const previous = workspaceFilePageAncestryClassification(classification)
  const tables = [...selectionTables, ...subscriptionTables].map(table => ({
    schema: 'public', table, ownership: subscriptionTables.includes(table) ? 'installation_derived' : 'durable',
    generatedColumns: [], identityColumns: [], forceRls: false, namedSlots: [],
  }))
  return { ...previous, ledgerCount: previous.ledgerCount + 2, tables: [...previous.tables, ...tables] }
}

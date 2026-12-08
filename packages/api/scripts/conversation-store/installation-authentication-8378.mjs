// [COMP:api/portable-restore] Reviewed successor to the private transcript window.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { authenticateCrmSuccessor } from './crm-release-catalog.mjs'
import { currentInstallationAuthenticationSource as predecessor, projectFloorClassification } from './installation-authentication-8377.mjs'

export const migration = '8378_private_transcript_scope_floor.sql'
const migrationSha = 'f39096a447511795f84836aa1f3a51ddabd3a90b548fb2ff63347533ed90772f'
const previousCatalogSha = 'de4d5f18b58cb5759e0778269eab43c438aa89c9012899f37062d412886a82b9'
const catalogSha = 'b555c26d743b72a2de355c1d94d9927b464d1e37fb73c7a51c3f8c93c5518b4a'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')

export function privateTranscriptFloorClassification(classification) {
  const previous = projectFloorClassification(classification)
  return { ...previous, ledgerCount: previous.ledgerCount + 1 }
}

export async function currentInstallationAuthenticationSource({ sourceRoot = fileURLToPath(new URL('../../', import.meta.url)) } = {}) {
  const [previous, sql] = await Promise.all([predecessor({ sourceRoot }), readFile(resolve(sourceRoot, 'migrations', migration))])
  if (sha(sql) !== migrationSha) throw Error('private_transcript_scope_floor_migration_changed')
  if (previous.additionalCatalogs.filter(catalog => catalog.sha256 === previousCatalogSha).length !== 1)
    throw Error('private_transcript_scope_floor_catalog_predecessor_changed')
  const additionalCatalogs = previous.additionalCatalogs.map(catalog => catalog.sha256 === previousCatalogSha
    ? { ...catalog, sha256: catalogSha } : catalog)
  return {
    ...previous, migrationSha, additionalCatalogs,
    portableSuccessor: { ...previous.portableSuccessor, migrations: [...previous.portableSuccessor.migrations, migration] },
    sourceDigest: sha(JSON.stringify({ predecessor: previous.sourceDigest, migrationSha, catalogSha })),
  }
}

export async function authenticateConversationInstallation(owner, options) {
  return authenticateCrmSuccessor(owner, await currentInstallationAuthenticationSource(options))
}

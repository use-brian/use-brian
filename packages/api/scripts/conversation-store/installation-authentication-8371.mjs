// [COMP:api/portable-restore] Authenticate verified email session evidence and transient OAuth grants.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { authenticateCrmSuccessor } from './crm-release-catalog.mjs'
import { currentInstallationAuthenticationSource as previousSource, projectMemberSignalClassification } from './installation-authentication-8370.mjs'

export const migration = '8371_verified_login_mailbox.sql'
const migrationSha = 'f44de5f9c947266c098666cd0b9f15d3e9e3fcf1be4c70c0b863cfccd141bd8d'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const catalog = {
  scope: { functions: [], tables: ['auth_sessions', 'verified_email_oauth_grants'], types: [], triggers: [] },
  sha256: '15a660e16566a073cfd851fd837ee8f482a18ec5bcb934db12bb8d99562e23a7',
}

export function mailboxClassification(classification) {
  const previous = projectMemberSignalClassification(classification)
  return { ...previous, ledgerCount: previous.ledgerCount + 1, tables: [...previous.tables, {
    schema: 'public', table: 'verified_email_oauth_grants', ownership: 'installation_derived',
    generatedColumns: [], identityColumns: [], forceRls: false, namedSlots: [],
  }] }
}

export async function currentInstallationAuthenticationSource({ sourceRoot = fileURLToPath(new URL('../../', import.meta.url)) } = {}) {
  const [previous, bytes] = await Promise.all([
    previousSource({ sourceRoot }),
    readFile(resolve(sourceRoot, 'migrations', migration)),
  ])
  if (sha(bytes) !== migrationSha) throw Error('verified_login_mailbox_migration_changed')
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

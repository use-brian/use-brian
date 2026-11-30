// [COMP:api/portable-restore] Authenticate the personal Page publication rule.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { authenticateCrmSuccessor } from './crm-release-catalog.mjs'
import { assertAuthenticationReadOnly } from './installation-authentication-8315.mjs'
import { currentInstallationAuthenticationSource as predecessor, recordingAuthorityClassification } from './installation-authentication-8361.mjs'

export const migration = '8362_personal_page_publication.sql'
const migrationSha = 'e7b39af4039d44b9f3fa4f0872cb1d6fc24211614b7440b94adfae244b35f9f6'
const sha = value => createHash('sha256').update(value).digest('hex')

export function personalPageClassification(classification) {
  const previous = recordingAuthorityClassification(classification)
  return { ...previous, ledgerCount: previous.ledgerCount + 1 }
}

export async function currentInstallationAuthenticationSource({ sourceRoot = fileURLToPath(new URL('../../', import.meta.url)) } = {}) {
  const [previous, numbered] = await Promise.all([predecessor({ sourceRoot }), readFile(resolve(sourceRoot, 'migrations', migration), 'utf8')])
  if (sha(numbered) !== migrationSha) throw Error('personal_page_publication_migration_changed')
  const edit = /\$before\$([\s\S]*?)\$before\$,\$after\$([\s\S]*?)\$after\$/.exec(numbered)
  if (!edit || previous.sql.split(edit[1]).length !== 2) throw Error('personal_page_publication_renderer_changed')
  // The predecessor inserts the reviewed Page guard from a SQL string literal.
  const sql = previous.sql.replace(edit[1], () => edit[2].replaceAll("'", "''"))
  assertAuthenticationReadOnly(sql)
  return {
    ...previous, sql, migrationSha,
    portableSuccessor: { ...previous.portableSuccessor, migrations: [...previous.portableSuccessor.migrations, migration] },
    sourceDigest: sha(JSON.stringify({ predecessor: previous.sourceDigest, migrationSha, verifier: sha(sql) })),
  }
}

export async function authenticateConversationInstallation(owner, options) {
  return authenticateCrmSuccessor(owner, await currentInstallationAuthenticationSource(options))
}

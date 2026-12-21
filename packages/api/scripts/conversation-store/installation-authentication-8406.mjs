// [COMP:api/portable-restore] Authenticate private Memory's record writer and both lineage walks.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { authenticateCrmSuccessor } from './crm-release-catalog.mjs'
import { assertAuthenticationReadOnly } from './installation-authentication-8315.mjs'
import { homeDepartmentPolicyRelease } from './installation-authentication-8405.mjs'

export const migration = '8406_private_memory_record_lineage.sql'
const migrationSha = 'c1f0a58840ffecd1f1d6fd8e12f566702ca6f96614a56d9769696c829bc312ea'
const sha = value => createHash('sha256').update(value).digest('hex')

export function privateMemoryRecordClassification(previous) {
  return { ...previous, ledgerCount: previous.ledgerCount + 1 }
}

function replaceOnce(source, before, after) {
  if (source.split(before).length !== 2) throw Error('private_memory_record_verifier_marker_changed')
  return source.replace(before, () => after)
}

function memoryVerifier(source, numbered) {
  // The writer contract pins prosrc by digest. Both lineage references compare
  // complete functions; the first is embedded in an EXECUTE string literal.
  const writer = numbered.match(/'record_admitted_application_field_derivation\([^)]*\)','([a-f0-9]{64})','([a-f0-9]{64})'/)
  const edits = [...numbered.matchAll(/\$before\$([\s\S]*?)\$before\$,\s*\$after\$([\s\S]*?)\$after\$/g)]
  if (!writer || edits.length !== 6) throw Error('private_memory_record_verifier_changed')
  let sql = replaceOnce(source, writer[1], writer[2])
  for (const [index, [, before, after]] of edits.entries()) {
    if (index < 2) continue
    const encode = value => index < 4 ? value.replaceAll("'", "''") : value
    sql = replaceOnce(sql, encode(before), encode(after))
  }
  return sql
}

export async function currentInstallationAuthenticationSource({ sourceRoot = fileURLToPath(new URL('../../', import.meta.url)) } = {}) {
  const [previous, numbered] = await Promise.all([
    homeDepartmentPolicyRelease.currentInstallationAuthenticationSource({ sourceRoot }), readFile(resolve(sourceRoot, 'migrations', migration), 'utf8'),
  ])
  if (sha(numbered) !== migrationSha) throw Error('private_memory_record_migration_changed')
  const sql = memoryVerifier(previous.sql, numbered)
  assertAuthenticationReadOnly(sql)
  return { ...previous, sql, migrationSha,
    portableSuccessor: { ...previous.portableSuccessor, migrations: [...previous.portableSuccessor.migrations, migration] },
    sourceDigest: sha(JSON.stringify({ predecessor: previous.sourceDigest, migrationSha, verifier: sha(sql) })) }
}

export async function authenticateConversationInstallation(owner, options) {
  return authenticateCrmSuccessor(owner, await currentInstallationAuthenticationSource(options))
}

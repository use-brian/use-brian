// [COMP:api/portable-restore] Source-bound Telegram recording proof and mutation owners.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { authenticateCrmSuccessor } from './crm-release-catalog.mjs'
import { assertAuthenticationReadOnly } from './installation-authentication-8315.mjs'
import { currentInstallationAuthenticationSource as predecessor, connectorCredentialsClassification } from './installation-authentication-8360.mjs'

export const migration = '8361_recording_authority_fence.sql'
const migrationSha = '342d4f5450205a2d620f421e3ff7c3e0a129cb8ef8730cf04840c919320f5d7d'
const signature = 'conversation_recording_scope(uuid,jsonb)'
const table = 'telegram_recording_authority_epochs'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const bodyLiteral = value => JSON.stringify(value).replaceAll("'", "''")

// Projection from the reviewed ordinary-owner installation includes the writer's
// exact definition and grants, the table's RLS and constraints, and the
// definitions and enabled states of every identically named configuration trigger.
const catalog = {
  scope: { functions: ['fence_telegram_recording_authority_change'], tables: [table], types: [], triggers: ['telegram_recording_authority_changed'] },
  sha256: '11607d69ec62a7d5531bbc3939b4106c5cdc3ec8925ab408ec44f4dea4272378',
}

export function recordingAuthorityClassification(classification) {
  const previous = connectorCredentialsClassification(classification)
  const epoch = { schema: 'public', table, ownership: 'durable', generatedColumns: [], identityColumns: [], forceRls: false, namedSlots: [] }
  return { ...previous, ledgerCount: previous.ledgerCount + 1, tables: [...previous.tables, epoch] }
}

function replaceOnce(source, prior, next) {
  if (!prior || source.split(prior).length !== 2) throw Error('recording_authority_verifier_anchor_changed')
  return source.replace(prior, () => next)
}

function recordingVerifier(source, migrationText) {
  // The compiler stores this helper as one JSON string inside a SQL literal.
  // Start from its previously authenticated body, independently apply the two
  // reviewed edits, then replace both the body and its separate fused-call pin.
  const previousBodies = [...source.matchAll(/"bodyParts":\[("\\nDECLARE epochs jsonb;initial jsonb;pass integer;(?:\\.|[^"\\])*")\]/g)]
  if (previousBodies.length !== 1) throw Error('recording_authority_predecessor_missing')
  const prior = JSON.parse(previousBodies[0][1].replaceAll("''", "'"))
  const priorSha = sha(prior)
  const edits = [...migrationText.matchAll(/\$before\$([\s\S]*?)\$before\$,\s*\$after\$([\s\S]*?)\$after\$/g)]
  if (!migrationText.includes(`before_sha constant text:='${priorSha}'`) || edits.length !== 2)
    throw Error('recording_authority_predecessor_changed')
  let next = prior
  for (const [, before, after] of edits) next = replaceOnce(next, before, after)
  const nextSha = sha(next)
  if (!migrationText.includes(`after_sha constant text:='${nextSha}'`)) throw Error('recording_authority_successor_changed')
  // The fused contract normalizes embedded source hashes and installation-local
  // OID literals before hashing the canonical routine. The scope now embeds
  // the writer's SHA, so only the fused reference uses this projection.
  const fusedPin = body => sha(body.replaceAll(/[0-9a-f]{64}/g, '0'.repeat(64)).replaceAll(/[0-9]+::oid/g, '0::oid'))
  const changed = replaceOnce(source, bodyLiteral(prior), bodyLiteral(next))
  return replaceOnce(changed, `('${signature}','${fusedPin(prior)}')`, `('${signature}','${fusedPin(next)}')`)
}

export async function currentInstallationAuthenticationSource({ sourceRoot = fileURLToPath(new URL('../../', import.meta.url)) } = {}) {
  const [previous, migrationText] = await Promise.all([predecessor({ sourceRoot }), readFile(resolve(sourceRoot, 'migrations', migration), 'utf8')])
  if (sha(migrationText) !== migrationSha) throw Error('recording_authority_migration_changed')
  const sql = recordingVerifier(previous.sql, migrationText)
  assertAuthenticationReadOnly(sql)
  return {
    ...previous, sql, migrationSha, additionalCatalogs: [...previous.additionalCatalogs, catalog],
    portableSuccessor: { ...previous.portableSuccessor, migrations: [...previous.portableSuccessor.migrations, migration] },
    sourceDigest: sha(JSON.stringify({ predecessor: previous.sourceDigest, migrationSha, verifier: sha(sql), catalog })),
  }
}

export async function authenticateConversationInstallation(owner, options) {
  return authenticateCrmSuccessor(owner, await currentInstallationAuthenticationSource(options))
}

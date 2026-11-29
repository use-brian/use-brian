// [COMP:api/portable-restore] Authenticate the compiled conversation lineage reader.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { authenticateCrmSuccessor } from './crm-release-catalog.mjs'
import { assertAuthenticationReadOnly } from './installation-authentication-8315.mjs'
import { officeFunctionClassification, officeFunctionSuccessors, currentInstallationAuthenticationSource as predecessor } from './installation-authentication-8358.mjs'

export const migration = '8359_conversation_lineage_dispatch.sql'
export const lineageDispatchSuccessors = Object.freeze([...officeFunctionSuccessors, migration])
const migrationSha = '18775d6e3ea683af6b391d06720e4d481712efd1f2b8fb371ad89657529019d8'
const signature = 'application_scope_lineage(uuid,text[],uuid[],text[])'
const sha = value => createHash('sha256').update(value).digest('hex')
const literal = value => "'" + value.replaceAll("'", "''") + "'"

export function conversationLineageDispatchClassification(classification) {
  const previous = officeFunctionClassification(classification)
  return { ...previous, ledgerCount: previous.ledgerCount + 1 }
}

function lineageVerifier(sql, numbered) {
  const replacements = [...numbered.matchAll(/\$before\$([\s\S]*?)\$before\$,\s*\$after\$([\s\S]*?)\$after\$/g)]
  const header = 'CREATE FUNCTION pg_temp.a8314_conversion_source_body(signature text,parts jsonb,successor boolean)'
  const tail = ' RETURN body; END $private_page_body$;'
  const start = sql.indexOf(header)
  const finish = sql.indexOf(tail, start)
  if (start < 0 || finish < 0 || sql.indexOf(header, start + header.length) >= 0 || replacements.length !== 4)
    throw Error('conversation_lineage_dispatch_renderer_changed')
  const edits = replacements.map(([, before, after]) => `
  marker:=${literal(before)};
  IF (length(body)-length(replace(body,marker,'')))/length(marker)<>1
  THEN RAISE EXCEPTION 'conversation_lineage_dispatch_marker_changed: %',left(marker,120);END IF;
  body:=replace(body,marker,${literal(after)});`).join('')
  // The predecessor reconstructs the installation-local OID pins and checks
  // the private display fingerprint. Apply the reviewed body edits afterward.
  return sql.slice(0, finish) +
    ` IF signature=${literal(signature)} AND successor THEN${edits}\n END IF;\n` +
    sql.slice(finish)
}

export async function currentInstallationAuthenticationSource({ sourceRoot = fileURLToPath(new URL('../../', import.meta.url)) } = {}) {
  const [previous, numbered] = await Promise.all([
    predecessor({ sourceRoot }),
    readFile(resolve(sourceRoot, 'migrations', migration), 'utf8'),
  ])
  if (sha(numbered) !== migrationSha) throw Error('conversation_lineage_dispatch_migration_changed')
  const sql = lineageVerifier(previous.sql, numbered)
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

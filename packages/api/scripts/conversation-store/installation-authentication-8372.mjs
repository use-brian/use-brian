// [COMP:api/portable-restore] Authenticate the graph result projection used by full conversation history.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertAuthenticationReadOnly } from './installation-authentication-8315.mjs'
import { currentInstallationAuthenticationSource as predecessor, mailboxClassification } from './installation-authentication-8371.mjs'
import { authenticateCrmSuccessor } from './crm-release-catalog.mjs'
import { graphSignature } from './conversation-graph-set.mjs'

export const migration = '8372_conversation_selector_evidence.sql'
const migrationSha = '2b7de16e3cdc3171b78f6ddbe91881a59badbea0ace057336325469925434e49'
const sha = value => createHash('sha256').update(value).digest('hex')
const literal = value => "'" + value.replaceAll("'", "''") + "'"

export function selectorEvidenceClassification(classification) {
  const previous = mailboxClassification(classification)
  return { ...previous, ledgerCount: previous.ledgerCount + 1 }
}

function graphVerifier(sql, numbered) {
  const replacements = [...numbered.matchAll(/\$before\$([\s\S]*?)\$before\$,\s*\$after\$([\s\S]*?)\$after\$/g)]
  const header = 'CREATE FUNCTION pg_temp.a8314_conversion_source_body(signature text,parts jsonb,successor boolean)'
  const tail = ' RETURN body; END $private_page_body$;'
  const start = sql.indexOf(header)
  const finish = sql.indexOf(tail, start)
  if (start < 0 || finish < start || sql.indexOf(header, start + header.length) >= 0 || !replacements.length)
    throw Error('conversation_selector_evidence_authentication_renderer_changed')
  const edits = replacements.map(([, before, after]) => `
  marker:=${literal(before)};
  IF (length(body)-length(replace(body,marker,'')))/length(marker)<>1
  THEN RAISE EXCEPTION 'conversation_selector_evidence_authentication_marker_changed: %',left(marker,120);END IF;
  body:=replace(body,marker,${literal(after)});`).join('')
  // Keep the fused verifier's independently authenticated historical graph.
  return sql.slice(0, finish) +
    ` IF signature=${literal(graphSignature)} AND successor THEN${edits}\n END IF;\n` +
    sql.slice(finish)
}

export async function currentInstallationAuthenticationSource({ sourceRoot = fileURLToPath(new URL('../../', import.meta.url)) } = {}) {
  const [previous, numbered] = await Promise.all([
    predecessor({ sourceRoot }),
    readFile(resolve(sourceRoot, 'migrations', migration), 'utf8'),
  ])
  if (sha(numbered) !== migrationSha) throw Error('conversation_selector_evidence_migration_changed')
  const sql = graphVerifier(previous.sql, numbered)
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

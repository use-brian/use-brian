// [COMP:api/portable-restore] Rebuild the native publication graph projection from reviewed sources.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { authenticateCrmSuccessor } from './crm-release-catalog.mjs'
import { assertAuthenticationReadOnly } from './installation-authentication-8315.mjs'
import { graphSignature } from './conversation-graph-set.mjs'
import { currentInstallationAuthenticationSource as predecessor } from './installation-authentication-8385.mjs'

export const migration = '8386_native_publication_proof_projection.sql'
const migrationSha = '41ac56a67e43265f685686a16575e892b3a4e3834fa95360a0380c7ff2bd157f'
const sha = value => createHash('sha256').update(value).digest('hex')
const literal = value => "'" + value.replaceAll("'", "''") + "'"
const encodedBody = text => JSON.stringify(text).slice(1, -1).replaceAll("'", "''")

export function publicationProjectionClassification(previous) {
  return { ...previous, ledgerCount: previous.ledgerCount + 1 }
}

function publicationVerifier(previous, numbered) {
  const edits = [...numbered.matchAll(/\$before\$([\s\S]*?)\$before\$,\s*\$after\$([\s\S]*?)\$after\$/g)]
  const writer = edits.pop()
  if (edits.length !== 5 || !writer) throw Error('publication_projection_source_shape_changed')
  const encoded = encodedBody(writer[1])
  if (previous.split(encoded).length !== 2) throw Error('publication_projection_writer_marker_changed')
  const source = previous.replace(encoded, () => encodedBody(writer[2]))
  const header = 'CREATE FUNCTION pg_temp.a8314_conversion_source_body(signature text,parts jsonb,successor boolean)'
  const tail = ' RETURN body; END $private_page_body$;'
  const start = source.indexOf(header), finish = source.indexOf(tail, start)
  if (start < 0 || finish < start || source.indexOf(header, start + header.length) >= 0)
    throw Error('publication_projection_authentication_renderer_changed')
  // The predecessor renderer still authenticates the historical graph that was used to convert the installation.
  const graph = edits.map(([, before, after]) => `
  marker:=${literal(before)};
  IF (length(body)-length(replace(body,marker,'')))<>length(marker)
  THEN RAISE EXCEPTION 'publication_projection_graph_marker_changed';END IF;
  body:=replace(body,marker,${literal(after)});`).join('')
  return source.slice(0, finish) + ` IF successor AND signature=${literal(graphSignature)} THEN${graph}\n END IF;\n` + source.slice(finish)
}

export async function currentInstallationAuthenticationSource({ sourceRoot = fileURLToPath(new URL('../../', import.meta.url)) } = {}) {
  const [previous, numbered] = await Promise.all([predecessor({ sourceRoot }), readFile(resolve(sourceRoot, 'migrations', migration), 'utf8')])
  if (sha(numbered) !== migrationSha) throw Error('publication_projection_migration_changed')
  const sql = publicationVerifier(previous.sql, numbered)
  assertAuthenticationReadOnly(sql)
  return { ...previous, sql, migrationSha,
    portableSuccessor: { ...previous.portableSuccessor, migrations: [...previous.portableSuccessor.migrations, migration] },
    sourceDigest: sha(JSON.stringify({ predecessor: previous.sourceDigest, migrationSha, verifier: sha(sql) })) }
}

export async function authenticateConversationInstallation(owner, options) {
  return authenticateCrmSuccessor(owner, await currentInstallationAuthenticationSource(options))
}

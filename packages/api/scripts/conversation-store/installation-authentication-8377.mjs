// [COMP:api/portable-restore] Reconstruct the three Project floor owners
// from reviewed release sources, retaining the predecessor's pin verification.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { authenticateCrmSuccessor } from './crm-release-catalog.mjs'
import { assertAuthenticationReadOnly } from './installation-authentication-8315.mjs'
import { currentInstallationAuthenticationSource as predecessor, workerStatusClassification } from './installation-authentication-8376.mjs'

export const migration = '8377_workspace_chat_project_floor.sql'
const migrationSha = 'ae38b80229a32e7dc6c7840bee7e69d4f2b11605a169dbbbd9d8ce4f42ec926a'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const renderer = 'pg_temp.a8314_project_floor_body'

export function projectFloorClassification(classification) {
  const previous = workerStatusClassification(classification)
  return { ...previous, ledgerCount: previous.ledgerCount + 1 }
}

function projectFloorVerifier(previous, numbered) {
  const declaration = /CREATE FUNCTION pg_temp\.project_floor_body\([\s\S]*?END \$body\$;/.exec(numbered)?.[0]
  if (!declaration) throw Error('project_floor_renderer_missing')
  const header = 'CREATE FUNCTION pg_temp.a8314_conversion_source_body(signature text,parts jsonb,successor boolean)'
  const tail = ' RETURN body; END $private_page_body$;'
  const start = previous.indexOf(header)
  const end = previous.indexOf(tail, start)
  if (start < 0 || end < start || previous.indexOf(header, start + header.length) >= 0) throw Error('project_floor_renderer_changed')
  const apply = ` IF successor AND signature IN ('session_context_parent_snapshot(uuid,uuid)','conversation_message_snapshot(uuid,uuid,jsonb)')
 THEN body:=${renderer}(signature,body); END IF;\n`
  let sql = previous.slice(0,start) + declaration.replace('pg_temp.project_floor_body',renderer) + '\n'
    + previous.slice(start,end) + apply + previous.slice(end)
  // The fused reader has a standalone, source-built reference declaration.
  const fused = 'fused_l_message_snapshot(jsonb,uuid,uuid,jsonb)'
  const beginFused = sql.indexOf("EXECUTE format('CREATE FUNCTION pg_temp.a8314_f_r_fused_l_message_snapshot(")
  const args = sql.indexOf(" AS %L','", beginFused)
  const endFused = sql.indexOf("\nEND ');", args)
  if (beginFused < 0 || args < beginFused || endFused < args) throw Error('project_floor_fused_reference_changed')
  sql = sql.slice(0,args) + sql.slice(args,endFused).replace(" AS %L','",` AS %L',${renderer}('${fused}','`)
    + sql.slice(endFused).replace("\nEND ');","\nEND '));")
  assertAuthenticationReadOnly(sql)
  return sql
}

export async function currentInstallationAuthenticationSource({ sourceRoot = fileURLToPath(new URL('../../', import.meta.url)) } = {}) {
  const [previous, numbered] = await Promise.all([predecessor({sourceRoot}), readFile(resolve(sourceRoot,'migrations',migration),'utf8')])
  if (sha(numbered) !== migrationSha) throw Error('project_floor_migration_changed')
  const sql = projectFloorVerifier(previous.sql, numbered)
  return {
    ...previous, sql, migrationSha,
    cleanup: previous.cleanup + `\nDROP FUNCTION ${renderer}(text,text);`,
    portableSuccessor: { ...previous.portableSuccessor, migrations: [...previous.portableSuccessor.migrations,migration] },
    sourceDigest: sha(JSON.stringify({predecessor:previous.sourceDigest,migrationSha,verifier:sha(sql)})),
  }
}

export async function authenticateConversationInstallation(owner, options) {
  return authenticateCrmSuccessor(owner, await currentInstallationAuthenticationSource(options))
}

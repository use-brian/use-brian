// [COMP:api/migration-order] Build the 8368 private-session display receipts.
// The release retains three 8207-era records. Only the function bodies in
// those records are historical. OIDs, ownership and grants belong to this installation.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const literal = text => "'" + text.replaceAll("'", "''") + "'"

async function source(name, expected) {
  const sql = await readFile(new URL('../../migrations/' + name, import.meta.url), 'utf8')
  assert.equal(hash(sql), expected, 'Unexpected display contract source ' + name)
  return sql
}

function historicalBody(sql, name) {
  const start = sql.indexOf('CREATE FUNCTION ' + name + '(')
  const opening = sql.indexOf('AS $$', start)
  const end = sql.indexOf('$$;', opening)
  assert(start >= 0 && opening > start && end > opening, 'Missing function ' + name)
  return sql.slice(opening + 5, end)
}

export async function buildHeadDisplayRegistrySql() {
  const [display, scope, parent] = await Promise.all([
    source('8207_private_session_display.sql', '3e8b3a4cd9b55d84559d2354f3eacdd3e35a3dcc188121fd8d4c2d9b304cdbcd'),
    source('8079_native_knowledge_body_update.sql', 'ca70c2eae4f607aa03188a1aa3a2eda9261183f9bfdbf8db70026663985e7b81'),
    source('81470_private_chat_recovery.sql', '3378118967e167ebbb913e50d95bff089c7c605e1c3f33881743521ff47b8f24'),
  ])
  const roster = display.match(/INSERT INTO private_session_display_contract\(signature,fingerprint\)[\s\S]*?FROM unnest\((ARRAY\[[\s\S]*?\])\) signature/)
  assert(roster, 'Missing display contract roster in 8207')
  const signatures = [...roster[1].matchAll(/'(public\.[a-z_]+\([^']*\))'/g)].map(match => match[1])
  assert.equal(signatures.length, 24)
  assert.equal(new Set(signatures).size, 24)

  const profiles = [
    {
      signature: 'public.read_private_session_display(uuid,uuid,uuid,integer,integer,integer)',
      body: historicalBody(display, 'read_private_session_display'),
      sha256: 'e58f7db94e7d1887f08cf87afce13a132fa88c620f652181f419f21780b1b367',
    },
    {
      signature: 'public.read_admitted_native_scope_snapshot(uuid,text,uuid)',
      // The 8135 guard was already installed when 8207 recorded this row.
      body: historicalBody(scope, 'read_admitted_native_scope_snapshot').replace('BEGIN',
        'BEGIN\n -- Recording privacy admission precedes body selection.\n IF NOT recording_source_read_allowed(w,k,i) THEN RETURN NULL;END IF;'),
      sha256: '90863ef2037d3e5326381afeba23052971da0263006cb83116c68ddf3ac48b78',
    },
    {
      signature: 'public.private_session_display_parent(uuid,uuid,uuid,integer)',
      // 8207 cloned its read-only parent from the 81470 function.
      body: historicalBody(parent, 'read_native_session_recovery_parent').replaceAll('FOR UPDATE', 'FOR SHARE'),
      sha256: '39a441067bfaad9a9a1bff7e423cb8464434a34bbe1c8e2ac560e36c2f34a59c',
    },
  ]
  const projected = profiles.map(({ signature, body, sha256 }) => {
    assert(signatures.includes(signature))
    assert.equal(hash(body), sha256, 'Historical display body changed for ' + signature)
    return 'WHEN ' + literal(signature) + " THEN jsonb_set(to_jsonb(p),'{prosrc}',to_jsonb(" + literal(body) + '::text))'
  }).join('\n    ')
  return `
INSERT INTO public.private_session_display_contract(signature,fingerprint)
 SELECT signature,encode(sha256(convert_to((CASE signature
    ${projected}
    ELSE to_jsonb(p) END)::text,'UTF8')),'hex')
 FROM unnest(ARRAY[${signatures.map(literal).join(',')}]::text[]) AS roster(signature)
 JOIN pg_catalog.pg_proc p ON p.oid=to_regprocedure(roster.signature);
DO $check_display_registry$
BEGIN
 IF (SELECT count(*) FROM public.private_session_display_contract) <> 24 THEN
  RAISE EXCEPTION 'baseline_display_registry_incomplete';
 END IF;
END $check_display_registry$;
`
}

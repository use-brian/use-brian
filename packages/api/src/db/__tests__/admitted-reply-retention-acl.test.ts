import { readFileSync } from 'node:fs'
import { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// Exercise the exact comparison shipped by the forward migration, rather than
// a second implementation that could accidentally accept broader grants.
const source = readFileSync(new URL('../../../migrations/8385_admitted_native_reply_retention.sql', import.meta.url), 'utf8')
const start = source.indexOf('   OR (SELECT array_agg(acl ORDER BY')
const end = source.indexOf('\n   OR (length(original.prosrc)', start)
if (start < 0 || end < 0) throw new Error('Admitted reply ACL comparison source changed')
const predicate = source.slice(start, end).trim().replace(/^OR /, '')
  .replaceAll('original.proacl', '$1::aclitem[]').replaceAll('original.proowner', '$2::oid')
  .replaceAll('edit.app_execute', '$3::boolean')

let db: PGlite, owner: number
beforeAll(async () => {
  db = new PGlite()
  await db.exec('CREATE ROLE migration_owner; CREATE ROLE app_user; CREATE ROLE extra_principal;')
  owner = Number((await db.query<{ id: number }>("SELECT 'migration_owner'::regrole::oid AS id")).rows[0].id)
}, 30_000)
afterAll(async () => { await db?.close() })

async function allowed(acl: string[] | null, applicationExecute = true) {
  return (await db.query<{ allowed: boolean }>(`SELECT NOT (${predicate}) AS allowed`, [acl, owner, applicationExecute])).rows[0].allowed
}
const ownerGrant = 'migration_owner=X/migration_owner'
const applicationGrant = 'app_user=X/migration_owner'

describe('[COMP:api/native-turn-frame] exact legacy ACL portability', () => {
  it('accepts fresh and legacy ordering of the same exact grants', async () => {
    expect(await allowed([ownerGrant, applicationGrant])).toBe(true)
    expect(await allowed([applicationGrant, ownerGrant])).toBe(true)
    expect(await allowed([ownerGrant], false)).toBe(true)
  })
  it.each([
    [ownerGrant],
    [applicationGrant],
    [ownerGrant, applicationGrant, '=X/migration_owner'],
    [ownerGrant, applicationGrant, 'extra_principal=X/migration_owner'],
    [ownerGrant, 'app_user=X*/migration_owner'],
    [ownerGrant, 'app_user=X/extra_principal'],
    [ownerGrant, applicationGrant, ownerGrant],
  ])('refuses missing, extra, duplicate or altered grants (%j)', async (...items) => {
    expect(await allowed(items)).toBe(false)
  })
  it('does not allow the private helper to inherit application or default PUBLIC execution', async () => {
    expect(await allowed([ownerGrant, applicationGrant], false)).toBe(false)
    expect(await allowed(null, false)).toBe(false)
    expect(await allowed(null)).toBe(false)
  })
})

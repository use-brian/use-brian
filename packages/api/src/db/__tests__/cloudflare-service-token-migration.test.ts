import { readFileSync } from 'node:fs'
import { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const migration = (name: string) => readFileSync(new URL(`../../../migrations/${name}`, import.meta.url), 'utf8')
const successor = '8360_connector_credentials_type_cloudflare_service_token.sql'
const existingTypes = ['none', 'oauth', 'bearer', 'custom_header', 'gcs', 's3', 'imap', 'local', 'cli']
let db: PGlite

describe('Cloudflare service token credential migration', () => {
  beforeAll(async () => {
    db = new PGlite()
    // Minimal fixture: execute the real predecessor constraint, not a copy.
    await db.exec(`CREATE TABLE public.connector_instance (
      credentials_type text NOT NULL DEFAULT 'none',
      credentials bytea,
      config jsonb NOT NULL DEFAULT '{}'::jsonb
    )`)
    await db.exec(migration('387_connector_credentials_type_cli.sql'))
    for (const type of existingTypes) {
      await db.query('INSERT INTO public.connector_instance(credentials_type) VALUES ($1)', [type])
    }
  }, 30_000)

  afterAll(async () => { await db?.close() })

  it('widens the installed constraint without changing existing rows or accepting unknown types', async () => {
    await expect(db.query("INSERT INTO public.connector_instance(credentials_type) VALUES ('cloudflare_service_token')"))
      .rejects.toMatchObject({ code: '23514' })
    const before = await db.query('SELECT * FROM public.connector_instance ORDER BY credentials_type')
    await db.exec(migration(successor))
    expect((await db.query('SELECT * FROM public.connector_instance ORDER BY credentials_type')).rows).toEqual(before.rows)

    for (const type of [...existingTypes, 'cloudflare_service_token']) {
      await db.query('INSERT INTO public.connector_instance(credentials_type) VALUES ($1)', [type])
    }
    await expect(db.query("INSERT INTO public.connector_instance(credentials_type) VALUES ('unknown_auth')"))
      .rejects.toMatchObject({ code: '23514' })
    await expect(db.query("UPDATE public.connector_instance SET credentials_type = 'unknown_auth' WHERE credentials_type = 'cloudflare_service_token'"))
      .rejects.toMatchObject({ code: '23514' })

    // Reapplication follows the established DROP/ADD constraint convention.
    await db.exec(migration(successor))
    expect((await db.query("SELECT credentials_type FROM public.connector_instance WHERE credentials_type = 'cloudflare_service_token'")).rows)
      .toEqual([{ credentials_type: 'cloudflare_service_token' }])
  })
})

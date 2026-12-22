import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { expect, it } from 'vitest'

// Retiring the webhook store must not change access to historical snapshots.
it.runIf(process.env.DATABASE_URL)('keeps legacy Telegram discussion tables private and scoped to their installation', async () => {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL })
  const schema = `tg_context_${randomUUID().replaceAll('-', '')}`
  await client.connect()
  try {
    await client.query(`CREATE SCHEMA ${schema}`)
    await client.query(`SET search_path TO ${schema}`)
    await client.query('CREATE TABLE channel_integrations (id uuid PRIMARY KEY)')
    await client.query(readFileSync(new URL('../../migrations/563_telegram_discussion_context.sql', import.meta.url), 'utf8'))
    const tables = await client.query(`SELECT relrowsecurity FROM pg_class WHERE relnamespace=$1::regnamespace AND relkind='r' AND relname LIKE 'telegram_%'`, [schema])
    expect(tables.rows).toEqual([{ relrowsecurity: true }, { relrowsecurity: true }])
    expect((await client.query('SELECT * FROM pg_policies WHERE schemaname=$1', [schema])).rowCount).toBe(0)
    const a = randomUUID(), b = randomUUID()
    await client.query('INSERT INTO channel_integrations VALUES ($1),($2)', [a, b])
    for (const id of [a, b]) {
      await client.query(`INSERT INTO telegram_channel_posts VALUES ($1,'-10','7','Post')`, [id])
      await client.query(`INSERT INTO telegram_discussion_roots VALUES ($1,'-20','30','-10','7',NULL)`, [id])
    }
    await client.query('DELETE FROM channel_integrations WHERE id=$1', [b])
    expect((await client.query('SELECT integration_id FROM telegram_channel_posts')).rows).toEqual([{ integration_id: a }])
    expect((await client.query('SELECT integration_id FROM telegram_discussion_roots')).rows).toEqual([{ integration_id: a }])
  } finally {
    await client.query('ROLLBACK')
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    await client.end()
  }
})

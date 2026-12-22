import { PGlite } from '@electric-sql/pglite'
import { readFile } from 'node:fs/promises'
import { expect, it } from 'vitest'

// The upload path is retired; existing installations still retain old receipts.
it('[COMP:channels/media-receipt] keeps legacy receipts unique and deletes them with their workspace', async () => {
  const db = new PGlite()
  try {
    await db.exec('CREATE TABLE workspaces(id UUID PRIMARY KEY)')
    await db.exec(await readFile(new URL('../../../migrations/772_channel_media_receipts.sql', import.meta.url), 'utf8'))
    const workspaceId = '11111111-1111-4111-8111-111111111111'
    await db.query('INSERT INTO workspaces(id) VALUES($1)', [workspaceId])
    const insert = () => db.query(`INSERT INTO channel_media_receipts
      (workspace_id,channel_type,conversation_id,operation_key,state)
      VALUES ($1,'telegram','-100:topic:7','message:123','complete') ON CONFLICT DO NOTHING`, [workspaceId])
    await insert()
    await insert()
    expect((await db.query('SELECT state FROM channel_media_receipts')).rows).toEqual([{ state: 'complete' }])
    await db.query('DELETE FROM workspaces WHERE id=$1', [workspaceId])
    expect((await db.query('SELECT * FROM channel_media_receipts')).rows).toEqual([])
  } finally { await db.close() }
})

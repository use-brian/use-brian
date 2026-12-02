import type { Pool, PoolClient } from 'pg'

/** Own a fresh client from the caller-selected pool. The caller still owns all
 * role/authority setup inside work. Not for borrowed clients or early commits. */
export async function withOwnedTransaction<T>(
  pool: Pick<Pool, 'connect'>,
  rollbackError: 'propagate' | 'suppress',
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const result = await work(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    const rollback = client.query('ROLLBACK')
    if (rollbackError === 'suppress') await rollback.catch(() => {})
    else await rollback
    throw error
  } finally {
    client.release()
  }
}

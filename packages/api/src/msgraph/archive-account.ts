import type { Pool } from 'pg'
import { z } from 'zod'
import { getConnectorConfig } from '../connector-config.js'
import { decryptCredentials, encryptCredentials } from '../db/credential-crypto.js'
import { normalizeStoredCredentials } from '../db/connector-store.js'
import { MsGraphError } from './client.js'
import { createTeamsArchiveGraph } from './archive-graph.js'
import { createMsGraphTokenManager, packMsGraphTokens, unpackMsGraphTokens } from './token.js'

export type TeamsArchiveOwner = { workspaceId: string; instanceId: string; ownerUserId: string }

const ownsConnection = `i.id=$1 AND i.user_id=$2 AND i.provider='msgraph' AND i.scope='user' AND i.connected
  AND EXISTS (SELECT 1 FROM workspace_members m WHERE m.user_id=i.user_id AND m.workspace_id=$3)`
class CredentialChanged extends Error {}

/** Bind each operation to the credential actually used for that Graph request.
 * Fence rotation against reconnect, transfer and disconnect without reserving
 * a database connection while waiting on Microsoft. */
export function createTeamsArchiveAccountResolver(pool: Pool, key: Buffer) {
  return async function resolve(owner: TeamsArchiveOwner, expected?: { accountId: string; tenantId: string }) {
    const ids = [owner.instanceId, owner.ownerUserId, owner.workspaceId]
    for (let attempt = 0; attempt < 3; attempt++) {
      const { rows } = await pool.query<{ credentials: Buffer }>(`
        SELECT credentials FROM connector_instance i WHERE ${ownsConnection}
          AND credentials IS NOT NULL`, ids)
      const initial = rows[0]?.credentials
      const envelope = initial && normalizeStoredCredentials(decryptCredentials(initial, key))
      const tokens = envelope?.type === 'oauth' && unpackMsGraphTokens(envelope.client_secret)
      if (!tokens || !envelope || envelope.type !== 'oauth') throw new MsGraphError(403, 'Teams connection unavailable')
      const tenantId = z.string().uuid().safeParse(tokens.tenantId)
      if (!tenantId.success) throw new MsGraphError(409, 'Reconnect Teams to verify the Microsoft tenant')
      const app = getConnectorConfig('msgraph')
      const manager = createMsGraphTokenManager({
        clientId: tokens.appClientId ?? app?.clientId ?? '',
        clientSecret: tokens.appClientSecret ?? app?.clientSecret ?? '',
        tenantId: tenantId.data,
        fetchImpl: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(15_000) }),
        store: {
          getTokens: async () => tokens,
          async persistTokens(next) {
            const encrypted = encryptCredentials({ ...envelope, client_secret: packMsGraphTokens(next) }, key)
            const result = await pool.query(`UPDATE connector_instance i SET credentials=$4
              WHERE ${ownsConnection} AND i.credentials=$5`, [...ids, encrypted, initial])
            if (!result.rowCount) throw new CredentialChanged()
          },
        },
      })
      try {
        const token = await manager.getAccessToken()
        const graph = createTeamsArchiveGraph({ getAccessToken: async () => token })
        // Pre-archive full grants carry tid but may lack the Microsoft object ID.
        const accountId = tokens.objectId ?? await graph.accountId()
        if (expected && (accountId !== expected.accountId || tenantId.data !== expected.tenantId)) {
          throw new MsGraphError(409, 'The connected Microsoft account has changed')
        }
        return { graph, token, accountId, tenantId: tenantId.data }
      } catch (error) {
        if (!(error instanceof CredentialChanged)) throw error
      }
    }
    throw new MsGraphError(409, 'The Teams connection changed during authentication')
  }
}

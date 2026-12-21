/** An ordinary connection loses unsigned access as soon as trust is recorded. [COMP:api/external-source-access] */
import { SourceProtocolError } from '@use-brian/brian-app/connector'
import { getPool } from '../db/client.js'

export async function hasSourceProfile(workspaceId: string, instanceId: string) {
  // Pending and revoked profiles are protected too.
  const result = await getPool().query(
    'SELECT 1 FROM connector_source_profiles WHERE workspace_id=$1 AND original_connector_instance_id=$2 LIMIT 1',
    [workspaceId, instanceId],
  )
  return result.rows.length > 0
}

export function legacySourceAdmission(workspaceId: string, instanceId: string) {
  let invalid = false
  return async () => {
    if (invalid) throw new SourceProtocolError('source_unavailable')
    try {
      if (await hasSourceProfile(workspaceId, instanceId) || invalid) throw new SourceProtocolError('source_unavailable')
    } catch (error) {
      invalid = true
      throw error
    }
  }
}

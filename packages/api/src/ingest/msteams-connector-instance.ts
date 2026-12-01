/** Teams pairs a metadata-only instance until Pipeline C supports Teams rules. [COMP:api/msteams-connector-instance] */

import { ensureChannelConnectorInstance } from './channel-connector-instance.js'

export type EnsureMsTeamsCiInput = {
  channelIntegrationId: string
  actingUserId: string
  expectedIdentityGeneration?: number
}

export async function ensureMsTeamsConnectorInstance(input: EnsureMsTeamsCiInput): Promise<string> {
  return ensureChannelConnectorInstance({
    ...input,
    provider: 'msteams',
    buildConfig: ({ teamId }) => ({ msteams_tenant_id: teamId }),
  })
}

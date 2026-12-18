// [COMP:api/portable-restore] Pending workflow approvals stay at their issuing installation.
import { reviewedTelegramRecoveryRelease } from './installation-authentication-8374.mjs'
import { currentInstallationAuthenticationSource as predecessor } from './installation-authentication-8403.mjs'

const table = 'recorded_workflow_proposals'

export const recordedProposalRelease = reviewedTelegramRecoveryRelease(
  predecessor, '8404_recorded_workflow_proposals.sql',
  '9b45f0efe572b0167f2d36420f525cce4ec1353b1f1dfc88a4b8d81eaed7dff0',
  { functions: ['consume_recorded_workflow_proposal'], tables: [table], types: [], triggers: [] },
  'fd6a5af3757fac210a938cb7df372ecb746f36bcf1e0f0e3a849bc2589ba6acf',
)

export function recordedProposalClassification(previous) {
  return { ...previous, ledgerCount: previous.ledgerCount + 1, tables: [...previous.tables, {
    schema: 'public', table, ownership: 'installation_derived',
    generatedColumns: [], identityColumns: [], forceRls: false, namedSlots: [],
  }] }
}

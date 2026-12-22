// [COMP:api/portable-restore] Restore routing choices, not the workspace bearer.
import { reviewedTelegramRecoveryRelease } from './installation-authentication-8374.mjs'
import { personalPlanRelease } from './installation-authentication-8409.mjs'

const table = 'workspace_aliyun_token_plan'
export const workspacePlanRelease = reviewedTelegramRecoveryRelease(
  personalPlanRelease.currentInstallationAuthenticationSource, '8410_workspace_aliyun_token_plan.sql',
  '3b8bc016003e825ad538167c1cd18c0fdd2eb8554d9ee9424b347360d4464b2a',
  { functions: [], tables: [table], types: [], triggers: [] },
  '6e07475749a3804c137a79ae38d7dd213949e8f429a35e0153c2c339ccfc9fe8',
)

export function workspacePlanClassification(previous) {
  return { ...previous, ledgerCount: previous.ledgerCount + 1, tables: [...previous.tables, {
    schema: 'public', table, ownership: 'installation_derived',
    generatedColumns: [], identityColumns: [], forceRls: false, namedSlots: [],
  }] }
}

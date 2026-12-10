// [COMP:api/portable-restore] Workspace Home department policy is durable.
import { reviewedTelegramRecoveryRelease } from './installation-authentication-8374.mjs'
import { recordedProposalRelease } from './installation-authentication-8387.mjs'

const table = 'workspace_home_department_policies'

export const homeDepartmentPolicyRelease = reviewedTelegramRecoveryRelease(
  recordedProposalRelease.currentInstallationAuthenticationSource,
  '8388_workspace_home_department_policy.sql',
  '362700bfe55990a956f01ac658ae91adde704057ea4577e6bc8469b1bd89a050',
  {
    functions: ['department_home_policy', 'department_set_home_policy', 'department_set_home', 'guard_department_home_command'],
    tables: [table], types: [], triggers: ['workspace_member_home_command_guard'],
  },
  '13c8841558ad4c76f99b269b3829db586bd80d176d3f70ae1d497337d6d5642f',
)

export function homeDepartmentPolicyClassification(previous) {
  return { ...previous, ledgerCount: previous.ledgerCount + 1, tables: [...previous.tables, {
    schema: 'public', table, ownership: 'durable',
    generatedColumns: [], identityColumns: [], forceRls: false, namedSlots: [],
  }] }
}

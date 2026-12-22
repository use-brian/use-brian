// [COMP:api/portable-restore] Personal subscriptions require a new opt-in after transfer.
import { reviewedTelegramRecoveryRelease } from './installation-authentication-8374.mjs'
import { pageProjectRelease } from './installation-authentication-8408.mjs'

const table = 'personal_qwen_coding_plan'
export const personalPlanRelease = reviewedTelegramRecoveryRelease(
  pageProjectRelease.currentInstallationAuthenticationSource, '8409_personal_qwen_coding_plan.sql',
  'b231fe77b063919caa748eda81676ea733193f249bd1d245d66d895aea58232d',
  { functions: [], tables: [table], types: [], triggers: [] },
  '54751a9cead354b72e3ac5ca46ce71c4a23e66bf86b3935fdd05d9dd97a821d4',
)

export function personalPlanClassification(previous) {
  return { ...previous, ledgerCount: previous.ledgerCount + 1, tables: [...previous.tables, {
    schema: 'public', table, ownership: 'installation_derived',
    generatedColumns: [], identityColumns: [], forceRls: false, namedSlots: [],
  }] }
}

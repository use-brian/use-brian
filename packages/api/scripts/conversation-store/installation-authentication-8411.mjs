// [COMP:api/portable-restore] Native external dependency admission changes one private routine.
import { reviewedTelegramRecoveryRelease } from './installation-authentication-8374.mjs'
import { workspacePlanRelease } from './installation-authentication-8410.mjs'

export function externalDependencyClassification(previous) {
  return { ...previous, ledgerCount: previous.ledgerCount + 1 }
}

export const externalDependencyRelease = reviewedTelegramRecoveryRelease(
  workspacePlanRelease.currentInstallationAuthenticationSource, '8411_batched_external_source_dependencies.sql',
  'a4cadf7fafa2f23844c71b4f69e795208097dfb7e04842e197f2d58cb41fd315',
  { functions: ['read_admitted_external_source_dependencies_before_fields'], tables: [], types: [], triggers: [] },
  '489490a5762a6ede4693701c029d364527d16c41c08a037c9aa3128176589bb2',
)

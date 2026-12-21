// [COMP:api/portable-restore] Page-specific Project floor and collection moves.
import { createHash } from 'node:crypto'
import { reviewedTelegramRecoveryRelease } from './installation-authentication-8374.mjs'
import { currentInstallationAuthenticationSource as privateMemorySource } from './installation-authentication-8406.mjs'

export function pageProjectClassification(previous) {
  return { ...previous, ledgerCount: previous.ledgerCount + 1 }
}

// The generic native floor is still required on every other table. Pin its
// exact remaining trigger set as well as the replacement on saved_views.
async function pageFloorPredecessor(options) {
  const previous = await privateMemorySource(options)
  const oldFloor = '764c80098b360111ad0998c55795021dd65a61c3090da0d1b62bd7fc9196a424'
  const newFloor = '518d9b0798f09fd2240d114637dca0e0cf9be24c31d48afa9cf20c089313c1e0'
  if (!previous.additionalCatalogs.some(entry => entry.sha256 === oldFloor)) throw Error('page_project_predecessor_changed')
  return {
    ...previous,
    additionalCatalogs: previous.additionalCatalogs.map(entry => entry.sha256 === oldFloor ? { ...entry, sha256: newFloor } : entry),
    sourceDigest: createHash('sha256').update(JSON.stringify([previous.sourceDigest, oldFloor, newFloor])).digest('hex'),
  }
}

export const pageProjectRelease = reviewedTelegramRecoveryRelease(
  pageFloorPredecessor, '8408_page_project_placement.sql',
  '3509d6e51983499bfd0baeb5c69d6cb160f418478c5327e7768de52afb967797',
  {
    functions: ['saved_view_operation_scope_allows', 'guard_saved_view_shared_project', 'check_page_collection_edges'],
    tables: [], types: [], triggers: ['saved_views_shared_project_guard', 'page_collection_edges'],
  },
  '02f82eaff8c208170f015a035545ea34c0049852f2f6a4bc088e113f54c968f9',
)

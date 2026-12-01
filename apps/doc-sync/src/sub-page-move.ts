import * as Y from 'yjs'
import { applyOpsToYDoc, pageToYDoc, yDocToSnapshot, type DocOp } from '@use-brian/doc-model'
import { canonicalBlocksJson } from '@use-brian/core/doc/brief-types.js'
import { applyOps } from '@use-brian/core/doc/ops.js'
import type { Op } from '@use-brian/core/doc/page-types.js'
import type { SubPageMoveGuard } from '@use-brian/core/doc/sub-page-move.js'
import type { Page } from '@use-brian/core/views/blocks.js'

// First open supplies missing paragraph IDs inside rich-text blocks. Each
// Page receives its own new IDs. Match generated IDs only at those exact
// positions; preserve all text, marks, authored IDs and other attributes.
function matchParagraphIds(expected: unknown, actual: unknown): unknown {
  if (Array.isArray(expected)) return expected.map((v, i) => matchParagraphIds(v, Array.isArray(actual) ? actual[i] : undefined))
  if (!expected || typeof expected !== 'object' || !actual || typeof actual !== 'object') return expected
  const left = expected as Record<string, unknown>, right = actual as Record<string, unknown>
  const result = Object.fromEntries(Object.entries(left).map(([k, v]) => [k, matchParagraphIds(v, right[k])]))
  if (left.type === 'paragraph' && right.type === 'paragraph') {
    const attrs = left.attrs as Record<string, unknown> | undefined
    const liveAttrs = right.attrs as Record<string, unknown> | undefined
    if (attrs?.blockId == null && typeof liveAttrs?.blockId === 'string') result.attrs = { ...attrs, blockId: liveAttrs.blockId }
  }
  return result
}

function matchesPage(expected: Page, actual: Page): boolean {
  if (canonicalBlocksJson(expected.blocks) === canonicalBlocksJson(actual.blocks)) return true
  const encoded = pageToYDoc(expected, '')
  try {
    const normalized = yDocToSnapshot(encoded).page
    return canonicalBlocksJson(matchParagraphIds(normalized.blocks, actual.blocks) as Page['blocks']) === canonicalBlocksJson(actual.blocks)
  } finally {
    encoded.destroy()
  }
}

/** Called synchronously inside the parent's direct-connection transaction.
 * A Yjs transaction has no rollback. Stage on a clone and merge its exact
 * update only after both the destination and the full resulting parent match. */
export function applyVerifiedSubPageMove(
  parent: Y.Doc, child: Y.Doc, guard: SubPageMoveGuard, ops: DocOp[],
): boolean {
  const source = yDocToSnapshot(parent).page
  const destination = yDocToSnapshot(child).page
  if (!matchesPage(guard.parent, source) || !matchesPage(guard.child, destination)) return false
  const [link, ...deletes] = ops
  if (link?.op !== 'add' || link.block.kind !== 'child_page' || link.block.childPageId !== guard.childId ||
    deletes.length !== destination.blocks.length ||
    !deletes.every((op, i) => op.op === 'delete' && op.blockId === destination.blocks[i].id)) return false
  const copiedIds = new Set(destination.blocks.map(b => b.id))
  if (!link.after || copiedIds.has(link.after) ||
    (link.after !== 'start' && link.after !== 'end' && !source.blocks.some(b => b.id === link.after))) return false
  if (canonicalBlocksJson(guard.parent.blocks.filter(b => copiedIds.has(b.id))) !== canonicalBlocksJson(guard.child.blocks)) return false
  const staged = new Y.Doc()
  try {
    Y.applyUpdate(staged, Y.encodeStateAsUpdate(parent))
    const result = applyOpsToYDoc(staged, ops)
    if (result.skipped.length) return false
    const expected = applyOps(source, ops as Op[]).page
    if (canonicalBlocksJson(yDocToSnapshot(staged).page.blocks) !== canonicalBlocksJson(expected.blocks)) return false
    Y.applyUpdate(parent, Y.encodeStateAsUpdate(staged, Y.encodeStateVector(parent)))
    return true
  } finally {
    staged.destroy()
  }
}

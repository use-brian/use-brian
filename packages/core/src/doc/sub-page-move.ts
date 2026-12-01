import { stableUuidFromSeed } from '../stable-uuid.js'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { ToolContext } from '@use-brian/agent-runtime/tools/types.js'
import { pageSchema, type Block, type Page } from '../views/blocks.js'
import type { SavedView } from '../views/types.js'
import { applyOps } from './ops.js'
import type { Op } from './page-types.js'
import type { DocPageRead, DocToolDeps } from './tools.js'
import { buildUndoEntry } from './undo.js'

export const subPageMoveSchema = z.object({
  expectedVersion: z.number().int().nonnegative(),
  blockIds: z.array(z.string().min(1).max(128)).min(1).max(1000),
  after: z.string().min(1).max(128).describe('Retained parent block ID, start or end, where the child link belongs.'),
})

export const subPageMoveGuardSchema = z.object({
  parent: pageSchema,
  child: pageSchema,
  expectedVersion: z.number().int().nonnegative(),
  childId: z.string().uuid(),
})
export type SubPageMoveGuard = { parent: Page; childId: string; child: Page; expectedVersion: number }

/** Copy exact source blocks first. Only the owning source writer may unlink
 * them, after checking both current Pages. A replay uses the same child. */
export async function moveBlocksToSubPage(
  deps: Pick<DocToolDeps, 'savedViewStore' | 'docPageStore' | 'docGateway'>,
  context: ToolContext, parent: SavedView, title: string,
  move: z.infer<typeof subPageMoveSchema>, icon?: string,
): Promise<{ child: SavedView; document: DocPageRead }> {
  const { userId, workspaceId } = context
  if (!workspaceId || parent.workspaceId !== workspaceId || parent.canEdit === false) throw new Error('Parent Page edit access is required.')
  const selected = new Set(move.blockIds)
  if (selected.size !== move.blockIds.length || selected.has(move.after)) throw new Error('Select distinct block IDs and a link position outside the selection.')
  const childId = stableUuidFromSeed(JSON.stringify(['sub-page-move', workspaceId, userId, parent.id, [...selected].sort()]))
  const source = await deps.docPageStore.getVersionedPage(userId, parent.id, context)
  if (!source) throw new Error('Source Page is unavailable.')
  const blocks = source.page.blocks.filter(block => selected.has(block.id))
  let child = await deps.savedViewStore.getById(userId, childId)
  if (child && (child.workspaceId !== workspaceId || child.createdBy !== userId || child.nestParentId !== parent.id || child.canEdit === false)) {
    throw new Error('The existing destination Page is unavailable or moved.')
  }
  if (child && !blocks.length && source.page.blocks.some(block => block.kind === 'child_page' && block.childPageId === childId)) {
    const document = await deps.docPageStore.getVersionedPage(userId, child.id, context)
    if (!document) throw new Error('The existing destination Page is unavailable.')
    if (document.page.blocks.filter(block => selected.has(block.id)).length !== selected.size) {
      throw new Error(`The parent already links to child Page ${child.id}, but its selected blocks have since changed. Review the current child before editing it.`)
    }
    return { child, document }
  }
  if (source.version !== move.expectedVersion || blocks.length !== selected.size) throw new Error('The source Page changed. Read its current blocks before moving them.')
  if (move.after !== 'start' && move.after !== 'end' && !source.page.blocks.some(block => block.id === move.after)) throw new Error('The link position is no longer on the source Page.')
  const page: Page = { blocks }
  if (!child) {
    child = await deps.savedViewStore.createDraft({
      id: childId, userId, workspaceId, writtenBy: 'system', name: title, nameOrigin: 'user', icon: icon ?? null,
      entity: 'tasks', viewType: 'table', binding: { entity: 'tasks', viewType: 'table' },
      state: 'saved', nestParentId: parent.id, page,
    }, { provenance: { kind: 'page-block-move', actorId: userId, parentId: parent.id, version: source.version, blockIds: [...selected] } })
  }
  if (!child || child.nestParentId !== parent.id || !isDeepStrictEqual(child.page, page)) {
    throw new Error(`Could not verify the child copy${child ? ' on Page ' + child.id : ''}. The original blocks were retained.`)
  }
  const link: Block = { kind: 'child_page', id: child.id, childPageId: child.id }
  const ops: Op[] = [
    { op: 'add', after: move.after, block: link },
    ...blocks.map(block => ({ op: 'delete' as const, blockId: block.id })),
  ]
  const guard: SubPageMoveGuard = { parent: source.page, childId: child.id, child: page, expectedVersion: source.version }
  const failure = `Child Page ${child.id} exists. The parent move could not be confirmed. Reuse the original selection to reconcile it.`
  if (deps.docGateway) {
    const result = await deps.docGateway.applyOps({ userId, pageId: parent.id, ops, moveGuard: guard, moveContext: context })
    if ('error' in result || result.skipped.length || !result.page) throw new Error(failure)
  } else {
    if (source.collaborative) throw new Error(failure)
    const next = applyOps(source.page, ops)
    const undo = buildUndoEntry(source.page, ops, next.idMap, source.version + 1)
    if (!await deps.docPageStore.applyPatch({ userId, pageId: parent.id, expectedVersion: source.version,
      nextPage: next.page, undo, moveGuard: guard })) throw new Error(failure)
  }
  const document = await deps.docPageStore.getVersionedPage(userId, child.id, context)
  if (!document) throw new Error(`Child Page ${child.id} was created, but its latest content could not be read.`)
  return { child, document }
}

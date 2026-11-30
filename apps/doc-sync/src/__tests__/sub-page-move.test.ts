import { describe, expect, it } from 'vitest'
import { FRAGMENT_FIELD, healBlockIds, pageToYDoc, yDocToSnapshot, type DocOp } from '@use-brian/doc-model'
import { blocksToMarkdown } from '@use-brian/core/doc/to-markdown.js'
import type { Page } from '@use-brian/core/views/blocks.js'
import { applyVerifiedSubPageMove } from '../sub-page-move.js'

describe('[COMP:doc/sub-page-tool] collaborative sub-page move', () => {
  const childId = '00000000-0000-4000-8000-000000000001'
  const page: Page = { blocks: [
    { kind: 'heading', id: 'section', text: 'Planning', level: 2 },
    { kind: 'bulleted_list_item', id: 'a', richText: { type: 'doc', content: [
      { type: 'paragraph', attrs: { blockId: 'p-a' }, content: [{ type: 'text', text: 'Keep the amount and timing.' }] },
    ] } },
    { kind: 'bulleted_list_item', id: 'b', richText: { type: 'doc', content: [
      { type: 'paragraph', attrs: { blockId: 'p-b' }, content: [{ type: 'text', text: 'Record the decision.' }] },
    ] } },
  ] }
  const ops: DocOp[] = [
    { op: 'add', after: 'section', block: { kind: 'child_page', id: childId, childPageId: childId } },
    { op: 'delete', blockId: 'a' }, { op: 'delete', blockId: 'b' },
  ]

  it('moves a legacy list after both newly opened rooms receive different paragraph IDs', () => {
    const raw = { blocks: page.blocks.map(block => block.kind === 'bulleted_list_item' ? {
      ...block, richText: { content: [{ type: 'paragraph', content: [{ type: 'text', text: `Keep ${block.id}` }] }] },
    } : block) }
    const copied = { blocks: raw.blocks.slice(1) }
    const parent = pageToYDoc(raw, 'Parent'), child = pageToYDoc(copied, 'Child')
    try {
      for (const doc of [parent, child]) healBlockIds(doc.getXmlFragment(FRAGMENT_FIELD))
      expect(applyVerifiedSubPageMove(parent,child,{ expectedVersion: 1,childId,child: copied,parent: raw },ops)).toBe(true)
      expect(blocksToMarkdown(yDocToSnapshot(child).page)).toBe('- Keep a\n- Keep b')
    } finally {
      child.destroy()
      parent.destroy()
    }
  })

  it.each(['matches', 'source changed', 'child changed', 'bad link placement'] as const)('%s', variant => {
    const parent = pageToYDoc(page, 'Parent')
    const source = yDocToSnapshot(parent).page
    const copied = { blocks: source.blocks.slice(1) }
    const child = pageToYDoc(variant === 'child changed' ? { blocks: [] } : copied, 'Child')
    const guard = { expectedVersion: 5, childId, child: copied, parent: variant === 'source changed' ? { blocks: [] } : source }
    try {
      expect(applyVerifiedSubPageMove(parent, child, guard,
        variant === 'bad link placement' ? [{ ...ops[0], after: 'missing' } as DocOp, ...ops.slice(1)] : ops,
      )).toBe(variant === 'matches')
      const after = yDocToSnapshot(parent).page
      if (variant === 'matches') {
        expect(after.blocks.map(b => b.id)).toEqual(['section', childId])
        expect(blocksToMarkdown(yDocToSnapshot(child).page)).toBe('- Keep the amount and timing.\n- Record the decision.')
      } else {
        expect(after).toEqual(source)
      }
    } finally {
      parent.destroy()
      child.destroy()
    }
  })
})

// @vitest-environment jsdom
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import { PersonProperty } from '../person.js'
import { RelationProperty } from '../relation.js'

const members = [
  { type: 'person', id: 'a', name: 'First' },
  { type: 'person', id: 'b', name: 'Second', initials: 'S' },
] as const
const relationOptions = [
  { type: 'relation', id: 'a', label: 'First', entityType: 'company' },
  { type: 'relation', id: 'b', label: 'Second', entityType: 'task' },
] as const

for (const [property, hints, options] of [
  [PersonProperty, { members }, members],
  [RelationProperty, { relationOptions }, relationOptions],
] as const) {
  describe(`${property.kind} editor`, () => {
    const { Editor } = property
    it('returns null without candidates', () => {
      const props = { value: null, onCommit: vi.fn(), onCancel: vi.fn() }
      expect(Editor(props)).toBeNull()
      expect(Editor({ ...props, hints: { members: [], relationOptions: [] } })).toBeNull()
    })

    it('focuses the native list and preserves change, blur and keyboard behavior', () => {
      const host = document.body.appendChild(document.createElement('div'))
      const root = createRoot(host)
      const onCancel = vi.fn()
      const onCommit = vi.fn()
      try {
        flushSync(() => root.render(<Editor value={options[0]} {...{ hints, onCancel, onCommit }} />))
        const select = host.querySelector('select')!
        expect(document.activeElement).toBe(select)
        expect(select.value).toBe('a')
        expect(Array.from(select.options, opt => [opt.value, opt.text])).toEqual([
          ['', '—'], ['a', 'First'], ['b', 'Second'],
        ])
        const change = (id: string) => flushSync(() => {
          select.value = id
          select.dispatchEvent(new Event('change', { bubbles: true }))
        })
        select.blur()
        change('a')
        expect(onCancel).toHaveBeenCalledTimes(2)
        change('b')
        expect(onCommit.mock.calls[0]?.[0]).toBe(options[1])
        select.focus()
        select.blur()
        change('')
        expect(onCommit.mock.calls).toEqual([[options[1]], [null]])
        // Simulate an id no longer in the supplied list.
        select.add(new Option('Unknown', 'unknown'))
        change('unknown')
        expect(onCancel).toHaveBeenCalledTimes(3)
        for (const key of ['Enter', 'Escape']) {
          const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
          select.dispatchEvent(event)
          expect(event.defaultPrevented).toBe(key === 'Escape')
        }
        expect(onCancel).toHaveBeenCalledTimes(4)
        expect(onCommit).toHaveBeenCalledTimes(2)
      } finally {
        root.unmount()
        host.remove()
      }
    })
  })
}

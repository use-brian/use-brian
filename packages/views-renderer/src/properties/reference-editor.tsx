import { useEffect, useRef, useState, type JSX } from 'react'
import type { PersonWidget, RelationWidget } from '../types.js'

/** Native single-reference picker. Callers supply the property-specific options and label. */
export function ReferenceEditor<T extends PersonWidget | RelationWidget>(props: {
  initialId: string
  options: readonly T[]
  getLabel: (option: T) => string
  onCommit: (next: T | null) => void
  onCancel: () => void
}): JSX.Element {
  const { initialId, options, getLabel } = props
  const [draftId, setDraftId] = useState<string>(initialId)
  const ref = useRef<HTMLSelectElement | null>(null)

  useEffect(() => {
    ref.current?.focus()
  }, [])

  function commit(id: string): void {
    if (id === initialId) {
      props.onCancel()
      return
    }
    if (id === '') {
      props.onCommit(null)
      return
    }
    const match = options.find((opt) => opt.id === id)
    if (!match) {
      props.onCancel()
      return
    }
    props.onCommit(match)
  }

  return (
    <select
      ref={ref}
      className="w-full rounded-sm border border-border bg-background px-2 py-1 text-sm outline-none focus:border-primary focus:ring-1 focus:ring-primary/40"
      value={draftId}
      onChange={(e) => {
        setDraftId(e.target.value)
        commit(e.target.value)
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault()
          props.onCancel()
        }
      }}
      onBlur={() => {
        if (draftId === initialId) props.onCancel()
      }}
    >
      <option value="">—</option>
      {options.map((opt) => (
        <option key={opt.id} value={opt.id}>{getLabel(opt)}</option>
      ))}
    </select>
  )
}

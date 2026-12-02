import { useEffect, useRef, useState, type JSX } from 'react'
import type { PropertyEditorProps } from './types.js'

/** Shared editor for properties rendered as links. Validation and conversion
 * of the stored value stay with the property that owns the link scheme. */
export function linkEditor(
  type: 'email' | 'tel' | 'url',
  read: (value: PropertyEditorProps['value']) => string | null,
  validate: (draft: string) => boolean,
) {
  return function Editor(props: PropertyEditorProps): JSX.Element {
    const initial = read(props.value) ?? ''
    const [draft, setDraft] = useState(initial)
    const ref = useRef<HTMLInputElement>(null)

    useEffect(() => {
      ref.current?.focus()
      ref.current?.select()
    }, [])

    function commit() {
      const next = draft.trim()
      if (next === initial.trim() || (next !== '' && !validate(next))) props.onCancel()
      else props.onCommit(next === '' ? null : next)
    }

    return (
      <input
        ref={ref}
        type={type}
        inputMode={type}
        autoComplete={type === 'url' ? undefined : type}
        className={`w-full rounded-sm border border-border bg-background px-2 py-1 text-sm${type === 'tel' ? ' tabular-nums' : ''} outline-none focus:border-primary focus:ring-1 focus:ring-primary/40`}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === 'Escape') {
            e.preventDefault()
            if (e.key === 'Enter') commit()
            else props.onCancel()
          }
        }}
        onBlur={commit}
      />
    )
  }
}

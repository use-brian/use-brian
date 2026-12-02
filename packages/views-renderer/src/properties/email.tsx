/**
 * Email property — clickable mailto cell. Server bindings emit a bare
 * `string` (the address) or `null`. Empty cells render an em-dash.
 *
 * Cell: an `<a href="mailto:value">` with a small envelope glyph + the
 * raw address. Truncates with ellipsis when narrow.
 *
 * Phase-2 editor: `<input type="email">` with onBlur / Enter commit.
 *
 * Validation: lightweight regex — non-empty `local@domain.tld`. Strict
 * RFC 5322 is intentionally out of scope (the address renders as a
 * mailto link; the user's mail client validates on send). Empty input
 * commits `null` to clear.
 *
 * [COMP:views/property-email]
 */

import type { JSX } from 'react'
import { linkEditor } from './link-editor.js'
import type { A2UIRowValue } from '../types.js'
import type { PropertyModule } from './types.js'
import { Empty } from './empty.js'
import { sortByStringKey } from './sort-by-string-key.js'

/**
 * Pragmatic email regex — matches what an HTML5 `<input type="email">`
 * widget accepts: a local part, an @, a domain part with at least one
 * dot. Avoids full RFC 5322 (would reject legitimate addresses the
 * mail-client tier handles).
 */
function isValidEmail(s: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)
}

function asEmail(v: A2UIRowValue): string | null {
  if (v === null || v === undefined) return null
  if (typeof v === 'string') {
    if (v.length === 0) return null
    return v
  }
  return null
}

function EnvelopeGlyph(): JSX.Element {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"
         className="h-3 w-3 shrink-0 text-muted-foreground">
      <rect x="2" y="3.5" width="12" height="9" rx="1.5" />
      <path d="M2.5 4.5l5.5 4 5.5-4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function Cell(props: { value: A2UIRowValue }): JSX.Element {
  const email = asEmail(props.value)
  if (!email) return <Empty />
  return (
    <a
      href={`mailto:${email}`}
      className="inline-flex max-w-full items-center gap-1.5 text-sm text-primary underline-offset-2 hover:underline"
    >
      <EnvelopeGlyph />
      <span className="truncate">{email}</span>
    </a>
  )
}

const Editor = linkEditor('email', asEmail, isValidEmail)

function Icon(props: { className?: string }): JSX.Element {
  // Lucide Mail-style envelope, hand-rolled inline SVG.
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"
         className={props.className ?? 'h-3 w-3 text-muted-foreground'}>
      <rect x="2" y="3.5" width="12" height="9" rx="1.5" />
      <path d="M2.5 4.5l5.5 4 5.5-4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function sortKey(v: A2UIRowValue): string | null {
  const e = asEmail(v)
  if (!e) return null
  return e.toLowerCase()
}

export const EmailProperty: PropertyModule = {
  kind: 'email',
  Cell,
  Editor,
  Icon,
  sortFn: sortByStringKey(sortKey),
}

// Re-export pure helpers for unit tests.
export const __test = { isValidEmail }

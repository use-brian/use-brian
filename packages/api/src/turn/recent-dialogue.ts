/** Bounded dialogue for the first model dispatch of an attended session. */
import type { Message } from '@use-brian/agent-runtime/providers/types.js'
import type { ContextScopeAccumulator } from '@use-brian/agent-runtime/security/context-scope.js'
import { boundScopeSources, inheritScopeSources } from '@use-brian/agent-runtime/security/source-evidence.js'
import { privateHistoryText } from '../db/session-legacy-history.js'

// The automatic window is independent of the cursor size of explicit history reads.
export const recentDialogueLimit = 16
export const recentDialogueScanLimit = 32

export function clipRecent(text: string): string {
  if (text.length <= 1000) return text
  const characters = Array.from(text)
  return characters.length > 1000 ? characters.slice(0, 1000).join('') + '…' : text
}

export function recentDialogueMessages(rows: readonly Message[], accumulator?: ContextScopeAccumulator): Message[] {
  const recent: Message[] = []
  const oldest = Math.max(0, rows.length - recentDialogueScanLimit)
  for (let index = rows.length - 1; index >= oldest && recent.length < recentDialogueLimit; index--) {
    const row = rows[index]!
    if (row.role !== 'user' && row.role !== 'assistant') continue
    if (Array.isArray(row.content) && row.content.some(block =>
      block.type !== 'text' && block.type !== 'image')) continue
    const text = privateHistoryText(row.content, row.role)
    if (!text) continue
    const message = inheritScopeSources<Message>({ role: row.role, content: clipRecent(text) }, row)
    if (Array.isArray(row.content)) {
      inheritScopeSources(message, row.content)
      for (const block of row.content) if (block.type === 'text') inheritScopeSources(message, block)
    }
    inheritScopeSources(message, rows)
    accumulator?.note({ sources: boundScopeSources(message) })
    recent.push(message)
  }
  recent.reverse()
  // Gemini and Anthropic trim leading assistant rows before sending. Preserve
  // the admitted reply in its original role when the excerpt starts mid-turn.
  if (recent[0]?.role === 'assistant') recent.unshift({ role: 'user', content: '[Start of recent conversation excerpt]' })
  return recent
}

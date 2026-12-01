// @vitest-environment jsdom
import { act, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { I18nProvider } from '@/lib/i18n/client'
import { en } from '@/lib/i18n/dictionaries/en'
import type { Dictionary } from '@/lib/i18n/dictionaries'
import { ChatDisplayHistoryRow } from '../chat-display-history'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
let root: Root, container: HTMLDivElement

async function render(row: ComponentProps<typeof ChatDisplayHistoryRow>['row']) {
  await act(async () => root.render(
    <I18nProvider locale="en" dict={en as unknown as Dictionary}>
      <ChatDisplayHistoryRow row={row} />
    </I18nProvider>,
  ))
}

beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(async () => { await act(async () => root.unmount()); container.remove() })

describe('[COMP:app-web/chat-display-history] historical transcript row', () => {
  it('renders historical answers as formatted chat text without executing HTML or fetching images', async () => {
    const timestamp = '2026-01-01T00:00:02Z'
    await render({ role: 'assistant', timestamp, available: true,
      text: '**A previous answer**\n\n- First point\n- Second point\n\n<script>bad()</script>\n\n![private image](https://example.invalid/image)' })
    expect(container.querySelector('article[data-historical-display-only] time')?.getAttribute('datetime')).toBe(timestamp)
    expect(container.querySelector('[data-brian-chat-answer] strong')?.textContent).toBe('A previous answer')
    expect(container.querySelectorAll('[data-brian-chat-answer] li')).toHaveLength(2)
    expect(container.querySelector('script,img,iframe,[data-message-id],button,textarea')).toBeNull()
  })

  it('renders the unavailable marker without the denied text or an invalid timestamp', async () => {
    await render({ role: 'user', timestamp: '', available: false, text: 'Denied message body' })
    expect(container.querySelector('[data-brian-chat-user]')?.textContent).toBe(en.chatApp.displayHistory.unavailableMessage)
    expect(container.querySelector('time')).toBeNull()
    expect(container.textContent).not.toContain('Denied message body')
  })
})

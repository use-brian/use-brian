import type { ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'

export const app = document.querySelector<HTMLElement>('#app')!
export const date = (value: string) =>
  new Date(value).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })

// The workspace and its current view have separate async lifetimes.
const roots = new Map<Element, Root>()
export function present(target: Element, node: ReactNode) {
  if (!target.isConnected) return
  for (const [el, root] of roots)
    if (el !== target && target.contains(el)) {
      root.unmount()
      roots.delete(el)
    }
  if (!roots.has(target)) roots.set(target, createRoot(target))
  flushSync(() => roots.get(target)!.render(node))
}

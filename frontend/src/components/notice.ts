import { copy } from '@/messages'

let timer = 0
export function clearNotice() {
  clearTimeout(timer)
  document.querySelector<HTMLElement>('#notice')!.hidden = true
}
export function notice(message: string) {
  const el = document.querySelector<HTMLElement>('#notice')!
  el.textContent = message
  el.hidden = false
  clearTimeout(timer)
  timer = window.setTimeout(() => (el.hidden = true), 5500)
}
export function error(e: unknown) {
  notice(e instanceof Error ? e.message : copy.requestFailed)
}

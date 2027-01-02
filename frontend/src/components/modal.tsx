import { type ReactNode, useState, useRef, useLayoutEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { copy } from '@/messages'
import { Button } from './ui/button'
import { Dialog, DialogTitle, DialogContent } from './ui/dialog'
import { icon } from './icon'
import { app } from './render'

const dialogs = createRoot(document.querySelector('#modal')!)
let dialogId = 0
type Options = {
  className?: string
  locked?: boolean
  onClose?: () => void
  pending?: string
  customForm?: boolean
  outside?: boolean
}
type Submit = (data: FormData, form: HTMLFormElement) => Promise<void>
export function modal(
  title: string,
  body: ReactNode,
  label?: string,
  submit?: Submit,
  options: Options = {},
) {
  const id = ++dialogId
  const handle = {
    get open() {
      return id === dialogId
    },
    close() {
      if (!handle.open) return
      dialogId++
      dialogs.render(null)
      options.onClose?.()
    },
  }
  function Screen() {
    useLayoutEffect(() => {
      app.inert = true
      return () => {
        app.inert = false
      }
    }, [])
    const [busy, setBusy] = useState(false)
    const pending = useRef(false)
    const [message, setMessage] = useState('')
    const header = (
      <header>
        <DialogTitle>{title}</DialogTitle>
        {!options.locked && (
          <Button disabled={busy} variant="ghost" aria-label={copy.close} onClick={handle.close}>
            {icon('close')}
          </Button>
        )}
      </header>
    )
    return (
      <Dialog
        open
        onOpenChange={(open, details) => {
          if (open) return
          if (
            pending.current ||
            options.locked ||
            (!options.outside && details.reason === 'outside-press')
          )
            details.cancel()
          else handle.close()
        }}
      >
        <DialogContent
          className={options.className}
          initialFocus={() =>
            document.querySelector<HTMLElement>('[data-slot=dialog-content] [data-focus]') ?? true
          }
        >
          {options.customForm ? (
            <>
              {header}
              {body}
            </>
          ) : (
            <form
              inert={busy}
              onReset={() => setMessage('')}
              onSubmit={async (e) => {
                e.preventDefault()
                if (!submit || pending.current) return
                const form = e.currentTarget
                const data = new FormData(form)
                pending.current = true
                setBusy(true)
                setMessage('')
                try {
                  await submit(data, form)
                  handle.close()
                } catch (e) {
                  setMessage((e as Error).message)
                } finally {
                  pending.current = false
                  setBusy(false)
                }
              }}
            >
              {header}
              {body}
              <p role="alert">{message}</p>
              {label && (
                <Button type="submit" variant="default" disabled={busy}>
                  {busy && options.pending ? options.pending : label}
                </Button>
              )}
            </form>
          )}
        </DialogContent>
      </Dialog>
    )
  }
  dialogs.render(<Screen key={id} />)
  return handle
}

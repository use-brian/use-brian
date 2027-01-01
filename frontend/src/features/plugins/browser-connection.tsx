import { useEffect, useState } from 'react'
import { base, type Workspace } from '@/api/workspace'
import { request } from '@/api/client'
import { copy } from '@/messages'
import { Button, Input, Label, icon, modal } from '@/components'

type Connection = { extensionId: string; connected: boolean; pairingToken?: string }
type Runtime = {
  lastError?: unknown
  sendMessage: (id: string, data: unknown, callback: (reply?: { ok: boolean }) => void) => void
}

const relay = new URL('/api/browser/relay', location.href)
relay.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'

function pair(extensionId: string, pairingToken: string): Promise<boolean> {
  const runtime = (window as Window & { chrome?: { runtime?: Runtime } }).chrome?.runtime
  if (!runtime?.sendMessage) return Promise.resolve(false)
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => resolve(false), 4000)
    try {
      runtime.sendMessage(extensionId, { type: 'pair', relayUrl: relay.href, pairingToken }, (res) => {
        clearTimeout(timer)
        resolve(!runtime.lastError && res?.ok === true)
      })
    } catch {
      clearTimeout(timer)
      resolve(false)
    }
  })
}

export function connectBrowser(ws: Workspace) {
  const url = base(ws.id) + '/browser/connection'
  function ConnectionPanel() {
    const [state, setState] = useState<Connection>()
    const [manual, setManual] = useState('')
    const [pending, setPending] = useState(false)
    const [busy, setBusy] = useState(false)
    const [failure, setFailure] = useState('')
    useEffect(() => {
      if (busy) return
      let active = true
      let timer: number
      async function refresh() {
        try {
          const status = await request<Connection>(url)
          if (!active) return
          setState(status)
          setFailure('')
          if (status.connected) {
            setPending(false)
            setManual('')
          }
        } catch (e) {
          if (active) setFailure((e as Error).message)
        }
        if (active) timer = window.setTimeout(refresh, pending ? 1200 : 5000)
      }
      void refresh()
      return () => {
        active = false
        clearTimeout(timer)
      }
    }, [pending, busy])
    async function change() {
      setBusy(true)
      setFailure('')
      try {
        const response = await request<Connection>(url, state?.connected ? 'DELETE' : 'POST')
        setManual('')
        if (response.pairingToken) {
          const sent = await pair(response.extensionId, response.pairingToken)
          if (!sent) setManual(response.pairingToken)
          setPending(true)
        } else {
          setPending(false)
        }
        setState({ extensionId: response.extensionId, connected: response.connected })
      } catch (e) {
        setFailure((e as Error).message)
      } finally {
        setBusy(false)
      }
    }
    return (
      <>
        <p>{copy.chromeScope(ws.name)}</p>
        {state && !state.connected && (
          <Button
            onClick={() =>
              window.open(
                'https://chromewebstore.google.com/detail/use-brian-browser-agent/nnmbbacnkekaoccmkmlfaghjaamgdpjn',
                '_blank',
                'noopener,noreferrer',
              )
            }
          >
            {copy.installChrome} {icon('arrow')}
          </Button>
        )}
        {manual && (
          <>
            <p>{copy.chromeManual}</p>
            <Label>
              {copy.relayUrl}
              <Input readOnly value={relay.href} onClick={(e) => e.currentTarget.select()} />
            </Label>
            <Label>
              {copy.pairingCode}
              <Input readOnly value={manual} onClick={(e) => e.currentTarget.select()} />
            </Label>
          </>
        )}
        <p role="status">{state?.connected ? copy.connected : pending ? copy.waitChrome : copy.chromeNotice}</p>
        {failure && <p role="alert">{failure}</p>}
        {state && (
          <Button disabled={busy} variant="default" onClick={change}>
            {state.connected ? copy.disconnect : pending ? copy.retryChrome : copy.connectChrome}
          </Button>
        )}
      </>
    )
  }
  modal(copy.browserConnection, <ConnectionPanel />)
}

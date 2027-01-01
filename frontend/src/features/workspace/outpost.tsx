import { useEffect, useState } from 'react'
import { base, type Workspace } from '@/api/workspace'
import { request } from '@/api/client'
import { copy } from '@/messages'
import { Button, Label, Picker, icon, modal } from '@/components'

type Connection = {
  connected: boolean
  emailHint?: string
  plan?: string
  models?: string[]
  model?: string
  pending: boolean
  loginId?: string
}
type Login = { loginId: string; url: string; userCode?: string }

export function outpostModels(ws: Workspace, changed: () => void) {
  const path = base(ws.id) + '/codex'
  let refresh = false
  function ConnectionSettings() {
    const [status, setStatus] = useState<Connection>()
    const [login, setLogin] = useState<Login>()
    const [model, setModel] = useState('')
    const [busy, setBusy] = useState(false)
    const [message, warn] = useState('')
    const [check, reload] = useState(0)
    const [disconnecting, confirm] = useState(false)

    useEffect(() => {
      let active = true
      let timer: number
      async function poll() {
        try {
          const next = await request<Connection>(path + '/status')
          if (!active) return
          setStatus(next)
          setModel(next.model ?? '')
          if (next.pending) timer = window.setTimeout(poll, 2500)
          else {
            if (login && !next.connected) warn(copy.signInEnded)
            setLogin(undefined)
          }
        } catch {
          if (active) warn(copy.codexUnavailable)
        }
      }
      if (!busy) void poll()
      return () => {
        active = false
        window.clearTimeout(timer)
      }
    }, [check, busy])

    async function perform(action: string) {
      setBusy(true)
      warn('')
      try {
        if (action === 'browser' || action === 'device') {
          const handoff = await request<Login>(path + '/login/' + action, 'POST')
          setLogin(handoff)
          setStatus({ connected: false, pending: true, loginId: handoff.loginId })
        } else if (action === 'cancel') {
          await request(path + '/login/cancel', 'POST', { loginId: status?.loginId })
          setLogin(undefined)
        } else {
          if (action === 'logout') await request(path + '/logout', 'POST')
          else await request(path + '/preference', 'PUT', { model })
          refresh = true
          confirm(false)
          setStatus(undefined)
        }
      } catch {
        warn(copy.codexFailed)
      } finally {
        setBusy(false)
      }
    }

    return (
      <>
        <div className="bar">
          {icon('sparkles')}
          <strong>{copy.codexPlan}</strong>
        </div>
        <p>{copy.outpostScope}</p>
        {!status && !message && <p role="status">{copy.checkingConnection}</p>}
        {status?.connected && (
          <>
            <div className="bar" role="status">
              {icon('check')}
              <strong>{status.emailHint || copy.connected}</strong>
              <span>{status.plan}</span>
            </div>
            <Label>
              {copy.aiProvider}
              <Picker
                label={copy.aiProvider}
                value={model}
                disabled={busy}
                onChange={setModel}
                options={[
                  { value: '', label: copy.configuredEndpoint },
                  ...(status.models ?? []).map((value) => ({ value, label: value })),
                ]}
              />
            </Label>
            <p>{status.model ? copy.usingCodex(status.model) : copy.selectCodexModel}</p>
            <Button
              variant="default"
              disabled={busy || model === (status.model ?? '')}
              onClick={() => perform('preference')}
            >
              {copy.saveChanges}
            </Button>
          </>
        )}
        {status?.pending && (
          <>
            <p role="status">{login?.userCode ? copy.deviceHint : copy.loginPending}</p>
            {login?.userCode && <strong className="codex-code">{login.userCode}</strong>}
            {login && (
              <Button
                variant="default"
                onClick={() => window.open(login.url, '_blank', 'noopener,noreferrer')}
              >
                {copy.openChatGPT}
                {icon('arrow')}
              </Button>
            )}
            <Button disabled={busy} onClick={() => perform('cancel')}>
              {copy.cancelCodex}
            </Button>
          </>
        )}
        {status && !status.connected && !status.pending && !status.model && (
          <>
            <p>{copy.outpostSignInHelp}</p>
            <Button variant="default" disabled={busy} onClick={() => perform('device')}>
              {copy.codexDevice}
            </Button>
            <Button disabled={busy} onClick={() => perform('browser')}>
              {copy.codexBrowser}
            </Button>
          </>
        )}
        {status && !status.connected && status.model && <p role="alert">{copy.codexExpired}</p>}
        {(status?.connected || status?.model) &&
          (disconnecting ? (
            <>
              <p>{copy.confirmDisconnect}</p>
              <div className="bar">
                <Button disabled={busy} onClick={() => confirm(false)}>
                  {copy.cancel}
                </Button>
                <Button variant="destructive" disabled={busy} onClick={() => perform('logout')}>
                  {copy.disconnectCodex}
                </Button>
              </div>
            </>
          ) : (
            <Button disabled={busy} onClick={() => confirm(true)}>
              {copy.disconnect}
            </Button>
          ))}
        {message && <p role="alert">{message}</p>}
        <Button
          variant="ghost"
          disabled={busy}
          onClick={() => {
            warn('')
            reload((n) => n + 1)
          }}
        >
          {icon('refresh')}
          {copy.refreshConnection}
        </Button>
      </>
    )
  }
  modal(copy.outpostModels, <ConnectionSettings />, undefined, undefined, {
    onClose: () => {
      if (refresh) changed()
    },
  })
}

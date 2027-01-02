import { useState, useRef, useEffect, useLayoutEffect } from 'react'
import { ArrowUp, Slash } from 'lucide-react'
import { audience, base, type Workspace } from '@/api/workspace'
import { request } from '@/api/client'
import { showHistory } from '@/features/workflows/history'
import { copy } from '@/messages'
import { Button, Textarea, Picker, present, icon, date } from '@/components'
import './chat.css'

type Post = {
  id: string
  sender: string
  text: string
  createdAt: string
  runId?: string
  status?: string
}
type Page = { messages: Post[]; commands: string[]; more: boolean }
type Reply = { result?: unknown; attempts?: unknown; status?: string }
type Props = {
  ws: Workspace
  tag: string
  change: (tag: string) => void
  details: (id: string) => void
  workflows: () => void
}

// V1's welcome silhouette and blinking face.
function Greeting() {
  return (
    <section className="chat-greeting">
      <svg aria-hidden viewBox="0 0 56 56" className="chat-mascot">
        <g fill="currentColor">
          {[
            [2, 3, 4],
            [1, 2, 3, 4, 5],
            [0, 1, 2, 3, 4, 5, 6],
            [0, 1, 2, 3, 4, 5, 6],
            [1, 2, 3, 4, 5],
            [2, 4],
          ].flatMap((columns, row) =>
            columns.map((column) => (
              <rect
                key={row * 7 + column}
                x={column * 8 + 0.25}
                y={row * 8 + 4.25}
                width="7.5"
                height="7.5"
              />
            )),
          )}
        </g>
        <g className="chat-eyes">
          <rect x="18" y="21" width="4" height="4" />
          <rect x="34" y="21" width="4" height="4" />
        </g>
      </svg>
      <h1>{copy.chatGreeting}</h1>
      <p>{copy.chatHint}</p>
    </section>
  )
}

// Keep drafts in memory only, separated by identity and audience.
const drafts = new Map<string, string>()
const command = (name: string) => (name === 'run' ? '/run run' : '/' + name)
function Conversation({ ws, tag, change, details, workflows }: Props) {
  const path = base(ws.id) + '/chat'
  const key = JSON.stringify([ws.id, ws.member, tag])
  const [text, setText] = useState(() => drafts.get(key) ?? '')
  const [page, setPage] = useState<Page>()
  const [sending, setSending] = useState(false)
  const [loading, setLoading] = useState(false)
  const [failure, fail] = useState('')
  const [fetchError, report] = useState('')
  const [results, setResults] = useState<Record<string, string>>({})
  const [index, highlight] = useState(0)
  const [dismissed, dismiss] = useState(false)
  const [browse, setBrowse] = useState(false)
  const input = useRef<HTMLTextAreaElement>(null)
  const log = useRef<HTMLDivElement>(null)
  const requestId = useRef(0)
  const sendingNow = useRef(false)
  const scroll = useRef<number | 'bottom' | null>('bottom')
  const typed = text.trimStart()
  const query = typed.match(/^\/(?:run\s+)?([^\s/]*)$/)
  const commands = page?.commands ?? []
  const matches = browse
    ? commands
    : query
      ? commands.filter((name) => name.toLowerCase().startsWith(query[1].toLowerCase()))
      : []
  const menu = (browse || !!query) && !dismissed && !sending && !!page
  const current = matches[index] ?? matches[0]
  const isCommand = typed.startsWith('/') && !typed.startsWith('//')
  const selected = typed.match(/^\/(?:run\s+)?([^\s/]+)\s/)?.[1]
  const ready = !!selected && commands.includes(selected)

  async function load(earlier = false, quiet = false) {
    const id = ++requestId.current
    const offset = earlier ? (page?.messages.length ?? 0) : 0
    if (!quiet) setLoading(true)
    try {
      const fresh = await request<Page>(
        path + '?tag=' + encodeURIComponent(tag) + '&offset=' + offset,
      )
      if (id !== requestId.current) return
      const el = log.current
      const bottom = !el || el.scrollHeight - el.scrollTop - el.clientHeight < 50
      scroll.current =
        earlier && el ? el.scrollHeight - el.scrollTop : bottom || !quiet ? 'bottom' : null
      setPage((old) => {
        if (!old) return fresh
        const rows = earlier
          ? [...old.messages, ...fresh.messages]
          : [...fresh.messages, ...old.messages]
        const seen = new Set<string>()
        const messages = rows.filter((m) => !seen.has(m.id) && seen.add(m.id))
        return {
          ...fresh,
          messages,
          more: earlier
            ? fresh.more
            : old.messages.length > fresh.messages.length
              ? old.more
              : fresh.more,
        }
      })
      report('')
    } catch (e) {
      if (id === requestId.current) report((e as Error).message)
    } finally {
      if (id === requestId.current) setLoading(false)
    }
  }
  useEffect(() => {
    void load()
    return () => {
      requestId.current++
    }
  }, [])
  useEffect(() => {
    if (sending || loading || !page) return
    const timer = window.setTimeout(() => {
      if (document.visibilityState === 'visible') void load(false, true)
    }, 8000)
    const resume = () => {
      if (document.visibilityState === 'visible') void load(false, true)
    }
    document.addEventListener('visibilitychange', resume)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', resume)
    }
  }, [sending, loading, page])
  useLayoutEffect(() => {
    const el = log.current
    if (el && scroll.current !== null)
      el.scrollTop =
        scroll.current === 'bottom' ? el.scrollHeight : el.scrollHeight - scroll.current
    scroll.current = null
  }, [page])
  useEffect(() => {
    if (menu)
      input.current?.form
        ?.querySelector('.chat-options [data-active="true"]')
        ?.scrollIntoView({ block: 'nearest' })
  }, [menu, current])

  function update(value: string) {
    setBrowse(false)
    setText(value)
    if (value) drafts.set(key, value)
    else drafts.delete(key)
    highlight(0)
    dismiss(false)
    fail('')
  }
  function choose(name: string) {
    update(command(name) + ' ' + (browse && !isCommand ? text : ''))
    input.current?.focus()
  }
  function closeMenu() {
    dismiss(true)
    setBrowse(false)
  }
  async function send() {
    if (sendingNow.current || !text.trim() || !page) return
    sendingNow.current = true
    setSending(true)
    fail('')
    closeMenu()
    let runId = ''
    try {
      const response = await request<Reply>(path, 'POST', { tag, text }, (id) => {
        runId = id
      })
      if (response.status === 'filtered') {
        fail(copy.filteredEvent)
        return
      }
      if (runId) {
        const result = response.result ?? response.attempts
        if (result != null)
          setResults((old) => ({
            ...old,
            [runId]: typeof result === 'string' ? result : JSON.stringify(result, null, 2),
          }))
      }
    } catch (e) {
      const timedOut = e instanceof DOMException && e.name === 'TimeoutError'
      fail(timedOut ? copy.chatTimeout : (e as Error).message)
      // If the server created a run, consume the draft even on action failure.
      if (!runId) {
        if (timedOut) await load()
        return
      }
    } finally {
      sendingNow.current = false
      setSending(false)
    }
    if (drafts.get(key) === text) drafts.delete(key)
    setText('')
    if (!input.current) return
    await load()
    input.current?.focus()
  }
  return (
    <div className="chat">
      <div className="chat-log" ref={log} role="log" aria-label={copy.chat}>
        {!page ? (
          <p>{fetchError ? '' : copy.chatLoading}</p>
        ) : !page.messages.length ? (
          <Greeting />
        ) : (
          <>
            {page.more && (
              <Button
                className="chat-earlier"
                disabled={loading || sending}
                onClick={() => load(true)}
              >
                {copy.chatEarlier}
              </Button>
            )}
            {page.messages
              .slice()
              .reverse()
              .map((m) => {
                const mine = m.sender === (ws.member ?? '')
                return (
                  <article key={m.id} className="chat-post">
                    <div className={mine ? 'chat-line mine' : 'chat-line'}>
                      <header>
                        {mine ? copy.chatYou : m.sender || copy.chatLocal}
                        <time dateTime={m.createdAt}>{date(m.createdAt)}</time>
                      </header>
                      <div className="chat-bubble">{m.text}</div>
                    </div>
                    {m.runId && (
                      <div className="chat-result">
                        {icon('workflows')}
                        <div>
                          <strong>
                            {m.status === 'succeeded'
                              ? copy.chatResult
                              : m.status === 'failed'
                                ? copy.chatFailure
                                : copy.running}
                          </strong>
                          {results[m.runId] && <pre>{results[m.runId]}</pre>}
                          <Button variant="ghost" onClick={() => details(m.runId!)}>
                            {copy.viewExecutionDetails}
                            {icon('right')}
                          </Button>
                        </div>
                      </div>
                    )}
                  </article>
                )
              })}
          </>
        )}
      </div>
      {fetchError && (
        <div role="alert">
          {fetchError}
          <Button onClick={() => load()}>{copy.tryAgain}</Button>
        </div>
      )}
      {failure && <p role="alert">{failure}</p>}
      <form
        className="chat-box"
        onSubmit={(e) => {
          e.preventDefault()
          void send()
        }}
      >
        {menu && (
          <div className="chat-options" aria-label={copy.chatCommands} role="group">
            <strong>{copy.chatCommands}</strong>
            {matches.map((name, i) => (
              <Button
                variant="ghost"
                key={name}
                data-active={current === name}
                onMouseEnter={() => highlight(i)}
                onClick={() => choose(name)}
              >
                {icon('workflows')}
                {command(name)}
              </Button>
            ))}
            {!matches.length && (
              <>
                <p>
                  {commands.length ? copy.chatNoMatch : copy.chatNone} {copy.chatHelp}
                </p>
                <Button onClick={workflows}>
                  {copy.workflows}
                  {icon('right')}
                </Button>
              </>
            )}
          </div>
        )}
        {sending && (
          <div role="status" className="chat-command">
            {isCommand ? copy.running : copy.chatSending}
          </div>
        )}
        {ready && !sending && (
          <div className="chat-command">
            {icon('workflows')}
            {copy.chatArguments}
          </div>
        )}
        <Textarea
          ref={input}
          aria-label={copy.message}
          placeholder={copy.chatPlaceholder}
          rows={2}
          maxRows={6}
          maxLength={16000}
          value={text}
          readOnly={sending}
          aria-busy={sending}
          onChange={(e) => update(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || sending) return
            if (menu && e.key === 'Escape') {
              closeMenu()
              return
            }
            if (menu && matches.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
              e.preventDefault()
              highlight(
                (index + (e.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length,
              )
              return
            }
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              if (e.repeat) return
              if (menu && current && (browse || typed.trimEnd() !== command(current))) {
                choose(current)
                return
              }
              if (menu && !current) return
              void send()
            }
          }}
        />
        <footer>
          <Button
            className="chat-slash"
            variant="ghost"
            size="icon-sm"
            title={copy.chatCommands}
            aria-label={copy.chatCommands}
            disabled={sending || !page}
            onClick={() => {
              if (menu) closeMenu()
              else {
                highlight(0)
                dismiss(false)
                setBrowse(true)
              }
              input.current?.focus()
            }}
          >
            <Slash aria-hidden />
          </Button>
          {ws.member ? (
            <Picker
              value={tag}
              disabled={sending}
              label={copy.chatAudience}
              options={ws.tags.map((t) => ({ value: t, label: audience(ws, t) }))}
              onChange={change}
            />
          ) : (
            <span className="chat-scope">{audience(ws, tag)}</span>
          )}
          <Button
            className="chat-send"
            variant="default"
            type="submit"
            aria-label={isCommand ? copy.runWorkflow : copy.postMessage}
            title={isCommand ? copy.runWorkflow : copy.postMessage}
            disabled={sending || !page || !text.trim() || typed === '/'}
          >
            <ArrowUp aria-hidden />
          </Button>
        </footer>
      </form>
    </div>
  )
}
export function showChat(root: HTMLElement, ws: Workspace, workflows: () => void) {
  function open(tag: string) {
    present(
      root,
      <Conversation
        key={tag}
        ws={ws}
        tag={tag}
        change={open}
        workflows={workflows}
        details={(id) => showHistory(root, ws, () => open(tag), '', id, true)}
      />,
    )
  }
  open(ws.tags[0] ?? 'workspace')
}

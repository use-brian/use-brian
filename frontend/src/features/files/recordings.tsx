import { useEffect, useRef, useState } from 'react'
import { call } from '@/api/mcp'
import { audience, type Workspace } from '@/api/workspace'
import {
  Button,
  Checkbox,
  Input,
  Label,
  Picker,
  Textarea,
  date,
  error,
  modal,
  notice,
} from '@/components'
import { copy } from '@/messages'
import type { Item } from './model'

const words = copy.recording
const chunk = 512 * 1024
const limit = chunk * 128
const formats = ['audio/webm', 'audio/mp4', 'audio/ogg', 'audio/mpeg', 'audio/wav']
type Recording = {
  recordingId: string
  title: string
  pageId: string
  transcript?: string
  mimeType: string
  parts: number
  createdAt: string
}
type Speech = {
  continuous: boolean
  interimResults: boolean
  onresult: (event: {
    resultIndex: number
    results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }>
  }) => void
  onerror: () => void
  onend: () => void
  start: () => void
  stop: () => void
}
type Engine = new () => Speech
const speech = window as Window & { SpeechRecognition?: Engine; webkitSpeechRecognition?: Engine }
const Recognition = speech.SpeechRecognition ?? speech.webkitSpeechRecognition

function Playback({ ws, row }: { ws: Workspace; row: Recording }) {
  const [src, setSrc] = useState('')
  const [appending, setAppending] = useState(false)
  const [appended, setAppended] = useState(false)
  async function append() {
    if (!row.transcript) return
    const pageId = row.pageId
    const current = await call<Item>(ws.id, 'page', 'getCurrentPage', { pageId })
    const blocks = row.transcript.match(/[\s\S]{1,8192}/gu) ?? []
    const ops = blocks.map((text) => ({ op: 'add', after: 'end', block: { kind: 'text', text } }))
    await call(ws.id, 'page', 'patchPage', { pageId, expectedVersion: current.version, ops })
    setAppended(true)
  }
  const [captions, setCaptions] = useState('')
  useEffect(() => {
    if (!row.transcript) return
    const text = row.transcript
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replace(/\s+/g, ' ')
    // A single untimed transcript cue; Web Speech does not supply word offsets.
    const track = new Blob([`WEBVTT\n\n00:00:00.000 --> 99:59:59.999\n${text}\n`], {
      type: 'text/vtt',
    })
    const url = URL.createObjectURL(track)
    setCaptions(url)
    return () => URL.revokeObjectURL(url)
  }, [row.transcript])
  const [busy, setBusy] = useState(false)
  const active = useRef(true)
  useEffect(
    () => () => {
      active.current = false
    },
    [],
  )
  useEffect(
    () => () => {
      if (src) URL.revokeObjectURL(src)
    },
    [src],
  )
  async function load() {
    const blobs: Blob[] = []
    for (let part = 0; part < row.parts; part++) {
      const { base64 } = await call<{ base64: string }>(ws.id, 'page', 'getRecordingDownload', {
        recordingId: row.recordingId,
        part,
      })
      if (!active.current) return
      blobs.push(new Blob([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))]))
    }
    setSrc(URL.createObjectURL(new Blob(blobs, { type: row.mimeType })))
  }
  return (
    <>
      {row.transcript && (
        <>
          <p>{row.transcript}</p>
          <Button
            type="button"
            disabled={appending || appended}
            onClick={() => {
              setAppending(true)
              append()
                .catch(error)
                .finally(() => setAppending(false))
            }}
          >
            {appended ? words.appended : words.append}
          </Button>
        </>
      )}
      {row.parts > 0 &&
        (src ? (
          <audio aria-label={row.title} controls src={src}>
            <track kind="captions" src={captions || undefined} label={words.transcript} />
          </audio>
        ) : (
          <Button
            disabled={busy}
            onClick={() => {
              setBusy(true)
              load()
                .catch(error)
                .finally(() => setBusy(false))
            }}
          >
            {words.download}
          </Button>
        ))}
    </>
  )
}

function Capture({
  pages,
  ws,
  session,
}: {
  pages: Item[]
  ws: Workspace
  session: { audio?: Blob; busy: boolean }
}) {
  const [busy, setBusy] = useState(false)
  const [audio, setAudio] = useState<Blob>()
  const [text, setText] = useState('')
  const [interim, show] = useState('')
  const [listen, setListen] = useState(false)
  const [problem, report] = useState('')
  const recorder = useRef<MediaRecorder | null>(null)
  const recognizer = useRef<Speech | null>(null)
  const active = useRef(true)
  useEffect(
    () => () => {
      active.current = false
      if (recorder.current?.state === 'recording') recorder.current.stop()
      recorder.current?.stream.getTracks().forEach((t) => t.stop())
      recognizer.current?.stop()
    },
    [],
  )
  function remember(blob?: Blob) {
    session.audio = blob
    setAudio(blob)
  }
  async function start() {
    if (session.busy) return
    session.busy = true
    setBusy(true)
    report('')
    let stream: MediaStream | undefined
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      if (!active.current) {
        stream.getTracks().forEach((t) => t.stop())
        return
      }
      const capture = new MediaRecorder(stream)
      recorder.current = capture
      const parts: Blob[] = []
      let size = 0
      capture.ondataavailable = ({ data }) => {
        size += data.size
        if (size > limit && capture.state === 'recording') capture.stop()
        parts.push(data)
      }
      capture.onstop = () => {
        capture.stream.getTracks().forEach((t) => t.stop())
        if (!active.current) return
        recognizer.current?.stop()
        recognizer.current = null
        session.busy = false
        setBusy(false)
        show('')
        const blob = new Blob(parts, { type: capture.mimeType.split(';')[0] })
        remember(blob)
        if (size > limit) report(words.limit)
      }
      capture.start(1000)
      if (listen && Recognition) {
        try {
          const engine = new Recognition()
          recognizer.current = engine
          engine.continuous = true
          engine.interimResults = true
          engine.onresult = (event) => {
            let pending = ''
            for (let i = event.resultIndex; i < event.results.length; i++) {
              const r = event.results[i]
              if (r.isFinal) setText((v) => [v, r[0].transcript.trim()].filter(Boolean).join(' '))
              else pending += r[0].transcript
            }
            show(pending)
          }
          engine.onerror = () => report(words.failed)
          engine.onend = () => {
            if (active.current && capture.state === 'recording') report(words.failed)
          }
          engine.start()
        } catch {
          report(words.failed)
        }
      }
    } catch {
      stream?.getTracks().forEach((t) => t.stop())
      session.busy = false
      setBusy(false)
      report(words.listenError)
    }
  }
  return (
    <>
      <Label>
        {words.choose}
        <Picker
          label={words.choose}
          name="pageId"
          required
          options={pages.map((p) => ({
            value: p.id,
            label: `${p.title} · ${audience(ws, p.tag)}`,
          }))}
        />
      </Label>
      <p>{words.consent}</p>
      {Recognition ? (
        <>
          <Label>
            <Checkbox disabled={busy} checked={listen} onCheckedChange={(v) => setListen(!!v)} />
            {words.listen}
          </Label>
          <small>{words.speech}</small>
        </>
      ) : (
        <p>{words.unavailable}</p>
      )}
      {busy ? (
        <Button
          type="button"
          onClick={() => {
            if (recorder.current?.state === 'recording') recorder.current.stop()
          }}
        >
          {words.stop}
        </Button>
      ) : (
        <Button type="button" onClick={start}>
          {words.start}
        </Button>
      )}
      <Label>
        {words.upload}
        <Input
          type="file"
          accept={formats.join(',')}
          disabled={busy}
          onChange={(e) => remember(e.target.files?.[0])}
        />
      </Label>
      {audio && <small>{words.size(audio.type, Math.ceil(audio.size / 1024))}</small>}
      <p role="status">{problem || (busy ? words.active : '')}</p>
      <Label>
        {words.transcript}
        <Textarea
          name="transcript"
          minRows={4}
          maxRows={12}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
      </Label>
      {interim && <p aria-live="polite">{interim}</p>}
    </>
  )
}

export function recordings(ws: Workspace, pages: Item[]) {
  function create() {
    const session: { audio?: Blob; busy: boolean } = { busy: false }
    let saved: { id: string; blob?: Blob; page: string; text: string } | undefined
    modal(
      words.new,
      <Capture ws={ws} pages={pages} session={session} />,
      words.attach,
      async (form) => {
        const transcript = String(form.get('transcript') ?? '').trim()
        const pageId = String(form.get('pageId'))
        const audio = session.audio
        if (session.busy || (!audio?.size && !transcript)) throw new Error(words.missing)
        if (audio && (audio.size > limit || !formats.includes(audio.type)))
          throw new Error(words.limit)
        const parts = Math.ceil((audio?.size ?? 0) / chunk)
        if (!saved || saved.blob !== audio || saved.page !== pageId || saved.text !== transcript) {
          const r = await call<Recording>(ws.id, 'page', 'saveRecording', {
            pageId,
            parts,
            mimeType: audio?.type ?? '',
            transcript,
          })
          saved = { id: r.recordingId, blob: audio, page: pageId, text: transcript }
        }
        for (let i = 0; audio && i < parts; i++) {
          const bytes = new Uint8Array(await audio.slice(i * chunk, (i + 1) * chunk).arrayBuffer())
          let binary = ''
          for (let j = 0; j < bytes.length; j += 8192)
            binary += String.fromCharCode(...bytes.subarray(j, j + 8192))
          await call(ws.id, 'page', 'uploadRecordingPart', {
            recordingId: saved.id,
            part: i,
            base64: btoa(binary),
          })
        }
        recordings(ws, pages)
      },
    )
  }
  function Directory() {
    const [items, setItems] = useState<Recording[]>([])
    const [query, search] = useState('')
    const [offset, move] = useState(0)
    useEffect(() => {
      let active = true
      const timer = setTimeout(() => {
        call<{ items: Recording[] }>(
          ws.id,
          'page',
          query ? 'searchRecording' : 'listRecordings',
          query ? { query, offset } : { offset },
        )
          .then((result) => {
            if (active) setItems((prev) => (offset ? [...prev, ...result.items] : result.items))
          })
          .catch(error)
      }, 200)
      return () => {
        active = false
        clearTimeout(timer)
      }
    }, [offset, query])
    async function open(row: Recording) {
      const data = await call<Recording>(ws.id, 'page', 'readRecordingTranscript', {
        recordingId: row.recordingId,
      })
      if (dialog.open) modal(row.title, <Playback row={data} ws={ws} />)
    }
    return (
      <>
        <Button variant="default" onClick={create}>
          {words.new}
        </Button>
        <Input
          type="search"
          aria-label={words.search}
          placeholder={words.search}
          value={query}
          onChange={(e) => {
            move(0)
            search(e.target.value)
          }}
        />
        {items.map((row) => (
          <Button className="choice" key={row.recordingId} onClick={() => open(row).catch(error)}>
            {row.title} · {date(row.createdAt)}
          </Button>
        ))}
        {items.length === offset + 100 && (
          <Button onClick={() => move(offset + 100)}>{words.more}</Button>
        )}
      </>
    )
  }
  if (!pages.length) return notice(words.empty)
  const dialog = modal(words.title, <Directory />)
}

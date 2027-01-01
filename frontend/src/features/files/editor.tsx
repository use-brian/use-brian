import { grid, sheet } from './spreadsheet'
import { copy } from '@/messages'
import { audience, type Workspace } from '@/api/workspace'
import { call } from '@/api/mcp'
import type { Args } from '@/api/client'
import { itemRef, providerOf, type Content, type Family, type FileItem, type Item } from './model'
import { useState } from 'react'
import {
  app,
  date,
  error,
  icon,
  modal,
  notice,
  Button,
  Checkbox,
  Input,
  Label,
  Picker,
  Textarea,
  present,
} from '@/components'

const kinds: Record<string, string> = {
  text: copy.text,
  heading: copy.heading,
  quote: copy.quote,
  to_do: copy.toDo,
  bulleted_list_item: copy.bullet,
  numbered_list_item: copy.number,
  callout: copy.callout,
  code: copy.code,
  divider: copy.divider,
}
function initial(family: Family): Content {
  switch (family) {
    case 'page':
      return { page: { blocks: [{ kind: 'text' }] } }
    case 'presentation':
      return { snapshot: { slides: [{ title: '', body: '' }] } }
    case 'spreadsheet':
      return { snapshot: { worksheets: [sheet(1)] } }
    case 'document':
      return { snapshot: { text: '' } }
  }
}

export function edit(ws: Workspace, family: Family, leave: () => void, file?: FileItem) {
  const page = family === 'page'
  const invoke = <T,>(name: string, args: Args) => call<T>(ws.id, providerOf(family), name, args)
  let content: Content = file ?? initial(family)
  let title = file?.title ?? ''
  let tag = file?.tag ?? ws.tags[0]
  let dirty = false
  let tab = 0
  let startRow = 0
  const ref = () => (file ? { ...itemRef(file), expectedVersion: file.version } : {})
  const changed = () => {
    dirty = true
  }
  const warn = (event: BeforeUnloadEvent) => {
    if (dirty) event.preventDefault()
  }
  window.addEventListener('beforeunload', warn)
  function back() {
    if (dirty) {
      modal(copy.discardUnsavedChanges, <p>{copy.discardWarning}</p>, copy.discard, async () => {
        dirty = false
        back()
      })
      return
    }
    window.removeEventListener('beforeunload', warn)
    leave()
  }
  async function busy(fn: () => Promise<void>) {
    app.inert = true
    try {
      await fn()
    } catch (e) {
      error(e)
    } finally {
      app.inert = false
    }
  }
  function saved(result: FileItem) {
    file = result
    title = result.title
    content = result
    dirty = false
    draw()
    notice(copy.savedVersion + file.version)
  }
  async function save() {
    if (!title.trim()) {
      notice(copy.enterATitleToSave)
      return
    }
    const tool = page
      ? file
        ? 'patchPage'
        : 'renderPage'
      : file
        ? 'reviseOfficeArtifact'
        : 'createOfficeArtifact'
    const data = page
      ? { page: content.page }
      : { snapshot: content.snapshot, ...(file ? {} : { family }) }
    saved(await invoke<FileItem>(tool, { ...ref(), title, ...data, ...(file ? {} : { tag }) }))
  }
  async function exportFile() {
    if (!file) return
    if (dirty) {
      notice(copy.saveBeforeDownload)
      return
    }
    const args = { ...itemRef(file), version: file.version }
    if (page) {
      const data = await invoke<{ markdown: string }>('exportPage', args)
      download(title + '.md', new Blob([data.markdown], { type: 'text/markdown' }))
    } else {
      const data = await invoke<{ filename: string; mimeType: string; base64: string }>(
        'exportOfficeArtifact',
        args,
      )
      download(
        data.filename,
        new Blob([Uint8Array.from(atob(data.base64), (c) => c.charCodeAt(0))], {
          type: data.mimeType,
        }),
      )
    }
  }
  async function history(offset = 0) {
    if (!file) return
    const { versions } = await invoke<{ versions: Item[] }>(
      page ? 'getPageHistory' : 'getOfficeHistory',
      { ...itemRef(file), offset },
    )
    modal(
      copy.versionHistory,
      <>
        <p>{copy.revisionHint}</p>
        {versions.map((v) => (
          <Button
            key={v.version}
            className="choice"
            disabled={v.version >= file!.version}
            onClick={() =>
              modal(
                copy.restoreVersion,
                <p>
                  {copy.restoreWarning} {v.version}?
                </p>,
                copy.restore,
                async () => {
                  const result = await invoke<FileItem>(
                    page ? 'restorePageVersion' : 'restoreOfficeVersion',
                    { ...ref(), version: v.version },
                  )
                  tab = 0
                  startRow = 0
                  saved(result)
                },
              )
            }
          >
            {copy.v}
            {v.version} · {v.title} <time>{date(v.updatedAt)}</time>
          </Button>
        ))}
        {versions.length === 100 && (
          <Button onClick={() => busy(() => history(offset + 100))}>{copy.olderVersions}</Button>
        )}
      </>,
    )
  }
  async function archive() {
    if (!file) return
    if (dirty) {
      notice(copy.saveBeforeArchive)
      return
    }
    await invoke(page ? 'changePageLifecycle' : 'changeOfficeLifecycle', {
      ...ref(),
      archived: !file.archived,
    })
    back()
  }
  let revision = 0
  function draw() {
    present(
      app,
      <main className="editor" key={++revision}>
        <header>
          <Button variant="ghost" id="back" onClick={back}>
            {icon('back')}
            {ws.name}
          </Button>
          <div className="bar">
            {file && (
              <>
                <span>
                  {copy.v}
                  {file.version}
                </span>
                <Button onClick={() => busy(() => history())}>
                  {icon('history')}
                  {copy.history}
                </Button>
                <Button onClick={() => busy(exportFile)}>
                  {icon('download')}
                  {copy.download}
                </Button>
                <Button onClick={() => busy(archive)}>
                  {icon('archive')}
                  {file.archived ? copy.unarchive : copy.archive}
                </Button>
              </>
            )}
            {!file?.archived && (
              <Button variant="default" onClick={() => busy(save)}>
                {copy.save}
              </Button>
            )}
          </div>
        </header>
        <fieldset disabled={file?.archived}>
          <small>
            {icon(family)} {family}
            {file?.archived ? ' · ' + copy.archived : ''}
          </small>
          {ws.member && (
            <Label className="visibility">
              {copy.visibleTo}{' '}
              {file ? (
                <strong>{audience(ws, file.tag)}</strong>
              ) : (
                <Picker
                  label={copy.visibleTo}
                  options={ws.tags.map((t) => ({ value: t, label: audience(ws, t) }))}
                  initial={tag}
                  onChange={(next) => {
                    tag = next
                    changed()
                  }}
                />
              )}
            </Label>
          )}
          <Input
            id="title"
            aria-label={copy.title}
            maxLength={255}
            defaultValue={title}
            placeholder={copy.untitled(family)}
            onChange={(e) => {
              title = e.target.value
              changed()
            }}
          />
          <div id="content" onInput={changed}>
            <EditorBody />
          </div>
        </fieldset>
      </main>,
    )
    if (!title) app.querySelector<HTMLInputElement>('#title')?.focus()
  }
  function EditorBody() {
    const [version, refresh] = useState(0)
    const blocks = content.page?.blocks
    const slides = content.snapshot?.slides
    const rows = blocks ?? slides
    if (rows) {
      function move(i: number, delta: number) {
        if (!rows) return
        if (!delta) rows.splice(i, 1)
        else {
          const to = i + delta
          ;[rows[i], rows[to]] = [rows[to], rows[i]]
        }
        changed()
        refresh(version + 1)
      }
      return (
        <>
          {rows.map((_, i) => {
            const block = blocks?.[i],
              slide = slides?.[i]
            return (
              <div key={`${version}-${i}`} className="part">
                <div className="controls">
                  <small>{i + 1}</small>
                  <Button title={copy.moveUp} disabled={!i} onClick={() => move(i, -1)}>
                    {icon('up')}
                  </Button>
                  <Button
                    title={copy.moveDown}
                    disabled={i === rows.length - 1}
                    onClick={() => move(i, 1)}
                  >
                    {icon('down')}
                  </Button>
                  <Button
                    title={copy.remove}
                    disabled={!!slides && rows.length === 1}
                    onClick={() => move(i, 0)}
                  >
                    {icon('close')}
                  </Button>
                </div>
                <div className="body">
                  {block && (
                    <>
                      <Picker
                        label={copy.blockType}
                        value={block.kind}
                        disabled={file?.archived}
                        options={Object.entries(kinds).map(([value, label]) => ({ value, label }))}
                        onChange={(kind) => {
                          block.kind = kind
                          changed()
                          refresh(version + 1)
                        }}
                      />
                      {block.kind === 'heading' && (
                        <Input
                          aria-label={copy.headingLevel}
                          type="number"
                          min="1"
                          max="4"
                          defaultValue={block.level ?? 1}
                          onChange={(e) => (block.level = e.target.valueAsNumber)}
                        />
                      )}
                      {block.kind === 'to_do' && (
                        <Checkbox
                          aria-label={copy.complete}
                          defaultChecked={block.checked}
                          disabled={file?.archived}
                          onCheckedChange={(checked) => {
                            block.checked = checked
                            changed()
                          }}
                        />
                      )}
                      {block.kind === 'divider' ? (
                        <hr />
                      ) : (
                        <Textarea
                          aria-label={copy.blockNumber(i + 1)}
                          className={block.kind}
                          maxLength={8192}
                          rows={2}
                          placeholder={copy.writeHere}
                          defaultValue={block.text}
                          onChange={(e) => (block.text = e.target.value)}
                        />
                      )}
                    </>
                  )}
                  {slide && (
                    <div className="slide">
                      <Input
                        aria-label={copy.slideTitle}
                        placeholder={copy.slideTitle}
                        defaultValue={slide.title}
                        onChange={(e) => (slide.title = e.target.value)}
                      />
                      <Textarea
                        rows={5}
                        aria-label={copy.slideBody}
                        placeholder={copy.addText}
                        defaultValue={slide.body}
                        onChange={(e) => (slide.body = e.target.value)}
                      />
                    </div>
                  )}
                </div>
              </div>
            )
          })}
          <Button
            onClick={() => {
              if (blocks) blocks.push({ kind: 'text' })
              else slides!.push({ title: '', body: '' })
              changed()
              refresh(version + 1)
              requestAnimationFrame(() =>
                app.querySelector<HTMLElement>('.part:last-of-type textarea')?.focus(),
              )
            }}
          >
            {icon('plus')} {copy.add} {blocks ? 'block' : 'slide'}
          </Button>
        </>
      )
    }
    if (content.snapshot?.worksheets)
      return grid(
        content.snapshot.worksheets,
        tab,
        startRow,
        (next, edited, start = 0) => {
          startRow = start
          if (edited) changed()
          tab = next
          refresh(version + 1)
        },
        !!file?.archived,
      )
    return (
      <Textarea
        className="paper"
        aria-label={copy.documentText}
        placeholder={copy.startWriting}
        defaultValue={content.snapshot?.text ?? ''}
        onChange={(e) => (content.snapshot!.text = e.target.value)}
      />
    )
  }
  draw()
}


function download(name: string, blob: Blob) {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 5000)
}

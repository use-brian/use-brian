import { copy } from '@/messages'
import { useState } from 'react'
import { edit } from './editor'
import { recordings } from './recordings'
import { call } from '@/api/mcp'
import { audience, type Workspace, type FileProvider } from '@/api/workspace'
import { itemRef, providerOf, type Family, type Item, type FileItem } from './model'
import { date, error, icon, modal, Button, Label, Input, present } from '@/components'
const names = {
  page: copy.page,
  document: copy.document,
  spreadsheet: copy.spreadsheet,
  presentation: copy.presentation,
  office: copy.office,
}
export async function files(
  root: HTMLElement,
  ws: Workspace,
  view: FileProvider | 'archive',
  redraw: () => void,
) {
  const archived = view === 'archive'
  const enabled: FileProvider[] =
    view === 'archive' ? (['page', 'office'] as const).filter((p) => ws.plugins[p]) : [view]

  const open = (family: Family, file?: FileItem) => edit(ws, family, redraw, file)
  function create() {
    if (view === 'page') return open('page')
    const families: Family[] = ['document', 'spreadsheet', 'presentation']
    const dlg = modal(
      copy.newOfficeFile,
      families.map((f) => (
        <Button
          key={f}
          className="choice"
          onClick={() => {
            dlg.close()
            open(f)
          }}
        >
          {icon(f)}
          {names[f]}
          {icon('arrow')}
        </Button>
      )),
    )
  }
  async function read(file: Item) {
    const data = await call<FileItem>(
      ws.id,
      providerOf(file.family),
      file.family === 'page' ? 'getCurrentPage' : 'getOfficeArtifact',
      itemRef(file),
    )
    if (root.isConnected) open(file.family, data)
  }
  function Library({ items }: { items?: Item[] }) {
    const [query, search] = useState('')
    const [busy, setBusy] = useState(false)
    const matches = items?.filter((item) => item.title.toLowerCase().includes(query.toLowerCase()))
    return (
      <>
        <header className="heading">
          <h1>{archived ? copy.archive : names[view]}</h1>
          {view === 'page' && (
            <Button disabled={!items} onClick={() => recordings(ws, items ?? [])}>
              {copy.recording.title}
            </Button>
          )}
          {!archived && (
            <Button variant="default" onClick={create}>
              {icon('plus')}
              {view === 'page' ? copy.newPage : copy.newFile}
            </Button>
          )}
        </header>
        <section className="items">
          <header className="tabs">
            <strong>{archived ? copy.archivedItems : copy.allItems}</strong>
            <Label className="search">
              {icon('search')}
              <Input
                type="search"
                aria-label={copy.searchTitles}
                placeholder={copy.searchTitles}
                value={query}
                onChange={(e) => search(e.target.value)}
              />
            </Label>
          </header>
          <div id="list">
            {!matches ? (
              <p>{copy.loadingItems}</p>
            ) : matches.length ? (
              matches.map((file) => (
                <Button
                  key={file.id}
                  className="row"
                  disabled={busy}
                  onClick={() => {
                    setBusy(true)
                    read(file)
                      .catch(error)
                      .finally(() => setBusy(false))
                  }}
                >
                  <span className={'fileicon ' + file.family}>{icon(file.family)}</span>
                  <strong>
                    {file.title}
                    {ws.member && <span className="audience">{audience(ws, file.tag)}</span>}
                  </strong>
                  <span>{names[file.family]}</span>
                  <time>{date(file.updatedAt)}</time>
                  {icon('arrow')}
                </Button>
              ))
            ) : (
              <div className="empty">
                {icon(archived ? 'archive' : 'library')}
                <h3>
                  {query ? copy.noMatchingItems : archived ? copy.archiveIsEmpty : copy.noItemsYet}
                </h3>
                <p>
                  {query
                    ? copy.tryADifferentTitle
                    : archived
                      ? copy.itemsYouArchiveWillAppearHere
                      : copy.createFileHint}
                </p>
              </div>
            )}
          </div>
        </section>
      </>
    )
  }
  async function fetchItems(p: FileProvider) {
    const items: Item[] = []
    for (;;) {
      const result = await call<{ items: Item[] }>(
        ws.id,
        p,
        p === 'page' ? 'listPages' : 'listOfficeArtifacts',
        { archived, offset: items.length },
      )
      items.push(...result.items)
      if (result.items.length < 100 || !root.isConnected) return items
    }
  }
  present(root, <Library />)
  const groups = await Promise.all(enabled.map(fetchItems))
  const items = groups.flat().sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
  present(root, <Library items={items} />)
}

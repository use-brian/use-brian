import { useState } from 'react'
import { copy } from '@/messages'
import { call } from '@/api/mcp'
import { audience, type Workspace, type LibraryProvider } from '@/api/workspace'
import { Button, Input, Label, Picker, Textarea, icon, modal, present, error } from '@/components'

type Kind = keyof typeof copy.entryNames
type Entry = {
  id: string
  version: number
  tag: string
  family: Kind
  title: string
  text?: string
  source?: string
  review?: string
  state?: keyof typeof copy.entryStates
  channel?: string
  campaignId?: string
  entityType?: string
  fromId?: string
  toId?: string
}
const groups: Record<LibraryProvider, Kind[]> = {
  feed: ['draft', 'campaign'],
  memory: ['memory'],
  brain: ['knowledge'],
  graph: ['entity', 'edge'],
  skills: ['skill'],
}
const operations = {
  draft: ['listFeedDrafts', 'createFeedDraft', 'updateFeedDraft', 'archiveFeedDraft'],
  campaign: ['listCampaigns', 'saveCampaign', 'updateCampaign', 'archiveCampaign'],
  knowledge: [
    'searchKnowledge',
    'addKnowledgeEntry',
    'updateKnowledgeEntry',
    'archiveKnowledgeEntry',
  ],
  memory: ['searchMemories', 'saveMemory', 'updateMemory', 'retractMemory'],
  entity: ['queryEntities', 'createEntity', 'updateEntity', ''],
  edge: ['listEdges', 'createEdge', 'updateEdge', 'archiveEdge'],
  skill: ['listSkills', 'proposeSkill', 'updateViewedSkill', 'archiveSkill'],
}
const labels = copy.entryLabels
function Fields({
  kind,
  ws,
  entries,
  row,
}: {
  kind: Kind
  ws: Workspace
  entries: Entry[]
  row?: Entry
}) {
  const [tag, setTag] = useState(row?.tag ?? ws.tags[0])
  const [text, setText] = useState(row?.text ?? '')
  const [dirty, changed] = useState(false)
  const [action, select] = useState('')
  function link(field: 'fromId' | 'toId' | 'campaignId') {
    const campaign = field === 'campaignId'
    const choices = entries
      .filter((e) => e.tag === tag && e.family === (campaign ? 'campaign' : 'entity'))
      .map((e) => ({ value: e.id, label: e.title }))
    return (
      <Label key={tag + field}>
        {labels[field]}
        <Picker
          name={field}
          required={!campaign}
          label={labels[field]}
          initial={row?.[field] ?? ''}
          options={[{ value: '', label: copy.none }, ...choices]}
        />
      </Label>
    )
  }
  const options: { value: string; label: string }[] = [{ value: '', label: copy.saveChanges }]
  const add = (value: keyof typeof copy.entryActions) =>
    options.push({ value, label: copy.entryActions[value] })
  if (row) {
    if (kind === 'skill') add(row.state === 'enabled' ? 'disableSkill' : 'enableSkill')
    if (row.state === 'draft') add('submitFeedDraft')
    if (row.state === 'review') {
      add('approve')
      add('revise')
    }
    if (row.state === 'approved') add('confirmFeedPost')
    if (operations[kind][3])
      options.push({
        value: 'archive',
        label: kind === 'memory' ? copy.entryActions.retractMemory : copy.archive,
      })
  }
  return (
    <>
      {!row && ws.member && (
        <Label>
          {copy.visibleTo}
          <Picker
            name="tag"
            label={copy.visibleTo}
            value={tag}
            onChange={setTag}
            options={ws.tags.map((value) => ({ value, label: audience(ws, value) }))}
          />
        </Label>
      )}
      <div className="library-fields" onChange={() => changed(true)}>
        <Label>
          {kind === 'edge' ? labels.relation : copy.title}
          <Input required name="title" maxLength={255} defaultValue={row?.title} />
        </Label>
        {kind === 'entity' && (
          <Label>
            {labels.entityType}
            <Input required name="entityType" defaultValue={row?.entityType} />
          </Label>
        )}
        {kind === 'edge' && (
          <>
            {link('fromId')}
            {link('toId')}
          </>
        )}
        {kind === 'draft' && (
          <>
            {link('campaignId')}
            <Label>
              {labels.channel}
              <Input name="channel" defaultValue={row?.channel} />
            </Label>
          </>
        )}
        {kind === 'skill' && (
          <Label>
            {copy.importSkill}
            <Input
              type="file"
              accept=".txt,.md"
              onChange={async (e) => {
                const file = e.target.files?.[0]
                if (file && file.size > 32768) {
                  e.target.value = ''
                  error(new Error(copy.skillSize))
                  return
                }
                if (file) setText(await file.text())
              }}
            />
          </Label>
        )}
        <Label>
          {kind === 'skill' ? labels.instructions : labels.text}
          <Textarea
            name="text"
            minRows={4}
            maxRows={12}
            maxLength={32768}
            required={['skill', 'draft', 'memory', 'knowledge'].includes(kind)}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        </Label>
        {kind !== 'draft' && kind !== 'campaign' && (
          <Label>
            {labels.source}
            <Input name="source" defaultValue={row?.source} />
          </Label>
        )}
      </div>
      {row?.review && <p>{row.review}</p>}
      {row && (
        <Label>
          {copy.itemIdentifier}
          <Input readOnly value={row.id} onClick={(e) => e.currentTarget.select()} />
        </Label>
      )}
      {row && kind === 'entity' && (
        <section>
          <strong>{copy.relatedEntries}</strong>
          {entries
            .filter((edge) => edge.fromId === row.id || edge.toId === row.id)
            .map((edge) => {
              const outgoing = edge.fromId === row.id
              const peer = entries.find((e) => e.id === (outgoing ? edge.toId : edge.fromId))
              return (
                <p key={edge.id}>
                  {outgoing ? '→' : '←'} {edge.title} · {peer?.title}
                </p>
              )
            })}
        </section>
      )}
      {row && options.length > 1 && (
        <>
          <p>{copy.saveRevision}</p>
          <Label>
            {copy.connectorAction}
            <Picker
              name="operation"
              value={dirty ? '' : action}
              disabled={dirty}
              onChange={select}
              label={copy.connectorAction}
              options={options}
            />
          </Label>
        </>
      )}
      {!dirty && (action === 'approve' || action === 'revise') && (
        <Label>
          {labels.review}
          <Textarea name="review" maxRows={4} />
        </Label>
      )}
    </>
  )
}

export async function library(root: HTMLElement, ws: Workspace, provider: LibraryProvider) {
  const kinds = groups[provider]
  async function fetchEntries(name: string) {
    const rows: Entry[] = []
    while (root.isConnected) {
      const { items } = await call<{ items: Entry[] }>(ws.id, provider, name, {
        offset: rows.length,
      })
      rows.push(...items)
      if (items.length < 20) break
    }
    return rows
  }
  present(root, <p>{copy.loadingItems}</p>)
  const initial = (await Promise.all(kinds.map((k) => fetchEntries(operations[k][0])))).flat()
  function Library() {
    const [rows, setRows] = useState(initial)
    const [kind, select] = useState(kinds[0])
    const [query, search] = useState('')
    const [sources, setSources] = useState<Entry[]>()
    const titles = new Map((sources ?? rows).map((e) => [e.id, e.title]))
    const name = copy.entryNames[kind]
    const label = sources ? copy.collections.brain : copy.collections[kind]
    function edit(row?: Entry) {
      if (row && (sources || row.state === 'published')) {
        modal(
          row.title,
          <>
            <p>{row.text}</p>
            <small>{row.source}</small>
            <p>{row.id}</p>
          </>,
        )
        return
      }
      modal(
        row ? copy.editRecord(name) : copy.newRecord(name),
        <Fields ws={ws} entries={rows} row={row} kind={kind} />,
        row ? copy.save : copy.create,
        async (form) => {
          const { operation, ...values } = Object.fromEntries(form)
          let tool = operations[kind][row ? 2 : 1]
          const revision = row ? { id: row.id, expectedVersion: row.version } : {}
          let args: Record<string, unknown> = { ...values, ...revision }
          if (row && operation) {
            tool = operation === 'archive' ? operations[kind][3] : String(operation)
            args = revision
            if (operation === 'approve' || operation === 'revise') {
              tool = 'reviewFeedDraft'
              args = {
                ...revision,
                state: operation === 'approve' ? 'approved' : 'draft',
                review: values.review,
              }
            }
          }
          const saved = await call<Entry>(ws.id, provider, tool, args)
          setRows((current) => [
            ...(operation === 'archive' ? [] : [saved]),
            ...current.filter((e) => e.id !== saved.id),
          ])
          search('')
        },
        { className: 'record-form' },
      )
    }
    function describe(row: Entry) {
      return [
        sources && copy.entryNames[row.family],
        row.entityType,
        row.fromId && titles.get(row.fromId),
        row.toId && titles.get(row.toId),
        row.channel,
        row.campaignId && titles.get(row.campaignId),
        row.text?.slice(0, 100),
        ws.member && audience(ws, row.tag),
      ]
        .filter(Boolean)
        .join(' · ')
    }
    const matches = (sources ?? rows.filter((e) => e.family === kind)).filter((e) =>
      [e.title, describe(e), e.text, e.source]
        .join(' ')
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
    )
    return (
      <>
        <header className="heading">
          <h1>{copy[provider]}</h1>
          {!sources && (
            <Button variant="default" onClick={() => edit()}>
              {icon('plus')}
              {copy.newRecord(name)}
            </Button>
          )}
        </header>
        {provider === 'skills' && <p>{copy.skillHelp}</p>}
        {provider === 'feed' && <p>{copy.feedHelp}</p>}
        {provider === 'brain' && <p>{copy.brainHelp}</p>}
        <div className="tabs record-tabs">
          <div>
            {kinds.map((k) => (
              <Button
                key={k}
                aria-pressed={!sources && k === kind}
                onClick={() => {
                  select(k)
                  setSources(undefined)
                  search('')
                }}
              >
                {copy.collections[k]}
              </Button>
            ))}
            {provider === 'brain' && (
              <Button
                aria-pressed={!!sources}
                onClick={() => fetchEntries('searchBrain').then(setSources).catch(error)}
              >
                {copy.collections.brain}
              </Button>
            )}
          </div>
          <Label className="search">
            {icon('search')}
            <Input
              type="search"
              aria-label={copy.searchRecords(label)}
              placeholder={copy.searchRecords(label)}
              value={query}
              onChange={(e) => search(e.target.value)}
            />
          </Label>
        </div>
        {matches.map((row) => (
          <Button key={row.id} className="record-row" onClick={() => edit(row)}>
            <strong>
              <span>
                {row.family === 'edge'
                  ? `${titles.get(row.fromId ?? '')} → ${row.title} → ${titles.get(row.toId ?? '')}`
                  : row.title}
              </span>
              <small>{describe(row)}</small>
            </strong>
            {row.state && <span>{copy.entryStates[row.state]}</span>}
            {icon('right')}
          </Button>
        ))}
        {!matches.length && (
          <div className="empty">
            {icon(provider)}
            <h3>{query ? copy.noMatchingItems : copy.emptyRecords(label)}</h3>
          </div>
        )}
      </>
    )
  }
  present(root, <Library />)
}

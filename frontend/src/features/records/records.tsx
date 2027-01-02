import { useState } from 'react'
import { audience, type RecordProvider, type Workspace } from '@/api/workspace'
import { call } from '@/api/mcp'
import type { Args } from '@/api/client'
import { copy } from '@/messages'
import { Button, Input, Label, Picker, Textarea, icon, modal, present } from '@/components'

type Kind = keyof typeof copy.recordNames
const groups: Record<RecordProvider, Kind[]> = {
  projects: ['Project', 'Task'],
  crm: ['Deal', 'Contact', 'Company'],
}
const lists = {
  Project: 'listProjects',
  Task: 'listTasks',
  Deal: 'listDeals',
  Contact: 'listContacts',
  Company: 'listCompanies',
}
type Row = {
  id: string
  version: number
  title: string
  tag: string
  notes?: string
  status?: keyof typeof copy.statuses
  priority?: keyof typeof copy.priorities
  stage?: keyof typeof copy.stages
  projectId?: string
  companyId?: string
  contactId?: string
  assigneeId?: string
  due?: string
  domain?: string
  email?: string
  phone?: string
  amount?: string
  currencyCode?: string
  closeDate?: string
}
type Directory = Record<Kind, Row[]>
const choices = (labels: Record<string, string>) =>
  Object.entries(labels).map(([value, label]) => ({ value, label }))
const none = { value: '', label: copy.none }

function Fields({
  kind,
  ws,
  rows,
  row,
}: {
  kind: Kind
  ws: Workspace
  rows: Directory
  row?: Row
}) {
  const [tag, setTag] = useState(row?.tag ?? ws.tags[0] ?? 'workspace')
  function link(
    target: 'Company' | 'Project' | 'Contact',
    name: 'companyId' | 'projectId' | 'contactId',
    label: string,
  ) {
    const available = rows[target].filter((r) => r.tag === tag)
    return (
      <Label key={tag + name}>
        {label}
        <Picker
          label={label}
          name={name}
          initial={row?.[name] ?? ''}
          options={[none, ...available.map((r) => ({ value: r.id, label: r.title }))]}
        />
      </Label>
    )
  }
  return (
    <>
      <Label>
        {copy.title}
        <Input
          data-focus
          name="title"
          defaultValue={row?.title}
          required
          maxLength={255}
          pattern=".*\S.*"
        />
      </Label>
      {ws.member && (
        <Label>
          {copy.visibleTo}
          <Picker
            name="tag"
            label={copy.visibleTo}
            disabled={!!row}
            value={tag}
            onChange={setTag}
            options={ws.tags.map((value) => ({ value, label: audience(ws, value) }))}
          />
        </Label>
      )}
      {kind === 'Task' && (
        <>
          {link('Project', 'projectId', copy.project)}
          <div className="pair">
            <Label>
              {copy.status}
              <Picker
                label={copy.status}
                name="status"
                initial={row?.status ?? 'todo'}
                options={choices(copy.statuses)}
              />
            </Label>
            <Label>
              {copy.priority}
              <Picker
                label={copy.priority}
                name="priority"
                initial={row?.priority ?? ''}
                options={[none, ...choices(copy.priorities)]}
              />
            </Label>
          </div>
          <div className="pair">
            <Label>
              {copy.due}
              <Input type="date" name="due" defaultValue={row?.due} />
            </Label>
            {ws.member && (
              <Label key={tag}>
                {copy.assigneeId}
                <Input name="assigneeId" defaultValue={row?.assigneeId} maxLength={80} />
              </Label>
            )}
          </div>
        </>
      )}
      {kind === 'Company' && (
        <Label>
          {copy.domain}
          <Input name="domain" defaultValue={row?.domain} />
        </Label>
      )}
      {(kind === 'Contact' || kind === 'Deal') && link('Company', 'companyId', copy.company)}
      {kind === 'Contact' && (
        <>
          <Label>
            {copy.email}
            <Input type="email" name="email" defaultValue={row?.email} />
          </Label>
          <Label>
            {copy.phone}
            <Input type="tel" name="phone" defaultValue={row?.phone} />
          </Label>
        </>
      )}
      {kind === 'Deal' && (
        <>
          {link('Contact', 'contactId', copy.contact)}
          <div className="pair">
            <Label>
              {copy.stage}
              <Picker
                label={copy.stage}
                name="stage"
                initial={row?.stage ?? 'lead'}
                options={choices(copy.stages)}
              />
            </Label>
            <Label>
              {copy.closeDate}
              <Input type="date" name="closeDate" defaultValue={row?.closeDate} />
            </Label>
          </div>
          <div className="pair">
            <Label>
              {copy.amount}
              <Input
                inputMode="decimal"
                pattern="[0-9]{1,18}([.][0-9]{1,6})?"
                name="amount"
                defaultValue={row?.amount}
              />
            </Label>
            <Label>
              {copy.currencyCode}
              <Input
                name="currencyCode"
                maxLength={3}
                pattern="[a-zA-Z]{3}"
                defaultValue={row?.currencyCode}
              />
            </Label>
          </div>
        </>
      )}
      <Label>
        {copy.notes}
        <Textarea name="notes" rows={2} maxRows={8} defaultValue={row?.notes} />
      </Label>
    </>
  )
}

export async function records(root: HTMLElement, ws: Workspace, provider: RecordProvider) {
  const kinds = groups[provider]
  const rows: Directory = { Project: [], Task: [], Company: [], Contact: [], Deal: [] }
  present(root, <p>{copy.loadingItems}</p>)
  await Promise.all(
    kinds.map(async (kind) => {
      const items = rows[kind]
      while (root.isConnected) {
        const page = await call<{ items: Row[] }>(ws.id, provider, lists[kind], {
          offset: items.length,
        })
        items.push(...page.items)
        if (page.items.length < 100) break
      }
    }),
  )
  function Library() {
    const [data, setData] = useState(rows)
    const [kind, select] = useState(kinds[0])
    const [query, search] = useState('')
    const label = copy.recordNames[kind]
    const linked = new Map(kinds.flatMap((k) => data[k]).map((row) => [row.id, row.title]))
    const progress = new Map<string, { done: number; total: number }>()
    for (const task of data.Task) {
      if (!task.projectId || task.status === 'archived') continue
      const counts = progress.get(task.projectId) ?? { done: 0, total: 0 }
      counts.total++
      if (task.status === 'done') counts.done++
      progress.set(task.projectId, counts)
    }
    function details(row: Row) {
      const parts: string[] = []
      if (kind === 'Project') {
        const counts = progress.get(row.id)
        parts.push(copy.taskProgress(counts?.done ?? 0, counts?.total ?? 0))
      }
      if (row.amount) parts.push([row.currencyCode, row.amount].filter(Boolean).join(' '))
      if (row.priority) parts.push(copy.priorities[row.priority])
      return [
        ...parts,
        linked.get(row.projectId ?? ''),
        linked.get(row.companyId ?? ''),
        linked.get(row.contactId ?? ''),
        row.assigneeId,
        row.due,
        row.closeDate,
        row.domain,
        row.email,
        row.phone,
        ws.member && audience(ws, row.tag),
      ]
        .filter(Boolean)
        .join(' · ')
    }
    const matches = data[kind]
      .map((row) => ({
        row,
        summary: details(row),
        state: row.stage ? copy.stages[row.stage] : row.status ? copy.statuses[row.status] : '',
      }))
      .filter(({ row, summary, state }) =>
        [row.title, summary, state].join(' ').toLowerCase().includes(query.toLowerCase().trim()),
      )
    function edit(row?: Row) {
      modal(
        row ? copy.editRecord(kind) : copy.newRecord(kind),
        <Fields kind={kind} ws={ws} rows={data} row={row} />,
        row ? copy.saveChanges : copy.create,
        async (form) => {
          const args: Args = Object.fromEntries(form)
          if (row) {
            delete args.tag
            args[kind.toLowerCase() + 'Id'] = row.id
            args.expectedVersion = row.version
          }
          if (typeof args.currencyCode === 'string')
            args.currencyCode = args.currencyCode.toUpperCase()
          const saved = await call<Row>(ws.id, provider, (row ? 'update' : 'create') + kind, args)
          setData((current) => ({
            ...current,
            [kind]: [saved, ...current[kind].filter((r) => r.id !== saved.id)],
          }))
          search('')
        },
        { className: 'record-form' },
      )
    }
    return (
      <>
        <header className="heading">
          <h1>{copy[provider]}</h1>
          <Button variant="default" onClick={() => edit()}>
            {icon('plus')}
            {copy.newRecord(kind)}
          </Button>
        </header>
        <div className="tabs record-tabs">
          <div>
            {kinds.map((k) => (
              <Button
                key={k}
                aria-pressed={k === kind}
                onClick={() => {
                  select(k)
                  search('')
                }}
              >
                {copy.recordNames[k]}
              </Button>
            ))}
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
        {matches.length ? (
          matches.map(({ row, summary, state }) => (
            <Button key={row.id} className="record-row" onClick={() => edit(row)}>
              <strong>
                <span>{row.title}</span>
                {summary && <small>{summary}</small>}
              </strong>
              {state && <span>{state}</span>}
              {icon('right')}
            </Button>
          ))
        ) : (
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

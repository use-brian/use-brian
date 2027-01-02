import { copy } from '@/messages'
import { Button, Label, Input, Textarea, present, icon, modal, error } from '@/components'
import { useEffect, useState } from 'react'
import { request } from '@/api/client'
import { audience, base, type Workspace } from '@/api/workspace'
import { openBuilder } from './builder'
import { tags } from './fields'
import { showHistory } from './history'
import type { Kind, Plan, Summary, Tool } from './model'
import { runWorkflow } from './run'

type Entry = Summary & { kind: Kind }

export async function plans(root: HTMLElement, ws: Workspace, redraw: () => Promise<void>) {
  const endpoint = (kind: Kind) => base(ws.id) + '/' + kind
  const [allWorkflows, sequences, tools] = await Promise.all([
    request<Summary[]>(endpoint('workflows')),
    request<Summary[]>(endpoint('sequences')),
    request<Tool[]>(base(ws.id) + '/actions'),
  ])
  if (!root.isConnected) return
  const workflows = allWorkflows.filter((w) => !w.builtin)
  const author = allWorkflows.find((w) => w.builtin && w.name === 'builtin:build-workflow')
  const list: Entry[] = [
    ...workflows.map((item) => ({ ...item, kind: 'workflows' as const })),
    ...sequences.map((item) => ({ ...item, kind: 'sequences' as const })),
  ]
  const filters = [
    { key: 'all', label: copy.all, count: list.length },
    { key: 'workflows', label: copy.workflows, count: workflows.length },
    { key: 'sequences', label: copy.sequences, count: sequences.length },
  ] as const
  const available = new Map(tools.map((t) => [t.name, t]))
  available.set('demo', {
    name: 'demo',
    type: 'builtin',
    description: copy.demoDescription,
  })
  for (const seq of sequences)
    available.set('@' + seq.name, { name: '@' + seq.name, type: 'sequence' })
  const library = { ws, workflows, tools, redraw, available, endpoint }
  function builder(kind: Kind, plan?: Plan) {
    openBuilder(library, kind, plan)
  }

  function draft() {
    if (!author) {
      modal(copy.buildWithAI, <p>{copy.aiUnavailable}</p>)
      return
    }
    modal(
      copy.buildWithAI,
      <>
        <p>{copy.authoringHelp}</p>
        <Label>
          {copy.workflowRequirements}
          <Textarea
            data-focus
            name="requirements"
            rows={4}
            required
            maxLength={16000}
            placeholder={copy.requirementsExample}
          />
        </Label>
        {tags(ws)}
      </>,
      copy.generateDraft,
      async (form) => {
        const text = String(form.get('requirements')).trim()
        if (!text) throw Error(copy.workflowRequirements)
        const tag = String(form.get('tag') ?? '')
        const reply = await request<{ result: { workflow: Plan } }>(
          endpoint('workflows') + '/' + encodeURIComponent(author.name) + '/run',
          'POST',
          { trigger: 'message', data: { text }, tag: tag || undefined },
        )
        if (!root.isConnected) return
        builder('workflows', { ...reply.result.workflow, tag, version: 0 })
      },
      { pending: copy.drafting },
    )
  }
  function Plans() {
    const [query, search] = useState('')
    const [busy, setBusy] = useState(false)
    const [filter, setFilter] = useState<Kind | 'all'>('all')
    // Refresh due timers in place, without resetting search or an open editor.
    const [entries, setEntries] = useState(list)
    useEffect(() => {
      const due = entries.flatMap((e) => e.nextRunAt ? [Date.parse(e.nextRunAt)] : [])
      if (!due.length) return
      let disposed = false
      const delay = Math.min(2 ** 31 - 1, Math.max(5000, Math.min(...due) - Date.now() + 1500))
      const timer = window.setTimeout(async () => {
        if (!root.isConnected) return
        try {
          const latest = await request<Summary[]>(endpoint('workflows'))
          const byName = new Map(latest.map((w) => [w.name, w]))
          if (!disposed) setEntries(entries.map((item) =>
            item.kind === 'workflows' ? { ...byName.get(item.name) ?? item, kind: item.kind } : item,
          ))
        } catch {
          // Keep the current list if offline. Manual refresh still reports errors.
        }
      }, delay)
      return () => {
        disposed = true
        window.clearTimeout(timer)
      }
    }, [entries])
    const visible = entries.filter(
      (item) =>
        (filter === 'all' || item.kind === filter) &&
        item.name.toLowerCase().includes(query.trim().toLowerCase()),
    )
    async function select(item: Entry, execute = false) {
      setBusy(true)
      try {
        const p = await request<Plan>(endpoint(item.kind) + '/' + encodeURIComponent(item.name))
        if (!root.isConnected) return
        if (execute) await runWorkflow(library, root, p)
        else builder(item.kind, p)
      } catch (e) {
        error(e)
      } finally {
        setBusy(false)
      }
    }
    return (
      <>
        <header className="heading plans-heading">
          <div>
            <h1>{copy.workflows}</h1>
            <p>{copy.workflowsIntro}</p>
          </div>
          <div className="plan-actions">
            <Button onClick={draft}>
              {icon('sparkles')}
              {copy.buildWithAI}
            </Button>
            <Button onClick={() => builder('sequences')}>
              {icon('sequences')}
              {copy.newSequence}
            </Button>
            <Button variant="default" onClick={() => builder('workflows')}>
              {icon('plus')} {copy.newWorkflow}
            </Button>
          </div>
        </header>
        <header className="tabs plan-filters">
          <div>
            {filters.map(({ key, label, count }) => (
              <Button key={key} aria-pressed={filter === key} onClick={() => setFilter(key)}>
                {label} <span>{count}</span>
              </Button>
            ))}
          </div>
          <Label className="search">
            {icon('search')}
            <Input
              type="search"
              aria-label={copy.searchPlans}
              placeholder={copy.searchPlans}
              value={query}
              onChange={(e) => search(e.target.value)}
            />
          </Label>
        </header>
        <div className="plans">
          {visible.length ? (
            visible.map((item) => (
              <div className="plan-row" data-kind={item.kind} key={item.kind + ':' + item.name}>
                <Button
                  variant="ghost"
                  disabled={busy}
                  onClick={() => select(item)}
                  aria-label={
                    item.kind === 'workflows'
                      ? copy.editWorkflow(item.name)
                      : copy.editSequence(item.name)
                  }
                >
                  <b className="fileicon">{icon(item.kind)}</b>
                  <strong>{item.name}</strong>
                </Button>
                <span className="plan-type">
                  {item.scheduleStatus ? copy.scheduleStatus[item.scheduleStatus] : item.kind === 'workflows' ? copy.workflow : copy.sequence}
                  {item.nextRunAt && <small>{copy.nextRun(new Date(item.nextRunAt).toLocaleString())}</small>}
                </span>
                {ws.member && <span>{audience(ws, item.tag)}</span>}
                <span>
                  {copy.v}
                  {item.version}
                </span>
                {item.kind === 'workflows' && (
                  <>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      title={copy.executionHistory}
                      aria-label={copy.historyFor(item.name)}
                      onClick={() => showHistory(root, ws, redraw, item.name)}
                    >
                      {icon('history')}
                    </Button>
                    <Button disabled={busy} onClick={() => select(item, true)}>
                      {icon('play')}
                      {copy.run}
                    </Button>
                  </>
                )}
              </div>
            ))
          ) : (
            <div className="empty canvas">
              {icon(filter === 'sequences' ? 'sequences' : 'workflows')}
              <h3>
                {query.trim()
                  ? copy.noMatches
                  : copy.noPlans(filter === 'all' ? copy.workflowsAndSequences : filter)}
              </h3>
              {!query.trim() && (
                <Button onClick={() => builder(filter === 'sequences' ? 'sequences' : 'workflows')}>
                  {filter === 'sequences' ? copy.newSequence : copy.newWorkflow}
                </Button>
              )}
            </div>
          )}
        </div>
      </>
    )
  }
  present(root, <Plans />)
}

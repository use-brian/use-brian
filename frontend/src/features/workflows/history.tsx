import { copy } from '@/messages'
import { audience, base, type Workspace } from '@/api/workspace'
import { request, requestResponse } from '@/api/client'
import { Button, Label, Textarea, Disclosure, icon, modal, notice, present } from '@/components'

type Run = {
  id: string
  rerunOf?: string
  workflow?: string
  workflowVersion?: number
  tag: string
  status: 'running' | 'succeeded' | 'failed'
  trigger: string
  attempts: number
  startedAt: string
  finishedAt?: string
}
type Iteration = {
  attempt: number
  actions: { branch?: boolean; name: string; input: unknown; output: unknown; status: string }[]
  eval: { passed: boolean; feedback?: unknown } | null
  failedStage?: string
}
type Detail = Run & {
  data: unknown
  metadata: { timestamp: string; user?: { id: string; name?: string; email?: string } }
  iterations: Iteration[]
}
type Page = { runs: Run[]; nextOffset?: number }

const stamp = (date: string) => new Date(date).toLocaleString()
const title = (run: Run) =>
  (run.workflow || copy.inlineEvent) + (run.workflowVersion ? ' · v' + run.workflowVersion : '')
const badge = (status: string) => (
  <span className={'run-status ' + status}>{status.replaceAll('_', ' ')}</span>
)
const payload = (name: string, data: unknown) => (
  <div className="payload">
    <small>{name}</small>
    {data == null ? <p>{copy.unavailable}</p> : <pre>{JSON.stringify(data, null, 2)}</pre>}
  </div>
)

function iteration(it: Iteration, last: boolean, previous?: Iteration) {
  const state = it.failedStage ? 'error' : it.eval?.passed ? 'passed' : last ? 'failed' : 'retry'
  const result =
    it.failedStage === 'eval'
      ? copy.evaluationError
      : it.failedStage
        ? copy.evaluationSkipped
        : it.eval?.passed
          ? copy.passed
          : last
            ? copy.failed
            : copy.didNotPassRetry
  return (
    <Disclosure
      key={it.attempt}
      className="iteration"
      open
      title={
        <>
          <strong>
            {copy.iteration} {it.attempt}
          </strong>
          {badge(state)}
        </>
      }
    >
      {previous && (
        <Disclosure
          className="retry-context"
          title={
            <>
              {copy.previousIteration} {previous.attempt}
            </>
          }
        >
          <div className="io">
            {payload(
              copy.actionResults,
              previous.actions.map((a) => ({ name: a.name, output: a.output })),
            )}
            {payload(copy.eval, previous.eval)}
          </div>
        </Disclosure>
      )}
      {it.actions.map((a, i) => (
        <section className="action-trace" key={i}>
          <header>
            <h3>
              {i + 1}. {a.name}
            </h3>
            {badge(a.status)}
          </header>
          {a.branch !== undefined && <p>{a.branch ? copy.branchTrue : copy.branchFalse}</p>}
          {a.status === 'mapping_failed' && <p>{copy.mappingFailed}</p>}
          {a.status === 'skipped' ? (
            <p>{copy.skippedBranch}</p>
          ) : (
            <div className="io">
              {payload(copy.actionInput, a.input)}
              {payload(copy.output, a.output)}
            </div>
          )}
        </section>
      ))}
      <footer>
        <strong>{copy.eval}</strong> {result}
        {it.failedStage && (
          <p>
            {copy.failedStage} {it.failedStage}
          </p>
        )}
        {it.eval?.feedback !== undefined && payload(copy.feedback, it.eval.feedback)}
      </footer>
    </Disclosure>
  )
}

// Keep large numeric IDs intact in browsers with JSON source support.
// Unchanged fields always come from the original event on the server.
async function readDetail(path: string): Promise<Detail> {
  const response = await requestResponse(path)
  const raw = (JSON as JSON & { rawJSON?: (source: string) => unknown }).rawJSON
  if (!raw) return response.json()
  return JSON.parse(await response.text(), (_key, value, ctx?: { source?: string }) =>
    typeof value === 'number' && ctx?.source && String(value) !== ctx.source
      ? raw(ctx.source)
      : value,
  )
}

function editedObject(name: string, text: string) {
  try {
    const obj = JSON.parse(text)
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) return text.trim()
  } catch {
    /* Report the field with the invalid value. */
  }
  throw Error(copy.invalidObject(name))
}

function rerun(ws: Workspace, run: Detail, open: (id: string) => void) {
  const data = JSON.stringify(run.data, null, 2)
  const metadata = JSON.stringify(run.metadata, null, 2)
  const dlg = modal(
    copy.rerunWorkflow,
    <>
      <div className="rerun-info">
        <strong>{run.workflow || copy.inlineEvent}</strong>
        <p>
          {run.trigger} · {audience(ws, run.tag)}
        </p>
      </div>
      <p>
        {run.workflow ? copy.rerunSaved : copy.rerunInline} {copy.externalActionsMayRepeat}
      </p>
      <Label>
        {copy.eventData}
        <Textarea
          name="data"
          className="event-input"
          rows={7}
          required
          spellCheck={false}
          defaultValue={data}
        />
      </Label>
      <Label>
        {copy.eventMetadata}
        <Textarea
          name="metadata"
          className="event-input"
          rows={4}
          required
          spellCheck={false}
          defaultValue={metadata}
        />
      </Label>
      <Button type="reset" variant="ghost" className="restore-input">
        {copy.restoreOriginalInput}
      </Button>
    </>,
    copy.startNewRun,
    async (form) => {
      const fields: string[] = []
      const editedData = String(form.get('data'))
      const editedMeta = String(form.get('metadata'))
      if (editedData !== data) fields.push('"data":' + editedObject(copy.eventData, editedData))
      if (editedMeta !== metadata)
        fields.push('"metadata":' + editedObject(copy.eventMetadata, editedMeta))
      let created: string | undefined
      try {
        const response = await request<{ status?: string }>(
          base(ws.id) + '/runs/' + encodeURIComponent(run.id) + '/rerun',
          'POST',
          '{' + fields.join(',') + '}',
          (id) => (created = id),
        )
        if (!created && response.status === 'filtered') throw Error(copy.filteredEvent)
      } catch (e) {
        if (!created) {
          if (e instanceof DOMException && e.name === 'TimeoutError') throw Error(copy.rerunTimeout)
          throw e
        }
        notice((e as Error).message)
      }
      if (!created) throw Error(copy.checkNewRun)
      if (dlg.open) open(created)
    },
    { className: 'wide', pending: copy.running },
  )
}

export function showHistory(
  root: HTMLElement,
  ws: Workspace,
  back: () => void,
  workflow = '',
  runId?: string,
  returnToChat = false,
) {
  const endpoint = base(ws.id) + '/runs'
  const offsets = [0]
  let generation = 0
  async function load(id?: string) {
    const seq = ++generation
    function render(body: React.ReactNode) {
      if (seq !== generation || !root.isConnected) return
      present(
        root,
        <section className="run-history" key={seq}>
          <header className="history-bar">
            <Button variant="ghost" onClick={() => (id && !returnToChat ? load() : back())}>
              {icon('back')}
              {returnToChat ? copy.chat : id ? copy.executionHistory : copy.workflows}
            </Button>
            <Button variant="ghost" onClick={() => load(id)}>
              {icon('refresh')}
              {copy.refresh}
            </Button>
          </header>
          <div className="history-content" aria-live="polite">
            {body}
          </div>
        </section>,
      )
    }
    render(<p>{copy.loadingExecutionHistory}</p>)
    window.scrollTo(0, 0)
    try {
      if (id) {
        const run = await readDetail(endpoint + '/' + encodeURIComponent(id))
        render(
          <>
            <header className="run-heading">
              <h2>{title(run)}</h2>
              {badge(run.status)}
              <Button
                variant="default"
                className="rerun"
                onClick={() =>
                  rerun(ws, run, (next) => {
                    offsets.splice(1)
                    load(next)
                  })
                }
              >
                {icon('play')}
                {copy.rerun}
              </Button>
            </header>
            <p>
              {stamp(run.startedAt)} · {run.trigger} · {copy.iterationCount(run.attempts)}
              {ws.member ? ' · ' + audience(ws, run.tag) : ''}
            </p>
            <p className="run-id">
              {copy.run} {run.id}
              {run.finishedAt ? ' · ' + copy.finished + ' ' + stamp(run.finishedAt) : ''}
            </p>
            {run.rerunOf && (
              <Button variant="ghost" className="source-run" onClick={() => load(run.rerunOf)}>
                {icon('history')}
                {copy.rerunOf} {run.rerunOf}
              </Button>
            )}
            <Disclosure className="event-data" title={copy.originalEventDataAndMetadata}>
              <div className="io">
                {payload(copy.data, run.data)}
                {payload(copy.metadata, run.metadata)}
              </div>
            </Disclosure>
            {run.iterations.map((it, i) =>
              iteration(
                it,
                i === run.iterations.length - 1 && run.status !== 'running',
                run.iterations[i - 1],
              ),
            )}
            {run.status === 'running' && <p>{copy.openRunHint}</p>}
          </>,
        )
        return
      }
      const offset = offsets.at(-1)!
      const q = new URLSearchParams({ offset: String(offset) })
      if (workflow) q.set('workflow', workflow)
      const page = await request<Page>(endpoint + '?' + q)
      render(
        <>
          <h1>{copy.executionHistory}</h1>
          <p>
            {workflow || copy.allWorkflowsAndInlineEvents} {copy.newestFirst}
          </p>
          <div className="run-list">
            {page.runs.length ? (
              page.runs.map((run) => (
                <Button key={run.id} className="run-row" onClick={() => load(run.id)}>
                  <div>
                    <strong>{title(run)}</strong>
                    <p>
                      {run.rerunOf ? copy.rerunPrefix : ''}
                      {run.trigger} · {copy.iterationCount(run.attempts)}
                      {ws.member ? ' · ' + audience(ws, run.tag) : ''}
                    </p>
                  </div>
                  <time>{stamp(run.startedAt)}</time>
                  {badge(run.status)}
                  {icon('right')}
                </Button>
              ))
            ) : (
              <div className="empty">
                {icon('history')}
                <h3>{copy.noRunsYet}</h3>
                <p>{copy.historyHint}</p>
              </div>
            )}
          </div>
          <div className="pager">
            {offset > 0 && (
              <Button
                onClick={() => {
                  offsets.pop()
                  load()
                }}
              >
                {copy.newerRuns}
              </Button>
            )}
            {page.nextOffset != null && (
              <Button
                onClick={() => {
                  offsets.push(page.nextOffset!)
                  load()
                }}
              >
                {copy.olderRuns}
              </Button>
            )}
          </div>
        </>,
      )
    } catch (e) {
      render(<p role="alert">{(e as Error).message}</p>)
    }
  }
  load(runId)
}

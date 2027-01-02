import { copy } from '@/messages'
import { Button, Label, Input, Textarea, Picker, icon, modal } from '@/components'
import { useState } from 'react'
import { request } from '@/api/client'
import { tags, triggers } from './fields'
import { showHistory } from './history'
import { actionsOf, type Library, type Plan, type Tool } from './model'

export async function runWorkflow(library: Library, root: HTMLElement, plan: Plan) {
  const { ws, redraw, available, endpoint } = library
  // Follow saved sequences to find the initial event fields, including
  // when the first action belongs to a plugin installed in this workspace.
  const steps = actionsOf(plan)
  const checked = new Set<string>()
  let first: Tool | undefined
  async function inspect(names: string[]) {
    for (const name of names) {
      const tool = available.get(name)
      if (!tool) throw Error(name + copy.missingTools)
      if (tool.type === 'sequence') {
        if (checked.has(name)) continue
        checked.add(name)
        const sequence = await request<Plan>(
          endpoint('sequences') + '/' + encodeURIComponent(name.slice(1)),
        )
        await inspect(actionsOf(sequence))
      } else first ??= tool
    }
  }
  await inspect(steps)
  if (!root.isConnected || !first) return
  const keys =
    first.requiredInputs ?? (['uppercase', 'trim', 'notify'].includes(first.name) ? ['text'] : [])
  const fields = first.input?.fields
  const office = first.name === 'createOfficeArtifact'
  const initial = [...keys]
  if (['agent', 'renderPage', 'createOfficeArtifact'].includes(first.name)) initial.push('text')
  let serial = 0
  function field(key = '') {
    const type = fields?.[key]?.type ?? 'string'
    return {
      id: serial++,
      key,
      type: type === 'integer' ? 'number' : type,
      raw: office && key === 'family' ? 'document' : '',
    }
  }
  function Runner() {
    const [rows, setRows] = useState(() => initial.map(field))
    const [sent, setSent] = useState(false)
    const [result, setResult] = useState<unknown>()
    const [runId, remember] = useState('')
    const [message, setMessage] = useState('')
    function update() {
      setRows([...rows])
    }
    async function execute(e: React.FormEvent<HTMLFormElement>) {
      e.preventDefault()
      if (sent) return
      const values = new FormData(e.currentTarget)

      const data: Record<string, unknown> = Object.create(null)
      setSent(true)
      setMessage('')
      remember('')
      try {
        for (const row of rows) {
          const key = row.key.trim()
          if (!key || key in data) throw Error(copy.useAUniqueNameForEachField)
          const value = row.type === 'string' ? row.raw : JSON.parse(row.raw)
          if ((Array.isArray(value) ? 'array' : typeof value) !== row.type || value === null)
            throw Error(copy.checkTheValueTypeFor + key)
          data[key] = value
        }
        const response = await request<{ status?: string }>(
          endpoint('workflows') + '/' + encodeURIComponent(plan.name) + '/run',
          'POST',
          {
            trigger: plan.trigger || values.get('trigger'),
            tag: values.get('tag') ?? undefined,
            data,
          },
          remember,
        )
        if (response.status === 'filtered') {
          setMessage(copy.filteredEvent)
          setSent(false)
        } else setResult(response)
      } catch (e) {
        setMessage((e as Error).message)
        setSent(false)
      }
    }
    return (
      <form onSubmit={execute}>
        <div className="pair">
          <Label>
            {copy.event}
            <Picker
              label={copy.event}
              name="trigger"
              initial={plan.trigger}
              options={triggers}
              disabled={!!plan.trigger || sent}
            />
          </Label>
          {tags(ws, undefined, sent)}
        </div>
        <p>{steps.join(' → ')}</p>
        <div className="fields">
          {rows.map((row) => {
            const fixed = office && row.key === 'family'
            const types = ['string', 'number', 'boolean', 'object', 'array']
            return (
              <div className="event-field" key={row.id}>
                <Input
                  required
                  list="field-names"
                  aria-label={copy.fieldName}
                  value={row.key}
                  placeholder={copy.field}
                  readOnly={fixed}
                  disabled={sent}
                  onChange={(e) => {
                    row.key = e.target.value
                    if (fields?.[row.key]?.type || (office && row.key === 'family')) {
                      const f = field(row.key)
                      row.type = f.type
                      if (f.raw) row.raw = f.raw
                    }
                    update()
                  }}
                />
                <Picker
                  label={copy.valueType}
                  options={types.map((value) => ({ value, label: value }))}
                  disabled={fixed || sent}
                  value={row.type}
                  onChange={(v) => {
                    row.type = v
                    update()
                  }}
                />
                {fixed ? (
                  <Picker
                    label={copy.fieldValue}
                    options={['document', 'spreadsheet', 'presentation'].map((value) => ({
                      value,
                      label: value,
                    }))}
                    value={row.raw}
                    onChange={(v) => {
                      row.raw = v
                      update()
                    }}
                    disabled={sent}
                  />
                ) : (
                  <Textarea
                    aria-label={copy.fieldValue}
                    placeholder={copy.value}
                    rows={1}
                    value={row.raw}
                    onChange={(e) => {
                      row.raw = e.target.value
                      update()
                    }}
                    disabled={sent}
                  />
                )}
                <Button
                  size="icon-sm"
                  variant="ghost"
                  disabled={sent}
                  aria-label={copy.removeField}
                  onClick={() => setRows(rows.filter((r) => r !== row))}
                >
                  {icon('close')}
                </Button>
              </div>
            )
          })}
        </div>
        <datalist id="field-names">
          {Object.keys(fields ?? {}).map((k) => (
            <option key={k} value={k} />
          ))}
        </datalist>
        {!sent && (
          <Button onClick={() => setRows([...rows, field()])}>
            {icon('plus')}
            {copy.addEventField}
          </Button>
        )}
        <p role="alert">{message}</p>
        {result === undefined ? (
          <Button type="submit" disabled={sent} variant="default">
            {copy.runWorkflow}
          </Button>
        ) : (
          <>
            <h3>{copy.runResult}</h3>
            <pre>{JSON.stringify(result, null, 2)}</pre>
          </>
        )}
        {runId && (
          <Button
            onClick={() => {
              dlg.close()
              showHistory(root, ws, redraw, plan.name, runId)
            }}
          >
            {copy.viewExecutionDetails}
          </Button>
        )}
      </form>
    )
  }
  const dlg = modal(copy.runPrefix + plan.name, <Runner />, undefined, undefined, {
    className: 'wide',
    customForm: true,
  })
}

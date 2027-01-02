import { useState } from 'react'
import { Button, Checkbox, Disclosure, Input, Label, Picker, Textarea, icon } from '@/components'
import { copy } from '@/messages'
import type { Plan, Timer } from './model'

const options = (labels: Record<string, string>) =>
  Object.entries(labels).map(([value, label]) => ({ value, label }))
const days = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN']
const zones = ['UTC', ...(Intl.supportedValuesOf?.('timeZone') ?? [])]
const operators = options({
  equals: copy.equals, notEquals: copy.notEquals, contains: copy.fieldContains,
  startsWith: copy.fieldStarts, endsWith: copy.fieldEnds,
  exists: copy.fieldExists, missing: copy.fieldMissing, empty: copy.isEmpty, notEmpty: copy.notEmpty,
  greaterThan: copy.greaterThan, lessThan: copy.lessThan, atLeast: copy.atLeast, atMost: copy.atMost,
})
const needsValue = (op: string) => !['exists', 'missing', 'empty', 'notEmpty'].includes(op)

function localDate(timer?: Timer) {
  const date = timer?.datetime
  if (!date || !/(Z|[+-]\d\d:\d\d)$/.test(date)) return date
  const format = new Intl.DateTimeFormat('sv-SE', {
    timeZone: timer.timezone, dateStyle: 'short', timeStyle: 'medium', hourCycle: 'h23',
  })
  return format.format(new Date(date)).replace(' ', 'T')
}

export function TimerFields({ timer }: { timer?: Timer }) {
  const [kind, change] = useState<string>(timer?.type ?? 'daily')
  return (
    <div className="flow-options timer-options">
      <div className="pair">
        <Label>
          {copy.scheduleType}
          <Picker name="frequency" label={copy.scheduleType} value={kind}
            options={options(copy.scheduleTypes)} onChange={change} />
        </Label>
        <Label>
          {copy.scheduleZone}
          <Input required name="timezone" list="schedule-zones" maxLength={128}
            defaultValue={timer?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone} />
          <datalist id="schedule-zones">
            {zones.map((zone) => <option key={zone} value={zone} />)}
          </datalist>
        </Label>
      </div>
      {kind === 'once' ? (
        <Label>
          {copy.scheduleDate}
          <Input required type="datetime-local" step="1" name="datetime" defaultValue={localDate(timer)} />
        </Label>
      ) : kind === 'cron' ? (
        <Label>
          {copy.cronExpression}
          <Input required name="expression" maxLength={256} defaultValue={timer?.expression} />
          <p>{copy.cronHint}</p>
        </Label>
      ) : (
        <Label>
          {copy.scheduleTime}
          <Input required type="time" name="time" defaultValue={timer?.time ?? '09:00'} />
        </Label>
      )}
      {kind === 'weekly' && (
        <fieldset className="schedule-days">
          <legend>{copy.scheduleDays}</legend>
          {days.map((day) => (
            <Label key={day} className="check">
              <Checkbox name="days" value={day} defaultChecked={timer?.days?.some((d) => d.toUpperCase() === day)} />
              {day}
            </Label>
          ))}
        </fieldset>
      )}
      {kind === 'monthly' && (
        <Label>
          {copy.scheduleDay}
          <Input required name="dayOfMonth" type="number" min={1} max={31} defaultValue={timer?.dayOfMonth ?? 1} />
          <p>{copy.scheduleMonthHint}</p>
        </Label>
      )}
      <Label>
        {copy.scheduleInput}
        <Textarea aria-label={copy.scheduleInput} name="scheduleData" rows={2} spellCheck={false} defaultValue={JSON.stringify(timer?.data ?? {}, null, 2)} />
      </Label>
      <Label className="check">
        <Checkbox name="paused" defaultChecked={timer?.paused} />
        {copy.pauseSchedule}
      </Label>
      <p>{copy.scheduleHint}</p>
    </div>
  )
}

export function EventFilters({ filter }: { filter?: Plan['filter'] }) {
  const [rows, setRows] = useState(() => filter?.conditions.map((c) => ({ ...c, id: crypto.randomUUID() })) ?? [])
  return (
    <Disclosure title={copy.eventFilter} open={!!filter}>
      <div className="flow-options">
        {rows.length > 0 && (
          <Label>
            {copy.filterMode}
            <Picker name="match" initial={filter?.mode} label={copy.filterMode}
              options={options({ all: copy.matchAll, any: copy.matchAny })} />
            <p>{copy.filterHint}</p>
          </Label>
        )}
        {rows.map((row) => (
          <div key={row.id} className="filter-condition">
            <div className="output-row">
              <Input required name="condition" aria-label={copy.conditionField} maxLength={512}
                placeholder={copy.fieldOrPath} defaultValue={row.field ?? row.path} />
              <Picker name="operator" label={copy.operator} options={operators} value={row.operator}
                onChange={(operator) => setRows(rows.map((r) => r === row ? { ...r, operator } : r))} />
              <Button variant="ghost" size="icon-sm" aria-label={copy.removeCondition}
                onClick={() => setRows(rows.filter((r) => r !== row))}>{icon('close')}</Button>
            </div>
            {needsValue(row.operator) && (
              <Input name="comparison" aria-label={copy.value} placeholder={copy.value}
                maxLength={4096} defaultValue={row.value} required={!['equals', 'notEquals'].includes(row.operator)} />
            )}
          </div>
        ))}
        {rows.length < 32 && (
          <Button onClick={() => setRows([...rows, { id: crypto.randomUUID(), operator: 'equals' }])}>
            {icon('plus')}{copy.addCondition}
          </Button>
        )}
      </div>
    </Disclosure>
  )
}

export function triggerSettings(form: FormData, previous?: Timer) {
  const text = (name: string) => String(form.get(name) ?? '')
  const trigger = text('trigger')
  const ops = form.getAll('operator').map(String)
  const values = form.getAll('comparison')
  const conditions = form.getAll('condition').map((key, i) => {
    const field = String(key)
    const operator = ops[i]
    return {
      ...(field.startsWith('/') ? { path: field } : { field }), operator,
      value: needsValue(operator) ? values.shift() : undefined,
    }
  })
  const filter = conditions.length ? { mode: text('match'), conditions } : undefined
  if (trigger !== 'schedule') return { trigger, filter }
  const type = text('frequency')
  const timezone = text('timezone').trim()
  const selected = form.getAll('days')
  if (type === 'weekly' && !selected.length) throw Error(copy.selectDay)
  let data: unknown
  try {
    data = JSON.parse(text('scheduleData').trim() || '{}')
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error()
  } catch {
    throw Error(copy.invalidObject(copy.scheduleInput))
  }
  let datetime = text('datetime') || undefined
  if (datetime && previous?.timezone === timezone) {
    const original = localDate(previous)
    if (original === datetime || original === datetime + ':00') datetime = previous.datetime
  }
  return { trigger, filter, schedule: {
    type, timezone, data, paused: form.has('paused'), datetime,
    time: text('time') || undefined, expression: text('expression').trim() || undefined,
    days: type === 'weekly' ? selected : undefined,
    dayOfMonth: type === 'monthly' ? Number(text('dayOfMonth')) : undefined,
  } }
}

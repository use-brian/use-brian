import { copy } from '@/messages'
import { Button, Input, Label, Picker, icon } from '@/components'

type Selector = { field?: string; path?: string }
type Loop = Selector & { step: number }
type Branch = Selector & {
  operator: string
  value?: string
  then?: number[]
  else?: number[]
}
export type Controls = {
  forEach?: Record<number, Loop>
  branches?: Record<number, Branch>
  agentOutputs?: Record<number, Record<string, string>>
}
type Row = {
  outputs: { name: string; kind: string }[]
  loop?: Loop
  branch?: Branch
}
export function controlsAt(plan?: Controls, n = 1): Row {
  return {
    outputs: Object.entries(plan?.agentOutputs?.[n] ?? {}).map(([name, kind]) => ({ name, kind })),
    loop: structuredClone(plan?.forEach?.[n]),
    branch: structuredClone(plan?.branches?.[n]),
  }
}

export function removeControl(rows: Row[], n: number) {
  rows.splice(n - 1, 1)
  for (const row of rows) {
    if (row.loop && row.loop.step > n) row.loop.step--
    const branch = row.branch
    if (branch) {
      for (const side of ['then', 'else'] as const) {
        branch[side] = branch[side]?.filter((k) => k !== n).map((k) => (k > n ? k - 1 : k))
      }
      if (!branch.then?.length && !branch.else?.length) row.branch = undefined
    }
  }
}

export function saveControls(rows: Row[], steps: string[]) {
  const out: Controls = {}
  rows.forEach(({ outputs, loop, branch }, i) => {
    const step = i + 1
    if (steps[i] === 'agent' && outputs.length) {
      const schema = Object.fromEntries(outputs.map((o) => [o.name.trim(), o.kind]))
      if (Object.keys(schema).length !== outputs.length) throw Error(copy.duplicateOutput)
      out.agentOutputs ??= {}
      out.agentOutputs[step] = schema
    }
    if (loop) {
      out.forEach ??= {}
      out.forEach[step] = loop
    }
    if (branch) {
      if (!branch.then?.length && !branch.else?.length) throw Error(copy.chooseBranch)
      out.branches ??= {}
      out.branches[step] = branch
    }
  })
  return out
}

function selector(value: Selector, label: string, update: () => void) {
  return (
    <Label>
      {label}
      <Input
        aria-label={label}
        required
        placeholder={copy.fieldOrPath}
        value={value.path ?? value.field ?? ''}
        onChange={(e) => {
          const text = e.target.value
          value.field = text.startsWith('/') ? undefined : text
          value.path = text.startsWith('/') ? text : undefined
          update()
        }}
      />
    </Label>
  )
}

const operators = [
  ['notEmpty', copy.notEmpty],
  ['empty', copy.isEmpty],
  ['equals', copy.equals],
  ['notEquals', copy.notEquals],
  ['greaterThan', copy.greaterThan],
  ['lessThan', copy.lessThan],
].map(([value, label]) => ({ value, label }))
const kinds = [
  ['string', copy.text],
  ['array', copy.listObjects],
  ['boolean', copy.trueOrFalse],
  ['number', copy.numberType],
  ['object', copy.objectType],
].map(([value, label]) => ({ value, label }))

type Props = {
  row: Row
  steps: string[]
  index: number
  update: () => void
  usesItem: boolean
  warn: (text: string) => void
}
export function FlowControls({ row, steps, index, update, usesItem, warn }: Props) {
  const { outputs, loop, branch } = row
  const step = steps[index]
  const compare = branch && !['notEmpty', 'empty'].includes(branch.operator)
  if (!step || step === 'llm' || step === 'demo') return null
  return (
    <>
      {step === 'agent' && outputs.length > 0 && (
        <fieldset className="flow-options">
          <legend>{copy.structuredOutput}</legend>
          {outputs.map((o, i) => (
            <div className="output-row" key={i}>
              <Input
                required
                aria-label={copy.outputName}
                placeholder={copy.outputName}
                maxLength={128}
                pattern={'[a-zA-Z0-9][a-zA-Z0-9_.\\-]*'}
                value={o.name}
                onChange={(e) => {
                  o.name = e.target.value
                  update()
                }}
              />
              <Picker
                label={copy.outputType}
                value={o.kind}
                options={kinds}
                onChange={(kind) => {
                  o.kind = kind
                  update()
                }}
              />
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={copy.removeOutput}
                onClick={() => {
                  outputs.splice(i, 1)
                  update()
                }}
              >
                {icon('close')}
              </Button>
            </div>
          ))}
          <p>{copy.outputHelp}</p>
        </fieldset>
      )}
      {loop && (
        <fieldset className="flow-options">
          <legend>{copy.forEachItem}</legend>
          <div className="pair">
            <Label>
              {copy.listSource}
              <Picker
                label={copy.listSource}
                value={String(loop.step)}
                options={steps.slice(0, index).map((name, k) => ({
                  value: String(k + 1),
                  label: copy.step + (k + 1) + ' · ' + name,
                }))}
                onChange={(v) => {
                  loop.step = Number(v)
                  update()
                }}
              />
            </Label>
            {selector(loop, copy.listField, update)}
          </div>
          <p>{copy.loopHelp}</p>
          <Button
            variant="ghost"
            onClick={() => {
              if (usesItem) {
                warn(copy.removeItemFirst)
                return
              }
              row.loop = undefined
              update()
            }}
          >
            {copy.removeLoop}
          </Button>
        </fieldset>
      )}
      {branch && (
        <fieldset className="flow-options">
          <legend>{copy.branchLabel}</legend>
          <div className="pair">
            {selector(branch, copy.conditionField, update)}
            <Label>
              {copy.operator}
              <Picker
                label={copy.operator}
                options={operators}
                value={branch.operator}
                onChange={(op) => {
                  branch.operator = op
                  branch.value = undefined
                  update()
                }}
              />
            </Label>
          </div>
          {compare && (
            <Label>
              {copy.compareValue}
              <Input
                required
                value={branch.value ?? ''}
                onChange={(e) => {
                  branch.value = e.target.value
                  update()
                }}
              />
            </Label>
          )}
          {steps.slice(index + 1).map((name, k) => {
            const n = index + k + 2
            const side = branch.then?.includes(n)
              ? 'then'
              : branch.else?.includes(n)
                ? 'else'
                : 'always'
            return (
              <div key={n} className="branch-target">
                <span>
                  {copy.step}
                  {n} · {name || copy.chooseAction}
                </span>
                <Picker
                  label={copy.runStep(n)}
                  value={side}
                  options={[
                    { value: 'always', label: copy.alwaysRun },
                    { value: 'then', label: copy.ifTrue },
                    { value: 'else', label: copy.otherwise },
                  ]}
                  onChange={(v) => {
                    for (const name of ['then', 'else'] as const) {
                      const targets = (branch[name] ?? []).filter((x) => x !== n)
                      if (name === v) targets.push(n)
                      branch[name] = targets.length ? targets : undefined
                    }
                    update()
                  }}
                />
              </div>
            )
          })}
          <Button
            variant="ghost"
            onClick={() => {
              row.branch = undefined
              update()
            }}
          >
            {copy.removeBranch}
          </Button>
        </fieldset>
      )}
      <div className="flow-actions">
        {step === 'agent' && outputs.length < 32 && (
          <Button
            variant="ghost"
            onClick={() => {
              outputs.push({ name: '', kind: 'string' })
              update()
            }}
          >
            {copy.addOutput}
          </Button>
        )}
        {index > 0 && !loop && !step.startsWith('@') && (
          <Button
            variant="ghost"
            onClick={() => {
              row.loop = { step: index }
              update()
            }}
          >
            {copy.forEachItem}
          </Button>
        )}
        {index < steps.length - 1 && !branch && (
          <Button
            variant="ghost"
            onClick={() => {
              row.branch = { operator: 'notEmpty' }
              update()
            }}
          >
            {copy.addBranch}
          </Button>
        )}
      </div>
    </>
  )
}

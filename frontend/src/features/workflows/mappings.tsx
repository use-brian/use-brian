import { copy } from '@/messages'
import { Button, Input, Picker, icon } from '@/components'
import type { Plan, Ref } from './model'

type Mapping = { step: number; name: string; pointer: boolean; source: string }

export function mappingsAt(plan: Plan | undefined, step: number): Mapping[] {
  return Object.entries(plan?.inputMappings?.[step] ?? {}).map(([name, r]) => ({
    name,
    step: r.item ? 0 : (r.step ?? 0),
    source: r.path ?? r.field ?? '',
    pointer: !!r.path,
  }))
}

export function saveMappings(mappings: Mapping[][]) {
  const inputMappings: Record<number, Record<string, Ref>> = {}
  mappings.forEach((rows, i) => {
    if (!rows.length) return
    const entries = rows.map((ref) => {
      const source = ref.source.trim(),
        name = ref.name.trim()
      if (!name || !source) throw Error(copy.completeTheMappingOrRemoveIt)
      return [
        name,
        {
          ...(ref.step === 0 ? { item: true } : { step: ref.step }),
          ...(ref.pointer ? { path: source } : { field: source }),
        },
      ]
    })
    inputMappings[i + 1] = Object.fromEntries(entries)
    if (Object.keys(inputMappings[i + 1]).length !== rows.length)
      throw Error(copy.duplicateDestination)
  })
  return inputMappings
}

type Props = {
  rows: Mapping[]
  previousSteps: string[]
  loop: boolean
  update: () => void
}

export function InputMappings({ rows, previousSteps, loop, update }: Props) {
  return (
    <div className="maps">
      {rows.map((ref, j) => (
        <div className="mapping" key={j}>
          <Picker
            label={copy.sourceStep}
            options={[
              ...(loop ? [{ value: '0', label: copy.currentItem }] : []),
              ...previousSteps.map((_, k) => ({
                value: String(k + 1),
                label: copy.step + (k + 1),
              })),
            ]}
            value={String(ref.step)}
            onChange={(v) => {
              ref.step = Number(v)
              update()
            }}
          />
          <Picker
            label={copy.sourceType}
            options={[
              { value: 'field', label: copy.field },
              { value: 'path', label: copy.path },
            ]}
            value={ref.pointer ? 'path' : 'field'}
            onChange={(v) => {
              ref.pointer = v === 'path'
              update()
            }}
          />
          <Input
            aria-label={copy.source}
            required
            placeholder={ref.pointer ? '/rows/0/id' : 'output'}
            value={ref.source}
            onChange={(e) => {
              ref.source = e.target.value
              update()
            }}
          />
          {icon('arrow')}
          <Input
            required
            aria-label={copy.destination}
            placeholder={copy.input}
            value={ref.name}
            onChange={(e) => {
              ref.name = e.target.value
              update()
            }}
          />
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={copy.removeMapping}
            onClick={() => {
              rows.splice(j, 1)
              update()
            }}
          >
            {icon('close')}
          </Button>
        </div>
      ))}
      <Button
        className="addmap"
        variant="ghost"
        onClick={() => {
          rows.push({ name: '', step: previousSteps.length, pointer: false, source: '' })
          update()
        }}
      >
        {copy.mapField}
      </Button>
    </div>
  )
}

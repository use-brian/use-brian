import { copy } from '@/messages'
import {
  Button,
  Label,
  Input,
  Textarea,
  Picker,
  Disclosure,
  icon,
  modal,
  notice,
} from '@/components'
import { useState } from 'react'
import { request } from '@/api/client'
import { tags, triggers } from './fields'
import { FlowControls, controlsAt, removeControl, saveControls } from './flow-controls'
import { InputMappings, mappingsAt, saveMappings } from './mappings'
import { actionsOf, type Kind, type Library, type Plan } from './model'
import { ToolPicker } from './tool-picker'
import { EventFilters, TimerFields, triggerSettings } from './triggers'

export function openBuilder(library: Library, kind: Kind, plan?: Plan) {
  const { ws, workflows, tools, redraw, available, endpoint } = library
  const flow = kind === 'workflows'
  const label = flow ? copy.workflow.toLowerCase() : copy.sequence.toLowerCase()
  const url = endpoint(kind)
  const editing = !!plan?.version
  const steps = plan ? actionsOf(plan).slice() : ['']
  const controls = steps.map((_, i) => controlsAt(plan, i + 1))
  const instructions = steps.map((_, i) => plan?.agentInstructions?.[i + 1] ?? '')
  const connectors = tools.filter((tool) => tool.type === 'api' || tool.type === 'mcp')
  const selected = new Set(plan?.allowedTools)
  const permissions = steps.map((_, i) => new Set(plan?.agentTools?.[i + 1]))
  const targets = workflows.filter((w) => w.name !== plan?.name)
  const route = (name: 'onSuccess' | 'onFailure') => {
    const current = plan?.[name]
    const names = targets.map((t) => t.name)
    if (current && !names.includes(current)) names.push(current)
    const desc = name === 'onSuccess' ? copy.onSuccess : copy.onFailedEvaluation
    return (
      <Label>
        {desc}
        <Picker
          name={name}
          label={desc}
          initial={current}
          options={[
            { value: '', label: copy.endWorkflow },
            ...names.map((value) => ({ value, label: value })),
          ]}
        />
      </Label>
    )
  }
  const mappings = steps.map((_, i) => mappingsAt(plan, i + 1))
  function Builder() {
    const [trigger, setTrigger] = useState(plan?.trigger ?? '')
    const [warning, warn] = useState('')
    const [, refresh] = useState(0)
    const update = () => {
      warn('')
      refresh((n) => n + 1)
    }
    const events = [{ value: '', label: copy.anyEvent }, ...triggers]
    const nodes = flow
      ? [events.find((e) => e.value === trigger)?.label ?? trigger, ...steps]
      : steps
    const choices = Array.from(available.values())
      .filter(
        (t) =>
          !(
            ((steps.length > 1 || !flow) && ['demo', 'llm'].includes(t.name)) ||
            (!flow && t.name === '@' + plan?.name)
          ),
      )
      .map((t) => ({
        value: t.name,
        label:
          t.name === 'agent' ? copy.agentLabel : t.name === 'llm' ? copy.plannerLabel : t.name,
        group: t.provider
          ? copy[t.provider]
          : t.type === 'sequence'
            ? copy.sequences
            : t.type === 'builtin'
              ? copy.builtIn
              : copy.connectedTools,
      }))
    function remove(i: number) {
      if (
        controls.some((row) => row.loop?.step === i + 1) ||
        mappings.some((rows, j) => j > i && rows.some((r) => r.step === i + 1))
      ) {
        warn(copy.removeMappingsFirst)
        return
      }
      removeControl(controls, i + 1)
      steps.splice(i, 1)
      instructions.splice(i, 1)
      permissions.splice(i, 1)
      mappings.splice(i, 1)
      mappings.flat().forEach((r) => {
        if (r.step > i + 1) r.step--
      })
      update()
    }
    return (
      <>
        <div className="pair">
          <Label>
            {copy.name}
            <Input
              name="name"
              required
              maxLength={128}
              pattern={'[a-zA-Z0-9][a-zA-Z0-9_.\\-]*'}
              title={copy.planNameHint}
              readOnly={editing}
              data-focus={!editing || undefined}
              placeholder={flow ? 'release-notes' : 'format-text'}
              defaultValue={plan?.name}
            />
          </Label>
          {tags(ws, plan?.tag, editing)}
        </div>
        {flow && (
          <Label>
            {copy.trigger}
            <Picker
              label={copy.trigger}
              name="trigger"
              className="trigger-choice"
              value={trigger}
              options={events}
              onChange={setTrigger}
            />
          </Label>
        )}
        {flow && trigger === 'schedule' && <TimerFields timer={plan?.schedule} />}
        {flow && <EventFilters filter={plan?.filter} />}
        <div className="canvas flow" role="region" aria-label={copy.workflowSteps}>
          {nodes.map((n, i) => (
            <Button
              className="node"
              key={i}
              type="button"
              title={copy.jumpToStep(
                !i && flow ? copy.trigger : copy.actionNumber(flow ? i : i + 1),
              )}
              onClick={(e) => {
                const form = e.currentTarget.closest('form')
                const picker =
                  !i && flow
                    ? form?.querySelector<HTMLElement>('.trigger-choice')
                    : form?.querySelectorAll<HTMLElement>('.step-heading .action')[
                        flow ? i - 1 : i
                      ]
                picker?.focus()
                picker?.scrollIntoView({ block: 'center' })
              }}
            >
              {icon(!i && flow ? 'bolt' : 'tools')}
              <span>
                <small>{!i && flow ? copy.trigger : copy.action}</small>
                {n || copy.chooseAction}
                {controls[flow ? i - 1 : i]?.loop && <small>{copy.forEachItem}</small>}
                {controls[flow ? i - 1 : i]?.branch && <small>{copy.branchLabel}</small>}
              </span>
            </Button>
          ))}
        </div>
        <div className="steps">
          {steps.map((step, i) => {
            const tool = available.get(step)
            return (
              <div className="step" key={i}>
                <div className="step-heading">
                  <small>{i + 1}</small>
                  <Picker
                    className="action"
                    label={copy.actionNumber(i + 1)}
                    required
                    value={tool ? step : ''}
                    options={[
                      {
                        value: '',
                        label: !tool && step ? copy.unavailableAction(step) : copy.chooseAction,
                      },
                      ...choices,
                    ]}
                    onChange={(value) => {
                      if (value.startsWith('@') && controls[i].loop) {
                        warn(copy.removeLoop)
                        return
                      }
                      steps[i] = value
                      update()
                    }}
                  />
                  {steps.length > 1 && (
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      title={copy.removeStep}
                      aria-label={copy.removeStepNumber(i + 1)}
                      onClick={() => remove(i)}
                    >
                      {icon('close')}
                    </Button>
                  )}
                </div>
                {step && !tool && <p className="warning">{copy.actionUnavailable}</p>}
                {tool?.description && <p>{tool.description}</p>}
                {step === 'agent' && (
                  <>
                    <Label>
                      {copy.systemPrompt}
                      <Textarea
                        rows={2}
                        maxLength={8000}
                        placeholder={copy.agentHint}
                        value={instructions[i]}
                        onChange={(e) => {
                          instructions[i] = e.target.value
                          update()
                        }}
                      />
                    </Label>
                    <p>{copy.systemPromptHelp}</p>
                    <ToolPicker
                      agent
                      connectors={connectors}
                      selected={permissions[i]}
                      update={update}
                    />
                  </>
                )}
                <FlowControls
                  row={controls[i]}
                  steps={steps}
                  index={i}
                  update={update}
                  warn={warn}
                  usesItem={mappings[i].some((r) => r.step === 0)}
                />
                {i > 0 && (
                  <InputMappings
                    rows={mappings[i]}
                    previousSteps={steps.slice(0, i)}
                    loop={!!controls[i].loop}
                    update={update}
                  />
                )}
              </div>
            )
          })}
        </div>
        {warning && <p role="alert">{warning}</p>}
        {!['demo', 'llm'].includes(steps[0]) && steps.length < 32 && (
          <Button
            onClick={() => {
              steps.push('')
              controls.push(controlsAt())
              instructions.push('')
              permissions.push(new Set())
              mappings.push([])
              update()
              requestAnimationFrame(() =>
                document.querySelector<HTMLElement>('.step:last-child .action')?.focus(),
              )
            }}
          >
            {icon('plus')}
            {copy.addAction}
          </Button>
        )}
        <Label hidden={steps[0] !== 'llm'}>
          {copy.goal}
          <Textarea
            name="goal"
            rows={2}
            required={steps[0] === 'llm'}
            defaultValue={plan?.goal}
          />
        </Label>
        {steps[0] === 'llm' && (
          <ToolPicker connectors={connectors} selected={selected} update={update} />
        )}
        {flow && (
          <Disclosure
            open={!!(plan?.onSuccess || plan?.onFailure)}
            title={copy.followUpWorkflows}
          >
            <div className="pair">
              {route('onSuccess')}
              {route('onFailure')}
            </div>
          </Disclosure>
        )}
      </>
    )
  }
  modal(
    plan && !editing ? copy.reviewDraft : (editing ? copy.edit : copy.new + ' ') + label,
    <Builder />,
    editing ? copy.saveChanges : copy.create + ' ' + label,
    async (data) => {
      if (steps.some((s) => !available.has(s))) throw Error(copy.selectEveryAction)
      if (steps[0] === 'llm' && !selected.size) throw Error(copy.selectPlannerTools)
      const agentTools: Record<number, string[]> = {}
      steps.forEach((step, i) => {
        const names = step === 'llm' ? selected : step === 'agent' ? permissions[i] : undefined
        if (!names?.size) return
        if ([...names].some((name) => !connectors.some((tool) => tool.name === name)))
          throw Error(copy.removeUnavailableTools)
        if (step === 'agent') agentTools[i + 1] = [...names]
      })
      const single = steps.length === 1 && !steps[0].startsWith('@') && flow && !plan?.actions
      const inputMappings = saveMappings(mappings)
      const agentInstructions = Object.fromEntries(
        instructions.flatMap((value, i) =>
          steps[i] === 'agent' && value.trim() ? [[i + 1, value.trim()]] : [],
        ),
      )
      const payload = {
        name: data.get('name'),
        version: editing ? plan.version : undefined,
        ...saveControls(controls, steps),
        agentTools: Object.keys(agentTools).length ? agentTools : undefined,
        agentInstructions: Object.keys(agentInstructions).length ? agentInstructions : undefined,
        tag: editing ? plan.tag : (data.get('tag') ?? undefined),
        ...(single || steps[0] === 'llm' || steps[0] === 'demo'
          ? { action: steps[0] }
          : { actions: steps }),
        ...(steps[0] === 'llm' ? { goal: data.get('goal'), allowedTools: [...selected] } : {}),
        ...(flow
          ? {
              ...triggerSettings(data, plan?.schedule),
              onSuccess: data.get('onSuccess'),
              onFailure: data.get('onFailure'),
            }
          : {}),
        inputMappings,
      }
      await request(
        editing ? url + '/' + encodeURIComponent(plan.name) : url,
        editing ? 'PUT' : 'POST',
        payload,
      )
      await redraw()
      notice(editing ? copy.changesSaved : copy.created(flow ? copy.workflow : copy.sequence))
    },
    { className: 'wide workflow-form' },
  )
}

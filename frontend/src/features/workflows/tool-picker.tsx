import { copy } from '@/messages'
import { Checkbox, Label, Input } from '@/components'
import { useState } from 'react'
import type { Tool } from './model'

export function ToolPicker({
  connectors,
  selected,
  update,
  agent = false,
}: {
  connectors: Tool[]
  selected: Set<string>
  update: () => void
  agent?: boolean
}) {
  const unavailable = [...selected].filter((name) => !connectors.some((tool) => tool.name === name))
  const plannerOptions = [
    ...unavailable.map((name) => ({ name, provider: '', description: '' })),
    ...connectors.map((tool) => ({
      name: tool.name,
      provider: tool.provider ? copy[tool.provider] : tool.type.toUpperCase(),
      description: tool.description ?? '',
    })),
  ]
  const [query, setQuery] = useState('')
  const matches = plannerOptions.filter(
    ({ name, provider, description }) =>
      !provider ||
      [provider, name, description].some((text) =>
        text.toLowerCase().includes(query.trim().toLowerCase()),
      ),
  )
  return (
    <fieldset className="member-options planner-tools">
      <legend>{copy.allowedTools(selected.size)}</legend>
      <p>
        {!connectors.length ? copy.noPlannerTools : agent ? copy.agentToolsHelp : copy.plannerHelp}
      </p>
      {connectors.length > 8 && (
        <Input
          type="search"
          aria-label={copy.searchTools}
          placeholder={copy.searchTools}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      )}
      <div className="tool-options">
        {matches.map(({ name, provider, description }) => (
          <Label className="check" key={name} title={description}>
            <Checkbox
              checked={selected.has(name)}
              onCheckedChange={(checked) => {
                if (checked) selected.add(name)
                else selected.delete(name)
                update()
              }}
            />
            <span>{provider ? name : copy.unavailableAction(name)}</span>
            {provider && <small>{provider}</small>}
          </Label>
        ))}
        {!matches.length && query && <p>{copy.noMatchingTools}</p>}
      </div>
    </fieldset>
  )
}

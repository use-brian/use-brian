import { useState } from 'react'
import { copy } from '@/messages'
import { call } from '@/api/mcp'
import { request, type Args } from '@/api/client'
import { base, type Workspace, type CloudProvider } from '@/api/workspace'
import { Input, Label, Button, Textarea, Picker, icon, modal, present } from '@/components'
import type { Tool } from '@/features/workflows/model'

function invoke(ws: Workspace, provider: CloudProvider, tool: Tool) {
  const fields = Object.entries(tool.input?.fields ?? {})
  modal(
    tool.name,
    <>
      <p>{tool.description}</p>
      {fields.some(([, f]) => ['array', 'object'].includes(f.type)) && (
        <small>{copy.jsonField}</small>
      )}
      {fields.map(([name, f]) => {
        const props = { name, required: tool.requiredInputs?.includes(name) }
        return (
          <Label key={name}>
            {name}
            {f.type === 'boolean' ? (
              <Picker
                name={name}
                label={name}
                options={['', 'true', 'false'].map((value) => ({
                  value,
                  label: value || copy.none,
                }))}
              />
            ) : ['array', 'object'].includes(f.type) || name === 'body' || name === 'text' ? (
              <Textarea {...props} maxRows={8} />
            ) : (
              <Input {...props} type={f.type === 'integer' ? 'number' : 'text'} />
            )}
            <small>{f.description}</small>
          </Label>
        )
      })}
    </>,
    copy.executeAction,
    async (form) => {
      const args: Args = {}
      for (const [name, f] of fields) {
        const value = String(form.get(name) ?? '')
        if (!value && !tool.requiredInputs?.includes(name)) continue
        args[name] = f.type === 'string' ? value : JSON.parse(value)
      }
      const result = await call(ws.id, provider, tool.name, args)
      modal(copy.actionResult, <pre>{JSON.stringify(result, null, 2)}</pre>)
    },
  )
}
export async function connector(root: HTMLElement, ws: Workspace, provider: CloudProvider) {
  const tools = (await request<Tool[]>(base(ws.id) + '/actions')).filter(
    (t) => t.provider === provider,
  )
  function Actions() {
    const [query, search] = useState('')
    const matches = tools.filter((t) =>
      `${t.name} ${t.description}`.toLowerCase().includes(query.toLowerCase()),
    )
    return (
      <>
        <header className="heading">
          <h1>{copy[provider]}</h1>
        </header>
        <p>{copy.connectorHelp}</p>
        <Label className="search">
          {icon('search')}
          <Input
            type="search"
            aria-label={copy.connectorAction}
            placeholder={copy.connectorAction}
            value={query}
            onChange={(e) => search(e.target.value)}
          />
        </Label>
        {matches.map((t) => (
          <Button className="record-row" key={t.name} onClick={() => invoke(ws, provider, t)}>
            <strong>
              <span>{t.name}</span>
              <small>{t.description}</small>
            </strong>
            {icon('right')}
          </Button>
        ))}
        {!matches.length && <p>{copy.noMatchingItems}</p>}
      </>
    )
  }
  present(root, <Actions />)
}

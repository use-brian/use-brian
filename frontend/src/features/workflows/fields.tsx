import { copy } from '@/messages'
import { Label, Picker } from '@/components'
import { audience, type Workspace } from '@/api/workspace'

export const triggers = [
  { value: 'message', label: copy.message },
  { value: 'webhook', label: copy.webhook },
  { value: 'schedule', label: copy.schedule },
]

export function tags(ws: Workspace, tag?: string, locked = false) {
  return (
    ws.member && (
      <Label>
        {copy.visibleTo}
        <Picker
          label={copy.visibleTo}
          name="tag"
          disabled={locked}
          initial={tag}
          options={ws.tags.map((t) => ({ value: t, label: audience(ws, t) }))}
        />
      </Label>
    )
  )
}

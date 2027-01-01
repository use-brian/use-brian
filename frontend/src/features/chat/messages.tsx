import { copy } from '@/messages'
import { app, Button, date, error, modal } from '@/components'
import { request } from '@/api/client'
import { audience, base, type Workspace } from '@/api/workspace'

type Message = { id: string; tag: string; sender: string; text: string; createdAt: string }
export async function showMessages(ws: Workspace, button: HTMLButtonElement, offset = 0) {
  button.disabled = true
  try {
    const result = await request<Message[]>(base(ws.id) + '/messages?offset=' + offset)
    if (!app.contains(button)) return
    const page = (delta: number) => {
      dlg.close()
      showMessages(ws, button, offset + delta)
    }
    const dlg = modal(
      copy.messages,
      <>
        <p>
          {copy.messagesIn} {ws.name}.
        </p>
        {result.length ? (
          result.map((m) => (
            <article key={m.id}>
              <strong>{m.sender}</strong> · {audience(ws, m.tag)}
              <p>{m.text}</p>
              <time>{date(m.createdAt)}</time>
            </article>
          ))
        ) : (
          <p>{copy.noMessagesHereYet}</p>
        )}
        {offset > 0 && <Button onClick={() => page(-50)}>{copy.newerMessages}</Button>}
        {result.length === 50 && <Button onClick={() => page(50)}>{copy.olderMessages}</Button>}
      </>,
    )
  } catch (e) {
    error(e)
  } finally {
    button.disabled = false
  }
}

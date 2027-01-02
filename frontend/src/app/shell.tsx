import { copy } from '@/messages'
import { showMessages } from '@/features/chat/messages'
import { bindThemes, resetTheme } from '@/features/themes'
import { showHistory } from '@/features/workflows/history'
import { ApiError, request, unlock } from '@/api/client'
import { libraries, type Provider, type Workspace } from '@/api/workspace'
import { library } from '@/features/libraries/library'
import { connector } from '@/features/libraries/connector'
import { app, clearNotice, error, icon, modal, present, Button, Input, Label } from '@/components'
import { records } from '@/features/records/records'
import { files } from '@/features/files/files'
import { plugins } from '@/features/plugins/plugins'
import { showChat } from '@/features/chat/chat'
import { plans } from '@/features/workflows/library'
import { UserID, showCredential, signIn } from '@/features/workspace/members'
import { useIdentity } from '@/features/workspace/identity'

document.title = copy.useBrianWorkspace

type View = 'chat' | 'history' | 'plugins' | 'workflows' | Provider | 'archive'
const labels: Record<View, string> = {
  chat: copy.chat,
  plugins: copy.plugins,
  history: copy.executionHistory,
  workflows: copy.workflows,
  feed: copy.feed,
  memory: copy.memory,
  brain: copy.brain,
  graph: copy.graph,
  skills: copy.skills,
  shopify: copy.shopify,
  google: copy.google,
  projects: copy.projects,
  crm: copy.crm,
  page: copy.page,
  office: copy.office,
  archive: copy.archive,
}
let view: View = 'plugins'
let selected = localStorage.getItem('workspace')
let generation = 0

const logo = (
  <strong className="brand">
    <img src="/icon.png" width="32" height="32" alt="" />
    {copy.useBrian}
  </strong>
)

const mobile = matchMedia('(max-width: 790px)')
// The same class opens the phone drawer and collapses the desktop sidebar.
// A layout refresh can deliver a media event without crossing the breakpoint.
let phoneLayout = mobile.matches
mobile.addEventListener('change', () => {
  if (phoneLayout === mobile.matches) return
  phoneLayout = mobile.matches
  app.classList.remove('collapsed')
})

export async function load(id = selected, navigating = false) {
  const token = ++generation
  if (id !== selected) resetTheme()
  if (!navigating) present(app, <main className="center">{copy.openingWorkspace}</main>)
  try {
    const workspaces = await request<Workspace[]>('/api/workspaces')
    if (generation !== token) return
    if (!workspaces.length) throw new ApiError('member token required', 401)
    const ws = workspaces.find((w) => w.id === id) ?? workspaces[0]
    selected = ws.id
    localStorage.setItem('workspace', ws.id)
    render(ws, workspaces)
  } catch (e) {
    if (generation !== token) return
    resetTheme()
    const signed = e instanceof ApiError && e.status === 401
    const memberLogin = signed && e.message === 'member token required'
    const credential = memberLogin ? copy.memberToken : copy.signingSecret
    const online = await request('/api/health').then(
      () => true,
      () => false,
    )
    if (generation !== token) return
    present(
      app,
      <main className="center">
        {logo}
        <h1>
          {signed ? copy.unlockBrian : online ? copy.connectPostgresql : copy.connectTheBackend}
        </h1>
        <p>
          {signed
            ? memberLogin
              ? copy.tokenPrompt
              : copy.secretPrompt
            : online
              ? copy.storageUnavailable
              : copy.startTheGoServerOnPort8080Then}
        </p>
        <form
          onSubmit={async (event) => {
            event.preventDefault()
            const value = String(new FormData(event.currentTarget).get('credential') ?? '')
            if (memberLogin) {
              try {
                await signIn(value, (id) => load(id))
              } catch (e) {
                error(e)
              }
              return
            }
            if (signed) await unlock(value)
            await load()
          }}
        >
          {signed && (
            <Input
              required
              name="credential"
              type="password"
              autoComplete="off"
              placeholder={credential}
              aria-label={credential}
            />
          )}
          <Button type="submit" variant="default">
            {signed ? copy.unlock : copy.checkAgain}
          </Button>
        </form>
      </main>,
    )
  }
}

function render(ws: Workspace, all: Workspace[]) {
  const installed = (
    ['page', 'office', 'projects', 'crm', ...libraries, 'shopify', 'google'] as const
  ).filter((id) => ws.plugins[id])
  const hasFiles = ws.plugins.page || ws.plugins.office
  if (
    (!['archive', 'chat', 'plugins', 'history', 'workflows'].includes(view) &&
      !installed.some((id) => view === id)) ||
    (view === 'archive' && !hasFiles)
  )
    view = 'plugins'
  const redraw = () => load(ws.id)
  function go(next: View) {
    clearNotice()
    if (mobile.matches) app.classList.remove('collapsed')
    view = next
    load(ws.id, true)
  }
  function switchTo(id: string) {
    clearNotice()
    view = 'plugins'
    app.classList.remove('collapsed')
    load(id)
  }
  function createWorkspace() {
    modal(
      copy.newWorkspace,
      <>
        <Label>
          {copy.name}
          <Input required name="name" maxLength={100} data-focus placeholder={copy.designTeam} />
        </Label>
        {ws.member && (
          <>
            <UserID admin />
            <p>{copy.independentAdmin}</p>
          </>
        )}
        <p>{copy.emptyWorkspaceHint}</p>
      </>,
      copy.createWorkspace,
      async (data) => {
        const w = await request<Workspace & { token?: string }>('/api/workspaces', 'POST', {
          name: data.get('name'),
          adminId: data.get('id') ?? undefined,
        })
        if (w.token) showCredential({ ...w, token: w.token }, w.member!, true, () => switchTo(w.id))
        else switchTo(w.id)
      },
    )
  }
  function toggle() {
    const collapsed = app.classList.toggle('collapsed')
    const visible = mobile.matches ? collapsed : !collapsed
    app.querySelector<HTMLButtonElement>(visible ? '#collapse' : '#show')?.focus()
  }
  const link = (id: View) => (
    <Button key={id} onClick={() => go(id)} aria-current={id === view ? 'page' : undefined}>
      {icon(id)}
      {labels[id]}
    </Button>
  )
  function Shell() {
    const identity = useIdentity(ws, all, switchTo, createWorkspace, redraw, () => {
      if (view === 'workflows' || view === 'chat') void redraw()
    })
    return (
      <div className="workspace-shell">
        <aside id="sidebar">
          <header>
            {identity.switcher}
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={toggle}
              id="collapse"
              aria-controls="sidebar"
              aria-label={copy.collapseSidebar}
            >
              {icon('panel')}
            </Button>
          </header>
          <nav aria-label={copy.workspace}>
            {link('chat')}
            <small>{copy.automation}</small>
            {link('workflows')}
            {link('history')}
            <small>{copy.apps}</small>
            {link('plugins')}
            {installed.filter((id) => id === 'page' || id === 'office').map(link)}
            {hasFiles && link('archive')}
            {installed.filter((id) => id !== 'page' && id !== 'office').map(link)}
          </nav>
          <footer>
            <Button id="theme">
              <span className="palette-chip" aria-hidden />
              {copy.themes}
              <span id="theme-label" />
              {icon('chevrons')}
            </Button>
            {identity.profileButton}
          </footer>
        </aside>
        <Button className="scrim" aria-label={copy.closeSidebar} onClick={toggle} />
        <div className="surface">
          <header className="topbar">
            <div>
              <Button
                variant="ghost"
                size="icon-sm"
                id="show"
                aria-controls="sidebar"
                onClick={toggle}
                aria-label={copy.toggleSidebar}
              >
                {icon('panel')}
              </Button>
              <span>{identity.name}</span>
              {icon('right')}
              <strong>{labels[view]}</strong>
            </div>
            {view === 'chat' && ws.member && (
              <Button
                className="incoming-events"
                variant="ghost"
                size="icon-sm"
                title={copy.chatEvents}
                aria-label={copy.chatEvents}
                onClick={(e) => showMessages(ws, e.currentTarget)}
              >
                {icon('history')}
              </Button>
            )}
            <Button
              onClick={redraw}
              variant="ghost"
              size="icon-sm"
              title={copy.refreshWorkspace}
              aria-label={copy.refreshWorkspace}
            >
              {icon('refresh')}
            </Button>
          </header>
          <main id="view" />
        </div>
      </div>
    )
  }
  present(app, <Shell key={generation} />)
  const root = app.querySelector<HTMLElement>('#view')!
  bindThemes(ws)
  if (view === 'chat') {
    showChat(root, ws, () => go('workflows'))
    return
  }
  if (view === 'history') {
    showHistory(root, ws, () => go('workflows'))
    return
  }
  const screen =
    view === 'plugins'
      ? plugins(root, ws, redraw, go)
      : view === 'workflows'
        ? plans(root, ws, redraw)
        : view === 'projects' || view === 'crm'
          ? records(root, ws, view)
          : view === 'page' || view === 'office' || view === 'archive'
            ? files(root, ws, view, redraw)
            : view === 'shopify' || view === 'google'
              ? connector(root, ws, view)
              : library(root, ws, view)
  screen.catch((e) => {
    if (root.isConnected)
      present(
        root,
        <div className="empty">
          <h3>
            {copy.couldntLoad} {labels[view]}
          </h3>
          <p>{e.message}</p>
          <Button onClick={redraw}>{copy.tryAgain}</Button>
        </div>,
      )
  })
}

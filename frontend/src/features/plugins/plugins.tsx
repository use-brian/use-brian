import { copy } from '@/messages'
import { connectBrowser } from './browser-connection'
import { useState } from 'react'
import { base, type Provider, type Workspace } from '@/api/workspace'
import { request } from '@/api/client'
import { Button, Input, Label, Picker, error, icon, modal, notice, present } from '@/components'
type Plugin = {
  id: Provider | 'dispatch' | 'browser'
  description?: string
  name: string
  installed: boolean
  toolCount: number
  categories: string[]
}
const categoryName = (id: string) => copy.categoryNames[id as keyof typeof copy.categoryNames] ?? id
const descriptions: Partial<Record<Provider, string>> = {
  projects: copy.projectsDescription,
  crm: copy.crmDescription,
  page: copy.pageDescription,
  office: copy.officeDescription,
}
const toolsOnly = (id: Plugin['id']): id is 'dispatch' | 'browser' =>
  id === 'dispatch' || id === 'browser'
const description = (p: Plugin) =>
  toolsOnly(p.id) ? p.description : (descriptions[p.id] ?? p.description)
export async function plugins(
  root: HTMLElement,
  ws: Workspace,
  redraw: () => Promise<void>,
  open: (p: Provider) => void,
) {
  const url = base(ws.id) + '/plugins'
  const catalog = await request<Plugin[]>(url)
  async function change(p: Plugin) {
    await request(url + '/' + p.id, p.installed ? 'DELETE' : 'PUT')
    if (!root.isConnected) return
    await redraw()
    notice(p.name + (p.installed ? copy.uninstalledFrom : copy.installedIn) + ws.name)
  }
  function installedAction(p: Plugin) {
    const id = p.id
    if (id === 'browser') return <Button onClick={() => connectBrowser(ws)}>{copy.chrome}</Button>
    if (toolsOnly(id))
      return <span>{p.toolCount ? copy.installed : copy.unavailableConnector}</span>
    return (
      <Button variant="default" onClick={() => open(id)}>
        {copy.open} {icon('arrow')}
      </Button>
    )
  }
  async function details(p: Plugin) {
    const actions = await request<
      { name: string; description: string; provider?: string; categories: string[] }[]
    >(base(ws.id) + '/actions')
    if (!root.isConnected) return
    const tools = actions.filter((a) => a.provider === p.id)
    if (!tools.length) return redraw()
    modal(
      copy.pluginTools(p.name),
      <>
        {!toolsOnly(p.id) && (
          <Label>
            {copy.mcpEndpoint}
            <Input
              readOnly
              value={base(ws.id) + '/mcp/' + p.id}
              onClick={(e) => e.currentTarget.select()}
            />
          </Label>
        )}
        {tools.map((a) => (
          <article key={a.name}>
            <strong>{a.name}</strong>
            <p>{a.description}</p>
            <small>
              {a.categories
                .filter((c) => c !== p.id)
                .map(categoryName)
                .join(' · ')}
            </small>
          </article>
        ))}
      </>,
    )
  }
  const categories = Array.from(new Set(catalog.flatMap((p) => p.categories ?? [])))
    .map((value) => ({ value, label: categoryName(value) }))
    .sort((a, b) => a.label.localeCompare(b.label))
  function Catalog() {
    const [category, setCategory] = useState('')
    const [filter, setFilter] = useState(false)
    const [query, search] = useState('')
    const [busy, setBusy] = useState('')
    const count = catalog.filter((p) => p.installed).length
    const visible = catalog.filter(
      (p) =>
        (!filter || p.installed) &&
        (!category || p.categories.includes(category)) &&
        [p.name, description(p), ...(p.categories ?? []), ...(p.categories ?? []).map(categoryName)]
          .join(' ')
          .toLowerCase()
          .includes(query.trim().toLowerCase()),
    )
    return (
      <>
        <header className="heading">
          <div>
            <h1>{copy.plugins}</h1>
            <p>{copy.pluginsIntro}</p>
          </div>
          <Picker
            className="plugin-filter"
            label={copy.pluginCategory}
            value={category}
            onChange={setCategory}
            options={[{ value: '', label: copy.allCategories }, ...categories]}
          />
        </header>
        <div className="tabs">
          <div>
            <Button aria-pressed={!filter} onClick={() => setFilter(false)}>
              {copy.allPlugins}
            </Button>
            <Button aria-pressed={filter} onClick={() => setFilter(true)}>
              {copy.installed} <span>{count}</span>
            </Button>
          </div>
          <Label className="search">
            {icon('search')}
            <Input
              aria-label={copy.searchPlugins}
              type="search"
              placeholder={copy.searchPlugins}
              value={query}
              onChange={(e) => search(e.target.value)}
            />
          </Label>
        </div>
        <div className="cards">
          {visible.map((p) => (
            <section className="card" key={p.id}>
              <div className="caption">
                <header>
                  <h2>
                    <span className={'fileicon ' + p.id}>
                      {icon(p.id === 'dispatch' ? 'plugins' : p.id)}
                    </span>
                    {p.name}
                  </h2>
                  {p.installed ? (
                    installedAction(p)
                  ) : (
                    <Button
                      variant="default"
                      disabled={!ws.admin || !!busy}
                      aria-label={copy.installPlugin(p.name)}
                      onClick={() => {
                        setBusy(p.id)
                        change(p)
                          .catch(error)
                          .finally(() => setBusy(''))
                      }}
                    >
                      {icon('plus')}
                      {copy.install}
                    </Button>
                  )}
                </header>
                <p>{description(p)}</p>
                <small className="plugin-categories">
                  {p.categories?.map(categoryName).join(' · ')}
                </small>
                <div className="meta">
                  {p.installed ? (
                    <>
                      <Button
                        variant="ghost"
                        disabled={!p.toolCount}
                        onClick={() => details(p).catch(error)}
                      >
                        {icon('tools')} {p.toolCount} {copy.mcpTools} {icon('right')}
                      </Button>
                      {ws.admin ? (
                        <Button
                          className="remove"
                          variant="ghost"
                          onClick={() =>
                            modal(
                              copy.uninstall + p.name + '?',
                              <p>
                                {p.name} {copy.willDisappearFrom} {ws.name}
                                {copy.uninstallWarning}
                              </p>,
                              copy.confirmUninstall,
                              () => change(p),
                            )
                          }
                        >
                          {copy.confirmUninstall}
                        </Button>
                      ) : (
                        <span>
                          {icon('check')}
                          {copy.installed}
                        </span>
                      )}
                    </>
                  ) : (
                    <>
                      <span>
                        {icon('tools')} {p.toolCount} {copy.mcpTools}
                      </span>
                      <span>{p.id === 'dispatch' ? copy.externalMcp : copy.builtIn}</span>
                    </>
                  )}
                </div>
              </div>
            </section>
          ))}
          {!visible.length && (
            <div className="empty">
              {icon('plugins')}
              <h3>{query || category ? copy.noMatchingPlugins : copy.noPluginsInstalled}</h3>
              <Button
                onClick={() => {
                  search('')
                  setCategory('')
                  setFilter(false)
                }}
              >
                {copy.showAllPlugins}
              </Button>
            </div>
          )}
        </div>
        {!ws.admin && <p className="note">{copy.pluginsAdminOnly}</p>}
      </>
    )
  }
  present(root, <Catalog />)
}

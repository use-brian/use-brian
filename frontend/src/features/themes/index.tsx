import { copy } from '@/messages'
import { base, type Workspace } from '@/api/workspace'
import { request } from '@/api/client'
import { useState } from 'react'
import { Button, Input, Textarea, Label, Picker, icon, modal, error, notice } from '@/components'
import { buildThemeTokens } from './build-tokens'
import { CORE_TOKENS, type ThemeSeed } from './types'

type Theme = { id: string; version: number; seed: ThemeSeed }
type Library = { themes: Theme[]; canGenerate: boolean; limit: number }
const modes = { light: copy.light, dark: copy.dark, system: copy.system }
type Mode = keyof typeof modes
const systemDark = matchMedia('(prefers-color-scheme: dark)')
const root = document.documentElement
let active: Theme | undefined
const fallback = localStorage.getItem('doc:theme') ?? localStorage.getItem('feed:theme')
const validMode = (value: string | null): Mode =>
  value === 'dark' || value === 'system' ? value : 'light'

function paint() {
  const mode = root.dataset.theme
  const dark = mode === 'dark' || (mode === 'system' && systemDark.matches)
  root.classList.toggle('dark', dark)
  const colors = active && buildThemeTokens(active.seed)[dark ? 'dark' : 'light']
  if (colors) root.dataset.palette = 'custom'
  else delete root.dataset.palette
  for (const token of CORE_TOKENS) {
    if (token === 'ring' || token === 'sidebar-ring') continue
    if (colors) root.style.setProperty('--' + token, colors[token])
    else root.style.removeProperty('--' + token)
  }
  document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')!.content = getComputedStyle(
    root,
  )
    .getPropertyValue('--sidebar')
    .trim()
}
systemDark.addEventListener('change', paint)
export function resetTheme() {
  active = undefined
  root.dataset.theme = validMode(fallback)
  paint()
}

const swatch = (seed: ThemeSeed) => {
  const colors = buildThemeTokens(seed)[seed.appearance]
  return (
    <span
      aria-hidden
      className="palette-chip"
      style={
        {
          '--chip-a': colors.primary,
          '--chip-b': colors['accent-2'],
          '--chip-c': colors.sidebar,
        } as React.CSSProperties
      }
    />
  )
}
const promptField = (name: string, placeholder: string) => (
  <Label>
    {name === 'prompt' ? copy.describeYourTheme : copy.whatWouldYouChange}
    <Textarea required name={name} maxLength={600} rows={3} placeholder={placeholder} data-focus />
  </Label>
)

export function bindThemes(ws: Workspace) {
  const url = base(ws.id) + '/themes'
  const key = 'doc:theme:' + ws.id + ':' + encodeURIComponent(ws.member ?? '')
  const opener = document.querySelector<HTMLButtonElement>('#theme')!
  const label = document.querySelector<HTMLElement>('#theme-label')!
  let mode = validMode(localStorage.getItem(key) ?? fallback)
  let selected = localStorage.getItem(key + ':palette')
  let library: Library
  let sequence = 0
  function select(theme: Theme | undefined, next: Mode, save = true) {
    if (!opener.isConnected) return
    active = theme
    mode = next
    root.dataset.theme = mode
    if (save) {
      localStorage.setItem(key, mode)
      selected = theme?.id ?? null
      if (selected) localStorage.setItem(key + ':palette', selected)
      else localStorage.removeItem(key + ':palette')
    }
    paint()
    const title =
      theme?.seed.name ??
      (mode === 'light' ? copy.default : mode === 'dark' ? copy.defaultDark : copy.system)
    label.textContent = title
    opener.title = copy.themesPrefix + title
  }
  async function refresh(open: boolean) {
    const seq = ++sequence
    try {
      const result = await request<Library>(url)
      if (!opener.isConnected || seq !== sequence) return
      library = result
      const theme = library.themes.find((t) => t.id === selected)
      select(theme, mode, !!selected && !theme)
      if (open) show()
    } catch (e) {
      if (opener.isConnected && seq === sequence) error(e)
    }
  }
  function show() {
    const full = library.themes.length >= library.limit
    function Menu() {
      const [current, setCurrent] = useState(mode)
      return (
        <>
          <div className="appearance">
            {Object.entries(modes).map(([value, title]) => (
              <Button
                key={value}
                aria-pressed={current === value}
                onClick={() => {
                  select(active, value as Mode)
                  setCurrent(value as Mode)
                }}
              >
                {icon(value)}
                {title}
              </Button>
            ))}
          </div>
          <div className="theme-list">
            <Button
              className="theme-row"
              aria-pressed={!active}
              onClick={() => {
                select(undefined, mode)
                dlg.close()
              }}
            >
              <span className="palette-chip" />
              {copy.default}
              {!active && icon('check')}
            </Button>
            <small>
              {copy.sharedIn} {ws.name}
            </small>
            {library.themes.length ? (
              library.themes.map((t) => (
                <div key={t.id} className="theme-entry">
                  <Button
                    className="theme-row"
                    aria-pressed={t.id === selected}
                    onClick={() => {
                      select(t, t.seed.appearance)
                      dlg.close()
                    }}
                  >
                    {swatch(t.seed)}
                    <span>
                      {t.seed.name}
                      {t.seed.description && <em>{t.seed.description}</em>}
                    </span>
                    {t.id === selected && icon('check')}
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    data-manage={t.id}
                    aria-label={copy.manage(t.seed.name)}
                    title={copy.manageTheme}
                    onClick={() => manage(t)}
                  >
                    {icon('more')}
                  </Button>
                </div>
              ))
            ) : (
              <p>{copy.noCustomThemesYet}</p>
            )}
          </div>
          {full ? (
            <p>{copy.themeLimit}</p>
          ) : (
            <>
              <div className="theme-create">
                <Button
                  variant="default"
                  disabled={!library.canGenerate}
                  onClick={() => edit('create')}
                >
                  {icon('sparkles')}
                  {copy.generateWithAi}
                </Button>
                <Button onClick={() => edit('manual')}>{copy.pickColors}</Button>
              </div>
              {!library.canGenerate && <p className="theme-info">{copy.generationUnavailable}</p>}
            </>
          )}
        </>
      )
    }
    const dlg = modal(copy.themes, <Menu />, undefined, undefined, { outside: true })
  }
  function manage(t: Theme) {
    modal(
      t.seed.name,
      <>
        <p>
          {copy.sharedThemeWarning} {ws.name}.
        </p>
        <Button disabled={!library.canGenerate} onClick={() => edit('refine', t)}>
          {icon('sparkles')}
          {copy.refineWithAi}
        </Button>
        {!library.canGenerate && <p className="theme-info">{copy.refinementUnavailable}</p>}
        <Button onClick={() => edit('rename', t)}>{copy.rename}</Button>
        <Button className="remove-theme" onClick={() => edit('delete', t)}>
          {copy.deleteTheme}
        </Button>
        <Button variant="ghost" onClick={show}>
          {icon('back')}
          {copy.allThemes}
        </Button>
      </>,
    )
  }
  function edit(action: 'create' | 'manual' | 'refine' | 'rename' | 'delete', theme?: Theme) {
    const title = {
      create: copy.generateWithAi,
      manual: copy.pickColors,
      refine: copy.refineWithAi,
      rename: copy.renameTheme,
      delete: copy.confirmDeleteTheme,
    }[action]
    const submit = {
      create: copy.generateAndApply,
      manual: copy.saveAndApply,
      refine: copy.saveChanges,
      rename: copy.rename,
      delete: copy.deleteTheme,
    }[action]
    const ai = action === 'create' || action === 'refine'
    const field = (
      <Label>
        {copy.name}
        <Input
          required
          data-focus
          name="name"
          maxLength={40}
          defaultValue={theme?.seed.name ?? ''}
          placeholder={copy.lagoon}
        />
      </Label>
    )
    const fields = {
      manual: (
        <>
          {field}
          <div className="color-fields">
            <Label>
              {copy.primary}
              <Input type="color" name="primary" defaultValue="#087e97" />
            </Label>
            <Label>
              {copy.accent}
              <Input type="color" name="accent" defaultValue="#57d9c2" />
            </Label>
            <Label>
              {copy.neutral}
              <Input type="color" name="neutral" defaultValue="#173342" />
            </Label>
          </div>
          <div className="pair">
            <Label>
              {copy.appearance}
              <Picker
                name="appearance"
                label={copy.appearance}
                options={[
                  { value: 'light', label: modes.light },
                  { value: 'dark', label: modes.dark },
                ]}
              />
            </Label>
            <Label>
              {copy.mood}
              <Picker
                name="mood"
                label={copy.mood}
                options={[
                  { value: 'muted', label: copy.muted },
                  { value: 'vivid', label: copy.vivid },
                ]}
              />
            </Label>
          </div>
        </>
      ),
      create: promptField('prompt', copy.aQuietMorningByTheSeaWithSoft),
      refine: promptField('instruction', copy.refinementExample),
      rename: field,
      delete: (
        <p>
          {copy.delete}
          {theme?.seed.name}
          {copy.forEveryoneIn} {ws.name}?
        </p>
      ),
    }
    const dlg = modal(
      title,
      <>
        {fields[action]}
        {action !== 'delete' && (
          <p className="theme-info">
            {ai
              ? copy.theServerSendsYourDescription +
                (theme ? copy.andCurrentPalette : '') +
                copy.toItsAiProvider
              : ''}
            {copy.thisThemeIsSharedIn} {ws.name}.
          </p>
        )}
        <Button variant="ghost" onClick={show}>
          {icon('back')}
          {copy.allThemes}
        </Button>
      </>,
      submit,
      async (data) => {
        const values = Object.fromEntries(data)
        const path = url + (theme ? '/' + theme.id : '') + (action === 'refine' ? '/refine' : '')
        const method = action === 'delete' ? 'DELETE' : action === 'rename' ? 'PATCH' : 'POST'

        const result = await request<Theme>(
          path,
          method,
          action === 'manual' ? { seed: values } : { ...values, version: theme?.version },
        )
        if (!opener.isConnected) return
        if (action === 'delete') {
          if (selected === result.id) select(undefined, mode)
          notice(copy.themeDeleted)
        } else if ((!theme && dlg.open) || selected === result.id) {
          select(result, action === 'rename' ? mode : result.seed.appearance)
        }
        if (dlg.open && theme) await refresh(true)
      },
      { pending: ai ? copy.generating : undefined },
    )
  }
  opener.onclick = () => refresh(true)
  select(active?.id === selected ? active : undefined, mode, false)
  if (selected) refresh(false)
}

import { useEffect, useRef, useState } from 'react'
import { base, type Workspace } from '@/api/workspace'
import { request } from '@/api/client'
import { TeamAvatar, UserAvatar } from './avatars'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { manageMembers, workspaceLogin } from './members'
import { outpostModels } from './outpost'
import { copy } from '@/messages'
import { Button, Input, Label, icon, modal } from '@/components'
import './identity.css'

type Profile = { displayName: string; avatar?: string }
type Appearance = Pick<Workspace, 'name' | 'iconSeed' | 'icon'>
const profilePath = '/api/account/profile'
const formats = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif']

// Crop like v1's object-cover avatars. Only the square thumbnail leaves the browser.
async function thumbnail(file: File) {
  if (file.size > 5 * 1024 * 1024 || !formats.includes(file.type)) throw Error(copy.imageInvalid)
  const bitmap = await createImageBitmap(file)
  try {
    const edge = Math.min(bitmap.width, bitmap.height)
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 128
    const ctx = canvas.getContext('2d')!
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(
      bitmap,
      (bitmap.width - edge) / 2,
      (bitmap.height - edge) / 2,
      edge,
      edge,
      0,
      0,
      128,
      128,
    )
    return canvas.toDataURL('image/png').split(',')[1]
  } finally {
    bitmap.close()
  }
}

function Picture({ ws, profile }: { ws: Workspace; profile?: Profile }) {
  const [photo, setPhoto] = useState(profile ? profile.avatar : ws.icon)
  const [seed, setSeed] = useState(ws.iconSeed)
  const [pending, setPending] = useState(false)
  const [issue, setIssue] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const name = profile ? profile.displayName || ws.member! : ws.name
  const editable = !!profile || ws.admin
  return (
    <>
      <div className="picture-row">
        {profile ? (
          <UserAvatar large name={name} avatar={photo || undefined} />
        ) : (
          <TeamAvatar size={56} ws={{ id: ws.id, iconSeed: seed, icon: photo }} />
        )}
        <div>
          <strong>{name}</strong>
          <p>{profile ? '@' + ws.member : ws.admin ? copy.administrator : copy.member}</p>
          {editable && (
            <div className="picture-actions">
              <Input
                ref={input}
                type="file"
                hidden
                accept={formats.join(',')}
                aria-label={profile ? copy.changePhoto : copy.uploadIcon}
                onChange={async (e) => {
                  const file = e.currentTarget.files?.[0]
                  e.currentTarget.value = ''
                  if (!file) return
                  setPending(true)
                  setIssue(false)
                  try {
                    setPhoto(await thumbnail(file))
                  } catch {
                    setIssue(true)
                  } finally {
                    setPending(false)
                  }
                }}
              />
              <Button disabled={pending} variant="ghost" onClick={() => input.current?.click()}>
                {profile ? copy.changePhoto : copy.uploadIcon}
              </Button>
              {photo ? (
                <Button
                  variant="ghost"
                  disabled={pending}
                  onClick={() => {
                    setPhoto(undefined)
                    setIssue(false)
                  }}
                >
                  {profile ? copy.removePhoto : copy.removeIcon}
                </Button>
              ) : (
                !profile && (
                  <Button
                    variant="ghost"
                    disabled={pending}
                    onClick={() => {
                      setSeed(crypto.getRandomValues(new Int32Array(1))[0])
                      setIssue(false)
                    }}
                  >
                    {icon('shuffle')}
                    {copy.shuffleIcon}
                  </Button>
                )
              )}
            </div>
          )}
        </div>
      </div>
      {issue && <p role="alert">{copy.imageInvalid}</p>}
      <input type="hidden" name="image" value={photo ?? ''} />
      <input type="hidden" name="seed" value={seed ?? ''} />
      {pending && <input type="hidden" name="pending" value="true" />}
      {editable && (
        <Label>
          {profile ? copy.displayName : copy.workspaceName}
          <Input data-focus name="name" required maxLength={100} defaultValue={name} />
        </Label>
      )}
    </>
  )
}

function details(data: FormData) {
  if (data.has('pending')) throw Error(copy.imagePending)
  return { name: String(data.get('name')).trim(), image: String(data.get('image')) || null }
}

function workspaceSettings(ws: Workspace, save: (value: Appearance) => void) {
  modal(
    copy.workspaceSettings,
    <>
      <Picture ws={ws} />
      {!ws.admin && <p>{copy.workspaceReadOnly}</p>}
    </>,
    ws.admin ? copy.saveChanges : undefined,
    ws.admin
      ? async (data) => {
          const { name, image } = details(data)
          const next = await request<Appearance>(base(ws.id), 'PUT', {
            name,
            icon: image,
            iconSeed: data.get('seed') ? Number(data.get('seed')) : null,
          })
          save(next)
        }
      : undefined,
  )
}

function Switcher({
  ws,
  all,
  select,
  create,
  settings,
  models,
  members,
  profile,
  account,
}: {
  ws: Workspace
  all: Workspace[]
  select: (id: string) => void
  create: () => void
  models: () => void
  settings: () => void
  members: () => void
  profile?: Profile
  account: () => void
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const trigger = useRef<HTMLButtonElement>(null)
  const workspaces = all.filter((w) => w.name.toLowerCase().includes(query.trim().toLowerCase()))
  function change(next: boolean) {
    setOpen(next)
    if (!next) setQuery('')
  }
  function choose(action: () => void) {
    change(false)
    trigger.current?.focus()
    action()
  }
  const name = profile?.displayName || ws.member
  return (
    <Popover open={open} onOpenChange={change}>
      <PopoverTrigger
        ref={trigger}
        className="workspace-switch"
        aria-label={copy.workspacePicker(ws.name)}
        title={ws.name}
      >
        <TeamAvatar ws={ws} />
        <span className="identity-label">{ws.name}</span>
        {icon('down')}
      </PopoverTrigger>
      <PopoverContent
        align="start"
        sideOffset={8}
        className="workspace-menu"
        aria-label={copy.workspace}
      >
        <strong className="identity-label">{ws.name}</strong>
        <div className="workspace-actions">
          <Button onClick={() => choose(settings)}>
            {icon('settings')}
            {copy.settings}
          </Button>
          {ws.admin && (
            <Button onClick={() => choose(members)}>
              {icon('people')}
              {ws.member ? copy.members : copy.setUpMembers}
            </Button>
          )}
        </div>
        {ws.outpost && ws.codexAdmin && (
          <Button className="identity-row" onClick={() => choose(models)}>
            {icon('tools')}
            {copy.outpostModels}
          </Button>
        )}
        {name && (
          <Button className="identity-row current-user" onClick={() => choose(account)}>
            <UserAvatar name={name} avatar={profile?.avatar} />
            <span className="identity-label">{name}</span>
            {icon('check')}
          </Button>
        )}
        {all.length > 5 && (
          <Input
            type="search"
            aria-label={copy.workspaceSearch}
            placeholder={copy.workspaceSearch}
            value={query}
            onChange={(e) => setQuery(e.currentTarget.value)}
          />
        )}
        <div className="workspace-list">
          {workspaces.map((w) => (
            <Button
              className="identity-row"
              key={w.id}
              aria-current={w.id === ws.id ? 'true' : undefined}
              onClick={() =>
                choose(() => {
                  if (w.id !== ws.id) select(w.id)
                })
              }
            >
              <TeamAvatar ws={w} />
              <span className="identity-label">{w.name}</span>
              {w.id === ws.id && icon('check')}
            </Button>
          ))}
          {!workspaces.length && <p>{copy.workspaceNone}</p>}
        </div>
        <Button className="identity-row" onClick={() => choose(create)}>
          {icon('plus')}
          {copy.newWorkspace}
        </Button>
        <Button className="identity-row" onClick={() => choose(() => workspaceLogin(select))}>
          {icon('people')}
          {ws.member ? copy.switchSignIn : copy.signInWorkspace}
        </Button>
        {ws.member && (
          <Button className="identity-row logout" onClick={() => location.reload()}>
            {icon('logout')}
            {copy.signOut}
          </Button>
        )}
      </PopoverContent>
    </Popover>
  )
}

// Keep the independently mounted view and any unsaved work alive while editing identity.
export function useIdentity(
  ws: Workspace,
  all: Workspace[],
  select: (id: string) => void,
  create: () => void,
  redraw: () => void,
  refreshModels: () => void,
) {
  const [appearance, setAppearance] = useState<Appearance>(ws)
  const [profile, setProfile] = useState<Profile>()
  const profileRequest = useRef<Promise<Profile> | null>(null)
  function fetchProfile() {
    if (!profileRequest.current) {
      profileRequest.current = request<Profile>(profilePath).finally(() => {
        profileRequest.current = null
      })
    }
    return profileRequest.current
  }
  useEffect(() => {
    if (!ws.member) return
    let active = true
    fetchProfile()
      .then((p) => {
        if (active) setProfile(p)
      })
      .catch(() => {
        /* Retry on opening the profile. */
      })
    return () => {
      active = false
    }
  }, [ws.member])
  const members = () => manageMembers(ws, redraw)
  const settings = () =>
    workspaceSettings(ws, (next) => {
      Object.assign(ws, next)
      setAppearance(next)
    })
  async function account() {
    if (!ws.member) {
      members()
      return
    }
    if (!profile) {
      const pending = modal(copy.profile, <p>{copy.loadingProfile}</p>)
      try {
        const user = await fetchProfile()
        if (pending.open) {
          setProfile(user)
          edit(user)
        }
      } catch {
        if (pending.open)
          modal(
            copy.profile,
            <>
              <p role="alert">{copy.profileUnavailable}</p>
              <Button onClick={account}>{copy.tryAgain}</Button>
            </>,
          )
      }
      return
    }
    edit(profile)
  }
  function edit(user: Profile) {
    const teams = ws.tags.filter((tag) => tag.startsWith('team:')).map((tag) => tag.slice(5))
    modal(
      copy.profile,
      <>
        <Picture ws={ws} profile={user} />
        <p>{copy.profileHint}</p>
        <div className="profile-access">
          <strong>{copy.roleIn(ws.admin ? copy.administrator : copy.member, ws.name)}</strong>
          <p>
            {copy.teamsPrefix} {teams.join(', ') || copy.none}
          </p>
          <Button onClick={() => manageMembers(ws, redraw, 'token')}>{copy.replaceMyToken}</Button>
        </div>
      </>,
      copy.saveChanges,
      async (data) => {
        const { name, image } = details(data)
        setProfile(await request<Profile>(profilePath, 'PUT', { displayName: name, avatar: image }))
      },
    )
  }
  const name = profile?.displayName || ws.member || copy.chatLocal
  return {
    name: appearance.name,
    switcher: (
      <Switcher
        ws={ws}
        all={all}
        select={select}
        create={create}
        settings={settings}
        models={() => outpostModels(ws, refreshModels)}
        members={members}
        profile={profile}
        account={account}
      />
    ),
    profileButton: (
      <Button
        className="profile-button"
        onClick={account}
        title={ws.member ? copy.profile : copy.setUpMembers}
      >
        <UserAvatar name={name} avatar={profile?.avatar} />
        <span className="identity-label">
          {name}
          <span>
            {!ws.member ? copy.setUpMembers : ws.admin ? copy.administrator : copy.member}
          </span>
        </span>
        {icon('chevrons')}
      </Button>
    ),
  }
}

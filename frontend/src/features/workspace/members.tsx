import { UserAvatar } from './avatars'
import { copy } from '@/messages'
import { useState } from 'react'
import { ApiError, request, requestResponse, setToken, unlock } from '@/api/client'
import { base, type Workspace } from '@/api/workspace'
import { Button, Checkbox, Input, Label, icon, modal } from '@/components'

type Member = { id: string; displayName?: string; avatar?: string; teams: string[]; admin: boolean }
type Credential = { token: string }
type Entry = Credential & { id: string; name: string }

export function UserID({ admin = false }: { admin?: boolean }) {
  return (
    <>
      <Label>
        {admin ? copy.workspaceAdmin : copy.accountId}
        <Input
          name="id"
          autoComplete="off"
          maxLength={80}
          pattern={'[A-Za-z0-9][A-Za-z0-9_.\\-]{0,79}'}
          required
          data-focus={!admin || undefined}
          placeholder={copy.hinson}
        />
      </Label>
      <p>{copy.accountIdHint}</p>
    </>
  )
}

function Token({ entry }: { entry: Entry }) {
  const [label, setLabel] = useState<string>(copy.copyToken)
  return (
    <>
      <Label>
        {entry.name} · {copy.memberToken}
        <Input className="new-token" readOnly autoComplete="off" value={entry.token} />
      </Label>
      <Button
        onClick={async (e) => {
          e.currentTarget.parentElement?.querySelector<HTMLInputElement>('input')?.select()
          try {
            await navigator.clipboard.writeText(entry.token)
            setLabel(copy.copied)
          } catch {
            setLabel(copy.selectedCopyTheTokenManually)
          }
        }}
      >
        {label}
      </Button>
    </>
  )
}

export function showCredential(ws: Entry, id: string, mine: boolean, done: () => void) {
  if (mine) setToken(ws.token)
  const dlg = modal(
    copy.saveTheMemberToken,
    <>
      <p>
        {mine ? copy.useThisTokenToSignInAs : copy.giveThisTokenPrivatelyTo} <strong>{id}</strong>
        {copy.itWillOnlyBeShownOnce}
      </p>
      <Token entry={ws} />
      <Button variant="default" onClick={() => dlg.close()}>
        {copy.iveSavedTheToken}
      </Button>
    </>,
    undefined,
    undefined,
    { locked: true, onClose: done },
  )
}

// Validate a different credential without sending the current view's requests
// under the new user until the workspace switch succeeds.
export async function signIn(value: string, open: (id: string) => void) {
  const key = value.trim()
  if (!key) throw Error(copy.invalidToken)
  try {
    const res = await requestResponse('/api/workspaces', 'GET', undefined, undefined, key)
    const [ws]: Workspace[] = await res.json()
    if (!ws?.member) throw Error(copy.invalidToken)
    setToken(key)
    open(ws.id)
  } catch (e) {
    if (!(e instanceof ApiError) || e.status !== 401) throw e
    if (e.message === 'event signature verification failed') {
      modal(
        copy.unlockBrian,
        <>
          <p>{copy.secretPrompt}</p>
          <Label>
            {copy.signingSecret}
            <Input name="secret" type="password" required data-focus autoComplete="off" />
          </Label>
        </>,
        copy.unlock,
        async (data) => {
          await unlock(String(data.get('secret')))
          await signIn(key, open)
        },
      )
      return
    }
    if (e.message !== 'exchange shared token') throw Error(copy.invalidToken)
    modal(copy.separateTokens, <p>{copy.legacyHint}</p>, copy.exchangeTokens, async () => {
      const res = await requestResponse('/api/account/exchange', 'POST', {}, undefined, key)
      const entries: Entry[] = await res.json()
      const dlg = modal(
        copy.separateTokens,
        <>
          {entries.map((entry) => (
            <div className="workspace-key" key={entry.id}>
              <p>{entry.id}</p>
              <Token entry={entry} />
            </div>
          ))}
          <Button onClick={() => dlg.close()}>{copy.tokensSaved}</Button>
        </>,
        undefined,
        undefined,
        {
          locked: true,
          onClose() {
            setToken(entries[0].token)
            open(entries[0].id)
          },
        },
      )
    })
  }
}

export function workspaceLogin(open: (id: string) => void) {
  modal(
    copy.signInWorkspace,
    <>
      <p>{copy.tokenPrompt}</p>
      <Label>
        {copy.memberToken}
        <Input name="token" type="password" required data-focus autoComplete="off" />
      </Label>
    </>,
    copy.signIn,
    (data) => signIn(String(data.get('token')), open),
  )
}

export function manageMembers(
  ws: Workspace,
  reload: () => void,
  mode: 'members' | 'token' = 'members',
) {
  const path = base(ws.id) + '/members'
  const teamPath = base(ws.id) + '/teams'
  let changed = false
  const options = {
    className: 'members',
    onClose() {
      if (changed) reload()
    },
  }
  let users: Member[] = []
  let teams: string[] = []
  const teamUsers = (name: string) => users.filter((user) => user.teams.includes(name))

  function editTeam(name?: string) {
    modal(
      name ? copy.editTeam : copy.addTeam,
      <>
        <p>{ws.name}</p>
        {name ? (
          <strong>{name}</strong>
        ) : (
          <Label>
            {copy.teamName}
            <Input required name="team" maxLength={80} pattern="[^,]+" data-focus />
          </Label>
        )}
        <fieldset className="member-options">
          <legend>{copy.teamRoster}</legend>
          {users.map((m) => (
            <Label key={m.id} className="check">
              <Checkbox
                name="members"
                value={m.id}
                defaultChecked={!!name && m.teams.includes(name)}
              />
              {m.id}
            </Label>
          ))}
        </fieldset>
        <p>{copy.teamAccess}</p>
        <Button variant="ghost" onClick={() => home(true)}>
          {copy.cancel}
        </Button>
      </>,
      name ? copy.saveChanges : copy.addTeam,
      async (data) => {
        await request(teamPath, name ? 'PUT' : 'POST', {
          name: name ?? data.get('team'),
          members: data.getAll('members'),
        })
        changed = true
        await home(true)
      },
      options,
    )
  }

  function edit(m?: Member) {
    const self = m?.id === ws.member
    function remove() {
      if (!m) return
      modal(
        copy.removeMember,
        <p>
          {m.id} {copy.willLoseAccessTo} {ws.name}
          {copy.removalEffects}
        </p>,
        copy.confirmRemoval,
        async () => {
          await request(path + '/' + encodeURIComponent(m.id), 'DELETE')
          changed = true
          await home()
        },
        options,
      )
    }
    modal(
      m ? copy.editMember : copy.addMember,
      <>
        <p>{ws.name}</p>
        {m ? (
          <strong>{m.id}</strong>
        ) : (
          <>
            <UserID />
            <p>{copy.userScope}</p>
          </>
        )}
        {teams.length ? (
          <>
            <fieldset className="member-options">
              <legend>{copy.teams}</legend>
              {teams.map((team) => (
                <Label key={team} className="check">
                  <Checkbox
                    name="teams"
                    value={team}
                    defaultChecked={m?.teams.includes(team) ?? false}
                  />
                  {team}
                </Label>
              ))}
            </fieldset>
            <p>{copy.teamsChosen}</p>
          </>
        ) : (
          <p>{copy.teamPrompt}</p>
        )}
        <Label className="check">
          <Checkbox name="admin" defaultChecked={m?.admin} disabled={self} />
          {copy.workspaceAdministrator}
        </Label>
        {m && !self && (
          <Button variant="destructive" onClick={remove}>
            {copy.removeFromWorkspace}
          </Button>
        )}
        <Button variant="ghost" onClick={() => home()}>
          {copy.cancel}
        </Button>
      </>,
      m ? copy.saveChanges : copy.addMember,
      async (data) => {
        const id = m?.id ?? String(data.get('id'))
        const result = await request<Credential>(
          m ? path + '/' + encodeURIComponent(id) : path,
          m ? 'PUT' : 'POST',
          { id, teams: data.getAll('teams'), admin: self || data.has('admin') },
        )
        changed = true
        if (result.token) showCredential({ ...ws, ...result }, id, false, () => home())
        else await home()
      },
      options,
    )
  }

  async function home(showTeams = false) {
    const title = copy.accessFor(ws.name)
    const pending = modal(title, <p>{copy.loadingMembers}</p>, undefined, undefined, options)
    try {
      ;[users, teams] = await Promise.all([request<Member[]>(path), request<string[]>(teamPath)])
    } catch (e) {
      if (pending.open)
        modal(title, <p role="alert">{(e as Error).message}</p>, undefined, undefined, options)
      return
    }
    if (!pending.open) return
    function Roster() {
      const [teamView, setTeamView] = useState(showTeams)
      return (
        <>
          <div className="tabs">
            <div>
              <Button aria-pressed={!teamView} onClick={() => setTeamView(false)}>
                {copy.members}
              </Button>
              <Button aria-pressed={teamView} onClick={() => setTeamView(true)}>
                {copy.teams}
              </Button>
            </div>
          </div>
          {teamView ? (
            <>
              <Button variant="default" onClick={() => editTeam()}>
                {icon('plus')}
                {copy.addTeam}
              </Button>
              {!teams.length && <p>{copy.teamIntro}</p>}
              {teams.map((name) => (
                <Button key={name} className="member" onClick={() => editTeam(name)}>
                  {icon('people')}
                  <span>
                    <strong>{name}</strong>
                    <span>
                      {teamUsers(name)
                        .map((m) => m.id)
                        .join(', ') || copy.teamEmpty}
                    </span>
                  </span>
                  {icon('arrow')}
                </Button>
              ))}
            </>
          ) : (
            <>
              <Button variant="default" onClick={() => edit()}>
                {icon('plus')}
                {copy.addMember}
              </Button>
              <div className="roster">
                {users.map((m) => (
                  <Button key={m.id} className="member" onClick={() => edit(m)}>
                    <UserAvatar name={m.displayName || m.id} avatar={m.avatar} />
                    <span>
                      <strong>
                        {m.displayName || m.id}
                        {m.id === ws.member ? copy.youSuffix : ''}
                      </strong>
                      <span>
                        {m.displayName && m.displayName !== m.id && `@${m.id} · `}
                        {m.admin ? copy.administrator : copy.member} ·{' '}
                        {m.teams.join(', ') || copy.noTeams}
                      </span>
                    </span>
                    {icon('arrow')}
                  </Button>
                ))}
              </div>
            </>
          )}
        </>
      )
    }
    modal(title, <Roster />, undefined, undefined, options)
  }

  if (ws.member && mode === 'token') {
    modal(
      copy.replaceYourToken,
      <p>{copy.tokenWarning}</p>,
      copy.replaceToken,
      async () => {
        const result = await request<Credential>('/api/account/token', 'POST', {})
        showCredential({ ...ws, ...result }, ws.member!, true, reload)
      },
      options,
    )
  } else if (ws.member) home()
  else
    modal(
      copy.setupFor(ws.name),
      <>
        <p>{copy.setupHint(ws.name)}</p>
        <UserID />
        <p>{copy.setupAccess}</p>
      </>,
      copy.createAdministrator,
      async (data) => {
        const id = String(data.get('id'))
        const result = await request<Credential>(base(ws.id) + '/setup', 'POST', { id })
        showCredential({ ...ws, ...result }, id, true, reload)
      },
      options,
    )
}

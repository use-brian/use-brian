// [COMP:doc/sub-page-tool] Exercise the actual internal HTTP writer with an
// authenticated, already-open editor and a disposable ordinary-owner database.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { fileURLToPath } from 'node:url'
import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider'
import { afterAll, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { createPersonalWebSession } from '@use-brian/api/db/sessions.js'
import { resolveSessionTitleAuthority } from '@use-brian/api/routes/session-title-authority.js'
import { executionToolContext } from '@use-brian/agent-runtime/security/execution-context.js'
import { createTokens } from '@use-brian/api/auth/jwt.js'
import { authSessionStore } from '@use-brian/api/db/auth-session-store.js'
import { getAppPool, getPool } from '@use-brian/api/db/client.js'
import { createDbSavedViewStore } from '@use-brian/api/db/saved-views-store.js'
import { createDbDocPageStore } from '@use-brian/api/db/doc-page-store.js'
import { createDocGateway } from '@use-brian/api/doc/doc-gateway.js'
import { runWithAgentAccess } from '@use-brian/api/db/agent-access-context.js'
import { moveBlocksToSubPage } from '@use-brian/core/doc/sub-page-move.js'
import { blocksToMarkdown } from '@use-brian/core/doc/to-markdown.js'
import { yDocToSnapshot } from '@use-brian/doc-model'

const { assertLocalFixture } = await import(new URL('../../../../scripts/crm/local-fixture.mjs', import.meta.url).href)
await assertLocalFixture()
const pool = getPool()
afterAll(async () => { await getAppPool().end(); await pool.end() })

async function seedMoveFixture() {
  const { rows: [role] } = await getAppPool().query<{ superuser: boolean; bypass: boolean; owns: boolean }>(`
    SELECT r.rolsuper AS superuser, r.rolbypassrls AS bypass, c.relowner=r.oid AS owns
    FROM pg_roles r JOIN pg_class c ON c.oid='memories'::regclass WHERE r.rolname=current_user
  `)
  if (!role || role.superuser || role.bypass || role.owns) {
    throw new Error('Sub-page move fixture requires a non-owner non-bypass application role')
  }
  const workspaceId = randomUUID(), ownerId = randomUUID(), userId = randomUUID(), assistantId = randomUUID()
  for (const id of [ownerId, userId]) {
    await pool.query('INSERT INTO users(id,auth_provider_id) VALUES($1::uuid,$1::text)', [id])
  }
  await pool.query("INSERT INTO workspaces(id,name,owner_user_id,department_read_v2) VALUES($1,'Sub-page move fixture',$2,false)", [workspaceId, ownerId])
  await pool.query(`INSERT INTO workspace_members(workspace_id,user_id,role,clearance)
    VALUES($1,$2,'owner','confidential'),($1,$3,'member','internal')`, [workspaceId, ownerId, userId])
  await pool.query(`INSERT INTO assistants(id,name,owner_user_id,workspace_id,kind,clearance)
    VALUES($1,'Move fixture assistant',$2,$3,'primary','internal')`, [assistantId, ownerId, workspaceId])
  return {
    workspaceId, userId, assistantId,
    async cleanup() {
      await pool.query('DELETE FROM workspaces WHERE id=$1', [workspaceId])
      await pool.query('DELETE FROM users WHERE id=ANY($1::uuid[])', [[ownerId, userId]])
    },
  }
}

it('moves twelve legacy bullets through the live HTTP service and an open editor, then reconciles a retry', async () => {
  const fixture = await seedMoveFixture()
  const { workspaceId, userId, assistantId } = fixture
  const session = await authSessionStore.create(userId, { deviceLabel:'Test editor', userAgent:null, ipAddress:null })
  if (!session) throw new Error('Test editor authentication unavailable')
  const claims = { userId,sessionId:session.id,authVersion:session.authVersion }
  const chat = await createPersonalWebSession({ workspaceId,assistantId,userId,channelType:'web',channelId:randomUUID(),appOrigin:'chat' },
    { actorUserId:userId,authSessionId:session.id,authVersion:session.authVersion })
  const authority = await resolveSessionTitleAuthority({ claims,sessionId:chat.id,readOnly:false })
  const context = { ...executionToolContext(authority.execution, { appId:'use-brian' }), scopeAccumulator:authority.accumulator }
  const jwtSecret = randomUUID(), syncSecret = randomUUID()
  const store = createDbSavedViewStore(), docs = createDbDocPageStore()
  const bullets = Array.from({ length:12 }, (_, i) => ({ kind:'bulleted_list_item' as const, id:randomUUID(), indent:0,
    richText:{ content:[{ type:'paragraph', content:[{ type:'text', text:`Decision ${i+1}: keep caveats (estimate ~40%); see example.org/report.` }] }] } }))
  const section = randomUUID()
  const source = await store.createDraft({ workspaceId, userId, name:'Review', state:'saved', entity:'tasks', viewType:'table',
    binding:{ entity:'tasks', viewType:'table' }, page:{ blocks:[{ kind:'heading', id:section, level:2, text:'Planning' }, ...bullets] },
  }, { provenance:{ kind:'human-authored', actorId:userId } })
  const listener = createServer()
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const address = listener.address()
  if (!address || typeof address === 'string') throw new Error('Missing loopback port')
  await new Promise<void>(resolve => listener.close(() => resolve()))
  const url = `http://127.0.0.1:${address.port}`
  const service = spawn(process.execPath, ['--import','tsx','src/index.ts'], {
    cwd:fileURLToPath(new URL('../..', import.meta.url)),
    env:{ ...process.env, PORT:String(address.port), JWT_SECRET:jwtSecret, DOC_SYNC_SECRET:syncSecret, API_INTERNAL_URL:'' },
    stdio:['ignore','pipe','pipe'],
  })
  const exited = once(service,'exit')
  let diagnostics = ''
  for (const output of [service.stdout,service.stderr]) output.on('data', chunk => { diagnostics = (diagnostics + String(chunk)).slice(-4000) })
  const socket = new HocuspocusProviderWebsocket({ url:url.replace('http:', 'ws:'), WebSocketPolyfill:WebSocket,
    autoConnect:false, maxAttempts:1 })
  let synced = false
  const provider = new HocuspocusProvider({ websocketProvider:socket, name:source.id,
    token:createTokens(userId,jwtSecret, session).accessToken, onSynced:() => { synced = true } })
  try {
    await expect.poll(async () => { if (service.exitCode !== null) throw new Error(diagnostics)
      return fetch(url+'/health').then(r => r.ok, () => false) }, { timeout:8000 }).toBe(true)
    provider.attach()
    await socket.connect()
    await expect.poll(() => synced, { timeout:5000 }).toBe(true)
    const sourceRead = await docs.getVersionedPage(userId,source.id)
    const move = { expectedVersion:sourceRead!.version, blockIds:bullets.map(block => block.id), after:section }
    const deps = { savedViewStore:store, docPageStore:docs, docGateway:createDocGateway({ syncUrl:url, syncSecret }) }
    const execute = () => runWithAgentAccess(authority.execution.security.access,
    () => moveBlocksToSubPage(deps, context, source, 'Details', move))
    const { child, document } = await execute()
    expect(document.page.blocks.map(b => b.id)).toEqual(move.blockIds)
    for (const [i,block] of document.page.blocks.entries()) expect(blocksToMarkdown({ blocks:[block] })).toContain('Decision '+(i+1)+': keep caveats')
    const parentIds = [section,child.id]
    expect((await docs.getVersionedPage(userId,source.id))?.page.blocks.map(b => b.id)).toEqual(parentIds)
    await expect.poll(() => yDocToSnapshot(provider.document).page.blocks.map(b => b.id)).toEqual(parentIds)
    expect((await execute()).child.id).toBe(child.id)
    expect((await pool.query('SELECT count(*)::int n FROM saved_views WHERE nest_parent_id=$1',[source.id])).rows[0].n).toBe(1)
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}\n${diagnostics}`, { cause:error })
  } finally {
    provider.destroy()
    socket.destroy()
    service.kill('SIGTERM')
    await exited
    await fixture.cleanup()
  }
})

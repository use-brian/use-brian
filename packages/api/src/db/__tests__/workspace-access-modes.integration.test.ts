import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
// @ts-expect-error The disposable fixture is a repository-local JS utility.
import { assertLocalFixture } from '../../../../../scripts/crm/local-fixture.mjs'
import { connectActingAs, createOwnedScratchDatabase } from '../../__tests__/fixtures/bootstrap-role.js'
import { createDbContextScopeStore } from '../context-scope-store.js'

/** Applies the open migration files in runner order (one name-sorted sequence,
 * as `scripts/migration-order.ts`) up to and including `last`. */
async function replayOpenMigrationsThrough(client: pg.Client, last: string) {
  const dir = new URL('../../../migrations/', import.meta.url)
  const { readdir } = await import('node:fs/promises')
  await client.query(`CREATE TABLE IF NOT EXISTS public._migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`)
  await client.query(`SELECT set_config('app.migration_edition','oss',false)`)
  for (const file of (await readdir(dir)).filter(f => f.endsWith('.sql')).sort()) {
    if (file > last) break
    const sql = await readFile(new URL(file, dir), 'utf8')
    if (/concurrently/i.test(sql) && !/^\s*BEGIN/im.test(sql)) {
      for (const stmt of sql.replace(/\/\*[\s\S]*?\*\//g, '').replace(/--[^\n]*/g, '').split(';').map(s => s.trim()).filter(Boolean)) await client.query(stmt)
    } else await client.query(sql)
    await client.query('INSERT INTO public._migrations(name) VALUES($1)', [file])
  }
}

// Deliberately fail rather than silently skip: this suite requires the owned PG18 fixture.
describe('workspace access modes M1 PostgreSQL foundation', () => {
  let db: pg.Client
  const query = (sql: string, values: unknown[] = []) => db.query(sql, values)
  const row = async (sql: string, values: unknown[] = []) => (await query(sql, values)).rows[0]
  async function denied(sql: string, values: unknown[], error: RegExp) {
    await query('SAVEPOINT rejected_write')
    try { await expect(query(sql, values)).rejects.toThrow(error) }
    finally { await query('ROLLBACK TO SAVEPOINT rejected_write'); await query('RELEASE SAVEPOINT rejected_write') }
  }
  async function user() {
    return (await row(`INSERT INTO users(auth_provider,auth_provider_id) VALUES('test',$1) RETURNING id`, [randomUUID()])).id as string
  }
  async function workspace() {
    const owner = await user()
    const w = (await row(`INSERT INTO workspaces(name,purpose,owner_user_id,is_personal) VALUES('Access modes','test',$1,false) RETURNING id`, [owner])).id as string
    await query(`INSERT INTO workspace_members(workspace_id,user_id,role) VALUES($1,$2,'owner')`, [w, owner])
    return { w, owner }
  }
  async function team(w: string, owner: string) {
    const id = randomUUID(), key = `team:${id}`
    await query(`INSERT INTO workspace_groups(id,workspace_id,name,created_by,kind,key,compartment_key) VALUES($1,$2,'Default',$3,'team',$1::uuid::text,$4)`, [id,w,owner,key])
    await query(`INSERT INTO workspace_compartments(workspace_id,key,label,created_by,managed_by,managed_ref_id) VALUES($1,$2,'Default',$3,'team',$4)`, [w,key,owner,id])
    await query(`INSERT INTO workspace_group_compartment_grants(group_id,compartment_key,granted_by_user_id) VALUES($1,$2,$3)`, [id,key,owner])
    return id
  }
  async function simple() {
    const f = await workspace(), department = await team(f.w, f.owner)
    await query(`UPDATE workspace_access_policies SET access_mode='simple',default_department_id=$2,setup_state='ready' WHERE workspace_id=$1`, [f.w,department])
    return { ...f, department }
  }
  async function plan(w: string, owner: string, key = randomUUID()) {
    return row(`INSERT INTO workspace_access_migration_plans(workspace_id,actor_user_id,source_mode,target_mode,manifest_revision,schema_revision,policy_revision,inventory_revision,proposal_hash,idempotency_key,expires_at)
      VALUES($1,$2,'departments','simple','m1','620',1,1,repeat('a',64),$3,now()+interval '1 hour') RETURNING *`, [w,owner,key])
  }
  async function item(w: string, p: string, subject: string, key = randomUUID()) {
    return row(`INSERT INTO workspace_access_migration_items(workspace_id,plan_id,subject_kind,subject_id,proposed_action,reason,before_state,after_state,evidence_versions,dependency_versions,idempotency_key)
      VALUES($1,$2,'member',$3,'{}','test','{}','{}','{}','{}',$4) RETURNING *`, [w,p,subject,key])
  }
  beforeAll(async () => {
    await assertLocalFixture()
    db = new pg.Client({ connectionString: process.env.DATABASE_URL })
    await db.connect()
    expect((await row(`SELECT count(*)::int n FROM _migrations WHERE name='621_workspace_access_modes.sql'`)).n).toBe(1)
  })
  afterAll(async () => { await db?.end() })
  beforeEach(async () => { await query('BEGIN') })
  afterEach(async () => { await query('ROLLBACK') })

  it('preserves populated pre-620 principals, grants, effective access and classification on upgrade', async () => {
    // Isolation: later migrations depend on 621's objects, so 621 cannot be
    // dropped and replayed inside the fully migrated fixture. Replay the real
    // open migrations through 620 into a disposable database, populate the
    // legacy shape there, then apply the real 621 file.
    // The bootstrap role creates the scratch database for the ordinary owner,
    // like the maintained fixture; the replay and upgrade run as that owner.
    const scratch = `access_upgrade_${randomUUID().replaceAll('-', '')}`
    await db.query('ROLLBACK')
    const scratchDatabase = await createOwnedScratchDatabase(scratch)
    await db.query('BEGIN')
    const hist = new pg.Client({ connectionString: scratchDatabase.url })
    await hist.connect()
    const main = db
    try {
      await replayOpenMigrationsThrough(hist, '620_drop_email_archive_trgm.sql')
      db = hist
      const f = await workspace(), department = await team(f.w,f.owner), member = await user()
      await query(`INSERT INTO workspace_members(workspace_id,user_id,role,clearance,team_scope_mode) VALUES($1,$2,'member','confidential','assigned')`, [f.w,member])
      await query(`INSERT INTO workspace_group_members(group_id,user_id) VALUES($1,$2)`, [department,member])
      await query(`UPDATE workspace_access_policies SET classification_mode='strict' WHERE workspace_id=$1`, [f.w])
      await query(`INSERT INTO assistants(name,workspace_id,owner_user_id) VALUES('Private',$1,$2)`, [f.w,f.owner])
      const snapshot = async () => ({
        members: (await query('SELECT * FROM workspace_members WHERE workspace_id=$1 ORDER BY user_id',[f.w])).rows,
        assistants: (await query('SELECT * FROM assistants WHERE workspace_id=$1',[f.w])).rows,
        groups: (await query('SELECT * FROM workspace_groups WHERE workspace_id=$1',[f.w])).rows,
        grants: (await query('SELECT * FROM workspace_group_members WHERE group_id=$1 ORDER BY user_id',[department])).rows,
        effective: await row('SELECT effective_member_team_compartments($1,$2) AS teams',[member,f.w]),
        policy: await row('SELECT classification_mode,revision,updated_at FROM workspace_access_policies WHERE workspace_id=$1',[f.w]),
      })
      const before = await snapshot()
      const sql = (await readFile(new URL('../../../migrations/621_workspace_access_modes.sql',import.meta.url),'utf8')).replace(/^BEGIN;\s*$/m,'').replace(/^COMMIT;\s*$/m,'')
      await query(sql)
      const guards = [
        'admit_simple_workspace_principal', 'audit_workspace_access_mode', 'guard_workspace_access_migration',
        'guard_workspace_access_mode', 'guard_workspace_default_package',
      ]
      const installed = await query(`SELECT p.proname AS name, p.prosecdef AS definer,
        p.proowner = current_user::regrole AS owned,
        replace(p.proconfig[1], ' ', '') AS config,
        EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) acl
          WHERE acl.grantee <> p.proowner AND acl.privilege_type='EXECUTE') AS exposed
        FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
        WHERE n.nspname='public' AND p.proname=ANY($1::text[]) ORDER BY p.proname`, [guards])
      expect(installed.rows).toEqual(guards.map(name => ({
        name, definer: true, owned: true, config: 'search_path=pg_catalog,public,pg_temp', exposed: false,
      })))
      expect(await snapshot()).toEqual(before)
      expect(await row('SELECT access_mode,setup_state,default_department_id FROM workspace_access_policies WHERE workspace_id=$1',[f.w])).toEqual({access_mode:'departments',setup_state:'legacy',default_department_id:null})
      const fresh = await workspace()
      expect(await row('SELECT access_mode,setup_state,classification_mode FROM workspace_access_policies WHERE workspace_id=$1',[fresh.w])).toEqual({access_mode:'departments',setup_state:'legacy',classification_mode:'legacy'})
    } finally {
      db = main
      await hist.end()
      await main.query('ROLLBACK')
      await scratchDatabase.dispose()
      await main.query('BEGIN')
    }
  }, 300_000)

  it('enforces local active flat defaults and reverse package guards, even for privileged writes', async () => {
    const a = await workspace(), b = await workspace(), local = await team(a.w,a.owner), foreign = await team(b.w,b.owner)
    await denied(`UPDATE workspace_access_policies SET access_mode='simple' WHERE workspace_id=$1`,[a.w],/workspace_access_simple_default/)
    await denied(`UPDATE workspace_access_policies SET default_department_id=$2 WHERE workspace_id=$1`,[a.w,foreign],/access_mode_default_invalid/)
    await query(`UPDATE workspace_groups SET status='archived' WHERE id=$1`,[local])
    await denied(`UPDATE workspace_access_policies SET default_department_id=$2 WHERE workspace_id=$1`,[a.w,local],/access_mode_default_invalid/)
    await query(`UPDATE workspace_groups SET status='active',read_all=true WHERE id=$1`,[local])
    await denied(`UPDATE workspace_access_policies SET access_mode='simple',default_department_id=$2 WHERE workspace_id=$1`,[a.w,local],/access_mode_default_invalid/)
    await query(`UPDATE workspace_groups SET read_all=false WHERE id=$1`,[local])
    const other = await team(a.w,a.owner)
    await query(`INSERT INTO workspace_group_compartment_grants(group_id,compartment_key) VALUES($1,$2)`,[local,`team:${other}`])
    await denied(`UPDATE workspace_access_policies SET access_mode='simple',default_department_id=$2 WHERE workspace_id=$1`,[a.w,local],/access_mode_default_invalid/)
    await query(`DELETE FROM workspace_group_compartment_grants WHERE group_id=$1 AND compartment_key=$2`,[local,`team:${other}`])
    await query(`UPDATE workspace_access_policies SET access_mode='simple',default_department_id=$2 WHERE workspace_id=$1`,[a.w,local])
    for (const sql of [`UPDATE workspace_groups SET read_all=true WHERE id=$1`,`UPDATE workspace_groups SET status='archived' WHERE id=$1`,`DELETE FROM workspace_groups WHERE id=$1`]) {
      await denied(sql,[local],/access_mode_default_(in_use|invalid)|Teams archive instead of delete/)
    }
    await denied(`INSERT INTO workspace_group_compartment_grants(group_id,compartment_key) VALUES($1,$2)`,[local,`team:${other}`],/access_mode_default_package_widened/)
    await denied(`DELETE FROM workspace_access_policies WHERE workspace_id=$1`,[a.w],/access_policy_delete_forbidden/)
  })

  it('[COMP:api/context-scope-store] signals a new Project participant without downgrading role changes or removals', async () => {
    const { w, owner } = await workspace()
    const member = await user()
    await query("INSERT INTO workspace_members(workspace_id,user_id,role) VALUES($1,$2,'member')", [w, member])
    const { id: project } = await row(`INSERT INTO workspace_projects(workspace_id,name,normalized_name,created_by)
      VALUES($1,'Signal test','signal test',$2) RETURNING id`, [w, owner])
    await query('COMMIT')
    const listener = new pg.Client({ connectionString: process.env.DATABASE_URL })
    const events: unknown[] = []
    listener.on('notification', ({ payload }) => {
      if (!payload) return
      const event = JSON.parse(payload)
      if (event.workspaceId === w && event.primitive === 'workspace_config') events.push(event)
    })
    const revision = async () => Number((await row('SELECT revision FROM workspace_access_policies WHERE workspace_id=$1', [w])).revision)
    const initialRevision = await revision()
    const generic = { workspaceId: w, primitive: 'workspace_config', action: 'update' }
    const store = createDbContextScopeStore()
    await listener.connect()
    try {
      await listener.query('LISTEN brain_events')
      await store.setProjectMember(owner, project, member, 'member')
      await expect.poll(() => [...events]).toEqual([{ ...generic, change: 'project_member_added' }])
      expect(await revision()).toBe(initialRevision + 1)
      events.length = 0
      await store.setProjectMember(owner, project, member, 'lead')
      await expect.poll(() => [...events]).toEqual([generic])
      expect(await revision()).toBe(initialRevision + 3) // BEFORE INSERT and BEFORE UPDATE.
      events.length = 0
      await store.setProjectMember(owner, project, member, null)
      await expect.poll(() => [...events]).toEqual([generic])
      expect(await revision()).toBe(initialRevision + 4)
    } finally {
      await listener.end()
      await query('DELETE FROM workspaces WHERE id=$1', [w])
      await query('DELETE FROM users WHERE id=ANY($1::uuid[])', [[owner, member]])
      await query('BEGIN')
    }
  })

  it('audits and notifies a mode change while revision-only membership writes emit no mode audit', async () => {
    const f = await workspace(), department = await team(f.w, f.owner), member = await user()
    const revision = async () => Number((await row('SELECT revision FROM workspace_access_policies WHERE workspace_id=$1', [f.w])).revision)
    const audit = async () => (await query(`SELECT policy_revision,changes FROM workspace_access_events
      WHERE workspace_id=$1 AND kind='workspace.access_mode.set'`, [f.w])).rows
    const before = await revision()
    await query("INSERT INTO workspace_members(workspace_id,user_id,role) VALUES($1,$2,'member')", [f.w, member])
    expect(await revision()).toBe(before + 1)
    expect(await audit()).toEqual([])
    await query('COMMIT')
    await query('BEGIN')
    const listener = new pg.Client({ connectionString: process.env.DATABASE_URL })
    const events: unknown[] = []
    listener.on('notification', ({ payload }) => { if (payload) events.push(JSON.parse(payload)) })
    await listener.connect()
    try {
      await listener.query('LISTEN brain_events')
      await query(`UPDATE workspace_access_policies SET access_mode='simple',default_department_id=$2 WHERE workspace_id=$1`, [f.w, department])
      expect(await revision()).toBe(before + 2)
      expect(await audit()).toMatchObject([{
        policy_revision: String(before + 2),
        changes: { before: { access_mode: 'departments' }, after: { access_mode: 'simple', default_department_id: department } },
      }])
      await query('COMMIT')
      await query('BEGIN')
      await expect.poll(() => events).toContainEqual({ workspaceId: f.w, primitive: 'workspace_config', action: 'update' })
    } finally {
      await listener.end()
    }
  })

  it('auto-binds new shared principals without changing private ownership, clearance or Project defaults', async () => {
    const f = await simple(), member = await user()
    await query(`INSERT INTO workspace_members(workspace_id,user_id,role,clearance) VALUES($1,$2,'member','confidential')`,[f.w,member])
    expect(await row(`SELECT role,clearance,team_scope_mode FROM workspace_members WHERE workspace_id=$1 AND user_id=$2`,[f.w,member])).toEqual({role:'member',clearance:'confidential',team_scope_mode:'assigned'})
    expect((await row('SELECT effective_member_team_compartments($1,$2) teams',[member,f.w])).teams).toEqual([`team:${f.department}`])
    const project = (await row(`INSERT INTO workspace_projects(workspace_id,name,normalized_name,created_by) VALUES($1,'Project','project',$2) RETURNING id`,[f.w,f.owner])).id
    for (const [kind,owner,bound] of [['standard',null,true],['primary',f.owner,true],['app',f.owner,true],['standard',f.owner,false]] as const) {
      const assistant = await row(`INSERT INTO assistants(name,workspace_id,owner_user_id,kind,app_type,clearance,project_scope_mode,default_project_id) VALUES('Admission',$1,$2,$3,CASE WHEN $3='app' THEN 'distribution' ELSE NULL END,'confidential','all',$4) RETURNING id`,[f.w,owner,kind,project])
      expect(await row(`SELECT owner_user_id,clearance,project_scope_mode,default_project_id,team_scope_mode,default_workspace_group_id FROM assistants WHERE id=$1`,[assistant.id])).toEqual({owner_user_id:owner,clearance:'confidential',project_scope_mode:'all',default_project_id:project,team_scope_mode:bound?'assigned':'legacy',default_workspace_group_id:bound?f.department:null})
      expect((await query('SELECT * FROM workspace_group_assistants WHERE assistant_id=$1',[assistant.id])).rowCount).toBe(bound?1:0)
    }
  })

  it('enforces local plan/item references, one active transition, monotonic versions and retry identities', async () => {
    const a = await workspace(), b = await workspace(), p = await plan(a.w,a.owner), foreign = await plan(b.w,b.owner)
    const i = await item(a.w,p.id,a.owner)
    const review = await row(`INSERT INTO workspace_access_command_reviews(workspace_id,actor_user_id,idempotency_key,intent_hash,command,policy_revision,changes,payload_hash,expires_at)
      VALUES($1,$2,$3,repeat('b',64),'{}',1,'[]',repeat('c',64),now()+interval '1 hour') RETURNING id`,[b.w,b.owner,randomUUID()])
    const scope = await row(`INSERT INTO workspace_scope_reviews(workspace_id,created_by,resource_kind,action,reason,payload_hash,policy_revision,selection_revision)
      VALUES($1,$2,'task','hold','test',repeat('d',64),1,1) RETURNING id`,[b.w,b.owner])
    await denied('UPDATE workspace_access_migration_plans SET command_review_id=$2 WHERE id=$1',[p.id,review.id],/foreign key/)
    await denied('UPDATE workspace_access_migration_items SET command_review_id=$2 WHERE id=$1',[i.id,review.id],/foreign key/)
    await denied('UPDATE workspace_access_migration_items SET scope_review_id=$2 WHERE id=$1',[i.id,scope.id],/foreign key/)

    for (const status of ['paused','stale','blocked']) {
      await query('UPDATE workspace_access_migration_plans SET status=$2 WHERE id=$1',[p.id,status])
      await query('SAVEPOINT duplicate_plan')
      await expect(plan(a.w,a.owner)).rejects.toThrow(/workspace_access_migration_one_active/)
      await query('ROLLBACK TO SAVEPOINT duplicate_plan')
    }
    expect((await row('SELECT version FROM workspace_access_migration_plans WHERE id=$1',[p.id])).version).toBe('4')
    await denied('UPDATE workspace_access_migration_items SET plan_id=$2 WHERE id=$1',[i.id,foreign.id],/access_migration_identity_immutable/)
    await denied('UPDATE workspace_access_migration_plans SET idempotency_key=$2 WHERE id=$1',[p.id,randomUUID()],/access_migration_identity_immutable/)
    await denied('UPDATE workspace_access_migration_items SET workspace_id=$2 WHERE id=$1',[i.id,b.w],/access_migration_identity_immutable/)
    await query('SAVEPOINT invalid_item')
    await expect(item(a.w,foreign.id,a.owner)).rejects.toThrow(/foreign key/)
    await query('ROLLBACK TO SAVEPOINT invalid_item')
    await expect(item(a.w,p.id,b.owner)).rejects.toThrow(/access_migration_subject_invalid/)
    await query('ROLLBACK TO SAVEPOINT invalid_item')
    await expect(item(a.w,p.id,a.owner,i.idempotency_key)).rejects.toThrow(/unique constraint/)
    await query('ROLLBACK TO SAVEPOINT invalid_item')
    await query(`UPDATE workspace_access_migration_plans SET status='completed' WHERE id=$1`,[p.id])
    await query('SAVEPOINT retry_plan')
    await expect(plan(a.w,a.owner,p.idempotency_key)).rejects.toThrow(/unique constraint/)
    await query('ROLLBACK TO SAVEPOINT retry_plan')
    await plan(a.w,a.owner)
    await query('UPDATE workspace_access_migration_items SET version=999,status=\'stale\' WHERE id=$1',[i.id])
    expect((await row('SELECT version FROM workspace_access_migration_items WHERE id=$1',[i.id])).version).toBe('2')
  })

  it('denies outsider reads and writes under a real non-bypass role; admins can read but not write', async () => {
    // Only a bootstrap session user may switch to app_user. That session acts as
    // the ordinary owner for the fixture rows and returns to it afterwards.
    const main = db, session = await connectActingAs()
    db = session.client
    try {
      await query('BEGIN')
      const f = await workspace(), p = await plan(f.w,f.owner), i = await item(f.w,p.id,f.owner), outsider = await user()
      expect(await row(`SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname='app_user'`)).toEqual({rolsuper:false,rolbypassrls:false})
      expect(await row('SELECT current_user AS role')).toEqual({ role: session.role })
      await query(`SET LOCAL ROLE app_user`)
      await query(`SELECT set_config('app.system_bypass','false',true),set_config('app.current_user_id',$1,true)`,[outsider])
      for (const [table,id] of [['workspace_access_migration_plans',p.id],['workspace_access_migration_items',i.id]]) {
        expect((await query(`SELECT * FROM ${table} WHERE id=$1`,[id])).rows).toEqual([])
        expect((await query(`UPDATE ${table} SET status='cancelled' WHERE id=$1`,[id])).rowCount).toBe(0)
        expect((await query(`DELETE FROM ${table} WHERE id=$1`,[id])).rowCount).toBe(0)
      }
      await query('SAVEPOINT outsider_insert')
      await expect(item(f.w,p.id,f.owner)).rejects.toThrow(/row-level security/)
      await query('ROLLBACK TO SAVEPOINT outsider_insert')
      await query(`SELECT set_config('app.current_user_id',$1,true)`,[f.owner])
      for (const table of ['workspace_access_migration_plans','workspace_access_migration_items']) {
        expect((await query(`SELECT * FROM ${table} WHERE workspace_id=$1`,[f.w])).rowCount).toBe(1)
        expect((await query(`UPDATE ${table} SET status='cancelled' WHERE workspace_id=$1`,[f.w])).rowCount).toBe(0)
      }
      await session.actAs()
    } finally {
      await query('ROLLBACK')
      db = main
      await session.client.end()
    }
  })

  it('allows workspace deletion to cascade through a Simple default, admissions, plans and items', async () => {
    const f = await simple(), p = await plan(f.w,f.owner)
    await item(f.w,p.id,f.owner)
    const member = await user()
    await query(`INSERT INTO workspace_members(workspace_id,user_id,role) VALUES($1,$2,'member')`,[f.w,member])
    await query('DELETE FROM workspaces WHERE id=$1',[f.w])
    for (const table of ['workspace_access_policies','workspace_groups','workspace_members','workspace_access_migration_plans','workspace_access_migration_items']) {
      expect((await query(`SELECT * FROM ${table} WHERE workspace_id=$1`,[f.w])).rows).toEqual([])
    }
  })
})

// permission-model-v2 §12.3 item 4: a workspace that never chose a mode keeps
// its pre-branch behaviour. Ordinary key writes must not start waiting on, or
// failing against, a workspace lock held by an unrelated admission.
describe('legacy workspaces are inert to the access-mode fail-closed paths', () => {
  let owner: pg.Client, holder: pg.Client
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: process.env.DATABASE_URL }); await owner.connect()
    holder = new pg.Client({ connectionString: process.env.DATABASE_URL }); await holder.connect()
  })
  afterAll(async () => { await owner?.end(); await holder?.end() })

  it('revoke, last-used and clearance updates on legacy keys succeed while the workspace is locked', async () => {
    const user = (await owner.query(`INSERT INTO users(auth_provider,auth_provider_id) VALUES('test',$1) RETURNING id`, [randomUUID()])).rows[0].id
    const w = (await owner.query(`INSERT INTO workspaces(name,purpose,owner_user_id,is_personal) VALUES('Legacy','test',$1,false) RETURNING id`, [user])).rows[0].id
    try {
      await owner.query(`INSERT INTO workspace_members(workspace_id,user_id,role) VALUES($1,$2,'owner')`, [w,user])
      expect((await owner.query('SELECT access_mode,setup_state FROM workspace_access_policies WHERE workspace_id=$1',[w])).rows[0]).toEqual({access_mode:'departments',setup_state:'legacy'})
      const assistant = (await owner.query(`INSERT INTO assistants(name,workspace_id,owner_user_id) VALUES('Legacy',$1,$2) RETURNING id`,[w,user])).rows[0].id
      const api = (await owner.query(`INSERT INTO api_keys(assistant_id,name,key_hash,key_prefix) VALUES($1,'k',$2,'sk_live_x') RETURNING id`,[assistant,randomUUID()])).rows[0].id
      const brain = (await owner.query(`INSERT INTO brain_keys(workspace_id,name,key_hash,key_prefix) VALUES($1,'k',$2,'sk_brain_x') RETURNING id`,[w,randomUUID()])).rows[0].id
      await holder.query('BEGIN')
      await holder.query('SELECT id FROM workspaces WHERE id=$1 FOR UPDATE',[w])
      await owner.query('UPDATE api_keys SET last_used_at=now() WHERE id=$1',[api])
      await owner.query('UPDATE brain_keys SET last_used_at=now() WHERE id=$1',[brain])
      await owner.query(`UPDATE brain_keys SET max_clearance='internal' WHERE id=$1`,[brain])
      await owner.query(`UPDATE api_keys SET status='revoked' WHERE id=$1`,[api])
      await owner.query(`UPDATE brain_keys SET status='revoked' WHERE id=$1`,[brain])
      await holder.query('ROLLBACK')
      expect((await owner.query('SELECT status,max_clearance FROM brain_keys WHERE id=$1',[brain])).rows[0]).toEqual({status:'revoked',max_clearance:'internal'})
    } finally {
      await holder.query('ROLLBACK').catch(() => {})
      await owner.query('DELETE FROM workspaces WHERE id=$1',[w])
      await owner.query('DELETE FROM users WHERE id=$1',[user])
    }
  })

  it('a workspace with no access-policy row at all is treated as legacy', async () => {
    const user = (await owner.query(`INSERT INTO users(auth_provider,auth_provider_id) VALUES('test',$1) RETURNING id`, [randomUUID()])).rows[0].id
    const w = (await owner.query(`INSERT INTO workspaces(name,purpose,owner_user_id,is_personal) VALUES('No row','test',$1,false) RETURNING id`, [user])).rows[0].id
    try {
      const brain = (await owner.query(`INSERT INTO brain_keys(workspace_id,name,key_hash,key_prefix) VALUES($1,'k',$2,'sk_brain_x') RETURNING id`,[w,randomUUID()])).rows[0].id
      expect((await owner.query('SELECT count(*)::int n FROM workspace_access_policies WHERE workspace_id=$1',[w])).rows[0].n).toBe(0)
      await holder.query('BEGIN')
      await holder.query('SELECT id FROM workspaces WHERE id=$1 FOR UPDATE',[w])
      await owner.query('UPDATE brain_keys SET last_used_at=now() WHERE id=$1',[brain])
      await owner.query(`UPDATE brain_keys SET status='revoked' WHERE id=$1`,[brain])
    } finally {
      await holder.query('ROLLBACK').catch(() => {})
      await owner.query('DELETE FROM workspaces WHERE id=$1',[w])
      await owner.query('DELETE FROM users WHERE id=$1',[user])
    }
  })

  it('a ready workspace still fails a key update fast behind the workspace lock', async () => {
    const user = (await owner.query(`INSERT INTO users(auth_provider,auth_provider_id) VALUES('test',$1) RETURNING id`, [randomUUID()])).rows[0].id
    const w = (await owner.query(`INSERT INTO workspaces(name,purpose,owner_user_id,is_personal) VALUES('Ready','test',$1,false) RETURNING id`, [user])).rows[0].id
    try {
      const brain = (await owner.query(`INSERT INTO brain_keys(workspace_id,name,key_hash,key_prefix) VALUES($1,'k',$2,'sk_brain_x') RETURNING id`,[w,randomUUID()])).rows[0].id
      await owner.query('INSERT INTO workspace_access_policies(workspace_id) VALUES($1) ON CONFLICT(workspace_id) DO NOTHING',[w])
      await owner.query(`UPDATE workspace_access_policies SET setup_state='ready' WHERE workspace_id=$1`,[w])
      expect((await owner.query('SELECT setup_state FROM workspace_access_policies WHERE workspace_id=$1',[w])).rows[0]).toEqual({setup_state:'ready'})
      await holder.query('BEGIN')
      await holder.query('SELECT id FROM workspaces WHERE id=$1 FOR UPDATE',[w])
      await expect(owner.query('UPDATE brain_keys SET last_used_at=now() WHERE id=$1',[brain])).rejects.toMatchObject({ code: '55P03' })
    } finally {
      await holder.query('ROLLBACK').catch(() => {})
      await owner.query('DELETE FROM workspaces WHERE id=$1',[w])
      await owner.query('DELETE FROM users WHERE id=$1',[user])
    }
  })
})

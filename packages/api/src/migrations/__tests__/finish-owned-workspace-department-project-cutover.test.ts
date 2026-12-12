import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { atomicMigrationSql } from '../transaction-sql.js'

const file = '8396_finish_owned_workspace_department_project_cutover.sql'
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const workspace = id(1), otherWorkspace = id(2), owner = id(3), sales = id(4), finance = id(5)
const old = id(6), foreign = id(7)
const assistant = id(31), salesOnly = id(32), departmentOnly = id(33)
let db: PGlite

beforeAll(async () => {
  db = new PGlite()
  await db.exec(`
    CREATE ROLE app_user;
    CREATE ROLE migration_owner NOSUPERUSER NOBYPASSRLS;
    GRANT CREATE ON SCHEMA public TO migration_owner;
    SET ROLE migration_owner;
    CREATE TABLE users(id uuid PRIMARY KEY);
    CREATE TABLE workspaces(id uuid PRIMARY KEY,owner_user_id uuid,department_read_v2 boolean,project_shared_spaces boolean);
    CREATE TABLE workspace_members(workspace_id uuid,user_id uuid,role text);
    CREATE TABLE workspace_groups(id uuid PRIMARY KEY,workspace_id uuid,kind text,status text);
    CREATE TABLE workspace_projects(id uuid PRIMARY KEY,workspace_id uuid,department_id uuid,
      normalized_name text,status text DEFAULT 'active',department_seed_source_project_id uuid,department_browse_enabled boolean DEFAULT false,
      name text,description text,icon text,created_by uuid);
    ALTER TABLE workspace_projects ALTER COLUMN id SET DEFAULT gen_random_uuid();
    CREATE UNIQUE INDEX department_name_uniqueness ON workspace_projects(workspace_id,department_id,normalized_name);
    CREATE TABLE project_shared_scopes(project_id uuid PRIMARY KEY REFERENCES workspace_projects(id) ON DELETE CASCADE,workspace_id uuid,status text,
      revision bigint DEFAULT 1,origin text,created_by uuid);
    CREATE TABLE department_edges(workspace_id uuid,department_id uuid,principal_kind text,user_id uuid,assistant_id uuid,expires_at timestamptz);
    CREATE TABLE department_owners(workspace_id uuid,department_id uuid,user_id uuid);
    CREATE TABLE project_shared_members(workspace_id uuid,project_id uuid REFERENCES project_shared_scopes(project_id) ON DELETE CASCADE,
      principal_kind text,user_id uuid,assistant_id uuid,expires_at timestamptz,origin text,added_by uuid,UNIQUE(project_id,user_id));
    CREATE TABLE project_shared_owners(workspace_id uuid,project_id uuid REFERENCES project_shared_scopes(project_id) ON DELETE CASCADE,user_id uuid,added_by uuid);
    CREATE FUNCTION seed_steward() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      INSERT INTO project_shared_members(workspace_id,project_id,principal_kind,user_id) VALUES(NEW.workspace_id,NEW.project_id,'user',NEW.user_id);
      RETURN NEW;END $$;
    CREATE TRIGGER seed_steward AFTER INSERT ON project_shared_owners FOR EACH ROW EXECUTE FUNCTION seed_steward();
    CREATE FUNCTION project_member_live(p uuid,k text,u uuid) RETURNS boolean LANGUAGE sql AS $$
      SELECT EXISTS(SELECT 1 FROM project_shared_members r WHERE r.project_id=p AND r.principal_kind=k
        AND coalesce(r.user_id,r.assistant_id)=u AND (r.expires_at IS NULL OR r.expires_at>clock_timestamp())) $$;
    CREATE FUNCTION department_clearance_in(k text,u uuid,d uuid) RETURNS text LANGUAGE sql AS $$
      SELECT 'internal' FROM department_edges e WHERE e.department_id=d AND e.principal_kind=k
        AND coalesce(e.user_id,e.assistant_id)=u AND (e.expires_at IS NULL OR e.expires_at>clock_timestamp()) $$;
    CREATE FUNCTION department_project_browse_allows(uuid,uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
    CREATE FUNCTION project_shared_check_principal(uuid,text,uuid,uuid) RETURNS void LANGUAGE plpgsql AS $$ BEGIN RETURN;END $$;
    CREATE TABLE assistants(id uuid PRIMARY KEY,workspace_id uuid,clearance text,compartments text[],team_scope_mode text,project_scope_mode text);
    CREATE TABLE workspace_group_assistants(group_id uuid,assistant_id uuid);
    CREATE TABLE workspace_group_compartment_grants(group_id uuid,compartment_key text);
    ALTER TABLE workspace_groups ADD COLUMN read_all boolean, ADD COLUMN compartment_key text;
    CREATE TABLE workspace_project_members(project_id uuid REFERENCES workspace_projects(id) ON DELETE CASCADE,user_id uuid);
    CREATE TABLE assistant_project_grants(project_id uuid REFERENCES workspace_projects(id) ON DELETE CASCADE,assistant_id uuid);
    CREATE FUNCTION member_operation_scope_allows(uuid,text,text[],boolean) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
    CREATE POLICY workspace_projects_shared_audience ON workspace_projects FOR ALL USING (true);
    CREATE POLICY project_shared_scopes_department_seed_hidden ON project_shared_scopes FOR SELECT USING (true);
    CREATE TABLE tasks(workspace_id uuid,home_kind text,home_id uuid,project_ids uuid[],compartments text[]);
    CREATE TABLE work_links(id uuid PRIMARY KEY,project_id uuid REFERENCES workspace_projects(id) ON DELETE CASCADE);
    CREATE TABLE owned_workspace_project_focus_cleanup(workspace_id uuid PRIMARY KEY,retained_project_chats int,retained_project_tasks int,detached_tasks int);
    CREATE FUNCTION prevent_project_delete() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
    BEGIN
      IF EXISTS (SELECT 1 FROM public.workspaces WHERE id = OLD.workspace_id) THEN
        RAISE EXCEPTION 'Projects archive instead of delete';
      END IF;
      RETURN OLD;
    END $$;
    CREATE TRIGGER workspace_projects_archive_only BEFORE DELETE ON workspace_projects FOR EACH ROW EXECUTE FUNCTION prevent_project_delete();
    INSERT INTO users VALUES ('${owner}');
    INSERT INTO workspaces VALUES ('${workspace}','${owner}',true,true),('${otherWorkspace}','${owner}',true,true);
    INSERT INTO workspace_members VALUES ('${workspace}','${owner}','owner'),('${otherWorkspace}','${owner}','owner');
    INSERT INTO workspace_groups VALUES ('${sales}','${workspace}','team','active'),('${finance}','${workspace}','team','active');
    INSERT INTO workspace_projects(id,workspace_id,normalized_name,name) VALUES
      ('${old}','${workspace}','atlas','Atlas'),('${foreign}','${otherWorkspace}','atlas','Atlas');
    INSERT INTO department_owners VALUES ('${workspace}','${sales}','${owner}'),('${workspace}','${finance}','${owner}');
    INSERT INTO department_edges VALUES ('${workspace}','${sales}','user','${owner}',NULL,NULL),('${workspace}','${finance}','user','${owner}',NULL,NULL);
    INSERT INTO owned_workspace_project_focus_cleanup VALUES ('${workspace}',0,0,1);
  `)
  const shared = await readFile(new URL('../../../migrations/749_project_shared_spaces.sql',import.meta.url),'utf8')
  await db.exec(shared.slice(shared.indexOf('CREATE TABLE public.project_shared_audit_events'),shared.indexOf('-- Immutable receipts')))
  await db.exec(shared.slice(shared.indexOf('CREATE FUNCTION public.project_shared_update_details('),shared.indexOf('-- Archive pauses')).replace('p.normalized_name = lower(v_name)', 'p.normalized_name = lower(v_name) AND p.department_id IS NULL'))
  const personal = await readFile(new URL('../../../migrations/646_personal_web_session_admission.sql',import.meta.url),'utf8')
  await db.exec(personal.slice(personal.indexOf('CREATE FUNCTION personal_web_session_scope_allows('),personal.indexOf('CREATE FUNCTION require_personal_web_session_admission(')))
  for (const name of [file,'8397_native_department_projects.sql','8398_native_department_personal_chat.sql']) {
    await db.exec(`BEGIN; ${atomicMigrationSql(await readFile(new URL(`../../../migrations/${name}`,import.meta.url),'utf8'),name)} COMMIT;`)
  }
})
afterAll(async () => { await db?.close() })

const finish = (expectedOwner = owner) => db.query('SELECT public.finish_owned_workspace_department_project_cutover($1,$2) AS result', [workspace,expectedOwner])

it('does not delete old Projects with missing native destinations, an owner mismatch, or an ordinary DELETE', async () => {
  await expect(finish(id(20))).rejects.toThrow('owned_workspace_project_focus_target_mismatch')
  await expect(finish()).rejects.toThrow('department_project_native_destinations_unavailable')
  await expect(db.query('DELETE FROM workspace_projects WHERE id=$1',[old])).rejects.toThrow('Projects archive instead of delete')
})

it('retires the legacy catalogue only after clearing all live references and enforces single-department projects afterward', async () => {
  await db.exec(`INSERT INTO assistants VALUES('${assistant}','${workspace}','internal',ARRAY['team:${sales}'],'all','assigned');
    INSERT INTO workspace_members VALUES('${workspace}','${salesOnly}','member'),('${workspace}','${departmentOnly}','member');
    INSERT INTO department_edges VALUES ('${workspace}','${sales}','assistant',NULL,'${assistant}',NULL),
      ('${workspace}','${sales}','user','${salesOnly}',NULL,NULL),('${workspace}','${sales}','user','${departmentOnly}',NULL,NULL);
    INSERT INTO workspace_project_members VALUES ('${old}','${salesOnly}');
    INSERT INTO assistant_project_grants VALUES ('${old}','${assistant}');`)
  const provision = () => db.query('SELECT public.provision_owned_workspace_department_projects($1,$2) AS count',[workspace,owner])
  await db.exec('BEGIN')
  try {
    await db.query(`INSERT INTO workspace_projects(id,workspace_id,department_id,normalized_name,name)
      VALUES ($1,$2,$3,'atlas','Atlas')`,[id(30),workspace,sales])
    await expect(provision()).rejects.toThrow('department_project_destination_name_collision')
  } finally { await db.exec('ROLLBACK') }
  await db.query('INSERT INTO work_links VALUES ($1,$2)',[id(20),old])
  await db.exec('BEGIN;')
  expect((await provision()).rows).toEqual([{count:2}])
  await expect(finish()).rejects.toThrow('department_project_cutover_has_reference: public.work_links')
  await db.exec('ROLLBACK;')
  expect((await db.query('SELECT id FROM workspace_projects WHERE workspace_id=$1',[workspace])).rows).toEqual([{id:old}])
  expect((await db.query('SELECT project_id FROM work_links')).rows).toEqual([{project_id:old}])
  await db.exec('DELETE FROM work_links;')
  expect((await provision()).rows).toEqual([{count:2}])
  const dest = (await db.query<{id:string;department_id:string}>(
    'SELECT id,department_id FROM workspace_projects WHERE workspace_id=$1 AND department_id IS NOT NULL ORDER BY department_id',[workspace])).rows
  expect(dest.map(p => p.department_id)).toEqual([sales,finance])
  await db.exec(`INSERT INTO project_shared_scopes(project_id,workspace_id,status) VALUES
    ('${old}','${workspace}','active'),('${foreign}','${otherWorkspace}','active');
    INSERT INTO project_shared_audit_events(workspace_id,project_id,actor_user_id,action,principal_kind,principal_id,before_state,after_state,reason)
      VALUES ('${workspace}','${old}','${owner}','member_set','user','${salesOnly}','{"old":null}','{"new":true}','membership review'),
             ('${workspace}','${old}',NULL,'converted',NULL,NULL,NULL,NULL,NULL),
             ('${otherWorkspace}','${foreign}',NULL,'converted',NULL,NULL,NULL,NULL,NULL);`)
  const liveEvents = () => db.query(`SELECT id AS event_id,workspace_id,project_id,to_jsonb(e) AS event
    FROM project_shared_audit_events e WHERE project_id=$1 ORDER BY id`,[old])
  const expectedEvents = (await liveEvents()).rows
  expect(expectedEvents).toHaveLength(2)
  const archivedEvents = () => db.query('SELECT * FROM owned_workspace_retired_project_audit_events ORDER BY event_id')
  await db.exec(`INSERT INTO tasks VALUES ('${workspace}',NULL,NULL,'{}',ARRAY['project:${old}']);`)
  await expect(finish()).rejects.toThrow('department_project_cutover_has_scope: public.tasks')
  expect((await archivedEvents()).rows).toEqual([])
  expect((await liveEvents()).rows).toEqual(expectedEvents)
  await db.query('DELETE FROM tasks')
  // These bindings have no FK. Test each independently, under the same
  // non-bypass owner that runs retirement (the forced table has no policy).
  await db.exec(`CREATE TABLE workspace_knowledge_sources(workspace_id uuid,binding_project_ids uuid[],binding_compartments text[]);
    CREATE TABLE brain_keys(workspace_id uuid,admitted_project_ids uuid[]);
    CREATE TABLE api_keys(assistant_id uuid,workspace_mcp_consent jsonb);
    CREATE TABLE workflow_runs(workspace_id uuid,execution_authority jsonb);
    CREATE TABLE owned_workspace_task_focus_moves(workspace_id uuid,previous_scope jsonb);
    INSERT INTO owned_workspace_task_focus_moves VALUES ('${workspace}','{"project_ids":["${old}"]}');
    INSERT INTO workspace_knowledge_sources VALUES ('${otherWorkspace}',ARRAY['${foreign}'::uuid],NULL);
    ALTER TABLE workspace_knowledge_sources ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace_knowledge_sources FORCE ROW LEVEL SECURITY;`)
  for (const [table,values,field] of [
    ['workspace_knowledge_sources',`'${workspace}',ARRAY['${old}'::uuid],NULL`,'binding_project_ids'],
    ['workspace_knowledge_sources',`'${workspace}',NULL,ARRAY['project:${old}']`,'binding_compartments'],
    ['brain_keys',`'${workspace}',ARRAY['${old}'::uuid]`,'admitted_project_ids'],
    ['api_keys',`'${assistant}','{"contextProjectId":"${old}"}'`,'workspace_mcp_consent'],
    ['workflow_runs',`'${workspace}','{"projects":{"${old}":"member"}}'`,'execution_authority'],
    ['workflow_runs',`'${workspace}','{"sourceGoal":{"authoringAuthority":{"ceiling":{"compartments":["project:${old}"]}}}}'`,'execution_authority'],
  ]) {
    await db.exec('BEGIN;')
    try {
      if (table==='workspace_knowledge_sources') await db.exec(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`)
      await db.exec(`INSERT INTO ${table} VALUES (${values})`)
      if (table==='workspace_knowledge_sources') await db.exec(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`)
      await expect(finish()).rejects.toThrow(`department_project_cutover_has_scope: public.${table}.${field}`)
    } finally { await db.exec('ROLLBACK;') }
    expect((await db.query('SELECT project_id FROM owned_workspace_retired_project_ids')).rows).toEqual([])
  }
  expect((await finish()).rows).toEqual([{result:{retiredLegacyProjects:1,replayed:false}}])
  expect((await finish()).rows).toEqual([{result:{retiredLegacyProjects:1,replayed:true}}])
  expect((await archivedEvents()).rows).toEqual(expectedEvents)
  expect((await db.query('SELECT project_id FROM project_shared_audit_events')).rows).toEqual([{project_id:foreign}])
  expect((await db.query('SELECT id FROM workspace_projects ORDER BY id')).rows)
    .toEqual([foreign,...dest.map(p=>p.id)].sort().map(id => ({id})))
  expect((await db.query("SELECT relforcerowsecurity FROM pg_class WHERE oid='workspace_knowledge_sources'::regclass")).rows).toEqual([{relforcerowsecurity:true}])
  const salesId = dest[0]!.id
  await expect(db.query("INSERT INTO tasks VALUES($1,NULL,NULL,ARRAY[$2::uuid],ARRAY['project:'||$2::uuid::text])",[workspace,salesId]))
    .rejects.toThrow('department_project_scope_required')
  await db.query("INSERT INTO tasks VALUES($1,NULL,NULL,ARRAY[$2::uuid],ARRAY['project:'||$2::uuid::text,'team:'||$3::uuid::text])",[workspace,salesId,sales])
  await expect(db.query("UPDATE tasks SET project_ids='{}',compartments='{}'")).rejects.toThrow('department_project_scope_required')
  const admits = async (principal: string) => (await db.query('SELECT public.native_department_project_member($1,$2,\'user\',$3) AS ok',[workspace,salesId,principal])).rows
  expect(await admits(owner)).toEqual([{ok:true}])
  expect(await admits(id(22))).toEqual([{ok:false}])
  await db.query("SELECT set_config('app.current_user_id',$1,false)",[salesOnly])
  expect((await db.query('SELECT workspace_uses_department_projects($1) AS mode',[workspace])).rows).toEqual([{mode:true}])
  await expect(db.query('UPDATE workspaces SET project_shared_spaces=false WHERE id=$1',[workspace]))
    .rejects.toThrow('department_project_capability_required')
  expect((await db.query('SELECT project_id FROM workspace_project_members')).rows).toEqual([])
  expect((await db.query('SELECT project_id FROM assistant_project_grants')).rows).toEqual([])
  expect(await admits(salesOnly)).toEqual([{ok:true}])
  expect(await admits(departmentOnly)).toEqual([{ok:false}])
  const admitChat = async (project: string, department: string) => (await db.query(
    'SELECT personal_web_session_scope_allows($1,$2,$3,NULL,$4,$5) AS ok',
    [workspace,salesOnly,assistant,project,[`project:${project}`,`team:${department}`]])).rows
  expect((await db.query(`SELECT current_setting('app.current_user_id',true) AS actor,
    native_department_project_member($1,$2,'assistant',$3) AS assistant,
    native_department_personal_chat_allows($1,$4,$3,NULL,$2,$5) AS native`,
  [workspace,salesId,assistant,salesOnly,[`project:${salesId}`,`team:${sales}`]])).rows)
    .toEqual([{actor:salesOnly,assistant:true,native:true}])
  expect(await admitChat(salesId,sales)).toEqual([{ok:true}])
  expect(await admitChat(salesId,finance)).toEqual([{ok:false}])
  expect(await admitChat(dest[1]!.id,finance)).toEqual([{ok:false}])
  await db.query('DELETE FROM department_edges WHERE assistant_id=$1',[assistant])
  expect(await admitChat(salesId,sales)).toEqual([{ok:false}])
  await expect(db.query("INSERT INTO workspace_projects(id,workspace_id,normalized_name,status) VALUES($1,$2,'other','active')",[id(21),workspace]))
    .rejects.toThrow('department_project_required')
  await expect(db.query("INSERT INTO workspace_projects(id,workspace_id,department_id,normalized_name,status) VALUES($1,$2,$3,'other','active')",[old,workspace,sales]))
    .rejects.toThrow('department_project_required')
})

it('does not grant retirement to the app role', async () => {
  await db.exec('SET ROLE app_user')
  try {
    await expect(finish()).rejects.toThrow('permission denied for function finish_owned_workspace_department_project_cutover')
    await expect(db.query('SELECT event FROM owned_workspace_retired_project_audit_events')).rejects.toThrow('permission denied')
  } finally { await db.exec('RESET ROLE') }
})

it('sets finite transaction-local budgets before taking cutover locks', async () => {
  const runner = await readFile(new URL('../../../scripts/migrate.ts',import.meta.url),'utf8')
  const cutover = runner.slice(runner.indexOf('if (ownedWorkspaceProjectFocus) {'))
  const firstCall = cutover.indexOf('SELECT public.detach_owned_workspace_project_focus')
  expect(firstCall).toBeGreaterThan(0)
  const setup = cutover.slice(0,firstCall)
  expect(setup).toMatch(/client\.query\('BEGIN'\)[\s\S]*client\.query\("SET LOCAL lock_timeout = '5s'"\)/)
  expect(setup).toMatch(/client\.query\('BEGIN'\)[\s\S]*client\.query\("SET LOCAL statement_timeout = '2min'"\)/)
})

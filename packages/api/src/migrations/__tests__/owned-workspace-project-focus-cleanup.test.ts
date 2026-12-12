import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { atomicMigrationSql } from '../transaction-sql.js'

const file = '8394_detach_owned_workspace_project_focus.sql'
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const workspace = id(1), other = id(2), owner = id(3), focus = id(4), shared = id(5), foreignProject = id(6)
const team = `team:${id(7)}`
let db: PGlite

beforeAll(async () => {
  db = new PGlite()
  await db.exec(`
    CREATE ROLE app_user;
    CREATE TABLE users(id uuid PRIMARY KEY);
    CREATE TABLE workspaces(id uuid PRIMARY KEY, owner_user_id uuid, department_read_v2 boolean NOT NULL DEFAULT true);
    CREATE TABLE workspace_members(workspace_id uuid,user_id uuid,role text);
    CREATE TABLE workspace_projects(id uuid PRIMARY KEY,workspace_id uuid,department_id uuid);
    CREATE TABLE project_shared_scopes(workspace_id uuid,project_id uuid);
    CREATE TABLE sessions(id uuid PRIMARY KEY,workspace_id uuid,channel_type text,app_origin text,anchor_kind text,
      anchor_ref uuid,transient boolean,context_project_id uuid,context_compartments text[],context_locked_at timestamptz);
    CREATE TABLE conversation_envelopes(session_id uuid PRIMARY KEY,workspace_id uuid,version bigint,visibility text,
      compartments text[],project_ids uuid[],record_data_revision bigint,record_dirty_from integer);
    CREATE TABLE conversation_settings_transitions(transaction_id xid8,session_id uuid,previous_project_id uuid,next_project_id uuid,
      previous_compartments text[],next_compartments text[],PRIMARY KEY(transaction_id,session_id));
    CREATE TABLE conversation_visibility_audit(session_id uuid,actor_user_id uuid,previous_version bigint,next_version bigint,
      before_envelope jsonb,after_envelope jsonb);
    CREATE TABLE session_legacy_history(session_id uuid PRIMARY KEY,workspace_id uuid);
    CREATE TABLE session_messages(id uuid PRIMARY KEY,session_id uuid,workspace_id uuid,project_ids uuid[],compartments text[],body text);
    CREATE TABLE tasks(id uuid PRIMARY KEY,logical_id uuid,workspace_id uuid,project_ids uuid[],home_kind text,home_id uuid,compartments text[],
      valid_to timestamptz,retracted_at timestamptz,superseded_by uuid,scope_held boolean NOT NULL DEFAULT false,parent_id uuid,
      source_session_id uuid,source_episode_id uuid,scope_version bigint NOT NULL DEFAULT 1,updated_at timestamptz DEFAULT now());
    CREATE TABLE context_scope_reclassification_events(workspace_id uuid,primitive text,row_id text,previous_compartments text[],
      next_compartments text[],previous_project_ids uuid[],next_project_ids uuid[],actor_user_id uuid,reason text,widening boolean);
    CREATE FUNCTION application_scope_source_edges(uuid,text,uuid,text) RETURNS TABLE(kind text,id uuid,version text)
      LANGUAGE sql AS $$ SELECT NULL::text,NULL::uuid,NULL::text WHERE false $$;
    CREATE FUNCTION application_guard_canonical_task_fields() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
    BEGIN
      IF NOT EXISTS(SELECT 1 FROM workspaces w WHERE w.id=NEW.workspace_id) THEN RETURN NEW;END IF;
      IF NEW.home_kind IS DISTINCT FROM OLD.home_kind THEN RAISE EXCEPTION 'canonical task home unavailable'; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER application_guard_canonical_task_fields BEFORE UPDATE ON tasks
      FOR EACH ROW EXECUTE FUNCTION application_guard_canonical_task_fields();
    CREATE FUNCTION scope_descendant_resources(uuid,text,uuid) RETURNS SETOF uuid LANGUAGE sql AS $$ SELECT NULL::uuid WHERE false $$;
    CREATE FUNCTION application_force_native_task_written_field() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
    BEGIN
      IF NOT EXISTS(SELECT 1 FROM workspaces WHERE id=NEW.workspace_id) THEN RETURN NEW;END IF;
      RAISE EXCEPTION 'canonical task field unavailable';
    END $$;
    CREATE FUNCTION application_recheck_native_task_sources() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
    BEGIN
      IF NOT EXISTS(SELECT 1 FROM workspaces w WHERE w.id=NEW.workspace_id) THEN RETURN NULL;END IF;
      RAISE EXCEPTION 'task source authority changed';
    END $$;
    CREATE FUNCTION advance_fixture_task_version() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.scope_version:=OLD.scope_version+1; RETURN NEW; END $$;
    CREATE TRIGGER canonical_scope_version BEFORE UPDATE ON tasks FOR EACH ROW EXECUTE FUNCTION advance_fixture_task_version();
    CREATE TRIGGER zz_application_task_field_project_ids BEFORE UPDATE OF project_ids ON tasks
      FOR EACH ROW EXECUTE FUNCTION application_force_native_task_written_field();
    CREATE CONSTRAINT TRIGGER task_sources AFTER UPDATE ON tasks DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION application_recheck_native_task_sources();
    CREATE FUNCTION scope_review_state_held(text,uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
    CREATE FUNCTION enroll_conversation_legacy_history(uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
    CREATE FUNCTION conversation_authority_state(sid uuid) RETURNS jsonb LANGUAGE sql AS $$
      SELECT jsonb_build_object('contextProjectId',s.context_project_id,'visibility',e.visibility,'compartments',e.compartments,
        'projectIds',e.project_ids) FROM sessions s JOIN conversation_envelopes e ON e.session_id=s.id WHERE s.id=sid $$;
    CREATE FUNCTION guard_focus_change() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF OLD.context_locked_at IS NOT NULL AND NOT EXISTS(SELECT 1 FROM conversation_settings_transitions t
        WHERE t.transaction_id=pg_current_xact_id_if_assigned() AND t.session_id=OLD.id
        AND t.previous_project_id=OLD.context_project_id AND t.next_project_id IS NOT DISTINCT FROM NEW.context_project_id
        AND t.previous_compartments=OLD.context_compartments AND t.next_compartments=NEW.context_compartments)
      THEN RAISE EXCEPTION 'context_locked'; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER guard_focus_change BEFORE UPDATE OF context_project_id ON sessions FOR EACH ROW EXECUTE FUNCTION guard_focus_change();
    INSERT INTO users VALUES ('${owner}');
    INSERT INTO workspaces VALUES ('${workspace}','${owner}'),('${other}','${owner}');
    INSERT INTO workspace_members VALUES ('${workspace}','${owner}','owner'),('${other}','${owner}','owner');
    INSERT INTO workspace_projects(id,workspace_id) VALUES ('${focus}','${workspace}'),('${shared}','${workspace}'),('${foreignProject}','${other}');
    INSERT INTO project_shared_scopes VALUES ('${workspace}','${shared}');
    INSERT INTO sessions VALUES
      ('${id(10)}','${workspace}','web','chat','none',NULL,false,'${focus}',ARRAY['${team}'],now()),
      ('${id(11)}','${workspace}','web','chat','none',NULL,false,'${shared}',ARRAY['project:${shared}','${team}'],now()),
      ('${id(12)}','${workspace}','web','chat','none',NULL,false,'${focus}',ARRAY['${team}'],now()),
      ('${id(13)}','${other}','web','chat','none',NULL,false,'${foreignProject}',ARRAY['${team}'],now()),
      ('${id(14)}','${workspace}','telegram','chat','none',NULL,false,'${focus}',ARRAY['${team}'],now());
    INSERT INTO conversation_envelopes SELECT id,workspace_id,2,'private_by_kind',context_compartments,
      CASE WHEN id='${id(11)}' THEN ARRAY['${shared}']::uuid[] ELSE '{}'::uuid[] END,3,5 FROM sessions;
    UPDATE conversation_envelopes SET visibility='workspace' WHERE session_id='${id(11)}';
    INSERT INTO session_legacy_history VALUES ('${id(12)}','${workspace}');
    INSERT INTO session_messages VALUES ('${id(15)}','${id(11)}','${workspace}',ARRAY['${shared}']::uuid[],ARRAY['project:${shared}','${team}'],'original message');
    INSERT INTO tasks(id,logical_id,workspace_id,project_ids,home_kind,home_id,compartments) VALUES
      ('${id(20)}','${id(20)}','${workspace}',ARRAY['${focus}']::uuid[],NULL,NULL,ARRAY['${team}']),
      ('${id(21)}','${id(21)}','${workspace}',ARRAY['${shared}']::uuid[],'project','${shared}',ARRAY['project:${shared}','${team}']),
      ('${id(22)}','${id(22)}','${other}',ARRAY['${foreignProject}']::uuid[],NULL,NULL,'{}');
    INSERT INTO tasks(id,logical_id,workspace_id,project_ids,home_kind,home_id,compartments,valid_to,superseded_by) VALUES
      ('${id(23)}','${id(21)}','${workspace}',ARRAY['${shared}']::uuid[],'project','${shared}',ARRAY['project:${shared}'],now(),'${id(21)}');
  `)
  for (const name of [file, '8395_detach_owned_workspace_task_focus.sql']) {
    const sql = await readFile(new URL(`../../../migrations/${name}`, import.meta.url), 'utf8')
    await db.exec(`BEGIN; ${atomicMigrationSql(sql, name)} COMMIT;`)
  }
})
afterAll(async () => { await db?.close() })

const cleanup = (actor = owner) => db.query('SELECT public.detach_owned_workspace_project_focus($1,$2) AS result', [workspace,actor])

it('runs once for the selected owned workspace and preserves the conversation audience and history receipts', async () => {
  await expect(cleanup(id(8))).rejects.toThrow('owned_workspace_project_focus_target_mismatch')
  await expect(db.query('UPDATE sessions SET context_project_id=NULL WHERE id=$1', [id(10)])).rejects.toThrow('context_locked')
  const result = { detachedWebChats:2, retainedProjectChats:1, retainedProjectTasks:2, replayed:false }
  expect((await cleanup()).rows).toEqual([{result}])
  expect((await cleanup()).rows).toEqual([{result:{...result,replayed:true}}])
  expect((await db.query('SELECT id,context_project_id FROM sessions ORDER BY id')).rows).toEqual([
    { id:id(10), context_project_id:null }, { id:id(11), context_project_id:null },
    { id:id(12), context_project_id:focus }, { id:id(13), context_project_id:foreignProject },
    { id:id(14), context_project_id:focus },
  ])
  expect((await db.query('SELECT visibility,compartments,project_ids FROM conversation_envelopes WHERE session_id=$1', [id(10)])).rows)
    .toEqual([{visibility:'private_by_kind',compartments:[team],project_ids:[]}])
  expect((await db.query('SELECT visibility,compartments,project_ids FROM conversation_envelopes WHERE session_id=$1', [id(11)])).rows)
    .toEqual([{visibility:'workspace',compartments:[team],project_ids:[]}])
  expect((await db.query('SELECT id,session_id,body,project_ids,compartments FROM session_messages')).rows)
    .toEqual([{id:id(15),session_id:id(11),body:'original message',project_ids:[],compartments:[team]}])
  expect((await db.query('SELECT session_id,actor_user_id FROM conversation_visibility_audit ORDER BY session_id')).rows)
    .toEqual([id(10),id(11)].map(session_id=>({session_id,actor_user_id:owner})))
  expect((await db.query('SELECT count(*)::int AS count FROM conversation_settings_transitions')).rows).toEqual([{count:0}])
})

it('strips legacy Project focus, home and labels without disabling task guards', async () => {
  const tasks = () => db.query('SELECT public.detach_owned_workspace_task_focus($1,$2) AS result', [workspace,owner])
  await expect(db.query("UPDATE tasks SET project_ids='{}' WHERE id=$1", [id(20)])).rejects.toThrow('canonical task field unavailable')
  for (const [ids,home,labels] of [
    [[focus,foreignProject],null,[team]], [[focus],foreignProject,[team]], [[focus],null,[team,`project:${id(88)}`]],
  ] as const) {
    await db.exec('BEGIN')
    try {
      await db.query(`INSERT INTO tasks(id,workspace_id,project_ids,home_kind,home_id,compartments)
        VALUES($1,$2,$3,CASE WHEN $4::uuid IS NULL THEN NULL ELSE 'project' END,$4,$5)`,[id(90),workspace,ids,home,labels])
      await expect(tasks()).rejects.toThrow('owned_workspace_task_unknown_project_scope')
    } finally { await db.exec('ROLLBACK') }
  }
  await db.exec("SET TimeZone='America/New_York'")
  expect((await tasks()).rows).toEqual([{result:{detachedTasks:3,retainedProjectTasks:0,replayed:false}}])
  expect((await tasks()).rows).toEqual([{result:{detachedTasks:3,retainedProjectTasks:0,replayed:true}}])
  expect((await db.query('SELECT id,logical_id,project_ids,home_kind,home_id,compartments,scope_version::text,superseded_by FROM tasks ORDER BY id')).rows).toEqual([
    {id:id(20),logical_id:id(20),project_ids:[],home_kind:null,home_id:null,compartments:[team],scope_version:'2',superseded_by:null},
    {id:id(21),logical_id:id(21),project_ids:[],home_kind:null,home_id:null,compartments:[team],scope_version:'2',superseded_by:null},
    {id:id(22),logical_id:id(22),project_ids:[foreignProject],home_kind:null,home_id:null,compartments:[],scope_version:'1',superseded_by:null},
    {id:id(23),logical_id:id(21),project_ids:[],home_kind:null,home_id:null,compartments:[],scope_version:'2',superseded_by:id(21)},
  ])
  expect((await db.query('SELECT row_id,widening FROM context_scope_reclassification_events ORDER BY row_id')).rows)
    .toEqual([{row_id:id(20),widening:false},{row_id:id(21),widening:true},{row_id:id(23),widening:true}])
  await expect(db.query("UPDATE tasks SET project_ids='{}' WHERE id=$1", [id(22)])).rejects.toThrow('canonical task field unavailable')
})

it('does not expose deployment cleanup via the app role', async () => {
  await db.exec('SET ROLE app_user')
  try { await expect(cleanup()).rejects.toThrow('permission denied for function detach_owned_workspace_project_focus') }
  finally { await db.exec('RESET ROLE') }
})

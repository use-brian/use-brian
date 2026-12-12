import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { atomicMigrationSql } from '../transaction-sql.js'

const file = '8390_move_department_project_files.sql'
const migration = await readFile(new URL(`../../../migrations/${file}`, import.meta.url), 'utf8')
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const workspace = id(1), sales = id(3), finance = id(4), source = id(5), target = id(6), parked = id(7), nobody = id(8)
const original = `project:${source}`, salesLabel = `team:${sales}`, financeLabel = `team:${finance}`
let db: PGlite

beforeAll(async () => {
  db = new PGlite()
  await db.exec(`
    CREATE ROLE app_user;
    CREATE TABLE workspaces (id uuid PRIMARY KEY, department_read_v2 boolean, project_shared_spaces boolean);
    CREATE TABLE workspace_groups (id uuid PRIMARY KEY, workspace_id uuid, kind text, status text, compartment_key text);
    CREATE TABLE workspace_projects (id uuid PRIMARY KEY, workspace_id uuid, department_id uuid,
      department_seed_source_project_id uuid, status text);
    CREATE TABLE project_shared_scopes (project_id uuid PRIMARY KEY, workspace_id uuid, status text);
    CREATE TABLE workspace_files (id uuid PRIMARY KEY, workspace_id uuid, project_ids uuid[], compartments text[],
      valid_to timestamptz, superseded_by uuid, retracted_at timestamptz, scope_held boolean NOT NULL DEFAULT false,
      purpose text NOT NULL DEFAULT 'operational', source text NOT NULL DEFAULT 'user', upload_identity text,
      source_episode_id uuid, created_by_assistant_id uuid, related_ids uuid[] NOT NULL DEFAULT '{}',
      scope_version bigint NOT NULL DEFAULT 1, sensitivity text NOT NULL DEFAULT 'confidential', user_id uuid,
      assistant_id uuid, storage_uri text NOT NULL DEFAULT 'test:original-bytes');
    CREATE TABLE scope_resource_states (workspace_id uuid, resource_kind text, resource_id uuid);
    CREATE TABLE scope_derivations (workspace_id uuid, resource_kind text, resource_id uuid);
    CREATE TABLE context_scope_reclassification_events (
      workspace_id uuid, primitive text, row_id text, previous_compartments text[], next_compartments text[],
      previous_project_ids uuid[], next_project_ids uuid[], actor_user_id uuid, reason text, widening boolean
    );
    CREATE TABLE linked_files (file_id uuid REFERENCES workspace_files(id));
    CREATE TABLE fixture_graph_edges (workspace_id uuid, resource_id uuid, direction text);
    -- Model the native contracts used by the migration. Keep the move itself,
    -- its SQL FK inspection, the row locks and audit writes under test.
    CREATE FUNCTION application_scope_source_edges(w uuid,k text,i uuid,v text) RETURNS SETOF uuid
      LANGUAGE sql AS $$ SELECT resource_id FROM fixture_graph_edges WHERE workspace_id=w AND resource_id=i AND direction='upstream' $$;
    CREATE FUNCTION scope_descendant_resources(w uuid,k text,i uuid) RETURNS SETOF uuid
      LANGUAGE sql AS $$ SELECT resource_id FROM fixture_graph_edges WHERE workspace_id=w AND resource_id=i AND direction='downstream' $$;
    CREATE FUNCTION version_file() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.scope_version := OLD.scope_version+1; RETURN NEW; END; $$;
    CREATE TRIGGER canonical_scope_version BEFORE UPDATE ON workspace_files FOR EACH ROW EXECUTE FUNCTION version_file();

    INSERT INTO workspaces VALUES ('${workspace}',true,true);
    INSERT INTO workspace_groups VALUES ('${sales}','${workspace}','team','active','${salesLabel}'),
      ('${finance}','${workspace}','team','active','${financeLabel}');
    INSERT INTO workspace_projects VALUES
      ('${source}','${workspace}',NULL,NULL,'active'), ('${target}','${workspace}','${sales}','${source}','active'),
      ('${parked}','${workspace}','${finance}','${source}','archived');
    INSERT INTO project_shared_scopes VALUES ('${source}','${workspace}','active'), ('${target}','${workspace}','active'),
      ('${parked}','${workspace}','quarantined');
    INSERT INTO workspace_files (id,workspace_id,project_ids,compartments,upload_identity,user_id,scope_held) VALUES
      ('${id(20)}','${workspace}',ARRAY['${source}']::uuid[],ARRAY['${original}','${salesLabel}'],'upload','${nobody}',false),
      ('${id(21)}','${workspace}',ARRAY['${source}']::uuid[],ARRAY['${original}','${financeLabel}'],'upload',NULL,false),
      ('${id(22)}','${workspace}',ARRAY['${source}']::uuid[],ARRAY['${original}','${salesLabel}','${financeLabel}'],'upload',NULL,false),
      ('${id(23)}','${workspace}',ARRAY['${source}']::uuid[],ARRAY['${original}'],'upload',NULL,false),
      ('${id(24)}','${workspace}',ARRAY['${source}']::uuid[],ARRAY['${original}','${salesLabel}'],'upload',NULL,true),
      ('${id(25)}','${workspace}',ARRAY['${source}']::uuid[],ARRAY['${original}','${salesLabel}'],'upload',NULL,false),
      ('${id(26)}','${workspace}',ARRAY['${source}']::uuid[],ARRAY['${original}','${salesLabel}'],'upload',NULL,false),
      ('${id(27)}','${workspace}',ARRAY['${source}']::uuid[],ARRAY['${original}','${salesLabel}'],'upload',NULL,false),
      ('${id(28)}','${workspace}',ARRAY['${source}']::uuid[],ARRAY['${salesLabel}'],'upload',NULL,false);
    INSERT INTO linked_files VALUES ('${id(25)}');
    INSERT INTO fixture_graph_edges VALUES ('${workspace}','${id(26)}','upstream'), ('${workspace}','${id(27)}','downstream');
  `)
  await db.exec(`BEGIN; ${atomicMigrationSql(migration, file)} COMMIT;`)
})
afterAll(async () => { await db?.close() })

const move = () => db.query<{ count: number }>('SELECT public.move_department_project_files($1,$2) AS count', [workspace,source])

describe('unattended department Project file move', () => {
  it('moves a live eligible file during the upgrade without requiring an actor, and retries are idempotent', async () => {
    expect((await db.query(`SELECT id,project_ids,compartments,scope_version::text,sensitivity,user_id,storage_uri
      FROM workspace_files WHERE id=$1`, [id(20)])).rows).toEqual([{
      id: id(20), project_ids: [target], compartments: [original,salesLabel,`project:${target}`],
      scope_version: '2', sensitivity: 'confidential', user_id: nobody, storage_uri: 'test:original-bytes',
    }])
    expect((await move()).rows).toEqual([{ count: 0 }])
    expect((await db.query('SELECT row_id,actor_user_id,widening,previous_project_ids,next_project_ids FROM context_scope_reclassification_events')).rows)
      .toEqual([{ row_id: id(20), actor_user_id: null, widening: false, previous_project_ids: [source], next_project_ids: [target] }])
  })

  it('does not move parked, unclassified, mixed, held, linked, derived or non-shared files', async () => {
    expect((await db.query('SELECT id FROM workspace_files WHERE project_ids=ARRAY[$1::uuid] ORDER BY id', [source])).rows)
      .toEqual([21,22,23,24,25,26,27,28].map(n => ({ id: id(n) })))
  })

  it('rolls back the file and audit together when a later boundary fails', async () => {
    await db.exec('BEGIN')
    try {
      await db.query("UPDATE workspace_projects SET status='active' WHERE id=$1",[parked])
      await db.query("UPDATE project_shared_scopes SET status='active' WHERE project_id=$1",[parked])
      await db.exec("ALTER TABLE context_scope_reclassification_events ADD CONSTRAINT fixture_reject_move CHECK (row_id <> '"+id(21)+"')")
      await db.exec('SAVEPOINT before_move')
      await expect(move()).rejects.toThrow('fixture_reject_move')
      await db.exec('ROLLBACK TO before_move')
      expect((await db.query('SELECT project_ids,scope_version::text FROM workspace_files WHERE id=$1', [id(21)])).rows)
        .toEqual([{ project_ids: [source], scope_version: '1' }])
    } finally {
      await db.exec('ROLLBACK')
    }
  })

  it('does not expose a new app-user write path', async () => {
    await db.exec('SET ROLE app_user')
    try { await expect(move()).rejects.toThrow('permission denied for function move_department_project_files') }
    finally { await db.exec('RESET ROLE') }
  })
})

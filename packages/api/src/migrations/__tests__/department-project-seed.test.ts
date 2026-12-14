import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { atomicMigrationSql } from '../transaction-sql.js'

const file = '8388_seed_department_projects.sql'
const routingFile = '8389_automatic_project_department_routing.sql'
const migrationSql = async (name: string) => atomicMigrationSql(
  await readFile(new URL(`../../../migrations/${name}`, import.meta.url), 'utf8'), name,
)
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const workspace = id(1), foreign = id(2), sales = id(3), finance = id(4), source = id(9), originalOwner = id(20)
let db: PGlite

beforeAll(async () => {
  db = new PGlite()
  await db.exec(`
    CREATE ROLE app_user;
    CREATE TABLE workspaces (id uuid PRIMARY KEY, department_read_v2 boolean, project_shared_spaces boolean);
    INSERT INTO workspaces VALUES ('${workspace}',true,true), ('${foreign}',true,true);
    CREATE TABLE users(id uuid PRIMARY KEY,name text NOT NULL);
    INSERT INTO users VALUES ('${originalOwner}','Owner'),('${id(22)}','Other'),('${id(23)}','Participant');
    CREATE TABLE workspace_members(workspace_id uuid,user_id uuid,PRIMARY KEY(workspace_id,user_id));
    CREATE TABLE department_edges(workspace_id uuid,department_id uuid,principal_kind text,user_id uuid,expires_at timestamptz);
    CREATE TABLE workspace_groups (workspace_id uuid, id uuid, kind text, status text, PRIMARY KEY(workspace_id,id));
    CREATE TABLE workspace_projects (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), workspace_id uuid NOT NULL, name text NOT NULL, normalized_name text NOT NULL,
      status text NOT NULL DEFAULT 'active', created_by uuid, description text, icon text, entity_id uuid,
      UNIQUE(workspace_id,id), UNIQUE(workspace_id,normalized_name)
    );
    CREATE TABLE project_shared_scopes (project_id uuid PRIMARY KEY REFERENCES workspace_projects(id), workspace_id uuid,
      status text, origin text, created_by uuid);
    CREATE TABLE project_shared_members (project_id uuid,user_id uuid,workspace_id uuid,principal_kind text DEFAULT 'user',expires_at timestamptz);
    CREATE FUNCTION project_member_live(p uuid,k text,u uuid) RETURNS boolean LANGUAGE sql SECURITY DEFINER AS $$
      SELECT EXISTS(SELECT 1 FROM project_shared_members m WHERE m.project_id=p AND m.principal_kind=k AND m.user_id=u
        AND (m.expires_at IS NULL OR m.expires_at>statement_timestamp())) $$;
    CREATE FUNCTION project_shared_audience_allows(uuid,uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
    CREATE FUNCTION department_clearance_in(k text,u uuid,d uuid) RETURNS text LANGUAGE sql SECURITY DEFINER AS $$
      SELECT 'internal'::text FROM department_edges e WHERE e.department_id=d AND e.user_id=u AND e.principal_kind=k
        AND (e.expires_at IS NULL OR e.expires_at>statement_timestamp()) $$;
    CREATE TABLE project_shared_owners (project_id uuid,user_id uuid,workspace_id uuid);
    ALTER TABLE workspace_groups ADD COLUMN compartment_key text;
    CREATE TABLE tasks (id uuid PRIMARY KEY, workspace_id uuid, compartments text[], project_ids uuid[],
      home_kind text, home_id uuid, scope_held boolean NOT NULL DEFAULT false);
    CREATE TABLE workspace_files (id uuid PRIMARY KEY, workspace_id uuid, compartments text[], project_ids uuid[], scope_held boolean);
    CREATE TABLE teamspaces (id uuid PRIMARY KEY, workspace_id uuid, workspace_group_id uuid);
    CREATE TABLE saved_views (id uuid PRIMARY KEY, workspace_id uuid, project_id uuid, shared_project_id uuid, teamspace_id uuid);
    CREATE TABLE sessions (id uuid PRIMARY KEY, workspace_id uuid, context_project_id uuid, context_group_id uuid, context_compartments text[]);
    CREATE TABLE conversation_envelopes (session_id uuid PRIMARY KEY, workspace_id uuid, project_ids uuid[], compartments text[]);
    ALTER TABLE workspace_projects ENABLE ROW LEVEL SECURITY;
    CREATE POLICY legacy_oversight ON workspace_projects FOR ALL USING (true) WITH CHECK (true);
    CREATE POLICY workspace_projects_shared_audience ON workspace_projects AS RESTRICTIVE FOR ALL USING (true) WITH CHECK (true);
    GRANT SELECT,INSERT,UPDATE,DELETE ON workspace_projects TO app_user;
    ALTER TABLE project_shared_scopes ENABLE ROW LEVEL SECURITY;
    CREATE POLICY legacy_scope_oversight ON project_shared_scopes FOR SELECT USING (true);
    GRANT SELECT ON project_shared_scopes TO app_user;

    CREATE FUNCTION public.project_shared_create(p_workspace uuid, p_name text, text, text, uuid[], uuid[])
    RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
    DECLARE v_name text := btrim(p_name); new_project uuid;
    BEGIN
      IF EXISTS (SELECT 1 FROM public.workspace_projects p WHERE p.workspace_id = p_workspace AND p.normalized_name = lower(v_name)) THEN
        RAISE EXCEPTION 'project_name_taken';
      END IF;
      INSERT INTO public.workspace_projects(workspace_id,name,normalized_name) VALUES (p_workspace,v_name,lower(v_name)) RETURNING id INTO new_project;
      RETURN new_project;
    END $$;
    CREATE FUNCTION public.project_shared_update_details(p_project uuid, p_name text, text, text, bigint)
    RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
    DECLARE lk record; v_name text := btrim(p_name);
    BEGIN
      SELECT p.workspace_id INTO lk FROM public.workspace_projects p WHERE p.id=p_project;
      IF EXISTS (SELECT 1 FROM public.workspace_projects p
          WHERE p.workspace_id = lk.workspace_id AND p.normalized_name = lower(v_name) AND p.id <> p_project) THEN
        RAISE EXCEPTION 'project_name_taken';
      END IF;
      UPDATE public.workspace_projects p SET name=v_name,normalized_name=lower(v_name) WHERE p.id=p_project;
      RETURN 1;
    END $$;
    INSERT INTO workspace_groups VALUES
      ('${workspace}','${sales}','team','active'), ('${workspace}','${finance}','team','active'),
      ('${workspace}','${id(5)}','team','archived'), ('${workspace}','${id(6)}','sharing','active'),
      ('${foreign}','${id(7)}','team','active');
    INSERT INTO workspace_projects VALUES
      ('${source}','${workspace}','Atlas','atlas','active','${originalOwner}','Do not copy this','secret-icon','${id(21)}'),
      ('${id(10)}','${workspace}','Archived','archived','archived','${originalOwner}',NULL,NULL,NULL),
      ('${id(11)}','${workspace}','Focus','focus','active','${originalOwner}',NULL,NULL,NULL),
      ('${id(12)}','${workspace}','Quarantined','quarantined','active','${originalOwner}',NULL,NULL,NULL),
      ('${id(13)}','${foreign}','Foreign','foreign','active','${originalOwner}',NULL,NULL,NULL);
    INSERT INTO project_shared_scopes VALUES ('${source}','${workspace}','active','created','${originalOwner}'),
      ('${id(10)}','${workspace}','active','created','${originalOwner}'), ('${id(12)}','${workspace}','quarantined','created','${originalOwner}'),
      ('${id(13)}','${foreign}','active','created','${originalOwner}');
    INSERT INTO project_shared_members (project_id,user_id,workspace_id) VALUES ('${source}','${originalOwner}','${workspace}');
    INSERT INTO workspace_members VALUES ('${workspace}','${originalOwner}'),('${workspace}','${id(22)}');
    INSERT INTO department_edges VALUES ('${workspace}','${sales}','user','${originalOwner}',NULL),
      ('${workspace}','${sales}','user','${id(22)}',NULL);
    INSERT INTO project_shared_owners VALUES ('${source}','${originalOwner}','${workspace}');
    UPDATE workspace_groups SET compartment_key='team:'||id WHERE kind='team';
    INSERT INTO tasks (id,workspace_id,compartments,project_ids,home_kind,home_id,scope_held) VALUES
      ('${id(30)}','${workspace}',ARRAY['team:${sales}','project:${source}'],'{}',NULL,NULL,false),
      ('${id(31)}','${workspace}',ARRAY['project:${source}'],'{}','department','${finance}',false),
      ('${id(32)}','${workspace}',ARRAY['team:${sales}','team:${finance}','project:${source}'],'{}',NULL,NULL,false),
      ('${id(33)}','${workspace}',ARRAY['project:${source}'],'{}',NULL,NULL,false),
      ('${id(34)}','${workspace}',ARRAY['team:${sales}','project:${source}'],'{}',NULL,NULL,true),
      ('${id(35)}','${foreign}',ARRAY['project:${source}'],'{}',NULL,NULL,false);
  `)
  await db.exec(`BEGIN; ${await migrationSql('8386_project_department_migration_preview.sql')};
    SET LOCAL app.department_project_preview_workspace='${workspace}'; ${await migrationSql(file)} COMMIT;`)
  for (const name of [routingFile, '8391_move_department_project_placements.sql']) {
    await db.exec(`BEGIN; ${await migrationSql(name)} COMMIT;`)
  }
})
afterAll(async () => { await db?.close() })

async function seeds() {
  return (await db.query<{ project_id: string; source_id: string; department_id: string; name: string; status: string;
    scope_status: string; description: string | null; icon: string | null; entity_id: string | null }>(`
    SELECT p.id AS project_id,p.department_seed_source_project_id AS source_id,p.department_id,p.name,
      p.status,s.status AS scope_status,p.description,p.icon,p.entity_id
    FROM workspace_projects p JOIN project_shared_scopes s ON s.project_id=p.id
    WHERE p.department_id IS NOT NULL ORDER BY p.department_id`)).rows
}

describe('initial departmental Project seeds', () => {
  it('makes one distinct empty Project for each active department in the source workspace', async () => {
    const rows = await seeds()
    expect(rows.map(({ project_id: _, ...r }) => r)).toEqual([
      { source_id: source, department_id: sales, name: 'Atlas', status: 'archived', scope_status: 'quarantined', description: null, icon: null, entity_id: null },
      { source_id: source, department_id: finance, name: 'Atlas', status: 'archived', scope_status: 'quarantined', description: null, icon: null, entity_id: null },
    ])
    expect(new Set(rows.map(r => r.project_id))).toHaveProperty('size', 2)
    expect((await db.query('SELECT status,description FROM workspace_projects WHERE id=$1', [source])).rows)
      .toEqual([{ status: 'active', description: 'Do not copy this' }])
    for (const table of ['project_shared_members', 'project_shared_owners']) {
      expect((await db.query(`SELECT project_id FROM ${table}`)).rows).toEqual([{ project_id: source }])
    }
  })

  it('hides seeds even from legacy oversight and refuses activation or roster changes', async () => {
    const projectId = (await seeds())[0]!.project_id
    await db.exec('SET ROLE app_user')
    try {
      expect((await db.query('SELECT DISTINCT id FROM workspace_projects WHERE name=$1', ['Atlas'])).rows).toEqual([{ id: source }])
      expect((await db.query('UPDATE workspace_projects SET name=$2 WHERE id=$1 RETURNING id', [projectId, 'Other'])).rows).toEqual([])
      expect((await db.query('SELECT project_id FROM project_shared_scopes WHERE project_id=ANY($1::uuid[])', [[source, projectId]])).rows)
        .toEqual([{ project_id: source }])
    } finally {
      await db.exec('RESET ROLE')
    }
    await expect(db.query("UPDATE workspace_projects SET status='active' WHERE id=$1", [projectId]))
      .rejects.toThrow('workspace_projects_department_seed_parked')
    await expect(db.query("UPDATE project_shared_scopes SET status='active' WHERE project_id=$1", [projectId]))
      .rejects.toThrow('department_project_seed_inactive')
    for (const table of ['project_shared_members', 'project_shared_owners']) {
      await expect(db.query(`INSERT INTO ${table} VALUES ($1,$2)`, [projectId, originalOwner]))
        .rejects.toThrow('department_project_seed_inactive')
    }
  })

  it('routes original resources to the seeded IDs only when stored evidence identifies one department', async () => {
    const newerDepartment = id(8)
    const targets = new Map((await seeds()).map(r => [r.department_id, r.project_id]))
    const preview = (w: string, p: string) => db.query<{ resource_id: string; candidate_project_id: string | null; disposition: string }>(`
      SELECT resource_id,candidate_project_id,disposition
      FROM public.preview_automatic_project_department_routes($1,$2) ORDER BY resource_id`, [w,p])
    await db.exec('BEGIN')
    try {
      await db.query("INSERT INTO workspace_groups VALUES ($1,$2,'team','active','team:'||$2::uuid::text)", [workspace, newerDepartment])
      await db.query(`INSERT INTO tasks (id,workspace_id,compartments,project_ids,scope_held)
        VALUES ($1,$2,$3,'{}',false)`, [id(36), workspace, [`team:${newerDepartment}`, `project:${source}`]])
      const result = await preview(workspace, source)
      expect(result.rows).toEqual([
        { resource_id: id(30), candidate_project_id: targets.get(sales), disposition: 'department_route_candidate' },
        { resource_id: id(31), candidate_project_id: targets.get(finance), disposition: 'department_route_candidate' },
        { resource_id: id(32), candidate_project_id: null, disposition: 'mixed_department_evidence' },
        { resource_id: id(33), candidate_project_id: null, disposition: 'no_department_evidence' },
        { resource_id: id(34), candidate_project_id: null, disposition: 'held' },
        { resource_id: id(36), candidate_project_id: null, disposition: 'no_department_destination' },
      ])
      expect((await preview(foreign, source)).rows).toEqual([])
      expect((await preview(workspace, targets.get(sales)!)).rows).toEqual([])
      expect((await db.query('SELECT compartments FROM tasks WHERE id=$1', [id(30)])).rows)
        .toEqual([{ compartments: [`team:${sales}`, `project:${source}`] }])
    } finally {
      await db.exec('ROLLBACK')
    }
    await db.exec('SET ROLE app_user')
    try {
      await expect(preview(workspace, source)).rejects.toThrow('permission denied for function preview_automatic_project_department_routes')
    } finally {
      await db.exec('RESET ROLE')
    }
  })

  it('moves every evidenced record family in project navigation and leaves canonical rows intact', async () => {
    const target = (await seeds()).find(r => r.department_id === sales)!.project_id
    const move = () => db.query('SELECT public.move_department_project_placements($1,$2) AS count', [workspace,source])
    const placements = (p: string) => db.query(`SELECT resource_kind,resource_id,destination_project_id
      FROM public.read_department_project_placements($1,$2) ORDER BY resource_id`, [workspace,p])
    expect((await move()).rows).toEqual([{ count: 0 }])
    expect((await placements(source)).rows).toEqual([])
    await db.exec('BEGIN')
    try {
      // Test the move under the active destination contract. 8388's parked
      // guards are intentionally still installed in the shipped migration.
      await db.exec(`ALTER TABLE workspace_projects DROP CONSTRAINT workspace_projects_department_seed_parked;
        ALTER TABLE project_shared_scopes DISABLE TRIGGER project_shared_scopes_department_seed_parked;
        UPDATE workspace_projects SET status='active' WHERE id='${target}';
        UPDATE project_shared_scopes SET status='active' WHERE project_id='${target}';
        INSERT INTO teamspaces VALUES ('${id(40)}','${workspace}','${sales}');
        INSERT INTO saved_views VALUES ('${id(41)}','${workspace}','${source}',NULL,'${id(40)}');
        INSERT INTO sessions VALUES ('${id(42)}','${workspace}','${source}','${sales}',ARRAY['team:${sales}']);
        INSERT INTO conversation_envelopes VALUES ('${id(42)}','${workspace}',ARRAY['${source}']::uuid[],ARRAY['team:${sales}']);
        INSERT INTO workspace_files VALUES ('${id(43)}','${workspace}',ARRAY['team:${sales}'],ARRAY['${source}']::uuid[],false);`)
      expect((await move()).rows).toEqual([{ count: 4 }])
      expect((await move()).rows).toEqual([{ count: 0 }])
      const expected = ['task','page','conversation','workspace_file'].map((resource_kind,i) => ({
        resource_kind, resource_id: id([30,41,42,43][i]!), destination_project_id: target,
      }))
      expect((await placements(source)).rows).toEqual(expected)
      expect((await placements(target)).rows).toEqual(expected)
      expect((await db.query('SELECT context_project_id FROM sessions WHERE id=$1', [id(42)])).rows)
        .toEqual([{ context_project_id: source }])
      await db.query('UPDATE teamspaces SET workspace_group_id=$1 WHERE id=$2', [finance,id(40)])
      expect((await placements(target)).rows).toEqual(expected.filter(r => r.resource_kind !== 'page'))
      await db.exec('SAVEPOINT before_app_read; SET LOCAL ROLE app_user')
      try { await expect(placements(target)).rejects.toThrow('permission denied for function read_department_project_placements') }
      finally { await db.exec('ROLLBACK TO before_app_read') }
    } finally { await db.exec('ROLLBACK') }
  })

  it('automatically cuts over browsing and checks both rosters without enabling native writes', async () => {
    const target = (await seeds()).find(r => r.department_id === sales)!.project_id
    await db.exec('BEGIN')
    try {
      await db.exec(await migrationSql('8392_activate_department_project_navigation.sql'))
      expect((await db.query('SELECT resource_id,destination_project_id FROM department_project_placements ORDER BY resource_id')).rows)
        .toEqual([{ resource_id: id(30), destination_project_id: target },
          { resource_id: id(31), destination_project_id: (await seeds()).find(r => r.department_id === finance)!.project_id }])
      const visible = async (actor: string) => {
        await db.exec('SET LOCAL ROLE app_user')
        try {
          await db.query("SELECT set_config('app.current_user_id',$1,true)", [actor])
          const rows = (await db.query('SELECT id FROM workspace_projects WHERE id=$1', [target])).rows
          expect((await db.query("UPDATE workspace_projects SET name='changed' WHERE id=$1 RETURNING id",[target])).rows).toEqual([])
          return rows
        } finally { await db.exec('RESET ROLE') }
      }
      expect(await visible(originalOwner)).toEqual([{ id: target }])
      expect(await visible(id(22))).toEqual([])
      await db.query('DELETE FROM department_edges WHERE user_id=$1', [originalOwner])
      expect(await visible(originalOwner)).toEqual([])
      expect((await seeds()).find(r => r.project_id === target)?.scope_status).toBe('quarantined')
    } finally {
      await db.exec('ROLLBACK')
    }
  })

  it('lets the migrated Project owner edit the roster only within the original live audience', async () => {
    const target = (await seeds()).find(r => r.department_id === sales)!.project_id
    const participant = id(23)
    await db.exec('BEGIN')
    try {
      await db.query('INSERT INTO workspace_members VALUES($1,$2)',[workspace,participant])
      await db.query("INSERT INTO project_shared_members(project_id,user_id,workspace_id) VALUES($1,$2,$3)",[source,participant,workspace])
      await db.query("INSERT INTO department_edges VALUES($1,$2,'user',$3,NULL)",[workspace,sales,participant])
      await db.exec(await migrationSql('8392_activate_department_project_navigation.sql'))
      await db.exec(await migrationSql('8393_manage_department_project_roster.sql'))
      const identity = async (user: string) => {
        await db.exec('SET LOCAL ROLE app_user')
        await db.query("SELECT set_config('app.current_user_id',$1,true)",[user])
      }
      const roster = async () => (await db.query<{ roster: unknown }>(
        'SELECT public.read_department_project_roster($1,$2) AS roster',[workspace,target])).rows[0]!.roster
      const update = async (member: string, add: boolean) => (await db.query<{ result: string }>(
        'SELECT public.set_department_project_roster_member($1,$2,$3,$4) AS result',[workspace,target,member,add])).rows[0]!.result
      await identity(participant)
      expect(await roster()).toEqual({ canManage:false, eligible:[], members:[{userId:originalOwner,name:'Owner'},{userId:participant,name:'Participant'}] })
      expect(await update(originalOwner,false)).toBe('forbidden')
      await identity(originalOwner)
      expect(await update(id(22),true)).toBe('invalid_member') // Department only.
      expect(await update(originalOwner,false)).toBe('invalid_member') // Prevent self-lockout.
      expect(await update(participant,false)).toBe('ok')
      expect(await roster()).toEqual({ canManage:true, eligible:[{userId:participant,name:'Participant'}], members:[{userId:originalOwner,name:'Owner'}] })
      await identity(participant)
      expect(await roster()).toBeNull()
      expect(await update(participant,true)).toBe('not_found')
      await identity(originalOwner)
      expect(await update(participant,true)).toBe('ok')
      expect(await update(participant,true)).toBe('ok') // Idempotent; no second audit row.
      await db.exec('RESET ROLE')
      expect((await db.query('SELECT added,target_user_id FROM department_project_roster_events ORDER BY added')).rows)
        .toEqual([{added:false,target_user_id:participant},{added:true,target_user_id:participant}])
    } finally {
      await db.exec('ROLLBACK')
    }
  })

  it('keeps legacy uniqueness and conflict checks independent from the seeds', async () => {
    await db.exec('BEGIN')
    try {
      const create = () => db.query("SELECT project_shared_create($1,'Atlas',NULL,NULL,NULL,NULL) AS id", [workspace])
      await db.exec('SAVEPOINT duplicate')
      await expect(create()).rejects.toThrow('project_name_taken')
      await db.exec('ROLLBACK TO duplicate')
      await db.query("SELECT project_shared_update_details($1,'Original Atlas',NULL,NULL,NULL)", [source])
      await db.query("SELECT project_shared_update_details($1,'Atlas',NULL,NULL,NULL)", [source])
      expect((await db.query('SELECT name FROM workspace_projects WHERE id=$1', [source])).rows).toEqual([{ name: 'Atlas' }])
      await db.query("SELECT project_shared_update_details($1,'Original Atlas',NULL,NULL,NULL)", [source])
      expect((await create()).rows).toHaveLength(1)
      expect((await seeds()).filter(r => r.source_id === source).map(r => r.name)).toEqual(['Atlas', 'Atlas'])
    } finally {
      await db.exec('ROLLBACK')
    }
  })
})

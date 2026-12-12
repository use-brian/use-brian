import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { atomicMigrationSql } from '../transaction-sql.js'

const file = '8386_project_department_migration_preview.sql'
const planFile = '8387_project_department_split_plans.sql'
const loadMigration = (name: string) => readFile(new URL(`../../../migrations/${name}`, import.meta.url), 'utf8')
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const [workspace, foreignWorkspace, project, foreignProject, sales, finance, archived, unknown] =
  [1, 2, 3, 4, 5, 6, 7, 8].map(id) as [string, string, string, string, string, string, string, string]
let db: PGlite

function preview(w = workspace, p = project) {
  return db.query<{ resource_kind: string; resource_id: string; department_ids: string[]; disposition: string }>(
    'SELECT * FROM public.preview_project_department_migration($1, $2) ORDER BY resource_id', [w, p],
  )
}

beforeAll(async () => {
  db = new PGlite()
  await db.exec(`
    CREATE ROLE app_user;
    CREATE TABLE public.users (id uuid PRIMARY KEY);
    CREATE TABLE public.workspaces (id uuid PRIMARY KEY, department_read_v2 boolean, project_shared_spaces boolean);
    CREATE TABLE public.workspace_members (workspace_id uuid, user_id uuid, role text);
    CREATE TABLE public.workspace_projects (id uuid PRIMARY KEY, workspace_id uuid NOT NULL,
      name text DEFAULT 'Atlas', status text DEFAULT 'active', UNIQUE(workspace_id,id));
    CREATE TABLE public.workspace_groups (id uuid PRIMARY KEY, workspace_id uuid, kind text, status text,
      compartment_key text, name text DEFAULT 'Department');
    CREATE TABLE public.project_shared_scopes (workspace_id uuid, project_id uuid, revision bigint, status text);
    CREATE TABLE public.project_shared_members (workspace_id uuid, project_id uuid, principal_kind text,
      user_id uuid, assistant_id uuid, expires_at timestamptz);
    CREATE TABLE public.department_edges (workspace_id uuid, department_id uuid, principal_kind text,
      user_id uuid, assistant_id uuid, expires_at timestamptz, clearance text NOT NULL DEFAULT 'internal');
    CREATE TABLE public.tasks (id uuid PRIMARY KEY, workspace_id uuid, compartments text[], project_ids uuid[], home_kind text, home_id uuid, scope_held boolean NOT NULL DEFAULT false);
    CREATE TABLE public.workspace_files (id uuid PRIMARY KEY, workspace_id uuid, compartments text[], project_ids uuid[], scope_held boolean NOT NULL DEFAULT false);
    CREATE TABLE public.teamspaces (id uuid PRIMARY KEY, workspace_id uuid, workspace_group_id uuid);
    CREATE TABLE public.saved_views (id uuid PRIMARY KEY, workspace_id uuid, project_id uuid, shared_project_id uuid, teamspace_id uuid);
    CREATE TABLE public.sessions (id uuid PRIMARY KEY, workspace_id uuid, context_project_id uuid, context_group_id uuid, context_compartments text[]);
    CREATE TABLE public.conversation_envelopes (session_id uuid PRIMARY KEY, workspace_id uuid, project_ids uuid[], compartments text[]);
    ALTER TABLE public.tasks ENABLE ROW LEVEL SECURITY;
    GRANT SELECT ON ALL TABLES IN SCHEMA public TO app_user;
    INSERT INTO public.users VALUES ('${id(80)}'), ('${id(81)}');
    INSERT INTO public.workspaces VALUES ('${workspace}', true, true), ('${foreignWorkspace}', true, true);
    INSERT INTO public.workspace_members VALUES ('${workspace}', '${id(80)}', 'owner'), ('${workspace}', '${id(81)}', 'admin');
    INSERT INTO public.workspace_projects VALUES ('${project}', '${workspace}'), ('${foreignProject}', '${foreignWorkspace}');
    INSERT INTO public.project_shared_scopes VALUES ('${workspace}', '${project}', 10, 'active');
    INSERT INTO public.project_shared_members VALUES
      ('${workspace}', '${project}', 'user', '${id(80)}', NULL, NULL),
      ('${workspace}', '${project}', 'user', '${id(81)}', NULL, NULL),
      ('${workspace}', '${project}', 'assistant', NULL, '${id(82)}', '2100-01-01T00:00:00Z');
    INSERT INTO public.department_edges VALUES
      ('${workspace}', '${sales}', 'user', '${id(80)}', NULL, NULL),
      ('${workspace}', '${finance}', 'user', '${id(81)}', NULL, '2000-01-01T00:00:00Z'),
      ('${workspace}', '${finance}', 'assistant', NULL, '${id(82)}', '2099-01-01T00:00:00Z');
    INSERT INTO public.workspace_groups VALUES
      ('${sales}', '${workspace}', 'team', 'active', 'team:${sales}'),
      ('${finance}', '${workspace}', 'team', 'active', 'team:${finance}'),
      ('${archived}', '${workspace}', 'team', 'archived', 'team:${archived}'),
      ('${unknown}', '${foreignWorkspace}', 'team', 'active', 'team:${unknown}');
    INSERT INTO public.tasks VALUES
      ('${id(10)}', '${workspace}', ARRAY['team:${sales}','project:${project}'], '{}', 'department', '${sales}', false),
      ('${id(11)}', '${workspace}', ARRAY['team:${finance}'], ARRAY['${project}']::uuid[], 'department', '${sales}', false),
      ('${id(12)}', '${workspace}', '{}', '{}', 'project', '${project}', false),
      ('${id(13)}', '${workspace}', ARRAY['team:${sales}'], ARRAY['${project}']::uuid[], NULL, NULL, true),
      ('${id(14)}', '${workspace}', ARRAY['team:${unknown}'], ARRAY['${project}']::uuid[], NULL, NULL, false),
      ('${id(15)}', '${workspace}', ARRAY['team:${archived}'], ARRAY['${project}']::uuid[], NULL, NULL, false),
      ('${id(16)}', '${foreignWorkspace}', ARRAY['team:${sales}'], ARRAY['${project}']::uuid[], NULL, NULL, false);
    INSERT INTO public.workspace_files VALUES
      ('${id(20)}', '${workspace}', '{}', ARRAY['${project}','${foreignProject}']::uuid[], false),
      ('${id(21)}', '${workspace}', ARRAY['team:${finance}', 'project:${project}'], '{}', false);
    INSERT INTO public.teamspaces VALUES ('${id(9)}', '${workspace}', '${finance}');
    INSERT INTO public.saved_views VALUES
      ('${id(30)}', '${workspace}', '${project}', NULL, '${id(9)}'),
      ('${id(31)}', '${workspace}', NULL, '${project}', NULL);
    INSERT INTO public.sessions VALUES
      ('${id(40)}', '${workspace}', '${project}', '${sales}', ARRAY['team:${sales}']),
      ('${id(41)}', '${workspace}', '${project}', '${sales}', ARRAY['team:${sales}']),
      ('${id(42)}', '${workspace}', NULL, NULL, NULL);
    INSERT INTO public.conversation_envelopes VALUES
      ('${id(40)}', '${workspace}', ARRAY['${project}']::uuid[], ARRAY['team:${finance}']),
      ('${id(42)}', '${workspace}', ARRAY['${project}']::uuid[], ARRAY['team:${finance}']);
  `)
  for (const name of [file, planFile]) await db.exec(atomicMigrationSql(await loadMigration(name), name))
})
afterAll(async () => { await db?.close() })

describe('project department migration preview', () => {
  it('reports placement and scope evidence without rewriting any source rows', async () => {
    await db.exec('BEGIN READ ONLY')
    try {
      const { rows } = await preview()
      expect(rows.map(r => [r.resource_id, r.resource_kind, r.department_ids, r.disposition])).toEqual([
        [id(10), 'task', [sales], 'single_department_candidate'],
        [id(11), 'task', [sales, finance], 'mixed_department_evidence'],
        [id(12), 'task', [], 'no_department_evidence'],
        [id(13), 'task', [sales], 'held'],
        [id(14), 'task', [], 'unverified_scope'],
        [id(15), 'task', [archived], 'inactive_department'],
        [id(20), 'workspace_file', [], 'other_project_requirement'],
        [id(21), 'workspace_file', [finance], 'single_department_candidate'],
        [id(30), 'page', [finance], 'single_department_candidate'],
        [id(31), 'page', [], 'no_department_evidence'],
        [id(40), 'conversation', [sales, finance], 'mixed_department_evidence'],
        [id(41), 'conversation', [sales], 'unverified_scope'],
        [id(42), 'conversation', [finance], 'single_department_candidate'],
      ])
      expect((await preview(foreignWorkspace, project)).rows).toEqual([])
      expect((await preview(workspace, foreignProject)).rows).toEqual([])
    } finally {
      await db.exec('ROLLBACK')
    }
  })

  it('is not callable by the app role and fails rather than showing a partial RLS inventory', async () => {
    await db.exec('SET ROLE app_user')
    try {
      await expect(preview()).rejects.toThrow('permission denied for function preview_project_department_migration')
      await expect(prepare()).rejects.toThrow('permission denied for function prepare_project_department_split')
      await expect(stage('0'.repeat(64))).rejects.toThrow('permission denied for function stage_project_department_split')
    } finally {
      await db.exec('RESET ROLE')
    }
    await db.exec('GRANT EXECUTE ON FUNCTION public.preview_project_department_migration(uuid, uuid) TO app_user; SET ROLE app_user')
    try {
      await expect(preview()).rejects.toThrow('query would be affected by row-level security policy for table "tasks"')
    } finally {
      await db.exec('RESET ROLE; REVOKE EXECUTE ON FUNCTION public.preview_project_department_migration(uuid, uuid) FROM app_user')
    }
  })
})

type Evidence = {
  destinations: Array<{ departmentId: string; projectName: string; eligibleRoster: unknown[] }>
  resources: Array<{ id: string; candidateDepartmentId: string | null }>
}
const plan = id(90)
async function prepare(departments = [sales, finance]) {
  return (await db.query<{ evidence: Evidence; evidence_digest: string }>(
    'SELECT * FROM public.prepare_project_department_split($1, $2, $3)', [workspace, project, departments],
  )).rows[0]!
}
function stage(digest: string, reviewer = id(80), planId = plan) {
  return db.query('SELECT public.stage_project_department_split($1, $2, $3, $4, $5, $6, $7) AS id',
    [workspace, project, planId, reviewer, [finance, sales], digest, 'Reviewed split destinations'])
}

describe('reviewed project split plans', () => {
  it('pins explicit destinations and live roster intersections without guessing an assignment', async () => {
    const { evidence, evidence_digest: digest } = await prepare()
    expect((await prepare([finance, sales])).evidence_digest).toBe(digest)
    expect(evidence.destinations).toEqual([
      { departmentId: sales, departmentName: 'Department', projectName: 'Atlas',
        eligibleRoster: [{ kind: 'user', principalId: id(80), departmentClearance: 'internal', expiresAtEpochSeconds: null }] },
      { departmentId: finance, departmentName: 'Department', projectName: 'Atlas',
        eligibleRoster: [{ kind: 'assistant', principalId: id(82), departmentClearance: 'internal', expiresAtEpochSeconds: Date.UTC(2099, 0, 1) / 1000 }] },
    ])
    expect(evidence.resources.find(r => r.id === id(10))?.candidateDepartmentId).toBe(sales)
    expect(evidence.resources.find(r => r.id === id(11))?.candidateDepartmentId).toBeNull()
    expect(evidence.resources.find(r => r.id === id(12))?.candidateDepartmentId).toBeNull()
    await expect(prepare([sales, sales])).rejects.toThrow('project_department_split_invalid_selection')
    for (const outside of [archived, unknown]) {
      await expect(prepare([outside])).rejects.toThrow('project_department_split_destination_unavailable')
    }
  })

  it('refuses non-owner reviews and drift; successful staging and retries never create live projects', async () => {
    const { evidence_digest: digest } = await prepare()
    await expect(stage(digest, id(81))).rejects.toThrow('project_department_split_workspace_owner_required')
    await db.exec(`UPDATE public.department_edges SET clearance = 'public' WHERE department_id = '${sales}'`)
    await expect(stage(digest)).rejects.toThrow('project_department_split_preview_changed')
    const { evidence_digest: fresh } = await prepare()
    expect((await stage(fresh)).rows).toEqual([{ id: plan }])
    const readSaved = () => db.query<{ destinations: Array<{ projectId: string }> }>(
      'SELECT destinations FROM public.project_department_split_plans WHERE id = $1', [plan],
    )
    const beforeRetry = await readSaved()
    expect(beforeRetry.rows[0]?.destinations).toHaveLength(2)
    expect((await stage(fresh)).rows).toEqual([{ id: plan }])
    expect((await readSaved()).rows).toEqual(beforeRetry.rows)
    await expect(stage(digest)).rejects.toThrow('project_department_split_plan_conflict')
    expect((await db.query('SELECT id FROM public.workspace_projects ORDER BY id')).rows)
      .toEqual([{ id: project }, { id: foreignProject }])
  })
})

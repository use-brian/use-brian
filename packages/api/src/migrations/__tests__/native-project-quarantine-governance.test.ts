import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'
import { expect, it } from 'vitest'

it('only preflights a quarantined native project for its permanent department / workspace owner', async () => {
  const migration = await readFile(new URL('../../../migrations/8397_native_department_projects.sql', import.meta.url), 'utf8')
  const db = new PGlite()
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12,'0')}`
  const [w,p,g,u] = [1,2,3,4].map(id)
  try {
    await db.exec(`CREATE ROLE app_user;
      CREATE TABLE workspace_projects(id uuid,workspace_id uuid,department_id uuid,department_seed_source_project_id uuid);
      CREATE TABLE workspaces(id uuid,department_read_v2 boolean,project_shared_spaces boolean);
      CREATE TABLE project_shared_scopes(project_id uuid,workspace_id uuid,status text);
      CREATE TABLE workspace_members(user_id uuid,workspace_id uuid,role text);
      CREATE TABLE workspace_groups(id uuid,workspace_id uuid,kind text,status text);
      CREATE TABLE department_edges(workspace_id uuid,department_id uuid,principal_kind text,user_id uuid,expires_at timestamptz);
      INSERT INTO workspace_projects VALUES ('${p}','${w}','${g}',null);
      INSERT INTO workspaces VALUES ('${w}',true,true);
      INSERT INTO project_shared_scopes VALUES ('${p}','${w}','quarantined');
      INSERT INTO workspace_members VALUES ('${u}','${w}','owner');
      INSERT INTO workspace_groups VALUES ('${g}','${w}','team','active');
      INSERT INTO department_edges VALUES ('${w}','${g}','user','${u}',null);
      ${migration.slice(migration.indexOf('CREATE FUNCTION public.native_project_quarantine_governance'),migration.indexOf('-- Keep the shared Project commands'))}
      SET ROLE app_user; SET app.current_user_id='${u}'`)
    const check = async (workspace = w) => (await db.query<{ok:boolean}>('SELECT native_project_quarantine_governance($1,$2) AS ok',[workspace,p])).rows[0].ok
    expect(await check()).toBe(true)
    expect(await check(id(5))).toBe(false)
    await expect(db.query('SELECT * FROM project_shared_scopes')).rejects.toThrow(/permission denied/)
    await db.exec(`SET app.v2_assistant_id='${id(6)}'`)
    expect(await check()).toBe(false)
    await db.exec(`RESET app.v2_assistant_id; SET app.current_user_id='${id(7)}'`)
    expect(await check()).toBe(false)
    await db.exec(`RESET ROLE; SET app.current_user_id='${u}'; UPDATE project_shared_scopes SET status='active'`)
    expect(await check()).toBe(false)
    await db.exec(`UPDATE project_shared_scopes SET status='quarantined'; UPDATE workspace_members SET role='admin'`)
    expect(await check()).toBe(false)
    await db.exec(`UPDATE workspace_members SET role='owner'; UPDATE department_edges SET expires_at=now()+interval '1 day'`)
    expect(await check()).toBe(false)
    await db.exec('DELETE FROM department_edges')
    expect(await check()).toBe(false)
  } finally { await db.close() }
})

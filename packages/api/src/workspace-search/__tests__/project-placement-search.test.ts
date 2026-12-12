import { PGlite } from '@electric-sql/pglite'
import { expect, it, vi } from 'vitest'
import { PROJECT_COUNT_SOURCE_SQL } from '../adapters.js'

vi.mock('../office-projection.js', () => ({ OFFICE_SEARCH_REVISION: '1' }))
vi.mock('../database.js', () => ({ searchDatabase: {} }))
vi.mock('../../db/conversation-visibility.js', () => ({ conversationReadersActive: () => false }))

it('uses the migrated Project placement without substituting it for canonical access', async () => {
  const db = new PGlite()
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
  const workspace = id(1), source = id(2), target = id(3), actor = id(4), other = id(5)
  try {
    await db.exec(`CREATE TABLE tasks (id uuid PRIMARY KEY, workspace_id uuid, project_ids uuid[],
      user_id uuid, sensitivity text DEFAULT 'internal', compartments text[] DEFAULT '{}', valid_from timestamptz DEFAULT now(),
      retracted_at timestamptz, valid_to timestamptz);
      CREATE FUNCTION sensitivity_rank(text) RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT array_position(ARRAY['public','internal','confidential'], $1) $$;
      CREATE FUNCTION department_read_grants() RETURNS uuid LANGUAGE sql AS $$ SELECT current_setting('app.test_actor')::uuid $$;
      CREATE FUNCTION department_row_allows(actor uuid,w uuid,s text, c text[],own uuid) RETURNS boolean
        LANGUAGE sql AS $$ SELECT own IS NULL OR own=actor $$;
      INSERT INTO tasks (id,workspace_id,project_ids,user_id) VALUES
        ('${id(6)}','${workspace}',ARRAY['${source}']::uuid[],'${actor}'),
        ('${id(7)}','${workspace}',ARRAY['${source}']::uuid[],'${other}'),
        ('${id(8)}','${workspace}',ARRAY['${source}']::uuid[],NULL);`)
    await db.query("SELECT set_config('app.test_actor',$1,false)", [actor])
    const placement = [6,7].map(n => ({ resource_kind:'task', resource_id:id(n), destination_project_id:target, department_clearance:'internal' }))
    const count = async (requested: string) => (await db.query(`WITH project_placements AS (
      SELECT * FROM jsonb_to_recordset($2::jsonb) AS p(resource_kind text,resource_id uuid,destination_project_id uuid,department_clearance text)
    ) SELECT count(*)::int AS count FROM (${PROJECT_COUNT_SOURCE_SQL.tasks}) visible`, [workspace,JSON.stringify(placement),requested])).rows
    expect(await count(target)).toEqual([{ count: 1 }])
    expect(await count(source)).toEqual([{ count: 1 }])
  } finally {
    await db.close()
  }
}, 20_000)

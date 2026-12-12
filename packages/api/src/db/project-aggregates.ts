/** Project counts and records under canonical current-member policy. [COMP:api/project-aggregates] */
import { query, queryWithRLS } from './client.js'
import { currentProjectCountSource, currentProjectSearchSource } from '../workspace-search/adapters.js'
import type { WorkspaceSearchFamily, WorkspaceSearchTarget } from '@use-brian/shared'

// Reuse each resource's canonical authorized projection instead of applying a
// brain-row predicate to tables with different visibility columns. Counts omit
// payload projection entirely; source predicates apply Project scope directly.
const SOURCES: Array<{ label: string; family: WorkspaceSearchFamily; prefix: string }> = [
  { label: 'memories', family: 'knowledge', prefix: 'memory' },
  { label: 'tasks', family: 'tasks', prefix: 'task' },
  { label: 'files', family: 'files', prefix: 'file' },
  { label: 'entities', family: 'records', prefix: 'entity' },
  { label: 'knowledge', family: 'knowledge', prefix: 'knowledge' },
  { label: 'recordings', family: 'files', prefix: 'recording' },
  { label: 'office', family: 'office', prefix: 'office' },
  { label: 'pages', family: 'pages', prefix: 'page' },
  { label: 'workflows', family: 'workflows', prefix: 'workflow' },
]

const COUNTS_SQL = [
  ...SOURCES.map(source => `SELECT '${source.label}' AS label, count(*)::text AS count
    FROM (${currentProjectCountSource(source.family)}) visible
    WHERE visible.source = '${source.prefix}'`),
  `SELECT 'episodes' AS label, count(*)::text AS count FROM episodes e
    WHERE e.workspace_id=$1 AND $3::uuid = ANY(e.project_ids)
      AND NOT e.scope_held
      AND department_row_allows((SELECT department_read_grants()),e.workspace_id,e.sensitivity,e.compartments,e.user_id)`,
  `SELECT 'goals' AS label, count(*)::text AS count FROM goals g
    WHERE g.workspace_id=$1 AND g.context_project_id=$3::uuid
      AND department_row_allows((SELECT department_read_grants()),g.workspace_id,'internal',
        ARRAY(SELECT d.compartment_key FROM workspace_groups d WHERE d.id=g.context_group_id
          AND d.workspace_id=g.workspace_id AND d.compartment_key IS NOT NULL),NULL::uuid)`,
].join(' UNION ALL ')

// This owner query returns placement metadata only and never returns it to
// the caller. All payloads and counts still come from app-role native reads.
async function projectPlacements(workspaceId: string, projectId: string) {
  return (await query(`SELECT resource_kind,resource_id,destination_project_id
    FROM public.read_department_project_placements($1,$2)`, [workspaceId, projectId])).rows
}

const placementCte = (parameter: number) => `project_placements AS MATERIALIZED (
  SELECT placement.*, CASE WHEN dest.department_id IS NULL THEN NULL
      ELSE department_clearance_in('user',$2::uuid,dest.department_id) END AS department_clearance
  FROM jsonb_to_recordset($${parameter}::jsonb)
    AS placement(resource_kind text,resource_id uuid,destination_project_id uuid)
  JOIN workspace_projects dest ON dest.workspace_id=$1 AND dest.id=placement.destination_project_id
  WHERE EXISTS (SELECT 1 FROM workspace_projects p WHERE p.workspace_id=$1 AND p.id=$3::uuid)
)`

export async function projectAggregates(userId: string, workspaceId: string, projectId: string): Promise<Record<string, number>> {
  const placements = await projectPlacements(workspaceId, projectId)
  const result = await queryWithRLS<{ label: string; count: string }>(userId, `WITH ${placementCte(4)} ${COUNTS_SQL}`,
    [workspaceId, userId, projectId, JSON.stringify(placements)])
  return Object.fromEntries(result.rows.map(row => [row.label, Number(row.count)]))
}


export type ProjectContentView = 'work' | 'knowledge' | 'recent'
const CONTENT_SOURCES = [...SOURCES,
  { label: 'conversations', family: 'conversations' as const, prefix: 'conversation' },
]

/** Canonical source policy is evaluated before text filtering and pagination. */
export async function projectContent(userId: string, workspaceId: string, projectId: string,
  view: ProjectContentView, query: string, offset: number) {
  const placements = await projectPlacements(workspaceId, projectId)
  const sources = CONTENT_SOURCES.filter(source => view === 'recent' ||
    (view === 'work' ? ['tasks','pages','office','files','workflows'] : ['memories','knowledge','recordings','entities']).includes(source.label))
  const sql = sources.map(source => `SELECT visible.*, '${source.label}' AS kind
    FROM (${currentProjectSearchSource(source.family)}) visible
    WHERE visible.key LIKE '${source.prefix}:%'`).join(' UNION ALL ')
  const result = await queryWithRLS<{
    key: string; id: string; title: string; snippet: string; kind: string;
    target: WorkspaceSearchTarget; status: string | null; updatedAt: string | null;
  }>(userId, `WITH ${placementCte(6)}, authorized AS MATERIALIZED (${sql})
    SELECT key,id,title,left(body,240) AS snippet,kind,target,status,updated AS "updatedAt"
    FROM authorized
    WHERE ($4='' OR strpos(lower(title),lower($4))>0 OR
      (status IS DISTINCT FROM 'index_pending' AND strpos(lower(body),lower($4))>0))
      AND EXISTS(SELECT 1 FROM workspace_members WHERE workspace_id=$1 AND user_id=$2)
    ORDER BY ${view === 'work' ? "CASE WHEN kind='tasks' AND status NOT IN ('done','archived') THEN 0 ELSE 1 END," : ''}
      updated DESC NULLS LAST,key COLLATE "C" LIMIT 31 OFFSET $5`,
    [workspaceId,userId,projectId,query,offset,JSON.stringify(placements)])
  return { items: result.rows.slice(0,30).map(row => ({...row, snippet: row.status === 'index_pending' ? '' : row.snippet})),
    nextOffset: result.rows.length>30 ? offset+30 : null }
}

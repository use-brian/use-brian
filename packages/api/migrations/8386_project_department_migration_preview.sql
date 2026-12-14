-- Operator-only inventory for preparing a departmental Project split. This
-- upgrade neither changes the Project ACL nor classifies or moves any rows.
BEGIN;

CREATE FUNCTION public.preview_project_department_migration(p_workspace uuid, p_project uuid)
RETURNS TABLE (
  resource_kind text,
  resource_id uuid,
  department_ids uuid[],
  disposition text
)
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
-- A partial inventory must fail, rather than silently omit RLS-hidden rows.
SET row_security = off
AS $preview$
  WITH target AS MATERIALIZED (
    SELECT p.id, p.workspace_id, 'project:' || p.id::text AS label
    FROM public.workspace_projects p
    WHERE p.workspace_id = p_workspace AND p.id = p_project
  ), resources AS (
    SELECT 'task'::text AS kind, t.id, t.compartments AS labels,
           t.project_ids || ARRAY[CASE WHEN t.home_kind = 'project' THEN t.home_id END] AS projects,
           CASE WHEN t.home_kind = 'department' THEN t.home_id END AS placed_department,
           t.scope_held AS held, false AS missing_scope
    FROM target p JOIN public.tasks t ON t.workspace_id = p.workspace_id
    WHERE t.project_ids @> ARRAY[p.id] OR t.compartments @> ARRAY[p.label]
       OR (t.home_kind = 'project' AND t.home_id = p.id)
    UNION ALL
    SELECT 'workspace_file', f.id, f.compartments, f.project_ids, NULL, f.scope_held, false
    FROM target p JOIN public.workspace_files f ON f.workspace_id = p.workspace_id
    WHERE f.project_ids @> ARRAY[p.id] OR f.compartments @> ARRAY[p.label]
    UNION ALL
    SELECT 'page', v.id, '{}'::text[], ARRAY[v.project_id, v.shared_project_id], t.workspace_group_id, false,
           v.teamspace_id IS NOT NULL AND t.workspace_group_id IS NULL
    FROM target p JOIN public.saved_views v ON v.workspace_id = p.workspace_id
    LEFT JOIN public.teamspaces t ON t.id = v.teamspace_id AND t.workspace_id = v.workspace_id
    WHERE v.project_id = p.id OR v.shared_project_id = p.id
    UNION ALL
    SELECT 'conversation', s.id, s.context_compartments || e.compartments, e.project_ids || ARRAY[s.context_project_id],
           s.context_group_id, false, e.session_id IS NULL
    FROM target p JOIN public.sessions s ON s.workspace_id = p.workspace_id
    LEFT JOIN public.conversation_envelopes e ON e.session_id = s.id AND e.workspace_id = s.workspace_id
    WHERE s.context_project_id = p.id OR s.context_compartments @> ARRAY[p.label]
       OR e.project_ids @> ARRAY[p.id] OR e.compartments @> ARRAY[p.label]
  ), evidence AS (
    SELECT r.*,
           ARRAY(SELECT DISTINCT d.id
                 FROM public.workspace_groups d
                 WHERE d.workspace_id = p_workspace AND d.kind = 'team'
                   AND (d.id = r.placed_department OR d.compartment_key = ANY(r.labels))
                 ORDER BY d.id) AS departments,
           EXISTS (SELECT 1 FROM unnest(r.labels) l(label)
                   WHERE l.label IS NULL OR (l.label <> 'project:' || p_project::text AND NOT EXISTS (
                     SELECT 1 FROM public.workspace_groups d
                     WHERE d.workspace_id = p_workspace AND d.kind = 'team' AND d.compartment_key = l.label
                   ))) AS unrecognized_labels
    FROM resources r
  )
  SELECT r.kind, r.id, r.departments,
         CASE
           WHEN r.held THEN 'held'
           WHEN EXISTS (SELECT 1 FROM unnest(r.projects) x(id) WHERE x.id <> p_project)
             OR EXISTS (SELECT 1 FROM unnest(r.labels) l(label)
                        WHERE l.label LIKE 'project:%' AND l.label <> 'project:' || p_project::text)
             THEN 'other_project_requirement'
           WHEN r.missing_scope OR r.unrecognized_labels OR (r.placed_department IS NOT NULL
             AND r.placed_department <> ALL(r.departments)) THEN 'unverified_scope'
           WHEN cardinality(r.departments) = 0 THEN 'no_department_evidence'
           WHEN cardinality(r.departments) > 1 THEN 'mixed_department_evidence'
           WHEN NOT EXISTS (SELECT 1 FROM public.workspace_groups d
                            WHERE d.workspace_id = p_workspace AND d.id = r.departments[1] AND d.status = 'active')
             THEN 'inactive_department'
           ELSE 'single_department_candidate'
         END
  FROM evidence r
$preview$;

REVOKE ALL ON FUNCTION public.preview_project_department_migration(uuid, uuid) FROM PUBLIC;
DO $privileges$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
    REVOKE ALL ON FUNCTION public.preview_project_department_migration(uuid, uuid) FROM app_user;
  END IF;
END
$privileges$;

COMMIT;

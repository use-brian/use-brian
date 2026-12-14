-- Read-only triage for the legacy schema at 8385 (before 8386–8401).
-- Run using psql -X -v ON_ERROR_STOP=1 on a restored copy, with full read
-- visibility. Do not use an application login: partial RLS results are unsafe.
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL row_security = off; -- Fail rather than silently filter rows under RLS.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '2min';

DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM public._migrations WHERE name = '8385_admitted_native_reply_retention.sql')
     OR EXISTS (SELECT FROM public._migrations WHERE name = '8386_project_department_migration_preview.sql') THEN
    RAISE EXCEPTION 'Expected the legacy 8385 schema. For a partially upgraded database, rehearse the remaining migrations on a clone.';
  END IF;
END $$;

WITH active_departments AS (
  SELECT workspace_id, id FROM public.workspace_groups WHERE kind = 'team' AND status = 'active'
), project_refs(workspace_id, record_id, reason) AS (
  SELECT p.workspace_id, a.id, 'assistants.default_project_id' FROM public.assistants a JOIN public.workspace_projects p ON p.id = a.default_project_id
  UNION ALL SELECT p.workspace_id, k.id, 'brain_keys.context_project_id' FROM public.brain_keys k JOIN public.workspace_projects p ON p.id = k.context_project_id
  UNION ALL SELECT p.workspace_id, g.id, 'goals.context_project_id' FROM public.goals g JOIN public.workspace_projects p ON p.id = g.context_project_id
  UNION ALL SELECT p.workspace_id, f.id, 'workflows.context_project_id' FROM public.workflows f JOIN public.workspace_projects p ON p.id = f.context_project_id
  UNION ALL SELECT p.workspace_id, r.id, 'workflow_runs.context_project_id' FROM public.workflow_runs r JOIN public.workspace_projects p ON p.id = r.context_project_id
  UNION ALL SELECT p.workspace_id, j.id, 'scheduled_jobs.context_project_id' FROM public.scheduled_jobs j JOIN public.workspace_projects p ON p.id = j.context_project_id
  UNION ALL SELECT p.workspace_id, v.id, 'saved_views.shared_project_id' FROM public.saved_views v JOIN public.workspace_projects p ON p.id = v.shared_project_id
  UNION ALL SELECT p.workspace_id, b.id, 'brief_bindings.project_id' FROM public.brief_bindings b JOIN public.workspace_projects p ON p.id = b.project_id
  UNION ALL SELECT p.workspace_id, h.id, 'project_harness_products.project_id' FROM public.project_harness_products h JOIN public.workspace_projects p ON p.id = h.project_id
  UNION ALL SELECT p.workspace_id, h.id, 'project_harness_revisions.project_id' FROM public.project_harness_revisions h JOIN public.workspace_projects p ON p.id = h.project_id
), findings(workspace_id, record_id, reason) AS (
  SELECT w.id, w.id, 'current owner missing owner membership' FROM public.workspaces w
  WHERE NOT EXISTS (SELECT FROM public.workspace_members m WHERE m.workspace_id = w.id AND m.user_id = w.owner_user_id AND m.role = 'owner')
  UNION ALL SELECT w.id, w.id, 'department reads disabled' FROM public.workspaces w WHERE NOT w.department_read_v2
  UNION ALL SELECT w.id, w.id, 'shared Projects disabled with existing shared scopes' FROM public.workspaces w
  WHERE NOT w.project_shared_spaces AND EXISTS (SELECT FROM public.project_shared_scopes s WHERE s.workspace_id = w.id)
  UNION ALL SELECT w.id, w.id, 'Project catalogue is nonempty but has no active department' FROM public.workspaces w
  WHERE EXISTS (SELECT FROM public.workspace_projects p WHERE p.workspace_id = w.id)
    AND NOT EXISTS (SELECT FROM active_departments d WHERE d.workspace_id = w.id)
  UNION ALL SELECT d.workspace_id, d.id, 'department has no eligible permanent Project steward' FROM active_departments d
  WHERE EXISTS (SELECT FROM public.workspace_projects p WHERE p.workspace_id = d.workspace_id AND p.status = 'active')
    AND NOT EXISTS (SELECT FROM public.department_owners o
      JOIN public.department_edges e ON e.workspace_id = o.workspace_id AND e.department_id = o.department_id
        AND e.principal_kind = 'user' AND e.user_id = o.user_id AND e.expires_at IS NULL
      JOIN public.workspace_members m ON m.workspace_id = o.workspace_id AND m.user_id = o.user_id
      WHERE o.workspace_id = d.workspace_id AND o.department_id = d.id)
  UNION ALL SELECT t.workspace_id, t.id, 'task has unknown Project ID, home, or label' FROM public.tasks t
  WHERE t.workspace_id IS NOT NULL AND (
    EXISTS (SELECT FROM unnest(t.project_ids) AS x(id) WHERE NOT EXISTS (
      SELECT FROM public.workspace_projects p WHERE p.workspace_id = t.workspace_id AND p.id = x.id))
    OR (t.home_kind = 'project' AND NOT EXISTS (SELECT FROM public.workspace_projects p WHERE p.workspace_id = t.workspace_id AND p.id = t.home_id))
    OR EXISTS (SELECT FROM unnest(t.compartments) AS x(label) WHERE x.label LIKE 'project:%' AND NOT EXISTS (
      SELECT FROM public.workspace_projects p WHERE p.workspace_id = t.workspace_id AND x.label = 'project:' || p.id::text)))
  UNION ALL SELECT * FROM project_refs
)
SELECT workspace_id, reason, record_id FROM findings ORDER BY workspace_id, reason, record_id;
ROLLBACK;

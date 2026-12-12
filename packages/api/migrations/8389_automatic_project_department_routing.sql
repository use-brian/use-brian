-- Resolve existing Project resources to the actual departmental seeds using
-- stored evidence. A route is a candidate, not a grant or a write receipt.
BEGIN;

CREATE FUNCTION public.preview_automatic_project_department_routes(p_workspace uuid, p_source uuid)
RETURNS TABLE (
  resource_kind text,
  resource_id uuid,
  department_ids uuid[],
  candidate_project_id uuid,
  disposition text
)
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $routes$
  WITH source AS MATERIALIZED (
    SELECT p.id, p.workspace_id
    FROM public.workspace_projects p
    JOIN public.project_shared_scopes s ON s.project_id=p.id AND s.workspace_id=p.workspace_id
    WHERE p.workspace_id=p_workspace AND p.id=p_source AND p.department_id IS NULL
      AND p.status='active' AND s.status='active'
  )
  SELECT r.resource_kind, r.resource_id, r.department_ids, d.id,
    CASE WHEN r.disposition <> 'single_department_candidate' THEN r.disposition
         WHEN d.id IS NULL THEN 'no_department_destination'
         ELSE 'department_route_candidate' END
  FROM source p
  CROSS JOIN LATERAL public.preview_project_department_migration(p.workspace_id,p.id) r
  LEFT JOIN public.workspace_projects d ON d.workspace_id=p.workspace_id
    AND d.department_seed_source_project_id=p.id AND d.department_id=r.department_ids[1]
    AND r.disposition='single_department_candidate'
$routes$;

REVOKE ALL ON FUNCTION public.preview_automatic_project_department_routes(uuid,uuid) FROM PUBLIC;
DO $privileges$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='app_user') THEN
    REVOKE ALL ON FUNCTION public.preview_automatic_project_department_routes(uuid,uuid) FROM app_user;
  END IF;
END
$privileges$;

COMMIT;

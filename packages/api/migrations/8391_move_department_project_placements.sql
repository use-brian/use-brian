-- Move retained records in Project listings without rewriting their
-- canonical ACL, history, identifier or ancestry. Routing is not authority.
BEGIN;

-- Browser placement availability is separate from the native Project scope.
ALTER TABLE public.workspace_projects ADD COLUMN department_browse_enabled boolean NOT NULL DEFAULT false
  CHECK (NOT department_browse_enabled OR department_seed_source_project_id IS NOT NULL);

CREATE TABLE public.department_project_placements (
  workspace_id uuid NOT NULL,
  resource_kind text NOT NULL CHECK (resource_kind IN ('task','page','conversation','workspace_file')),
  resource_id uuid NOT NULL,
  source_project_id uuid NOT NULL,
  destination_project_id uuid NOT NULL,
  moved_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (workspace_id, resource_kind, resource_id),
  FOREIGN KEY (workspace_id,source_project_id) REFERENCES public.workspace_projects(workspace_id,id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id,destination_project_id) REFERENCES public.workspace_projects(workspace_id,id) ON DELETE CASCADE,
  CHECK (source_project_id<>destination_project_id)
);
CREATE INDEX department_project_placements_source ON public.department_project_placements(workspace_id,source_project_id);
CREATE INDEX department_project_placements_destination ON public.department_project_placements(workspace_id,destination_project_id);
ALTER TABLE public.department_project_placements ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.department_project_placements FROM PUBLIC;

CREATE FUNCTION public.move_department_project_placements(p_workspace uuid,p_source uuid)
RETURNS integer LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $move$
DECLARE moved_count integer;
BEGIN
  PERFORM 1 FROM public.workspaces w WHERE w.id=p_workspace AND w.department_read_v2 AND w.project_shared_spaces FOR UPDATE;
  IF NOT FOUND THEN RETURN 0; END IF;
  PERFORM 1 FROM public.workspace_projects p
    JOIN public.project_shared_scopes s ON s.workspace_id=p.workspace_id AND s.project_id=p.id
    WHERE p.workspace_id=p_workspace AND p.id=p_source AND p.department_id IS NULL
      AND p.status='active' AND s.status='active' FOR SHARE OF p,s;
  IF NOT FOUND THEN RETURN 0; END IF;
  PERFORM p.id FROM public.workspace_projects p
    JOIN public.project_shared_scopes s ON s.workspace_id=p.workspace_id AND s.project_id=p.id
    JOIN public.workspace_groups d ON d.workspace_id=p.workspace_id AND d.id=p.department_id
    WHERE p.workspace_id=p_workspace AND p.department_seed_source_project_id=p_source
      AND (p.department_browse_enabled OR (p.status='active' AND s.status='active'))
      AND d.kind='team' AND d.status='active'
    ORDER BY p.id FOR SHARE OF p,s,d;
  IF NOT FOUND THEN RETURN 0; END IF;

  INSERT INTO public.department_project_placements
    (workspace_id,resource_kind,resource_id,source_project_id,destination_project_id)
  SELECT p_workspace,r.resource_kind,r.resource_id,p_source,p.id
    FROM public.preview_automatic_project_department_routes(p_workspace,p_source) r
    JOIN public.workspace_projects p ON p.workspace_id=p_workspace AND p.id=r.candidate_project_id
      AND p.department_seed_source_project_id=p_source AND p.department_id=r.department_ids[1]
    JOIN public.project_shared_scopes s ON s.workspace_id=p.workspace_id AND s.project_id=p.id
    WHERE r.disposition='department_route_candidate'
      AND (p.department_browse_enabled OR (p.status='active' AND s.status='active'))
  ON CONFLICT (workspace_id,resource_kind,resource_id) DO NOTHING;
  GET DIAGNOSTICS moved_count = ROW_COUNT;
  RETURN moved_count;
END
$move$;

-- This metadata-only owner reader supplies placement predicates to the host.
-- It is never granted to app_user, since the native predicates, not this
-- ledger, determine whether a human can read a resource or its existence.
CREATE FUNCTION public.read_department_project_placements(p_workspace uuid,p_project uuid)
RETURNS TABLE(resource_kind text, resource_id uuid, destination_project_id uuid)
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
SET row_security = off
AS $read$
  WITH affected AS MATERIALIZED (
    SELECT m.* FROM public.department_project_placements m
    JOIN public.workspaces w ON w.id=m.workspace_id AND w.department_read_v2 AND w.project_shared_spaces
    WHERE m.workspace_id=p_workspace AND (m.source_project_id=p_project OR m.destination_project_id=p_project)
  ), current_routes AS MATERIALIZED (
    SELECT source.source_project_id,r.* FROM (SELECT DISTINCT a.source_project_id FROM affected a) source
    CROSS JOIN LATERAL public.preview_automatic_project_department_routes(p_workspace,source.source_project_id) r
    WHERE r.disposition='department_route_candidate'
  )
  SELECT m.resource_kind,m.resource_id,m.destination_project_id
  FROM affected m
  JOIN current_routes r ON r.source_project_id=m.source_project_id AND r.resource_kind=m.resource_kind
    AND r.resource_id=m.resource_id AND r.candidate_project_id=m.destination_project_id
  JOIN public.workspace_projects p ON p.workspace_id=m.workspace_id AND p.id=m.destination_project_id
    AND p.department_seed_source_project_id=m.source_project_id AND p.department_id=r.department_ids[1]
  JOIN public.project_shared_scopes s ON s.workspace_id=p.workspace_id AND s.project_id=p.id
  WHERE p.department_browse_enabled OR (p.status='active' AND s.status='active')
$read$;

REVOKE ALL ON FUNCTION public.move_department_project_placements(uuid,uuid),
  public.read_department_project_placements(uuid,uuid) FROM PUBLIC;
DO $run$
DECLARE source record;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='app_user') THEN
    REVOKE ALL ON public.department_project_placements FROM app_user;
    REVOKE ALL ON FUNCTION public.move_department_project_placements(uuid,uuid),
      public.read_department_project_placements(uuid,uuid) FROM app_user;
  END IF;
  FOR source IN
    SELECT DISTINCT p.workspace_id,p.department_seed_source_project_id AS id
    FROM public.workspace_projects p
    JOIN public.project_shared_scopes s ON s.workspace_id=p.workspace_id AND s.project_id=p.id
    WHERE p.department_seed_source_project_id IS NOT NULL AND p.status='active' AND s.status='active'
    ORDER BY p.workspace_id,p.department_seed_source_project_id
  LOOP
    PERFORM public.move_department_project_placements(source.workspace_id,source.id);
  END LOOP;
END
$run$;

COMMIT;

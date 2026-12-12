-- Unattended cutover for existing work in Project navigation. Do not activate
-- the native Project scope: it is not the authority for retained content.
BEGIN;
CREATE TABLE public.department_project_browse_members (
  workspace_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id uuid NOT NULL,
  expires_at timestamptz,
  PRIMARY KEY (workspace_id,project_id,user_id),
  FOREIGN KEY (workspace_id,project_id) REFERENCES public.workspace_projects(workspace_id,id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id,user_id) REFERENCES public.workspace_members(workspace_id,user_id) ON DELETE CASCADE
);
ALTER TABLE public.department_project_browse_members ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.department_project_browse_members FROM PUBLIC;

CREATE FUNCTION public.department_project_browse_allows(p_workspace uuid,p_project uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp
AS $browse$
  SELECT EXISTS (
    SELECT 1 FROM public.workspace_projects p
    JOIN public.workspaces w ON w.id=p.workspace_id AND w.department_read_v2 AND w.project_shared_spaces
    JOIN public.workspace_projects source ON source.id=p.department_seed_source_project_id
      AND source.workspace_id=p.workspace_id AND source.status='active'
    JOIN public.project_shared_scopes s ON s.project_id=source.id AND s.workspace_id=source.workspace_id AND s.status='active'
    JOIN public.workspace_groups d ON d.id=p.department_id AND d.workspace_id=p.workspace_id AND d.kind='team' AND d.status='active'
    JOIN public.department_project_browse_members b ON b.workspace_id=p.workspace_id AND b.project_id=p.id
    WHERE p.workspace_id=p_workspace AND p.id=p_project AND p.department_browse_enabled
      AND b.user_id=nullif(current_setting('app.current_user_id',true),'')::uuid
      AND (b.expires_at IS NULL OR b.expires_at>statement_timestamp())
      AND public.project_member_live(source.id,'user',b.user_id)
      AND public.department_clearance_in('user',b.user_id,d.id) IS NOT NULL
  )
$browse$;
REVOKE ALL ON FUNCTION public.department_project_browse_allows(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.department_project_browse_allows(uuid,uuid) TO app_user;

-- Preserve all the existing policies for unscoped projects. Department
-- navigation has SELECT access only; do not let it authorize a native write.
ALTER POLICY workspace_projects_shared_audience ON public.workspace_projects USING (
  CASE WHEN department_id IS NULL THEN public.project_shared_audience_allows(id,workspace_id)
       ELSE public.department_project_browse_allows(workspace_id,id) END
);
DROP POLICY workspace_projects_department_seed_hidden ON public.workspace_projects;
CREATE POLICY department_project_registry_insert ON public.workspace_projects AS RESTRICTIVE FOR INSERT WITH CHECK (department_id IS NULL);
CREATE POLICY department_project_registry_update ON public.workspace_projects AS RESTRICTIVE FOR UPDATE USING (department_id IS NULL) WITH CHECK (department_id IS NULL);
CREATE POLICY department_project_registry_delete ON public.workspace_projects AS RESTRICTIVE FOR DELETE USING (department_id IS NULL);

INSERT INTO public.department_project_browse_members(workspace_id,project_id,user_id,expires_at)
SELECT p.workspace_id,p.id,r.user_id,least(e.expires_at,r.expires_at)
FROM public.workspace_projects p
JOIN public.workspaces w ON w.id=p.workspace_id AND w.department_read_v2 AND w.project_shared_spaces
JOIN public.project_shared_members r ON r.workspace_id=p.workspace_id AND r.project_id=p.department_seed_source_project_id
  AND r.principal_kind='user'
JOIN public.department_edges e ON e.workspace_id=p.workspace_id AND e.department_id=p.department_id
  AND e.principal_kind='user' AND e.user_id=r.user_id
JOIN public.workspace_members m ON m.workspace_id=p.workspace_id AND m.user_id=r.user_id
WHERE (r.expires_at IS NULL OR r.expires_at>statement_timestamp())
  AND (e.expires_at IS NULL OR e.expires_at>statement_timestamp())
  AND p.workspace_id IS DISTINCT FROM nullif(current_setting('app.migrating_department_project_workspace',true),'')::uuid;

UPDATE public.workspace_projects p SET department_browse_enabled=true
FROM public.workspaces w WHERE w.id=p.workspace_id AND w.department_read_v2 AND w.project_shared_spaces
  AND p.department_seed_source_project_id IS NOT NULL
  AND p.workspace_id IS DISTINCT FROM nullif(current_setting('app.migrating_department_project_workspace',true),'')::uuid;
DO $cutover$
DECLARE source record;
BEGIN
  FOR source IN SELECT DISTINCT p.workspace_id,p.department_seed_source_project_id AS id
    FROM public.workspace_projects p WHERE p.department_browse_enabled ORDER BY p.workspace_id,p.department_seed_source_project_id
  LOOP
    PERFORM public.move_department_project_placements(source.workspace_id,source.id);
  END LOOP;
END
$cutover$;
COMMIT;

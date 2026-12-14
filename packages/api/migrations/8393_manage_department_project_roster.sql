-- The browsing Project's own roster can narrow the inherited audience. A
-- roster edit never adds a user to the source Project or enables native chat.
BEGIN;

CREATE TABLE public.department_project_roster_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  project_id uuid NOT NULL,
  actor_user_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  target_user_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  added boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  FOREIGN KEY (workspace_id,project_id) REFERENCES public.workspace_projects(workspace_id,id) ON DELETE CASCADE
);
CREATE INDEX department_project_roster_events_project ON public.department_project_roster_events(workspace_id,project_id);
ALTER TABLE public.department_project_roster_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.department_project_roster_events FROM PUBLIC;

CREATE FUNCTION public.read_department_project_roster(p_workspace uuid,p_project uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp
AS $read$
DECLARE
  actor uuid := nullif(current_setting('app.current_user_id',true),'')::uuid;
  source uuid;
  department uuid;
  manager boolean;
  result jsonb;
BEGIN
  IF NOT public.department_project_browse_allows(p_workspace,p_project) THEN RETURN NULL; END IF;
  SELECT p.department_seed_source_project_id,p.department_id INTO STRICT source,department
    FROM public.workspace_projects p WHERE p.workspace_id=p_workspace AND p.id=p_project;
  SELECT EXISTS (SELECT 1 FROM public.project_shared_owners o
    WHERE o.project_id=source AND o.workspace_id=p_workspace AND o.user_id=actor) INTO manager;
  WITH eligible AS (
    SELECT u.id,u.name,b.user_id IS NOT NULL AND (b.expires_at IS NULL OR b.expires_at>statement_timestamp()) AS enrolled
    FROM public.project_shared_members r
    JOIN public.workspace_members m ON m.workspace_id=r.workspace_id AND m.user_id=r.user_id
    JOIN public.users u ON u.id=r.user_id
    LEFT JOIN public.department_project_browse_members b ON b.workspace_id=r.workspace_id AND b.project_id=p_project AND b.user_id=r.user_id
    WHERE r.workspace_id=p_workspace AND r.project_id=source AND r.principal_kind='user'
      AND (r.expires_at IS NULL OR r.expires_at>statement_timestamp())
      AND public.department_clearance_in('user',r.user_id,department) IS NOT NULL
  ) SELECT jsonb_build_object('canManage',manager,
      'members',coalesce(jsonb_agg(jsonb_build_object('userId',id,'name',name) ORDER BY name,id)
        FILTER (WHERE enrolled),'[]'::jsonb),
      'eligible',coalesce(jsonb_agg(jsonb_build_object('userId',id,'name',name) ORDER BY name,id)
        FILTER (WHERE manager AND NOT enrolled),'[]'::jsonb))
    INTO result FROM eligible;
  RETURN result;
END
$read$;

CREATE FUNCTION public.set_department_project_roster_member(p_workspace uuid,p_project uuid,p_target uuid,p_add boolean)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp
AS $write$
DECLARE
  actor uuid := nullif(current_setting('app.current_user_id',true),'')::uuid;
  source uuid;
  department uuid;
  expires timestamptz;
BEGIN
  -- Match the workspace lock used by Project/department access commands.
  PERFORM 1 FROM public.workspaces w WHERE w.id=p_workspace FOR UPDATE;
  IF NOT FOUND OR NOT public.department_project_browse_allows(p_workspace,p_project) THEN RETURN 'not_found'; END IF;
  SELECT p.department_seed_source_project_id,p.department_id INTO STRICT source,department
    FROM public.workspace_projects p WHERE p.workspace_id=p_workspace AND p.id=p_project FOR SHARE;
  PERFORM 1 FROM public.project_shared_owners o
    WHERE o.workspace_id=p_workspace AND o.project_id=source AND o.user_id=actor FOR SHARE;
  IF NOT FOUND THEN RETURN 'forbidden'; END IF;
  IF p_target IS NULL OR p_add IS NULL OR (p_target=actor AND NOT p_add) THEN RETURN 'invalid_member'; END IF;

  IF p_add THEN
    SELECT least(r.expires_at,e.expires_at) INTO expires
      FROM public.project_shared_members r
      JOIN public.department_edges e ON e.workspace_id=r.workspace_id AND e.department_id=department
        AND e.principal_kind='user' AND e.user_id=r.user_id
      JOIN public.workspace_members m ON m.workspace_id=r.workspace_id AND m.user_id=r.user_id
      WHERE r.workspace_id=p_workspace AND r.project_id=source AND r.principal_kind='user' AND r.user_id=p_target
        AND (r.expires_at IS NULL OR r.expires_at>statement_timestamp())
        AND (e.expires_at IS NULL OR e.expires_at>statement_timestamp())
      FOR SHARE OF r,e,m;
    IF NOT FOUND THEN RETURN 'invalid_member'; END IF;
    INSERT INTO public.department_project_browse_members AS b (workspace_id,project_id,user_id,expires_at)
      VALUES(p_workspace,p_project,p_target,expires) ON CONFLICT(workspace_id,project_id,user_id)
      DO UPDATE SET expires_at=excluded.expires_at WHERE b.expires_at IS DISTINCT FROM excluded.expires_at;
  ELSE
    DELETE FROM public.department_project_browse_members b
      WHERE b.workspace_id=p_workspace AND b.project_id=p_project AND b.user_id=p_target;
  END IF;
  IF FOUND THEN
    INSERT INTO public.department_project_roster_events(workspace_id,project_id,actor_user_id,target_user_id,added)
      VALUES(p_workspace,p_project,actor,p_target,p_add);
  END IF;
  RETURN 'ok';
END
$write$;

REVOKE ALL ON FUNCTION public.read_department_project_roster(uuid,uuid),
  public.set_department_project_roster_member(uuid,uuid,uuid,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.read_department_project_roster(uuid,uuid),
  public.set_department_project_roster_member(uuid,uuid,uuid,boolean) TO app_user;
COMMIT;

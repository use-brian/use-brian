-- Workspace owners control self-service for their members' Home departments.
BEGIN;

CREATE TABLE public.workspace_home_department_policies (
  workspace_id uuid PRIMARY KEY REFERENCES public.workspaces(id) ON DELETE CASCADE,
  member_self_service boolean NOT NULL
);
ALTER TABLE public.workspace_home_department_policies ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.workspace_home_department_policies FROM PUBLIC, app_user;

CREATE FUNCTION public.department_home_policy(p_workspace uuid)
RETURNS TABLE (member_self_service boolean, can_manage boolean, can_set_own_home boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT coalesce(p.member_self_service, true), m.role = 'owner',
         m.role IN ('owner', 'admin') OR coalesce(p.member_self_service, true)
    FROM public.workspace_members m
    LEFT JOIN public.workspace_home_department_policies p ON p.workspace_id = m.workspace_id
   WHERE m.workspace_id = p_workspace AND m.user_id = public.department_actor()
$$;

CREATE FUNCTION public.department_set_home_policy(p_workspace uuid, p_member_self_service boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE actor uuid := public.department_actor(); previous boolean;
BEGIN
  PERFORM 1 FROM public.workspaces WHERE id = p_workspace FOR UPDATE;
  PERFORM 1 FROM public.workspace_members
   WHERE workspace_id = p_workspace AND user_id = actor AND role = 'owner' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'department_home_policy_owner_only'; END IF;

  SELECT p.member_self_service INTO previous
    FROM public.workspace_home_department_policies p WHERE p.workspace_id = p_workspace;
  previous := coalesce(previous, true);
  IF previous = p_member_self_service THEN RETURN; END IF;
  INSERT INTO public.workspace_home_department_policies(workspace_id, member_self_service)
  VALUES (p_workspace, p_member_self_service)
  ON CONFLICT (workspace_id) DO UPDATE SET member_self_service = EXCLUDED.member_self_service;

  INSERT INTO public.workspace_access_events(workspace_id, actor_user_id, kind, subject_id, policy_revision, changes)
  VALUES (p_workspace, actor, 'workspace.home_department_policy.set', p_workspace,
    coalesce((SELECT revision FROM public.workspace_access_policies WHERE workspace_id = p_workspace), 1),
    jsonb_build_object('before', previous, 'after', p_member_self_service));
  PERFORM pg_notify('brain_events', json_build_object(
    'workspaceId', p_workspace, 'primitive', 'workspace_config', 'action', 'update')::text);
END $$;

REVOKE ALL ON FUNCTION public.department_home_policy(uuid), public.department_set_home_policy(uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.department_home_policy(uuid), public.department_set_home_policy(uuid, boolean) TO app_user;

-- The runtime role can otherwise update its own membership row under RLS.
-- The home command and automatic edge cleanup run as their owning role.
CREATE FUNCTION public.guard_department_home_command() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $$
DECLARE previous_department uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN previous_department := OLD.home_department_id; END IF;
  IF current_user = 'app_user' AND NEW.home_department_id IS DISTINCT FROM previous_department THEN
    RAISE insufficient_privilege USING MESSAGE = 'department_home_requires_command';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER workspace_member_home_command_guard BEFORE INSERT OR UPDATE OF home_department_id
ON public.workspace_members FOR EACH ROW EXECUTE FUNCTION public.guard_department_home_command();

CREATE OR REPLACE FUNCTION public.department_set_home(p_workspace uuid, p_kind text, p_principal uuid, p_department uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE actor uuid := public.department_actor(); governance boolean;
BEGIN
  -- Serialize changes to the policy and to a Home department.
  PERFORM 1 FROM public.workspaces WHERE id = p_workspace FOR UPDATE;
  SELECT role IN ('owner','admin') INTO governance FROM public.workspace_members
   WHERE workspace_id = p_workspace AND user_id = actor FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'department_owner_required'; END IF;
  IF p_kind = 'user' THEN
    IF p_principal <> actor AND NOT governance THEN RAISE EXCEPTION 'department_home_not_allowed'; END IF;
    IF NOT governance AND EXISTS (SELECT 1 FROM public.workspace_home_department_policies
        WHERE workspace_id = p_workspace AND NOT member_self_service) THEN
      RAISE EXCEPTION 'department_home_self_service_disabled';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.workspace_members WHERE workspace_id = p_workspace AND user_id = p_principal) THEN
      RAISE EXCEPTION 'department_principal_not_in_workspace';
    END IF;
  ELSIF p_kind = 'assistant' THEN
    IF NOT EXISTS (SELECT 1 FROM public.assistants WHERE id = p_principal AND workspace_id = p_workspace) THEN
      RAISE EXCEPTION 'department_principal_not_in_workspace';
    END IF;
    IF NOT governance AND NOT EXISTS (SELECT 1 FROM public.assistants a WHERE a.id = p_principal AND a.owner_user_id = actor)
       AND NOT EXISTS (SELECT 1 FROM public.assistant_members am WHERE am.assistant_id = p_principal AND am.user_id = actor AND am.role = 'owner') THEN
      RAISE EXCEPTION 'department_home_not_allowed';
    END IF;
  ELSE
    RAISE EXCEPTION 'department_principal_invalid';
  END IF;
  IF p_department IS NOT NULL THEN
    PERFORM 1 FROM public.workspace_groups WHERE workspace_id = p_workspace AND id = p_department AND kind = 'team'
      AND (p_kind = 'assistant' OR status = 'active') FOR SHARE;
    IF NOT FOUND OR public.department_clearance_in(p_kind, p_principal, p_department) IS NULL THEN
      RAISE EXCEPTION 'department_home_requires_edge';
    END IF;
  END IF;
  IF p_kind = 'user' THEN
    UPDATE public.workspace_members SET home_department_id = p_department WHERE workspace_id = p_workspace AND user_id = p_principal;
  ELSE
    UPDATE public.assistants SET home_department_id = p_department WHERE id = p_principal;
  END IF;
  IF p_department IS NOT NULL THEN
    INSERT INTO public.department_audit_events(workspace_id, department_id, actor_user_id, action, principal_kind, principal_id)
    VALUES (p_workspace, p_department, actor, 'home_set', p_kind, p_principal);
  END IF;
END $$;

COMMIT;

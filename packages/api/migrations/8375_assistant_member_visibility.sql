-- [COMP:api/assistant-access] The directory, direct reads and product projections
-- share the personal-chat clearance floor. System routing retains its own authority.
BEGIN;
CREATE FUNCTION public.assistant_visible_to_member(actor uuid, aid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER STRICT SET search_path=pg_catalog,public AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.assistants a
    WHERE a.id=aid AND public.assistant_placement_visible(actor,a.id)
      AND NOT (actor=ANY(a.blocked_user_ids))
      AND CASE WHEN a.workspace_id IS NULL THEN EXISTS (
        SELECT 1 FROM public.assistant_members am WHERE am.assistant_id=a.id AND am.user_id=actor
      ) ELSE public.member_operation_row_allows(
        public.member_principal_operation_grants(actor,true,a.workspace_id),
        a.workspace_id,a.clearance,'{}'::text[])
      END
  )
$$;
REVOKE ALL ON FUNCTION public.assistant_visible_to_member(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.assistant_visible_to_member(uuid,uuid) TO app_user;

CREATE POLICY assistants_member_visibility ON public.assistants AS RESTRICTIVE FOR SELECT TO app_user
USING (public.assistant_visible_to_member(nullif(current_setting('app.current_user_id',true),'')::uuid,id));

CREATE POLICY channel_assistants_member_visibility ON public.channel_assistants AS RESTRICTIVE TO app_user
USING (public.assistant_visible_to_member(nullif(current_setting('app.current_user_id',true),'')::uuid,assistant_id))
WITH CHECK (public.assistant_visible_to_member(nullif(current_setting('app.current_user_id',true),'')::uuid,assistant_id));
CREATE OR REPLACE FUNCTION public.project_shared_check_principal(w uuid, p_kind text, p_principal uuid, p_actor uuid)
RETURNS void LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF p_kind = 'user' AND NOT EXISTS (SELECT 1 FROM public.workspace_members WHERE workspace_id = w AND user_id = p_principal) THEN
    RAISE EXCEPTION 'project_principal_not_in_workspace';
  ELSIF p_kind = 'assistant' AND NOT EXISTS (SELECT 1 FROM public.assistants a WHERE a.workspace_id = w AND a.id = p_principal
          AND public.assistant_visible_to_member(p_actor, a.id)) THEN
    RAISE EXCEPTION 'project_assistant_unavailable';
  ELSIF p_kind NOT IN ('user','assistant') THEN
    RAISE EXCEPTION 'project_principal_invalid';
  END IF;
END $$;
COMMIT;

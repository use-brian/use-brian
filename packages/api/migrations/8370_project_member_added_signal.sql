BEGIN;

CREATE OR REPLACE FUNCTION public.advance_admission_authority_policy() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE old_row jsonb; new_row jsonb; old_workspace uuid; new_workspace uuid; target uuid;
BEGIN
  old_row:=CASE WHEN TG_OP='INSERT' THEN NULL ELSE to_jsonb(OLD) END;
  new_row:=CASE WHEN TG_OP='DELETE' THEN NULL ELSE to_jsonb(NEW) END;
  IF TG_TABLE_NAME IN('workspace_project_members','assistant_project_grants') THEN
    SELECT workspace_id INTO old_workspace FROM public.workspace_projects WHERE id=(old_row->>'project_id')::uuid;
    SELECT workspace_id INTO new_workspace FROM public.workspace_projects WHERE id=(new_row->>'project_id')::uuid;
  ELSE
    old_workspace:=(old_row->>'workspace_id')::uuid;
    new_workspace:=(new_row->>'workspace_id')::uuid;
  END IF;
  FOR target IN SELECT DISTINCT id FROM unnest(ARRAY[old_workspace,new_workspace]) AS affected(id) WHERE id IS NOT NULL ORDER BY id LOOP
    -- Old assistant writers may already hold the assistant row. Never wait
    -- backwards against a workspace-first admission; SQLSTATE 55P03 is retryable.
    IF TG_TABLE_NAME='assistants' THEN
      PERFORM 1 FROM public.workspaces WHERE id=target FOR UPDATE NOWAIT;
    ELSE
      PERFORM 1 FROM public.workspaces WHERE id=target FOR UPDATE;
    END IF;
    IF FOUND THEN
      INSERT INTO public.workspace_access_policies(workspace_id) VALUES(target)
        ON CONFLICT(workspace_id) DO UPDATE SET revision=workspace_access_policies.revision+1;
      -- BEFORE INSERT also runs for ON CONFLICT. Keep an existing membership's
      -- generic signal, including when the upsert changes its role.
      IF TG_TABLE_NAME='workspace_project_members' AND TG_OP='INSERT' AND NOT EXISTS (
        SELECT 1 FROM public.workspace_project_members
        WHERE project_id=(new_row->>'project_id')::uuid AND user_id=(new_row->>'user_id')::uuid
      ) THEN
        PERFORM pg_notify('brain_events',json_build_object('workspaceId',target,'primitive','workspace_config',
          'action','update','change','project_member_added')::text);
      ELSE
        PERFORM pg_notify('brain_events',json_build_object('workspaceId',target,'primitive','workspace_config','action','update')::text);
      END IF;
    END IF;
  END LOOP;
  IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END $$;
COMMIT;

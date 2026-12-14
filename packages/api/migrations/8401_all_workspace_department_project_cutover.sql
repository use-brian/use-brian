-- One data migration and ledger receipt for the entire existing workspace inventory.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30min';
SET LOCAL row_security = off;
-- Keep workspace creation, removal and owner changes out of the inventory until commit.
LOCK TABLE public.workspaces IN SHARE ROW EXCLUSIVE MODE;
DO $cutover$
DECLARE target record;
BEGIN
  FOR target IN
    SELECT w.id, w.owner_user_id FROM public.workspaces w
    WHERE NOT EXISTS (SELECT FROM public.owned_workspace_department_project_cutovers c WHERE c.workspace_id=w.id)
    ORDER BY w.id
  LOOP
    BEGIN
      -- A disabled shared space may contain deliberately inaccessible material.
      -- Do not undo a prior disable or change department read policy on upgrade.
      -- A workspace with no shared scopes can activate native Projects atomically.
      UPDATE public.workspaces w SET project_shared_spaces=true
        WHERE w.id=target.id AND w.department_read_v2 AND NOT w.project_shared_spaces
          AND NOT EXISTS (SELECT FROM public.project_shared_scopes s WHERE s.workspace_id=w.id);
      PERFORM public.detach_owned_workspace_project_focus(target.id,target.owner_user_id);
      PERFORM public.detach_owned_workspace_task_focus(target.id,target.owner_user_id);
      PERFORM public.provision_owned_workspace_department_projects(target.id,target.owner_user_id);
      IF EXISTS (SELECT FROM public.workspace_projects WHERE workspace_id=target.id) THEN
        PERFORM public.finish_owned_workspace_department_project_cutover(target.id,target.owner_user_id);
      ELSE
        -- Detach/provision above validated and locked the workspace, checked its
        -- owner and capabilities, and found no retained Project chats/tasks.
        -- With no catalogue rows there are no IDs to retire or destinations to
        -- validate. Seal native mode even if no department has been created yet.
        INSERT INTO public.owned_workspace_department_project_cutovers(workspace_id,owner_id,retired_projects)
          VALUES(target.id,target.owner_user_id,0);
      END IF;
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'Department Project cutover blocked for workspace %: %', target.id, SQLERRM USING ERRCODE=SQLSTATE;
    END;
  END LOOP;
  IF EXISTS (SELECT FROM public.workspaces w WHERE NOT EXISTS (
      SELECT FROM public.owned_workspace_department_project_cutovers c WHERE c.workspace_id=w.id))
    OR EXISTS (SELECT FROM public.workspace_projects WHERE department_id IS NULL
      OR department_seed_source_project_id IS NOT NULL OR department_browse_enabled) THEN
    RAISE EXCEPTION 'all_workspace_department_project_cutover_incomplete';
  END IF;
END
$cutover$;
COMMIT;

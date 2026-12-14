-- Earlier builds of 8401 did not initialize workspaces created after cutover.
-- Seal those workspaces too; an ordinary upgrade through 8401 has none.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30min';
SET LOCAL row_security = off;
LOCK TABLE public.workspaces IN SHARE ROW EXCLUSIVE MODE;
DO $catchup$
DECLARE w record;
BEGIN
  FOR w IN SELECT id,owner_user_id FROM public.workspaces ws WHERE NOT EXISTS (
    SELECT FROM public.owned_workspace_department_project_cutovers c WHERE c.workspace_id=ws.id
  ) ORDER BY id LOOP
    BEGIN
      UPDATE public.workspaces ws SET project_shared_spaces=true WHERE ws.id=w.id AND ws.department_read_v2
        AND NOT ws.project_shared_spaces AND NOT EXISTS (SELECT FROM public.project_shared_scopes s WHERE s.workspace_id=ws.id);
      PERFORM public.detach_owned_workspace_project_focus(w.id,w.owner_user_id);
      PERFORM public.detach_owned_workspace_task_focus(w.id,w.owner_user_id);
      PERFORM public.provision_owned_workspace_department_projects(w.id,w.owner_user_id);
      PERFORM public.finish_owned_workspace_department_project_cutover(w.id,w.owner_user_id);
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'Department Project catch-up blocked for workspace %: %', w.id, SQLERRM USING ERRCODE=SQLSTATE;
    END;
  END LOOP;
END
$catchup$;
COMMIT;

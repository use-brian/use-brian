-- The authenticated chat receipt is unchanged; extend its terminal authority
-- check to a Project whose audience must also meet its owning Department.
BEGIN;
DO $native_room$
DECLARE
  target regprocedure:='public.require_session_creation_admission()'::regprocedure;
  definition text:=pg_get_functiondef(target);
  legacy text:=$old$OR NEW.context_group_id IS NOT NULL
        OR NEW.context_compartments IS DISTINCT FROM ARRAY['project:'||NEW.context_project_id::text]$old$;
  native text:=$new$OR (CASE WHEN EXISTS (SELECT 1 FROM public.workspace_projects p WHERE p.workspace_id=NEW.workspace_id
          AND p.id=NEW.context_project_id AND p.department_id IS NOT NULL) THEN
          NEW.context_group_id IS NULL OR public.native_department_personal_chat_allows(NEW.workspace_id,actor,
            NEW.assistant_id,NEW.context_group_id,NEW.context_project_id,NEW.context_compartments) IS NOT TRUE
        ELSE NEW.context_group_id IS NOT NULL OR NEW.context_compartments IS DISTINCT FROM ARRAY['project:'||NEW.context_project_id::text]
        END)$new$;
BEGIN
  IF length(definition)-length(replace(definition,legacy,''))<>length(legacy) THEN
    RAISE EXCEPTION 'department_project_shared_chat_guard_changed'; END IF;
  EXECUTE replace(definition,legacy,native);
  IF public.native_turn_helpers_current() IS NOT TRUE OR public.native_turn_publication_contract() IS NOT TRUE
    OR public.native_retained_helpers_current() IS NOT TRUE THEN
    RAISE EXCEPTION 'department_project_shared_chat_contract_changed'; END IF;
END
$native_room$;
COMMIT;

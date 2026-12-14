-- Use the existing native authenticated personal-root receipt and trigger.
-- Accept Department + Project labels only for independent native Projects.
BEGIN;
CREATE FUNCTION public.native_department_personal_chat_allows(w uuid,actor uuid,aid uuid,team uuid,project uuid,compartments text[])
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $chat$
 SELECT actor IS NOT NULL AND actor IS NOT DISTINCT FROM nullif(current_setting('app.current_user_id',true),'')::uuid
   AND EXISTS(SELECT 1 FROM workspace_projects p JOIN assistants a ON a.workspace_id=p.workspace_id AND a.id=aid
     WHERE p.workspace_id=w AND p.id=project AND p.department_id IS NOT NULL AND p.department_seed_source_project_id IS NULL
       AND p.status='active' AND (team IS NULL OR team=p.department_id)
       AND $6=ARRAY['project:'||p.id::text,'team:'||p.department_id::text]
       AND native_department_project_member(w,project,'user',actor)
       AND native_department_project_member(w,project,'assistant',aid)
       AND (a.team_scope_mode='all' OR a.compartments IS NULL OR ('team:'||p.department_id::text)=ANY(a.compartments))
       AND (a.team_scope_mode<>'assigned' OR EXISTS(SELECT 1 FROM workspace_group_assistants ga JOIN workspace_groups g ON g.id=ga.group_id
           WHERE ga.assistant_id=aid AND g.workspace_id=w AND g.kind='team' AND (g.read_all OR g.id=p.department_id OR EXISTS(
             SELECT 1 FROM workspace_group_compartment_grants gcg WHERE gcg.group_id=g.id AND gcg.compartment_key='team:'||p.department_id::text))))
       AND member_operation_scope_allows(w,a.clearance,$6,true))
$chat$;
REVOKE ALL ON FUNCTION public.native_department_personal_chat_allows(uuid,uuid,uuid,uuid,uuid,text[]) FROM PUBLIC,app_user;
DO $guard$
DECLARE
 routine regprocedure:='public.personal_web_session_scope_allows(uuid,uuid,uuid,uuid,uuid,text[])'::regprocedure;
 definition text:=pg_get_functiondef(routine);
 marker text:='IF team IS NULL THEN';
 native_branch text:='IF project IS NOT NULL AND EXISTS(SELECT 1 FROM public.workspace_projects p WHERE p.workspace_id=w AND p.id=project AND p.department_id IS NOT NULL) THEN RETURN public.native_department_personal_chat_allows(w,actor,aid,team,project,compartments); END IF;';
BEGIN
 IF length(definition)-length(replace(definition,marker,''))<>length(marker) THEN
   RAISE EXCEPTION 'department_project_personal_chat_guard_changed';END IF;
 EXECUTE replace(definition,marker,native_branch||chr(10)||marker);
END
$guard$;
COMMIT;

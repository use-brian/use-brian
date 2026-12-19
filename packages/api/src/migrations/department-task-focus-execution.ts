import { sessionKindSql } from '../session-kind.js'
import { retirementSetup } from './department-oauth-consent-execution.js'

/** [COMP:api/migration-execution-sql] Pending cutovers only. A user's own
 * personal chat can be provenance without imposing a private Task partition.
 * Keep the original 8395 edge/descendant vetoes and every audited write.
 */
export const projectCutover = '8401_all_workspace_department_project_cutover.sql'
export const projectCatchup = '8402_finish_interim_workspace_projects.sql'

const setup = `
-- Keep a concurrent conversion from introducing a roster after the absence check.
LOCK TABLE public.project_shared_scopes IN SHARE ROW EXCLUSIVE MODE;
DO $task_cutover$
DECLARE
  body text;
  guard constant text := 'old_task.parent_id IS NOT NULL OR old_task.source_session_id IS NOT NULL OR old_task.source_episode_id IS NOT NULL';
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc
    WHERE oid='public.detach_owned_workspace_task_focus(uuid,uuid)'::regprocedure;
  IF encode(sha256(convert_to(body,'UTF8')),'hex') IS DISTINCT FROM
      '59cc8aebbdf3e0cc8c735fee42028a4b91172dc208d865b6501881a6d6159c09' THEN
    RAISE EXCEPTION 'unexpected_task_focus_cleanup_body';
  END IF;

  -- Verify roots before children, regardless of physical UUID order.
  body := replace(body,'ORDER BY t.id FOR UPDATE OF t','ORDER BY (t.parent_id IS NOT NULL), t.id FOR UPDATE OF t');
  body := replace(body,guard,'(' || guard || ') AND NOT EXISTS (' || $provenance$
    SELECT 1 FROM public.sessions c
    JOIN public.conversation_envelopes e ON e.session_id=c.id AND e.workspace_id=p_workspace
    JOIN public.workspace_projects p ON p.workspace_id=p_workspace AND p.id=ANY(old_task.project_ids)
    WHERE c.id=old_task.source_session_id AND c.user_id=old_task.created_by_user_id
      AND ${sessionKindSql.nativePrivatePromptChat('c')} AND c.transient IS FALSE
      AND c.context_group_id IS NULL AND c.context_project_id IS NULL AND c.context_compartments='{}'
      AND e.visibility='private_by_kind' AND e.project_ids='{}' AND e.compartments='{}'
      AND public.conversation_legacy_enrolled(c.id,p_workspace,c.user_id,c.assistant_id)
      AND old_task.source='user' AND old_task.source_episode_id IS NULL AND old_task.source_start_ms IS NULL
      AND (old_task.created_by_assistant_id IS NULL OR old_task.created_by_assistant_id=c.assistant_id)
      AND old_task.scope_held IS FALSE AND old_task.sensitivity='internal'
      AND old_task.user_id IS NULL AND old_task.assistant_id IS NULL AND old_task.compartments='{}'
      AND old_task.home_kind IS NULL AND old_task.home_id IS NULL
      AND cardinality(old_task.project_ids)=1 AND p.department_id IS NULL AND p.status='active'
      AND NOT EXISTS (SELECT FROM public.project_shared_scopes s WHERE s.workspace_id=p_workspace AND s.project_id=p.id)
      AND (old_task.parent_id IS NULL OR EXISTS (
        SELECT FROM public.tasks parent JOIN public.owned_workspace_task_focus_moves m
          ON m.workspace_id=parent.workspace_id AND m.task_id=parent.id
        WHERE parent.workspace_id=p_workspace AND parent.id=old_task.parent_id
          AND parent.logical_id<>old_task.logical_id AND parent.parent_id IS NULL
          AND parent.valid_to IS NULL AND parent.retracted_at IS NULL AND parent.scope_held IS FALSE
          AND parent.source_session_id=c.id AND parent.created_by_user_id=c.user_id
          AND parent.sensitivity=old_task.sensitivity AND parent.user_id IS NULL AND parent.assistant_id IS NULL
          AND parent.compartments='{}' AND parent.project_ids='{}'
          AND m.transaction_id=pg_current_xact_id_if_assigned()
          AND m.previous_scope->'projectIds'=to_jsonb(old_task.project_ids)
          AND m.next_digest=sha256(convert_to((to_jsonb(parent)-ARRAY['scope_version','updated_at'])::text,'UTF8'))))
    FOR SHARE OF c,e,p
  $provenance$ || ')');
  EXECUTE format('CREATE FUNCTION pg_temp.cutover_task_focus(p_workspace uuid,p_owner uuid)
    RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public,pg_temp
    SET row_security=off SET TimeZone=''UTC'' AS %L',body);
END
$task_cutover$;
`

export function departmentTaskFocusExecutionSql(sql: string): string {
  const lock = 'LOCK TABLE public.workspaces IN SHARE ROW EXCLUSIVE MODE;'
  return sql.replace(lock, () => lock + setup + retirementSetup)
    .replace('PERFORM public.finish_owned_workspace_department_project_cutover(', 'PERFORM pg_temp.cutover_finish(')
    .replace('PERFORM public.detach_owned_workspace_task_focus(', 'PERFORM pg_temp.cutover_task_focus(')
    .replace('COMMIT;', 'DROP FUNCTION pg_temp.cutover_finish(uuid,uuid);\nDROP FUNCTION pg_temp.cutover_task_focus(uuid,uuid);\nCOMMIT;')
}

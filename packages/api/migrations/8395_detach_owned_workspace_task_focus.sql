-- Owner-pool removal of legacy Project scope, including hard labels and home.
-- The ordinary write guards recognize only the staged, transaction-bound
-- before/after pair. No actor impersonation or trigger suspension.
BEGIN;
ALTER TABLE public.owned_workspace_project_focus_cleanup
  ADD COLUMN detached_tasks integer CHECK (detached_tasks >= 0);

CREATE TABLE public.owned_workspace_task_focus_moves (
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  task_id uuid NOT NULL,
  transaction_id xid8 NOT NULL,
  previous_scope jsonb NOT NULL,
  before_digest bytea NOT NULL,
  next_digest bytea NOT NULL,
  PRIMARY KEY(workspace_id,task_id)
);
ALTER TABLE public.owned_workspace_task_focus_moves ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.owned_workspace_task_focus_moves FROM PUBLIC;

CREATE FUNCTION public.owned_workspace_task_focus_move_matches(old_task public.tasks,new_task public.tasks)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,public,pg_temp SET TimeZone='UTC'
AS $proof$
  SELECT coalesce(
    (old_row-ARRAY['project_ids','compartments','home_kind','home_id','scope_version','updated_at'])=
    (new_row-ARRAY['project_ids','compartments','home_kind','home_id','scope_version','updated_at'])
    AND (new_row->>'scope_version')::bigint IN ((old_row->>'scope_version')::bigint,(old_row->>'scope_version')::bigint+1)
    AND EXISTS (SELECT 1 FROM public.owned_workspace_task_focus_moves m
      WHERE m.workspace_id=(old_row->>'workspace_id')::uuid AND m.task_id=(old_row->>'id')::uuid
        AND m.transaction_id=pg_current_xact_id_if_assigned()
        AND m.before_digest=sha256(convert_to(old_row::text,'UTF8'))
        AND m.next_digest=sha256(convert_to((new_row-ARRAY['scope_version','updated_at'])::text,'UTF8'))), false)
  FROM (SELECT to_jsonb(old_task) AS old_row,to_jsonb(new_task) AS new_row) r
$proof$;

-- Removing a Project home is a canonical field change. Admit it in both
-- BEFORE guards and the deferred source guard, without admitting other edits.
DO $install$
DECLARE
  entry record;
  routine regprocedure;
  definition text;
  replacement text;
BEGIN
  FOR entry IN SELECT * FROM (VALUES
    ('public.application_guard_canonical_task_fields()',
     'IF NOT EXISTS(SELECT 1 FROM workspaces w WHERE w.id=NEW.workspace_id) THEN RETURN NEW;END IF;',
     'IF TG_OP=''UPDATE'' AND public.owned_workspace_task_focus_move_matches(OLD,NEW) THEN RETURN NEW;END IF;'),
    ('public.application_force_native_task_written_field()',
     'IF NOT EXISTS(SELECT 1 FROM workspaces WHERE id=NEW.workspace_id) THEN RETURN NEW;END IF;',
     'IF TG_OP=''UPDATE'' AND TG_NAME IN (''zz_application_task_field_project_ids'',''zz_application_task_field_compartments'',''zz_application_task_field_home_kind'',''zz_application_task_field_home_id'') AND public.owned_workspace_task_focus_move_matches(OLD,NEW) THEN RETURN NEW;END IF;'),
    ('public.application_recheck_native_task_sources()',
     'IF NOT EXISTS(SELECT 1 FROM workspaces w WHERE w.id=NEW.workspace_id) THEN RETURN NULL;END IF;',
     'IF TG_OP=''UPDATE'' AND public.owned_workspace_task_focus_move_matches(OLD,NEW) THEN RETURN NULL;END IF;')
  ) AS owners(signature,old_clause,new_clause)
  LOOP
    routine:=entry.signature::regprocedure;
    definition:=pg_get_functiondef(routine);
    replacement:=replace(definition,entry.old_clause,entry.old_clause||chr(10)||entry.new_clause);
    IF length(replacement)-length(definition)<>length(entry.new_clause)+1 THEN
      RAISE EXCEPTION 'owned_workspace_task_focus_guard_changed: %',routine;
    END IF;
    EXECUTE replacement;
  END LOOP;
END
$install$;

CREATE FUNCTION public.detach_owned_workspace_task_focus(p_workspace uuid,p_owner uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER
SET search_path=pg_catalog,public,pg_temp SET row_security=off SET TimeZone='UTC'
AS $cleanup$
DECLARE
  old_task public.tasks;
  next_task public.tasks;
  new_task public.tasks;
  legacy_ids uuid[];
  legacy_labels text[];
  known_ids uuid[];
  known_labels text[];
  completed integer;
  moved integer := 0;
  retained integer := 0;
BEGIN
  PERFORM 1 FROM public.workspaces w JOIN public.workspace_members m ON m.workspace_id=w.id
    AND m.user_id=w.owner_user_id AND m.role='owner'
    WHERE w.id=p_workspace AND w.owner_user_id=p_owner AND w.department_read_v2 FOR UPDATE OF w FOR SHARE OF m;
  IF NOT FOUND THEN RAISE EXCEPTION 'owned_workspace_project_focus_target_mismatch'; END IF;
  SELECT c.detached_tasks,c.retained_project_tasks INTO completed,retained
  FROM public.owned_workspace_project_focus_cleanup c WHERE c.workspace_id=p_workspace FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'owned_workspace_web_chat_focus_cleanup_required'; END IF;
  IF completed IS NOT NULL THEN
    RETURN jsonb_build_object('detachedTasks',completed,'retainedProjectTasks',retained,'replayed',true);
  END IF;
  retained := 0;

  -- Only the target workspace's verified legacy catalogue authorizes removal.
  SELECT coalesce(array_agg(id) FILTER (WHERE department_id IS NULL),'{}'),
    coalesce(array_agg('project:'||id) FILTER (WHERE department_id IS NULL),'{}'),
    coalesce(array_agg(id),'{}'),coalesce(array_agg('project:'||id),'{}')
    INTO legacy_ids,legacy_labels,known_ids,known_labels
    FROM (SELECT id,department_id FROM public.workspace_projects WHERE workspace_id=p_workspace FOR SHARE) p;
  IF EXISTS (SELECT FROM public.tasks t WHERE t.workspace_id=p_workspace AND (
    EXISTS (SELECT FROM unnest(t.project_ids) id WHERE (id=ANY(known_ids)) IS NOT TRUE)
    OR (t.home_kind='project' AND (t.home_id=ANY(known_ids)) IS NOT TRUE)
    OR EXISTS (SELECT FROM unnest(t.compartments) label WHERE label LIKE 'project:%' AND NOT label=ANY(known_labels)))) THEN
    RAISE EXCEPTION 'owned_workspace_task_unknown_project_scope';
  END IF;

  FOR old_task IN
    SELECT t.* FROM public.tasks t WHERE t.workspace_id=p_workspace
      AND (t.project_ids && legacy_ids OR (t.home_kind='project' AND t.home_id=ANY(legacy_ids))
        OR t.compartments && legacy_labels)
    ORDER BY t.id FOR UPDATE OF t
  LOOP
    -- Do not turn off independent source protection or invalidate another
    -- resource's authorization. A Task's own historical revisions are not
    -- independent sources; leave their lineage/identity intact and audit the
    -- scope projection on each physical row. Anything else fails cutover closed.
    IF (old_task.valid_to IS NULL AND old_task.retracted_at IS NULL AND (
         old_task.parent_id IS NOT NULL OR old_task.source_session_id IS NOT NULL OR old_task.source_episode_id IS NOT NULL))
      OR EXISTS (SELECT 1 FROM public.application_scope_source_edges(p_workspace,'task',old_task.id,old_task.scope_version::text) e
        WHERE NOT EXISTS (SELECT 1 FROM public.tasks prior WHERE prior.workspace_id=p_workspace
          AND prior.logical_id=old_task.logical_id AND prior.id=e.id
          AND e.kind='task' AND prior.valid_to IS NOT NULL))
      OR EXISTS (SELECT 1 FROM public.scope_descendant_resources(p_workspace,'task',old_task.id)) THEN
      retained:=retained+1;
      CONTINUE;
    END IF;

    next_task:=old_task;
    IF old_task.project_ids && legacy_ids THEN
      next_task.project_ids:=ARRAY(SELECT id FROM unnest(old_task.project_ids) WITH ORDINALITY AS p(id,ord)
        WHERE NOT id=ANY(legacy_ids) ORDER BY ord);
    END IF;
    IF old_task.compartments && legacy_labels THEN
      next_task.compartments:=ARRAY(SELECT label FROM unnest(old_task.compartments) WITH ORDINALITY AS c(label,ord)
        WHERE label IS NULL OR NOT label=ANY(legacy_labels) ORDER BY ord);
    END IF;
    IF old_task.home_kind='project' AND old_task.home_id=ANY(legacy_ids) THEN
      next_task.home_kind:=NULL;
      next_task.home_id:=NULL;
    END IF;

    INSERT INTO public.owned_workspace_task_focus_moves(workspace_id,task_id,transaction_id,previous_scope,before_digest,next_digest)
      VALUES(p_workspace,old_task.id,pg_current_xact_id(),jsonb_build_object('projectIds',old_task.project_ids,
        'compartments',old_task.compartments,'homeKind',old_task.home_kind,'homeId',old_task.home_id,'version',old_task.scope_version),
        sha256(convert_to(to_jsonb(old_task)::text,'UTF8')),
        sha256(convert_to((to_jsonb(next_task)-ARRAY['scope_version','updated_at'])::text,'UTF8')));
    UPDATE public.tasks t SET project_ids=next_task.project_ids,compartments=next_task.compartments,
      home_kind=next_task.home_kind,home_id=next_task.home_id WHERE t.workspace_id=p_workspace AND t.id=old_task.id
      AND t.scope_version=old_task.scope_version RETURNING t.* INTO new_task;
    IF NOT FOUND OR new_task.scope_version<>old_task.scope_version+1
      OR NOT public.owned_workspace_task_focus_move_matches(old_task,new_task) THEN
      RAISE EXCEPTION 'owned_workspace_task_focus_source_changed';
    END IF;
    INSERT INTO public.context_scope_reclassification_events
      (workspace_id,primitive,row_id,previous_compartments,next_compartments,previous_project_ids,next_project_ids,actor_user_id,reason,widening)
      VALUES (p_workspace,'task',old_task.id,old_task.compartments,new_task.compartments,old_task.project_ids,new_task.project_ids,
        p_owner,'Owned workspace removal of legacy Project scope',
        (old_task.home_kind IS NOT DISTINCT FROM 'project' AND new_task.home_kind IS NULL)
          OR old_task.compartments IS DISTINCT FROM new_task.compartments
          OR EXISTS (SELECT 1 FROM public.project_shared_scopes s WHERE s.workspace_id=p_workspace
            AND s.project_id=ANY(old_task.project_ids) AND NOT s.project_id=ANY(new_task.project_ids)));
    moved:=moved+1;
  END LOOP;

  UPDATE public.owned_workspace_project_focus_cleanup SET detached_tasks=moved,retained_project_tasks=retained WHERE workspace_id=p_workspace;
  RETURN jsonb_build_object('detachedTasks',moved,'retainedProjectTasks',retained,'replayed',false);
END
$cleanup$;
REVOKE ALL ON FUNCTION public.detach_owned_workspace_task_focus(uuid,uuid),
  public.owned_workspace_task_focus_move_matches(public.tasks,public.tasks) FROM PUBLIC;
DO $privileges$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='app_user') THEN
    REVOKE ALL ON public.owned_workspace_task_focus_moves FROM app_user;
    REVOKE ALL ON FUNCTION public.detach_owned_workspace_task_focus(uuid,uuid),
      public.owned_workspace_task_focus_move_matches(public.tasks,public.tasks) FROM app_user;
  END IF;
END
$privileges$;
COMMIT;

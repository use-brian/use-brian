-- Unfile existing Web chats in the selected owned workspace. Remove the
-- legacy Project boundary only, not the visibility, participants, cap,
-- Department labels, message authorship, or original conversation IDs.
BEGIN;

CREATE TABLE public.owned_workspace_project_focus_cleanup (
  workspace_id uuid PRIMARY KEY REFERENCES public.workspaces(id) ON DELETE CASCADE,
  workspace_owner_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  detached_web_chats integer NOT NULL CHECK (detached_web_chats >= 0),
  retained_project_chats integer NOT NULL CHECK (retained_project_chats >= 0),
  retained_project_tasks integer NOT NULL CHECK (retained_project_tasks >= 0),
  completed_at timestamptz NOT NULL DEFAULT statement_timestamp()
);
ALTER TABLE public.owned_workspace_project_focus_cleanup ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.owned_workspace_project_focus_cleanup FROM PUBLIC;

CREATE FUNCTION public.detach_owned_workspace_project_focus(p_workspace uuid,p_owner uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER
SET search_path=pg_catalog,public,pg_temp
SET row_security=off
AS $cleanup$
DECLARE
  s record;
  before_state jsonb;
  after_state jsonb;
  next_version bigint;
  legacy_ids uuid[];
  legacy_labels text[];
  moved integer := 0;
  retained_chats integer;
  retained_tasks integer;
  saved public.owned_workspace_project_focus_cleanup;
BEGIN
  -- Explicit workspace + expected owner protects against the wrong tenant
  -- or a changed owner. Both are operator configuration, not an API input.
  PERFORM 1 FROM public.workspaces w JOIN public.workspace_members m ON m.workspace_id=w.id
    AND m.user_id=w.owner_user_id AND m.role='owner'
    WHERE w.id=p_workspace AND w.owner_user_id=p_owner FOR UPDATE OF w FOR SHARE OF m;
  IF NOT FOUND THEN RAISE EXCEPTION 'owned_workspace_project_focus_target_mismatch'; END IF;
  SELECT * INTO saved FROM public.owned_workspace_project_focus_cleanup c WHERE c.workspace_id=p_workspace;
  IF FOUND THEN
    RETURN jsonb_build_object('detachedWebChats',saved.detached_web_chats,
      'retainedProjectChats',saved.retained_project_chats,'retainedProjectTasks',saved.retained_project_tasks,'replayed',true);
  END IF;

  SELECT coalesce(array_agg(p.id),'{}'),coalesce(array_agg('project:'||p.id::text),'{}')
    INTO legacy_ids,legacy_labels FROM (SELECT id FROM public.workspace_projects
      WHERE workspace_id=p_workspace AND department_id IS NULL ORDER BY id FOR SHARE) p;
  -- Older sessions predate the envelope insert trigger. Do not depend on the
  -- background backfill or classify unrelated conversations. For a NULL
  -- workspace root use the frozen history receipt, never just a message's ID.
  FOR s IN
    SELECT c.id FROM public.sessions c
    WHERE c.channel_type='web' AND c.app_origin='chat' AND c.anchor_kind='none'
      AND c.anchor_ref IS NULL AND c.transient IS NOT TRUE
      AND (c.workspace_id=p_workspace OR (c.workspace_id IS NULL AND EXISTS (
        SELECT 1 FROM public.session_legacy_history h WHERE h.session_id=c.id AND h.workspace_id=p_workspace)))
      AND NOT EXISTS (SELECT 1 FROM public.conversation_envelopes e WHERE e.session_id=c.id)
      AND (c.context_project_id=ANY(legacy_ids) OR c.context_compartments && legacy_labels
        OR EXISTS (SELECT 1 FROM public.session_messages m WHERE m.session_id=c.id AND m.workspace_id=p_workspace
          AND (m.project_ids && legacy_ids OR m.compartments && legacy_labels)))
    ORDER BY c.id FOR UPDATE OF c
  LOOP
    PERFORM public.classify_conversation_envelope(s.id,true);
    IF NOT EXISTS (SELECT 1 FROM public.conversation_envelopes e WHERE e.session_id=s.id AND e.workspace_id=p_workspace) THEN
      RAISE EXCEPTION 'owned_workspace_project_focus_history_workspace_mismatch';
    END IF;
  END LOOP;

  FOR s IN
    SELECT c.id,c.workspace_id,c.context_project_id,c.context_compartments,e.version AS envelope_version,e.visibility,
      CASE WHEN c.context_project_id=ANY(legacy_ids) THEN NULL ELSE c.context_project_id END AS next_project,
      ARRAY(SELECT label FROM unnest(e.compartments) WITH ORDINALITY x(label,ord)
         WHERE label IS NULL OR NOT label=ANY(legacy_labels) ORDER BY ord) AS next_labels,
      ARRAY(SELECT id FROM unnest(e.project_ids) WITH ORDINALITY x(id,ord)
         WHERE id IS NULL OR NOT id=ANY(legacy_ids) ORDER BY ord) AS next_projects
    FROM public.sessions c
    JOIN public.conversation_envelopes e ON e.session_id=c.id AND e.workspace_id=p_workspace
    -- 8203 captured private roots before workspace_id was populated. For
    -- these roots require a receipt and authenticate it below before moving.
    WHERE (c.workspace_id=p_workspace OR (c.workspace_id IS NULL AND e.visibility='private_by_kind'
      AND EXISTS (SELECT 1 FROM public.session_legacy_history h WHERE h.session_id=c.id))) AND c.channel_type='web' AND c.app_origin='chat'
      AND c.anchor_kind='none' AND c.anchor_ref IS NULL AND c.transient IS NOT TRUE
      AND c.context_compartments=e.compartments
      AND (c.context_project_id=ANY(legacy_ids) OR e.project_ids && legacy_ids OR e.compartments && legacy_labels
        OR EXISTS (SELECT 1 FROM public.session_messages m WHERE m.session_id=c.id AND m.workspace_id=p_workspace
             AND (m.project_ids && legacy_ids OR m.compartments && legacy_labels)))
    ORDER BY c.id FOR UPDATE OF c,e
  LOOP
    -- Preserve the exact legacy binding receipt before detaching the focus.
    IF s.visibility='private_by_kind' AND EXISTS (SELECT 1 FROM public.session_legacy_history h WHERE h.session_id=s.id)
      AND public.enroll_conversation_legacy_history(s.id) IS NOT TRUE THEN CONTINUE; END IF;
    before_state := public.conversation_authority_state(s.id);
    IF ROW(s.context_project_id,s.context_compartments) IS DISTINCT FROM ROW(s.next_project,s.next_labels) THEN
      INSERT INTO public.conversation_settings_transitions
        (transaction_id,session_id,previous_project_id,next_project_id,previous_compartments,next_compartments)
        VALUES (pg_current_xact_id(),s.id,s.context_project_id,s.next_project,s.context_compartments,s.next_labels);
      UPDATE public.sessions c SET context_project_id=s.next_project,context_compartments=s.next_labels
        WHERE c.workspace_id IS NOT DISTINCT FROM s.workspace_id AND c.id=s.id AND c.context_project_id IS NOT DISTINCT FROM s.context_project_id
          AND c.context_compartments=s.context_compartments;
      IF NOT FOUND THEN RAISE EXCEPTION 'owned_workspace_project_focus_source_changed'; END IF;
      DELETE FROM public.conversation_settings_transitions t WHERE t.transaction_id=pg_current_xact_id() AND t.session_id=s.id;
    END IF;
    -- Messages carry their own stamps; changing only the root would leave the
    -- transcript filed under the retired Project. Keep non-Project stamps and
    -- let normal record invalidation run without replacing message rows.
    UPDATE public.session_messages m SET
      project_ids=CASE WHEN m.project_ids && legacy_ids THEN ARRAY(SELECT id FROM unnest(m.project_ids) WITH ORDINALITY x(id,ord)
        WHERE id IS NULL OR NOT id=ANY(legacy_ids) ORDER BY ord) ELSE m.project_ids END,
      compartments=CASE WHEN m.compartments && legacy_labels THEN ARRAY(SELECT label FROM unnest(m.compartments) WITH ORDINALITY x(label,ord)
        WHERE label IS NULL OR NOT label=ANY(legacy_labels) ORDER BY ord) ELSE m.compartments END
    WHERE m.workspace_id=p_workspace AND m.session_id=s.id AND (m.project_ids && legacy_ids OR m.compartments && legacy_labels);
    UPDATE public.conversation_envelopes e SET compartments=s.next_labels,project_ids=s.next_projects,
      version=version+1,record_data_revision=record_data_revision+1,record_dirty_from=0
      WHERE e.workspace_id=p_workspace AND e.session_id=s.id AND e.version=s.envelope_version RETURNING version INTO next_version;
    IF NOT FOUND THEN RAISE EXCEPTION 'owned_workspace_project_focus_source_changed'; END IF;
    after_state := public.conversation_authority_state(s.id);
    IF before_state IS NULL OR after_state IS NULL
      OR after_state->'contextProjectId' IS DISTINCT FROM coalesce(to_jsonb(s.next_project),'null')
      OR after_state->'compartments' IS DISTINCT FROM to_jsonb(s.next_labels)
      OR after_state->'projectIds' IS DISTINCT FROM to_jsonb(s.next_projects)
      OR (after_state-ARRAY['contextProjectId','legacyBindingDigest','compartments','projectIds']) IS DISTINCT FROM
         (before_state-ARRAY['contextProjectId','legacyBindingDigest','compartments','projectIds']) THEN
      RAISE EXCEPTION 'owned_workspace_project_focus_boundary_changed';
    END IF;
    INSERT INTO public.conversation_visibility_audit(session_id,actor_user_id,previous_version,next_version,before_envelope,after_envelope)
      VALUES(s.id,p_owner,s.envelope_version,next_version,before_state,after_state);
    moved := moved+1;
  END LOOP;

  SELECT count(*) INTO retained_chats FROM public.sessions c WHERE (c.workspace_id=p_workspace
    OR (c.workspace_id IS NULL AND EXISTS (SELECT 1 FROM public.conversation_envelopes e
         WHERE e.session_id=c.id AND e.workspace_id=p_workspace)))
    AND c.channel_type='web' AND c.app_origin='chat'
    AND (c.context_project_id=ANY(legacy_ids) OR c.context_compartments && legacy_labels
         OR EXISTS (SELECT 1 FROM public.conversation_envelopes e WHERE e.session_id=c.id AND e.workspace_id=p_workspace
                    AND (e.project_ids && legacy_ids OR e.compartments && legacy_labels))
         OR EXISTS (SELECT 1 FROM public.session_messages m WHERE m.session_id=c.id AND m.workspace_id=p_workspace
                    AND (m.project_ids && legacy_ids OR m.compartments && legacy_labels)));
  SELECT count(*) INTO retained_tasks FROM public.tasks t WHERE t.workspace_id=p_workspace
    AND t.valid_to IS NULL AND t.retracted_at IS NULL AND (cardinality(t.project_ids)>0 OR t.home_kind='project'
      OR EXISTS (SELECT 1 FROM unnest(t.compartments) label WHERE label LIKE 'project:%'));
  INSERT INTO public.owned_workspace_project_focus_cleanup
    (workspace_id,workspace_owner_id,detached_web_chats,retained_project_chats,retained_project_tasks)
    VALUES(p_workspace,p_owner,moved,retained_chats,retained_tasks);
  RETURN jsonb_build_object('detachedWebChats',moved,'retainedProjectChats',retained_chats,
    'retainedProjectTasks',retained_tasks,'replayed',false);
END
$cleanup$;

REVOKE ALL ON FUNCTION public.detach_owned_workspace_project_focus(uuid,uuid) FROM PUBLIC;
DO $privileges$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='app_user') THEN
    REVOKE ALL ON public.owned_workspace_project_focus_cleanup FROM app_user;
    REVOKE ALL ON FUNCTION public.detach_owned_workspace_project_focus(uuid,uuid) FROM app_user;
  END IF;
END
$privileges$;
COMMIT;

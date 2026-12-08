-- [COMP:api/workspace-scope-review] Inventory observes committed source
-- versions. The review commands and reference triggers still pin decisions.
BEGIN;

CREATE FUNCTION read_scope_review_inventory_entry(
  p_workspace uuid,p_kind text,p_id uuid,p_include_content boolean DEFAULT false
) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
  tab text := scope_review_source_table(p_kind);
  row_json jsonb;
  source_scope jsonb;
  version_value text;
  held_value jsonb;
  display_row jsonb;
  display_available boolean := true;
  display_value jsonb;
  title_value text;
  text_value text;
BEGIN
  IF tab IS NULL OR NOT recording_source_read_allowed(p_workspace,p_kind,p_id) THEN
    RETURN NULL;
  END IF;

  IF p_kind='session_message' THEN
    SELECT to_jsonb(m) INTO row_json FROM session_messages m JOIN sessions s ON s.id=m.session_id
      WHERE coalesce(m.workspace_id,s.workspace_id)=p_workspace AND m.id=p_id;
  ELSIF p_kind='feedback_event' THEN
    SELECT to_jsonb(e) INTO row_json FROM analytics_events e LEFT JOIN assistants a ON a.id=e.assistant_id
      WHERE coalesce(e.workspace_id,a.workspace_id)=p_workspace AND e.id=p_id AND e.event_name='feedback_negative';
  ELSIF NOT p_include_content AND p_kind IN ('memory','entity','task') THEN
    -- These versioned families share a typed envelope. Coverage needs none of
    -- the potentially large content columns and never hashes these rows.
    EXECUTE format('SELECT to_jsonb(r) FROM (
      SELECT workspace_id,user_id,assistant_id,sensitivity,compartments,project_ids,
        scope_version,scope_held,valid_to,retracted_at
      FROM %I WHERE workspace_id=$1 AND id=$2) r',tab)
      INTO row_json USING p_workspace,p_id;
  ELSE
    EXECUTE format('SELECT to_jsonb(r) FROM %I r WHERE r.workspace_id=$1 AND r.id=$2',tab)
      INTO row_json USING p_workspace,p_id;
  END IF;
  IF row_json IS NULL THEN RETURN NULL; END IF;

  -- Preserve the canonical source versions of the direct registry families.
  -- Other families preserve the review-specific versions used by saved decisions.
  IF p_kind IN ('memory','entity','entity_link','task','workspace_file','episode',
                'knowledge_entry','kb_chunk','workspace_skill_revision')
    AND row_json->>'scope_version' IS NOT NULL THEN
    IF NOT (row_json ?& ARRAY['workspace_id','sensitivity','compartments','project_ids','scope_version','scope_held'])
      OR (p_kind<>'knowledge_entry' AND NOT(row_json ?& ARRAY['user_id','assistant_id'])) THEN
      RAISE EXCEPTION 'scope_evidence_missing';
    END IF;
    version_value:=row_json->>'scope_version';
    held_value:=row_json->'scope_held';
    -- A receipt-backed routine Task may be held by its existing current
    -- source floor, regardless of the Task's physical hold column.
    IF p_kind='task' AND routine_task_sources_visible(p_id) IS NOT TRUE THEN
      held_value:='true'::jsonb;
    END IF;
  ELSE
    IF p_kind='crm_event' THEN
      source_scope:=row_json->'scope_source';
      version_value:=(row_json->>'scope_version')||':'||
        ((extract(epoch FROM (row_json->>'created_at')::timestamptz)*1000000)::numeric::text);
    ELSIF p_kind IN ('memory_verification','brain_verification','correction_audit') THEN
      source_scope:=row_json->'source_scope';
      version_value:=(row_json->>'scope_version')||':'||(row_json->>'created_at');
    ELSIF p_kind IN ('session_message','feedback_event') THEN
      version_value:=coalesce(row_json->>'scope_version','legacy:'||md5(row_json::text));
    ELSE
      version_value:=coalesce(row_json->>'scope_version',row_json->>'updated_at',
        row_json->>'last_edited_at',row_json->>'created_at','legacy')||':'||md5(row_json::text);
    END IF;
    held_value:=to_jsonb(coalesce((row_json->>'scope_held')::boolean,false) OR EXISTS(
      SELECT 1 FROM scope_resource_states s WHERE s.workspace_id=p_workspace
        AND s.resource_kind=p_kind AND s.resource_id=p_id AND s.review_state='held'));
  END IF;

  IF p_kind='workspace_skill_revision' THEN
    SELECT true,CASE WHEN p_include_content
      THEN jsonb_build_object('title',s.name,'content',s.content,'revision',row_json->'revision') END
      INTO display_available,display_row FROM workspace_skills s WHERE s.id=(row_json->>'skill_id')::uuid;
    display_available:=coalesce(display_available,false);
  ELSIF p_include_content THEN
    display_row:=row_json;
  END IF;
  IF display_row IS NOT NULL THEN
    title_value:=coalesce(display_row->>'title',display_row->>'name',display_row->>'display_name',
      display_row->>'file_name',display_row->>'path',display_row->>'event_name',display_row->>'primitive',
      display_row->>'source_kind',p_kind);
    text_value:=coalesce(display_row->>'summary',display_row->>'content',display_row->>'chunk_text',
      display_row->>'description',display_row->>'segment_text',display_row->>'payload',
      display_row->>'user_value',display_row->>'model_value',display_row->>'reason',
      display_row->>'metadata',display_row->>'fields',display_row->>'properties',
      display_row->>'attributes',display_row->>'detail',display_row->>'row_snapshot',
      display_row->>'source_ref',display_row->>'data',title_value);
    display_value:=jsonb_build_object('title',left(title_value,500),'text',left(text_value,12000));
  END IF;

  RETURN jsonb_build_object('hasContent',display_available,'content',display_value,
    'source',jsonb_build_object(
      'workspaceId',p_workspace,'userId',coalesce(source_scope->'userId',row_json->'user_id'),
      'assistantId',coalesce(source_scope->'assistantId',row_json->'assistant_id'),
      'sensitivity',coalesce(source_scope->'sensitivity',row_json->'sensitivity'),
      'compartments',coalesce(source_scope->'compartments',row_json->'compartments'),
      'projectIds',coalesce(source_scope->'projectIds',row_json->'project_ids'),
      'resourceKind',p_kind,'resourceId',p_id,'version',version_value,
      'held',held_value,'validTo',row_json->'valid_to','retractedAt',row_json->'retracted_at'));
END;
$$;

REVOKE ALL ON FUNCTION read_scope_review_inventory_entry(uuid,text,uuid,boolean) FROM PUBLIC;

COMMIT;

-- [COMP:api/external-source-access] Prove overlapping conversation histories once per source pin.
BEGIN;
SET LOCAL search_path=pg_catalog,public,pg_temp;

DO $predecessor$
BEGIN
 IF (SELECT encode(sha256(convert_to(p.prosrc,'UTF8')),'hex') FROM pg_proc p
     WHERE p.oid='public.read_admitted_external_source_dependencies_before_fields(uuid,text[],uuid[],text[])'::regprocedure)
    IS DISTINCT FROM '76390b1f7514b9c3a33c840eef3325cfffefa7b7813e6ef1be7c92a37992f334'
 THEN RAISE EXCEPTION 'external_dependency_reader_predecessor_changed';END IF;
END $predecessor$;

CREATE OR REPLACE FUNCTION public.read_admitted_external_source_dependencies_before_fields(w uuid,kinds text[],ids uuid[],versions text[])
RETURNS TABLE(node_version text,source jsonb) LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public,pg_temp AS $body$
DECLARE actor uuid:=nullif(current_setting('app.current_user_id',true),'')::uuid;
 acting uuid:=nullif(current_setting('app.v2_assistant_id',true),'')::uuid;
 dependencies jsonb; root jsonb; n integer;
 batch_fields boolean; field_ids uuid[]; field_versions text[]; entry record;
BEGIN
 IF actor IS NULL OR nullif(current_setting('app.application_id',true),'') IS NOT NULL
  OR NOT EXISTS(SELECT 1 FROM workspace_members m WHERE m.workspace_id=w AND m.user_id=actor)
  OR nullif(current_setting('app.agent_workspace_id',true),'') IS NOT NULL AND current_setting('app.agent_workspace_id',true)::uuid<>w
  OR nullif(current_setting('app.agent_actor_id',true),'') IS NOT NULL AND current_setting('app.agent_actor_id',true)::uuid<>actor
  OR acting IS NOT NULL AND (NOT EXISTS(SELECT 1 FROM assistants a WHERE a.workspace_id=w AND a.id=acting)
    OR assistant_placement_visible(actor,acting) IS NOT TRUE) THEN
  RAISE EXCEPTION 'scope_operation_denied' USING ERRCODE='42501';
 END IF;
 SELECT coalesce(jsonb_agg(jsonb_build_object('nodeVersion',d.node_version,'source',d.source)),'[]') INTO dependencies
  FROM read_external_source_dependencies(w,kinds,ids,versions) d;
 -- Empty dependencies reveal nothing; ordinary native D1 lifecycle remains unchanged.
 IF jsonb_array_length(dependencies)>0 THEN
  -- Keep public shares and privileged logins on their own admission paths.
  batch_fields:=nullif(current_setting('app.public_share_root',true),'') IS NULL AND NOT EXISTS(
   SELECT 1 FROM pg_roles login JOIN pg_class owned ON owned.oid='public.session_messages'::regclass
   WHERE login.rolname=session_user AND (login.rolsuper OR login.rolbypassrls OR pg_has_role(login.oid,owned.relowner,'USAGE'))
  );
  FOR n IN 1..cardinality(ids) LOOP
   IF batch_fields AND kinds[n]='application_field' AND EXISTS(
    SELECT 1 FROM application_field_resources f WHERE f.workspace_id=w AND f.id=ids[n]
     AND f.origin='{"kind":"native","moduleKey":"native"}' AND f.selected_version IS NULL
     AND f.type_key IN('session_message','session_message_annotation')
   ) THEN
    IF recording_source_read_allowed(w,kinds[n],ids[n]) IS NOT TRUE THEN
     RAISE EXCEPTION 'scope_operation_denied' USING ERRCODE='42501';
    END IF;
    field_ids:=array_append(field_ids,ids[n]);
    field_versions:=array_append(field_versions,versions[n]);
   ELSE
    root:=read_admitted_native_scope_snapshot(w,kinds[n],ids[n]);
    IF root IS NULL OR root->>'held' IS DISTINCT FROM 'false' THEN
     RAISE EXCEPTION 'scope_operation_denied' USING ERRCODE='42501';
    END IF;
   END IF;
  END LOOP;

  -- Both scalar source readers resolve these fields through the same current
  -- envelope. The native reader checks the recorded policy, parent, ancestry,
  -- helper contracts and expiry together. Keep the outer native gates here.
  IF field_ids IS NOT NULL THEN
   n:=0;
   FOR entry IN SELECT * FROM read_native_session_field_snapshots(w,field_ids,field_versions) ORDER BY ord LOOP
    n:=n+1;
    root:=entry.snapshot;
    IF entry.ord IS DISTINCT FROM n OR n>cardinality(field_ids) OR root IS NULL THEN
     RAISE EXCEPTION 'scope_operation_denied' USING ERRCODE='42501';
    END IF;
    -- A recorded policy can be stale while the current field remains visible.
    -- The batch reader reports that as a miss, just like a genuine hold.
    -- Only the original current-by-ID reader may admit either case. Never
    -- replace the historical dependencies, or catch a failed freshness fence.
    -- Query domains freeze their parent and membership. A held domain is
    -- terminal: replaying it would scan the same denied history again.
    IF (root='{"held":true}'::jsonb AND EXISTS(
     SELECT 1 FROM application_field_resources f WHERE f.workspace_id=w AND f.id=field_ids[n]
      AND f.selection IN('query','read','identity')
    )) OR (root->>'held'='false' AND root->>'resourceId'=field_ids[n]::text
     AND root->>'version'<>field_versions[n]) THEN
     root:=read_admitted_native_scope_snapshot(w,'application_field',field_ids[n]);
     IF root IS NULL OR root->>'held' IS DISTINCT FROM 'false' THEN
      RAISE EXCEPTION 'scope_operation_denied' USING ERRCODE='42501';
     END IF;
     CONTINUE;
    END IF;
    IF NOT root ?& ARRAY['workspaceId','userId','assistantId','sensitivity','compartments','projectIds','version','held','validTo','retractedAt']
     OR jsonb_typeof(root->'compartments') IS DISTINCT FROM 'array' OR jsonb_typeof(root->'projectIds') IS DISTINCT FROM 'array'
     OR jsonb_typeof(root->'version') IS DISTINCT FROM 'string' OR length(root->>'version')=0
     OR NOT coalesce(root->>'sensitivity' IN('public','internal','confidential'),false)
     OR root->>'workspaceId' IS DISTINCT FROM w::text OR root->>'held' IS DISTINCT FROM 'false'
     OR root->>'resourceId' IS DISTINCT FROM field_ids[n]::text
     OR root->>'resourceKind' IS DISTINCT FROM 'application_field'
     OR scope_review_state_held('application_field',field_ids[n])
     OR agent_visibility_allows(w,(root->>'userId')::uuid,(root->>'assistantId')::uuid) IS NOT TRUE
     OR workflow_evidence_envelope_visible(w,root) IS NOT TRUE THEN
     RAISE EXCEPTION 'scope_operation_denied' USING ERRCODE='42501';
    END IF;
   END LOOP;
   IF n<>cardinality(field_ids) THEN RAISE EXCEPTION 'scope_operation_denied' USING ERRCODE='42501';END IF;
  END IF;
 END IF;
 RETURN QUERY SELECT value->>'nodeVersion',value->'source' FROM jsonb_array_elements(dependencies);
END $body$;
REVOKE ALL ON FUNCTION public.read_admitted_external_source_dependencies_before_fields(uuid,text[],uuid[],text[]) FROM PUBLIC;
COMMIT;

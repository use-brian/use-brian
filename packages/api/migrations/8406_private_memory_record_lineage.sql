-- [COMP:api/conversation-visibility] Admit owner-private tool creates with mixed history and Memory index evidence.
BEGIN;
SET LOCAL search_path=pg_catalog,public,pg_temp;
DO $memory_record$
DECLARE
 member record; helper regprocedure; original pg_proc; changed text;
 owner_id oid; owner_grant aclitem; runtime_grant aclitem;
BEGIN
 SELECT relowner INTO STRICT owner_id FROM pg_class WHERE oid='public.memories'::regclass;
 owner_grant:=makeaclitem(owner_id,owner_id,'EXECUTE',false);
 runtime_grant:=makeaclitem('app_user'::regrole,owner_id,'EXECUTE',false);
 IF EXISTS(SELECT 1 FROM pg_event_trigger WHERE evtenabled<>'D') THEN
  RAISE EXCEPTION 'memory_record_unreviewed_ddl_trigger';END IF;
 LOCK TABLE public.native_turn_contract_helpers IN SHARE ROW EXCLUSIVE MODE;
 IF public.native_turn_publication_contract() IS NOT TRUE OR public.native_turn_helpers_current() IS NOT TRUE
  OR public.native_retained_helpers_current() IS NOT TRUE OR public.native_conversation_conversion_contract() IS NOT TRUE
 THEN RAISE EXCEPTION 'memory_record_predecessor_contract_changed';END IF;
 FOR member IN SELECT * FROM (VALUES
  ('record_admitted_application_field_derivation(uuid,text,uuid,text,text,jsonb)','e09717426c463f354ee9491681bb80f7f51bc5a1d935e635368b56b4f273d6b4','f4c3e6d9482719f92d67e59702212bd6c1a42996fea203b84d9f3e9b482eb84f',true),
  ('require_conversation_record_current_lineage(uuid,uuid,uuid,scope_derivations)','0466521d26456939149198428f8f437ce2285bfb710f3b6e8fd3ceaaddc3631e','c64892993fc67db46888c78f203504aa5726e185d0b168baa9ae98d6d9b25f5d',false),
  ('conversation_record_derivation_current(uuid,text,uuid,text,uuid)','483a3d55811255da25405103beec668f7c03c991125e5c8aa65a0c5a26a9f4fb','e407ccd32339cfa195ebb4c1db69fe7021858f2766f3c22fa4d01b0183f84a38',false)
 ) reviewed(signature,predecessor,successor,exposed) LOOP
  helper:=to_regprocedure('public.'||member.signature);
  SELECT * INTO STRICT original FROM pg_proc WHERE oid=helper;
  IF encode(sha256(convert_to(original.prosrc,'UTF8')),'hex')<>member.predecessor
   OR original.proowner<>owner_id OR NOT original.prosecdef OR original.prolang<>(SELECT oid FROM pg_language WHERE lanname='plpgsql')
   OR original.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, public, pg_temp']
   -- As in the 8326 verifier, legacy default grants can put app_user first.
   -- Accept only the two exact writer orders; private helpers remain owner-only.
   OR (CASE WHEN member.exposed THEN original.proacl IS DISTINCT FROM ARRAY[owner_grant,runtime_grant]
     AND original.proacl IS DISTINCT FROM ARRAY[runtime_grant,owner_grant]
    ELSE original.proacl IS DISTINCT FROM ARRAY[owner_grant] END)
  THEN RAISE EXCEPTION 'memory_record_predecessor_changed: %',member.signature;END IF;
  changed:=original.prosrc;
  CASE original.proname
  WHEN 'record_admitted_application_field_derivation' THEN
   changed:=replace(changed,$before$'office_observation','private_transcript'$before$,$after$'office_observation','private_transcript','conversation_record'$after$);
   changed:=replace(changed,$before$  ELSE current:=read_entity_derivation_source$before$,$after$  ELSIF source->>'resourceKind'='conversation_record' THEN
   IF output.user_id IS DISTINCT FROM actor OR producer IS DISTINCT FROM 'tool:saveMemory:create' THEN
    RAISE EXCEPTION 'scope_operation_denied' USING ERRCODE='42501';END IF;
   current:=public.read_conversation_record_for_write(w,(source->>'resourceId')::uuid);
  ELSE current:=read_entity_derivation_source$after$);
  WHEN 'require_conversation_record_current_lineage' THEN
   changed:=replace(changed,$before$WHERE l.kind<>'conversation_record'$before$,$after$WHERE l.kind<>'conversation_record'
     -- Only the exact virtual domain of this observation is checked by its
     -- parent snapshot below. All other dependency edges remain in the walk.
     AND NOT (l.kind='application_field' AND e.kind='application_query_domain'
      AND EXISTS(SELECT 1 FROM public.application_field_observations o
       WHERE o.workspace_id=w AND o.resource_id=l.id AND o.version=l.version
        AND o.source_kind=e.kind AND o.source_id=e.id AND o.source_version=e.version
        AND (d.resource_kind='memory' AND d.user_id=actor
    AND actor=nullif(current_setting('app.current_user_id',true),'')::uuid
    AND nullif(current_setting('app.application_id',true),'') IS NULL)))$after$);
   changed:=replace(changed,$before$  IF node.kind NOT IN('session_message','session_context_revision','memory','task','workspace_file','entity','entity_link','episode')
  THEN RAISE EXCEPTION 'scope_source_changed' USING ERRCODE='42501';END IF;
  snapshot:=public.read_scope_source(w,node.kind,node.id);
$before$,$after$  IF node.kind='application_field' AND d.resource_kind='memory' AND d.user_id=actor
    AND actor=nullif(current_setting('app.current_user_id',true),'')::uuid
    AND nullif(current_setting('app.application_id',true),'') IS NULL
    AND EXISTS(SELECT 1 FROM public.application_field_resources f
     JOIN public.application_field_observations o ON o.workspace_id=f.workspace_id AND o.resource_id=f.id
     WHERE f.workspace_id=w AND f.id=node.id AND f.origin='{"kind":"native","moduleKey":"native"}'::jsonb
      AND f.type_key='memory' AND o.version=node.version AND o.source_id=f.resource_id
      AND ((f.selection='query_domain' AND o.source_kind='application_query_domain'
       AND EXISTS(SELECT 1 FROM public.application_query_domains q WHERE q.workspace_id=w AND q.id=o.source_id
        AND q.identity=o.source_version AND q.origin=f.origin AND q.type_key=f.type_key))
       OR (f.selection='query' AND o.source_kind='memory'
        AND EXISTS(SELECT 1 FROM public.memories m WHERE m.workspace_id=w AND m.id=o.source_id
         AND m.scope_version::text=o.source_version)))) THEN
   -- Recompute the historical candidates, live policy, bounds and visibility.
   snapshot:=public.read_admitted_application_field_snapshot(w,node.id,node.version);
  ELSE
   IF node.kind NOT IN('session_message','session_context_revision','memory','task','workspace_file','entity','entity_link','episode')
   THEN RAISE EXCEPTION 'scope_source_changed' USING ERRCODE='42501';END IF;
   snapshot:=public.read_scope_source(w,node.kind,node.id);
  END IF;
$after$);
  WHEN 'conversation_record_derivation_current' THEN
   changed:=replace(changed,$before$WHERE origins.kind NOT IN('conversation_record','conversation_record_current_root','conversation_record_refused')$before$,$after$WHERE origins.kind NOT IN('conversation_record','conversation_record_current_root','conversation_record_refused')
     -- Only the exact virtual domain of this observation is checked by its
     -- parent snapshot below. All other dependency edges remain in the walk.
     AND NOT (origins.kind='application_field' AND edge.kind='application_query_domain'
      AND EXISTS(SELECT 1 FROM public.application_field_observations o
       WHERE o.workspace_id=w AND o.resource_id=origins.id AND o.version=origins.version
        AND o.source_kind=edge.kind AND o.source_id=edge.id AND o.source_version=edge.version
        AND (destination.resource_kind='memory' AND destination.user_id=recipient
    AND recipient=nullif(current_setting('app.current_user_id',true),'')::uuid
    AND nullif(current_setting('app.application_id',true),'') IS NULL)))$after$);
   changed:=replace(changed,$before$  IF node.kind NOT IN('memory','task','workspace_file','entity','entity_link','episode','session_message','session_context_revision')
  THEN RETURN false;END IF;
  IF node.kind='session_message' AND recipient IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.session_messages m
   WHERE m.workspace_id=w AND m.id=node.id AND public.conversation_member_read_allowed(w,m.session_id,recipient))
   OR node.kind='session_context_revision' AND recipient IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.session_context_scope_revisions r
   WHERE r.workspace_id=w AND r.id=node.id AND public.conversation_member_read_allowed(w,r.session_id,recipient))
  THEN RETURN false;END IF;
  snapshot:=CASE WHEN node.kind IN('session_message','session_context_revision') THEN public.read_scope_source(w,node.kind,node.id)
    ELSE public.conversation_record_retained_native_source(w,node.kind,node.id,recipient) END;
$before$,$after$  IF node.kind='application_field' AND destination.resource_kind='memory' AND destination.user_id=recipient
    AND recipient=nullif(current_setting('app.current_user_id',true),'')::uuid
    AND nullif(current_setting('app.application_id',true),'') IS NULL
    AND EXISTS(SELECT 1 FROM public.application_field_resources f
     JOIN public.application_field_observations o ON o.workspace_id=f.workspace_id AND o.resource_id=f.id
     WHERE f.workspace_id=w AND f.id=node.id AND f.origin='{"kind":"native","moduleKey":"native"}'::jsonb
      AND f.type_key='memory' AND o.version=node.version AND o.source_id=f.resource_id
      AND ((f.selection='query_domain' AND o.source_kind='application_query_domain'
       AND EXISTS(SELECT 1 FROM public.application_query_domains q WHERE q.workspace_id=w AND q.id=o.source_id
        AND q.identity=o.source_version AND q.origin=f.origin AND q.type_key=f.type_key))
       OR (f.selection='query' AND o.source_kind='memory'
        AND EXISTS(SELECT 1 FROM public.memories m WHERE m.workspace_id=w AND m.id=o.source_id
         AND m.scope_version::text=o.source_version)))) THEN
   -- Recompute the historical candidates, live policy, bounds and visibility.
   snapshot:=public.read_admitted_application_field_snapshot(w,node.id,node.version);
  ELSE
   IF node.kind NOT IN('memory','task','workspace_file','entity','entity_link','episode','session_message','session_context_revision')
   THEN RETURN false;END IF;
   IF node.kind='session_message' AND recipient IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.session_messages m
    WHERE m.workspace_id=w AND m.id=node.id AND public.conversation_member_read_allowed(w,m.session_id,recipient))
    OR node.kind='session_context_revision' AND recipient IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.session_context_scope_revisions r
    WHERE r.workspace_id=w AND r.id=node.id AND public.conversation_member_read_allowed(w,r.session_id,recipient))
   THEN RETURN false;END IF;
   snapshot:=CASE WHEN node.kind IN('session_message','session_context_revision') THEN public.read_scope_source(w,node.kind,node.id)
     ELSE public.conversation_record_retained_native_source(w,node.kind,node.id,recipient) END;
  END IF;
$after$);
  END CASE;
  IF encode(sha256(convert_to(changed,'UTF8')),'hex')<>member.successor THEN
   RAISE EXCEPTION 'memory_record_successor_changed: %',member.signature;END IF;
  EXECUTE replace(pg_get_functiondef(helper),original.prosrc,changed);
  IF (SELECT to_jsonb(p) FROM pg_proc p WHERE p.oid=helper)
    IS DISTINCT FROM jsonb_set(to_jsonb(original),'{prosrc}',to_jsonb(changed))
  THEN RAISE EXCEPTION 'memory_record_metadata_changed: %',member.signature;END IF;
 END LOOP;
 IF public.native_turn_publication_contract() IS NOT TRUE OR public.native_turn_helpers_current() IS NOT TRUE
  OR public.native_retained_helpers_current() IS NOT TRUE OR public.native_conversation_conversion_contract() IS NOT TRUE
 THEN RAISE EXCEPTION 'memory_record_successor_contract_changed';END IF;
END $memory_record$;
COMMIT;

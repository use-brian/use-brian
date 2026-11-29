-- [COMP:api/application-persistence] Use relational edge reads for exact native conversation lineage.
BEGIN;
SET LOCAL search_path=pg_catalog,public,pg_temp;

DO $conversation_lineage$
DECLARE
 lineage constant text:='application_scope_lineage(uuid,text[],uuid[],text[])';
 worklist constant text:='application_native_worklist_helpers_current()';
 file_frame constant text:='read_native_file_session_cohort_frame(uuid,text[],uuid[],text[],boolean)';
 file_evidence constant text:='read_native_file_session_evidence(uuid,text[],uuid[],text[],boolean)';
 file_guard constant text:='application_native_file_capture_helpers_current()';
 title_group constant text:='application_native_title_group_helpers_current()';
 title_guard constant text:='application_native_title_acquisition_helpers_current()';
 query_stage constant text:='capture_native_session_query_stage(uuid,uuid,integer,text,jsonb,jsonb)';
 title_evidence constant text:='read_native_personal_title_group_evidence(uuid,uuid[],uuid[])';
 signatures constant text[]:=ARRAY[lineage,worklist,file_frame,file_evidence,file_guard,title_group,title_guard,query_stage,title_evidence];
 catalog_owner oid:=(SELECT relowner FROM pg_class WHERE oid='public.workspaces'::regclass);
 before_pins jsonb:='{}';
 after_pins jsonb:='{}';
 retired text[]:='{}';
 current_signature text;
 dependency text;
 dependencies text[];
 pin text;
 pin_count integer;
 registered boolean;
 normalized text;
 expected_body text;
 expected_metadata text;
 expected_acl aclitem[];
 original pg_proc;
 pinned pg_proc;
 successor pg_proc;
 changed text;
 old_pin text;
 new_pin text;
BEGIN
 LOCK TABLE public.native_turn_contract_helpers IN SHARE ROW EXCLUSIVE MODE;
 IF EXISTS(SELECT 1 FROM pg_event_trigger WHERE evtenabled<>'D')
  OR NOT EXISTS(SELECT 1 FROM public._migrations WHERE name='8354_conversation_evidence_collect.sql')
  OR public.native_turn_publication_contract() IS NOT TRUE OR public.native_turn_helpers_current() IS NOT TRUE
  OR public.native_retained_helpers_current() IS NOT TRUE OR public.native_conversation_conversion_contract() IS NOT TRUE
  OR public.application_native_worklist_helpers_current() IS NOT TRUE
 THEN RAISE EXCEPTION 'conversation_lineage_dispatch_predecessor_changed';END IF;

 FOREACH current_signature IN ARRAY signatures LOOP
  SELECT * INTO STRICT original FROM pg_proc WHERE oid=to_regprocedure('public.'||current_signature);
  registered:=current_signature IN(lineage,worklist,file_frame,file_evidence,file_guard);
  IF EXISTS(SELECT 1 FROM public.native_turn_contract_helpers h WHERE h.signature=current_signature) IS DISTINCT FROM registered
   OR registered AND NOT EXISTS(SELECT 1 FROM public.native_turn_contract_helpers h WHERE h.signature=current_signature
    AND (h.contract).oid=original.oid AND (h.contract).prosrc=original.prosrc)
   OR EXISTS(SELECT 1 FROM public.native_retained_contract_helpers h WHERE h.signature=current_signature)
   OR EXISTS(SELECT 1 FROM public.private_session_display_contract h WHERE h.signature='public.'||current_signature)
    IS DISTINCT FROM (current_signature=lineage)
  THEN RAISE EXCEPTION 'conversation_lineage_dispatch_registry_changed: %',current_signature;END IF;
  changed:=original.prosrc;
  IF current_signature=lineage THEN
   IF encode(sha256(convert_to(regexp_replace(changed,$binding$[(][0-9]+::oid,'[0-9a-f]{64}'::text[)]$binding$,
      format('(0::oid,%L::text)',repeat('0',64)),'g'),'UTF8')),'hex')<>'4a64927f89d17038c2a36253be2cfef054c7e9e3cf98bf22c4ea39df595b8523'
   THEN RAISE EXCEPTION 'conversation_lineage_dispatch_predecessor_changed';END IF;
   changed:=replace(changed,$before$ -- R2 closure still uses one UNION for all exact nodes. A Memory predecessor
 -- keeps the incoming version, while recorded derivations keep their own
 -- source versions and apply to every version of the current resource ID.$before$,$after$ -- One UNION still deduplicates exact nodes. Each relational arm has the
 -- same edges as the authenticated canonical dispatcher. A Memory predecessor
 -- keeps its incoming version, while recorded derivations retain their versions.$after$);
   changed:=replace(changed,$before$ ), lineage(kind,id,version) AS (
  SELECT * FROM unnest(kinds,ids,versions)
  UNION
  SELECT next.kind,next.id,next.version FROM lineage l
  CROSS JOIN LATERAL (
   SELECT s.source_kind AS kind,s.source_id AS id,s.source_version AS version FROM public.scope_derivations d
   JOIN public.scope_derivation_sources s ON s.workspace_id=w AND s.derivation_id=d.id
   WHERE (SELECT enabled FROM memory_edges) AND l.kind='memory'
    AND d.workspace_id=w AND d.resource_kind=l.kind AND d.resource_id=l.id
   UNION ALL$before$,$after$ ), conversation_tables AS MATERIALIZED (
  -- The native message and revision ancestor routines only emit the input ID,
  -- which the dispatcher drops. A renamed or rewritten table uses that routine.
  SELECT count(*)=2 AND coalesce(bool_and(c.relkind='r' AND NOT c.relhasrules AND NOT c.relforcerowsecurity
   AND c.relowner=current_user::regrole
   AND (SELECT count(*) FROM pg_catalog.pg_attribute a WHERE a.attrelid=c.oid
    AND a.attname IN('id','workspace_id') AND a.atttypid='uuid'::regtype AND NOT a.attisdropped)=2),false) AS current
  FROM pg_catalog.pg_class c WHERE c.oid IN(to_regclass('public.session_messages'),to_regclass('public.session_context_scope_revisions'))
 ), relational_kinds(kind) AS MATERIALIZED (
  SELECT 'memory'::text
  UNION ALL SELECT family.kind FROM (VALUES ('session_message'),('session_context_revision'),
   ('private_transcript'),('application_query_domain'),('application_field')) family(kind)
  WHERE (SELECT current FROM conversation_tables)
 ), conversation_fields AS NOT MATERIALIZED (
  SELECT f.id FROM public.application_field_resources f
  WHERE f.workspace_id=w AND f.origin='{"kind":"native","moduleKey":"native"}'::jsonb
   AND f.type_key IN('session_message','session_message_annotation')
   AND f.selection IN('read','query','identity','query_domain') AND f.selected_version IS NULL
 ), lineage(kind,id,version) AS (
  SELECT * FROM unnest(kinds,ids,versions)
  UNION
  SELECT next.kind,next.id,next.version FROM lineage l
  CROSS JOIN LATERAL (
   SELECT (SELECT enabled FROM memory_edges)
    AND EXISTS(SELECT 1 FROM relational_kinds direct WHERE direct.kind=l.kind)
    AND (l.kind IS DISTINCT FROM 'application_field' OR EXISTS(SELECT 1 FROM conversation_fields f WHERE f.id=l.id))
    AS relational OFFSET 0
  ) route
  CROSS JOIN LATERAL (
   SELECT s.source_kind AS kind,s.source_id AS id,s.source_version AS version FROM public.scope_derivations d
   -- Keep the canonical dispatcher's parent-first lookup even with stale statistics.
   CROSS JOIN LATERAL (
    SELECT source.workspace_id,source.source_kind,source.source_id,source.source_version
    FROM public.scope_derivation_sources source WHERE source.derivation_id=d.id OFFSET 0
   ) s
   WHERE route.relational AND d.workspace_id=w AND d.resource_kind=l.kind AND d.resource_id=l.id AND s.workspace_id=w
   UNION ALL
   SELECT o.source_kind,o.source_id,o.source_version FROM public.application_field_observations o
   WHERE route.relational AND l.kind='application_field'
    AND o.workspace_id=w AND o.resource_id=l.id AND o.version=l.version
   UNION ALL
   SELECT o.source_kind,o.source_id,o.source_version FROM public.application_field_observation_sources o
   WHERE route.relational AND l.kind='application_field'
    AND o.workspace_id=w AND o.resource_id=l.id AND o.version=l.version
   UNION ALL$after$);
   changed:=replace(changed,$before$    SELECT l.kind,l.id,l.version WHERE l.kind IS DISTINCT FROM 'memory' OR NOT (SELECT enabled FROM memory_edges) OFFSET 0$before$,$after$    SELECT l.kind,l.id,l.version WHERE route.relational IS NOT TRUE OFFSET 0$after$);
   changed:=replace(changed,$before$  CASE WHEN (SELECT enabled FROM memory_edges) THEN pg_current_snapshot()::text END
 INTO nodes,memory_stamp FROM bounded b;
 -- Extension calls remain volatile. Revert to the original walk if a fresh
 -- SPI snapshot differs from the one that supplied the compiled Memory edges.$before$,$after$  CASE WHEN (SELECT enabled FROM memory_edges) AND EXISTS(
   SELECT 1 FROM bounded node LEFT JOIN relational_kinds direct ON direct.kind=node.kind
   WHERE direct.kind IS NULL OR node.kind='application_field'
    AND NOT EXISTS(SELECT 1 FROM conversation_fields f WHERE f.id=node.id)
  ) THEN pg_current_snapshot()::text END
 INTO nodes,memory_stamp FROM bounded b;
 -- Relational edges share one statement snapshot. Only walks that can invoke
 -- the volatile canonical dispatcher need the independent snapshot comparison.$after$);
   IF encode(sha256(convert_to(regexp_replace(changed,$binding$[(][0-9]+::oid,'[0-9a-f]{64}'::text[)]$binding$,
      format('(0::oid,%L::text)',repeat('0',64)),'g'),'UTF8')),'hex')<>'fbc61c3e7cf914ae682b9670fb0e7bdaa7ad41987a0faeaf581dd958e5f2c948'
   THEN RAISE EXCEPTION 'conversation_lineage_dispatch_successor_changed';END IF;
  ELSE
   -- These four unregistered predecessors keep their reviewed 8351 shapes.
   IF NOT registered THEN
    normalized:=changed;
    IF current_signature IN(title_group,title_guard) THEN
     dependencies:=CASE current_signature WHEN title_group THEN ARRAY[
      'session_context_revision_allowed(uuid,uuid)','read_session_context_revision(uuid,uuid)',
      'read_session_title_revision(uuid,uuid,uuid)','native_turn_helpers_current()',
      file_evidence,'application_empty_query_helpers_current()','read_native_personal_title_group(uuid,uuid[],uuid[])']
     ELSE ARRAY[lineage,'read_entity_derivation_source(uuid,text,uuid)','session_recording_read_allowed(uuid)',
      'recording_source_read_allowed(uuid,text,uuid)',file_evidence,'read_native_personal_title_group(uuid,uuid[],uuid[])',
      title_group,'native_personal_title_group_acquisition(uuid,uuid[],uuid[])'] END;
     FOREACH dependency IN ARRAY dependencies LOOP
      SELECT * INTO STRICT pinned FROM pg_proc WHERE oid=to_regprocedure('public.'||dependency);
      pin:=format('(%s::oid,%L::text)',pinned.oid,coalesce(before_pins->>dependency,
       encode(sha256(convert_to(to_jsonb(pinned)::text,'UTF8')),'hex')));
      IF (length(normalized)-length(replace(normalized,pin,'')))/length(pin)<>1
      THEN RAISE EXCEPTION 'conversation_lineage_dispatch_title_pin_changed: %',dependency;END IF;
      normalized:=replace(normalized,pin,format('(0::oid,%L::text)',repeat('0',64)));
     END LOOP;
    ELSE
     dependency:=CASE current_signature WHEN query_stage THEN file_guard ELSE title_guard END;
     normalized:=replace(normalized,before_pins->>dependency,repeat('0',64));
    END IF;
    expected_body:=CASE current_signature
     WHEN title_group THEN 'effb3a054d234ec6c494ee11be6148495b769191de90360e7bce837e242f889c'
     WHEN title_guard THEN '24deb72ddfb53344beda034349e2c2690c127293eb0d899ef6581f3c7012ed8a'
     WHEN query_stage THEN '4733080835ab52018e1d4bd3bf529b1b31cd3f0cd6561db430983da0b6b76b86'
     WHEN title_evidence THEN '88577b021f1c3748631865cff7b886b98cb02cbf4d8cd28620de2c14bd9f8f28'
    END;
    expected_metadata:=CASE current_signature
     WHEN title_group THEN 'ca93e838fc87c3676c4b8b881b01099f61ce86d10d46d03f499b1ae3714139b3'
     WHEN title_guard THEN '0a276b8887d1fa0493d2a9eef6270014c641514f62d0c5a63d7c2bc28bb554d5'
     WHEN query_stage THEN '37911bd8edc4a0533ccc86bd935566df65db36474b3cd0be05f0fcf307a17396'
     WHEN title_evidence THEN '233b796c3911b1080eac5318b39ee1fa79eae97f4aa9dbe94c7e45cf267f153f'
    END;
    expected_acl:=ARRAY[makeaclitem(catalog_owner,catalog_owner,'EXECUTE',false)];
    IF current_signature=title_evidence THEN
     expected_acl:=array_append(expected_acl,makeaclitem('app_user'::regrole,catalog_owner,'EXECUTE',false));
    END IF;
    IF encode(sha256(convert_to(normalized,'UTF8')),'hex') IS DISTINCT FROM expected_body
     OR encode(sha256(convert_to((to_jsonb(original)-ARRAY['oid','prosrc','pronamespace','proowner','proacl','prolang'])::text,'UTF8')),'hex')
      IS DISTINCT FROM expected_metadata
     OR original.pronamespace<>'public'::regnamespace OR original.proowner IS DISTINCT FROM catalog_owner
     OR original.prolang IS DISTINCT FROM (SELECT oid FROM pg_language WHERE lanname='plpgsql')
     OR original.proacl IS DISTINCT FROM expected_acl
    THEN RAISE EXCEPTION 'conversation_lineage_dispatch_legacy_predecessor_changed: %',current_signature;END IF;
   END IF;
   dependencies:=CASE current_signature
    WHEN worklist THEN ARRAY[lineage]
    WHEN file_frame THEN ARRAY[worklist]
    WHEN file_evidence THEN ARRAY[worklist]
    WHEN file_guard THEN ARRAY[file_frame,file_evidence]
    WHEN title_group THEN ARRAY[file_evidence]
    WHEN title_guard THEN ARRAY[lineage,file_evidence,title_group]
    WHEN query_stage THEN ARRAY[file_guard]
    WHEN title_evidence THEN ARRAY[title_guard]
   END;
   FOREACH dependency IN ARRAY dependencies LOOP
    pin:=before_pins->>dependency;
    pin_count:=CASE WHEN current_signature=query_stage THEN 3
     WHEN current_signature IN(file_frame,file_evidence,title_evidence) THEN 2 ELSE 1 END;
    IF (length(changed)-length(replace(changed,pin,'')))/length(pin) IS DISTINCT FROM pin_count
    THEN RAISE EXCEPTION 'conversation_lineage_dispatch_consumer_changed: %',current_signature;END IF;
    changed:=replace(changed,pin,after_pins->>dependency);
   END LOOP;
  END IF;

  EXECUTE replace(pg_get_functiondef(original.oid),original.prosrc,changed);
  SELECT * INTO STRICT successor FROM pg_proc WHERE oid=original.oid;
  IF to_jsonb(successor) IS DISTINCT FROM jsonb_set(to_jsonb(original),'{prosrc}',to_jsonb(changed))
  THEN RAISE EXCEPTION 'conversation_lineage_dispatch_metadata_changed: %',current_signature;END IF;
  old_pin:=encode(sha256(convert_to(to_jsonb(original)::text,'UTF8')),'hex');
  new_pin:=encode(sha256(convert_to(to_jsonb(successor)::text,'UTF8')),'hex');
  before_pins:=before_pins||jsonb_build_object(current_signature,old_pin);
  after_pins:=after_pins||jsonb_build_object(current_signature,new_pin);
  retired:=retired||ARRAY[old_pin,md5(original.prosrc),encode(sha256(convert_to(original.prosrc,'UTF8')),'hex')];

  IF registered THEN
   UPDATE public.native_turn_contract_helpers h SET contract=jsonb_populate_record(h.contract,jsonb_build_object('prosrc',changed))
    WHERE h.signature=current_signature AND (h.contract).oid=original.oid AND (h.contract).prosrc=original.prosrc;
   IF NOT FOUND THEN RAISE EXCEPTION 'conversation_lineage_dispatch_registry_changed: %',current_signature;END IF;
  END IF;
  IF current_signature=lineage THEN
   UPDATE public.private_session_display_contract d SET fingerprint=new_pin
    WHERE d.signature='public.'||current_signature AND d.fingerprint=old_pin;
   IF NOT FOUND THEN RAISE EXCEPTION 'conversation_lineage_dispatch_display_pin_changed';END IF;
  END IF;
 END LOOP;

 IF EXISTS(SELECT 1 FROM pg_proc p JOIN unnest(retired) pin_value ON strpos(p.prosrc,pin_value)>0
   WHERE p.pronamespace<>pg_my_temp_schema() AND NOT pg_is_other_temp_schema(p.pronamespace))
 THEN RAISE EXCEPTION 'conversation_lineage_dispatch_unreviewed_pin';END IF;
 IF public.native_turn_contract_witness_refresh() IS NOT TRUE
  OR public.native_turn_publication_contract() IS NOT TRUE OR public.native_turn_helpers_current() IS NOT TRUE
  OR public.native_retained_helpers_current() IS NOT TRUE OR public.native_conversation_conversion_contract() IS NOT TRUE
  OR public.application_native_worklist_helpers_current() IS NOT TRUE
  OR public.application_native_file_capture_helpers_current() IS NOT TRUE
  OR public.application_native_title_acquisition_helpers_current() IS NOT TRUE
 THEN RAISE EXCEPTION 'conversation_lineage_dispatch_witness_changed';END IF;
END $conversation_lineage$;

COMMIT;

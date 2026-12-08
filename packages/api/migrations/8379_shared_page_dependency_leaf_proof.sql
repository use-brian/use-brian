-- [COMP:api/application-persistence] Share the Page ancestry leaf proof across all callers.
BEGIN;
SET LOCAL search_path=pg_catalog,public,pg_temp;

DO $page_dependency_leaf$
DECLARE
  page_signature constant text:='read_resource_page_dependencies(uuid,text,uuid,text)';
  lineage_signature constant text:='application_scope_lineage(uuid,text[],uuid[],text[])';
  edge_signature constant text:='application_scope_source_edges(uuid,text,uuid,text)';
  guard_signature constant text:='derived_page_scope_visible(uuid,text,uuid,text)';
  worklist constant text:='application_native_worklist_helpers_current()';
  file_frame constant text:='read_native_file_session_cohort_frame(uuid,text[],uuid[],text[],boolean)';
  file_evidence constant text:='read_native_file_session_evidence(uuid,text[],uuid[],text[],boolean)';
  file_guard constant text:='application_native_file_capture_helpers_current()';
  title_group constant text:='application_native_title_group_helpers_current()';
  title_guard constant text:='application_native_title_acquisition_helpers_current()';
  query_stage constant text:='capture_native_session_query_stage(uuid,uuid,integer,text,jsonb,jsonb)';
  title_evidence constant text:='read_native_personal_title_group_evidence(uuid,uuid[],uuid[])';
  old_gate constant text:=$gate$ IF w IS NOT NULL AND k='workspace_file' AND i IS NOT NULL AND v IS NOT NULL THEN$gate$;
  page_marker constant text:=' FOR node IN SELECT * FROM application_scope_lineage';
  relational_start constant text:=' WITH RECURSIVE memory_edges AS MATERIALIZED (';
  relational_end constant text:=', conversation_fields AS NOT MATERIALIZED (';
  guard_marker constant text:=' FOR source IN SELECT value FROM jsonb_array_elements(read_resource_page_dependencies(w,k,i,v)) LOOP';
  walk pg_proc;
  lineage pg_proc;
  edges pg_proc;
  guard pg_proc;
  original pg_proc;
  successor pg_proc;
  predecessor text;
  updated text;
  shortcut text;
  relational_gate text;
  start_at integer;
  consumer_signature text;
  dependency text;
  dependencies text[];
  prior_pins jsonb:='{}';
  current_pins jsonb:='{}';
  old_pin text;
  expected_replacements integer;
BEGIN
  LOCK TABLE public.native_turn_contract_helpers IN SHARE ROW EXCLUSIVE MODE;
  IF public.native_turn_helpers_current() IS NOT TRUE OR public.native_turn_publication_contract() IS NOT TRUE
    OR public.native_retained_helpers_current() IS NOT TRUE OR public.native_conversation_conversion_contract() IS NOT TRUE
    OR public.application_native_worklist_helpers_current() IS NOT TRUE
    OR public.application_native_file_capture_helpers_current() IS NOT TRUE
  THEN RAISE EXCEPTION 'page_dependency_leaf_contract_unavailable'; END IF;

  SELECT * INTO STRICT walk FROM pg_proc WHERE oid=to_regprocedure('public.'||page_signature);
  SELECT * INTO STRICT lineage FROM pg_proc WHERE oid=to_regprocedure('public.'||lineage_signature);
  SELECT * INTO STRICT edges FROM pg_proc WHERE oid=to_regprocedure('public.'||edge_signature);
  SELECT * INTO STRICT guard FROM pg_proc WHERE oid=to_regprocedure('public.'||guard_signature);
  IF encode(sha256(convert_to(walk.prosrc,'UTF8')),'hex')<>'d274ecd7383a04fce33a8b8a579f9db21e9538dd8e33fb455b010fce86b49646'
    OR encode(sha256(convert_to(edges.prosrc,'UTF8')),'hex')<>'eb8966087803239c93bcdac1736ba917251adaed34c244feb3f80bc80d2c9077'
    OR encode(sha256(convert_to(regexp_replace(lineage.prosrc,$pin$[(][0-9]+::oid,'[0-9a-f]{64}'::text[)]$pin$,
      format('(0::oid,%L::text)',repeat('0',64)),'g'),'UTF8')),'hex')<>'fbc61c3e7cf914ae682b9670fb0e7bdaa7ad41987a0faeaf581dd958e5f2c948'
    OR walk.proowner<>lineage.proowner OR walk.proowner<>edges.proowner OR walk.proowner<>guard.proowner
    OR NOT (walk.prosecdef AND lineage.prosecdef AND edges.prosecdef AND guard.prosecdef)
  THEN RAISE EXCEPTION 'page_dependency_leaf_predecessor_changed'; END IF;

  -- Use the relational walk's existing authentication and routing predicates.
  -- Running the legacy dispatcher first would repeat ancestry work and can
  -- bypass the indexed native route for roots with deep Memory predecessors.
  start_at:=strpos(lineage.prosrc,relational_start);
  IF start_at=0 OR strpos(lineage.prosrc,relational_end)<=start_at
    THEN RAISE EXCEPTION 'page_dependency_leaf_relational_gate_missing'; END IF;
  relational_gate:=substr(lineage.prosrc,start_at,strpos(lineage.prosrc,relational_end)-start_at);
  shortcut:=format($shortcut$ IF w IS NOT NULL AND k IS NOT NULL AND i IS NOT NULL AND v IS NOT NULL
  AND k IN('memory','session_message','session_context_revision','private_transcript','application_query_domain','workspace_file') THEN
  DECLARE leaf boolean; edge_snapshot text;
  BEGIN
   SELECT CASE WHEN EXISTS(SELECT 1 FROM public.scope_derivations d
    WHERE d.workspace_id=w AND d.resource_kind=k AND d.resource_id=i)
    OR (k='memory' AND EXISTS(SELECT 1 FROM public.memories m WHERE m.workspace_id=w AND m.superseded_by=i)) THEN false
   WHEN (
    SELECT count(*)=2 AND bool_and(encode(sha256(convert_to(to_jsonb(p)::text,'UTF8')),'hex')=reviewed.fingerprint)
    FROM (VALUES (%s::oid,%L::text),(%s::oid,%L::text)) reviewed(function_oid,fingerprint)
    JOIN pg_catalog.pg_proc p ON p.oid=reviewed.function_oid
   ) THEN CASE WHEN k='workspace_file' THEN
     NOT EXISTS(SELECT 1 FROM public.application_scope_source_edges(w,k,i,v))
   ELSE (%s
    SELECT (SELECT enabled FROM memory_edges) AND EXISTS(SELECT 1 FROM relational_kinds direct WHERE direct.kind=k))
   END ELSE false END,
    pg_current_snapshot()::text INTO leaf,edge_snapshot;
   IF leaf AND edge_snapshot=(SELECT pg_current_snapshot()::text FROM pg_catalog.pg_namespace WHERE nspname='pg_catalog')
   THEN RETURN '[]'::jsonb; END IF;
  END;
 END IF;
$shortcut$,lineage.oid,encode(sha256(convert_to(to_jsonb(lineage)::text,'UTF8')),'hex'),
    edges.oid,encode(sha256(convert_to(to_jsonb(edges)::text,'UTF8')),'hex'),relational_gate);
  updated:=replace(walk.prosrc,page_marker,shortcut||page_marker);
  IF updated=walk.prosrc THEN RAISE EXCEPTION 'page_dependency_leaf_anchor_missing'; END IF;
  EXECUTE replace(pg_get_functiondef(walk.oid),walk.prosrc,updated);
  UPDATE public.native_turn_contract_helpers h
    SET contract=jsonb_populate_record(h.contract,jsonb_build_object('prosrc',updated))
    WHERE h.signature=page_signature AND (h.contract).prosrc=walk.prosrc;
  IF NOT FOUND THEN RAISE EXCEPTION 'page_dependency_leaf_registry_changed'; END IF;

  -- The closed worklist, native Files and title readers authenticate their
  -- inherited definitions. Keep each pin pointed at exactly its successor.
  SELECT * INTO STRICT successor FROM pg_proc WHERE oid=walk.oid;
  prior_pins:=jsonb_build_object(page_signature,encode(sha256(convert_to(to_jsonb(walk)::text,'UTF8')),'hex'));
  current_pins:=jsonb_build_object(page_signature,encode(sha256(convert_to(to_jsonb(successor)::text,'UTF8')),'hex'));
  FOREACH consumer_signature IN ARRAY ARRAY[worklist,file_frame,file_evidence,file_guard,title_group,title_guard,query_stage,title_evidence] LOOP
    SELECT * INTO STRICT original FROM pg_proc WHERE oid=to_regprocedure('public.'||consumer_signature);
    dependencies:=CASE consumer_signature
      WHEN worklist THEN ARRAY[page_signature]
      WHEN file_frame THEN ARRAY[worklist]
      WHEN file_evidence THEN ARRAY[worklist]
      WHEN file_guard THEN ARRAY[file_frame,file_evidence]
      WHEN title_group THEN ARRAY[file_evidence]
      WHEN title_guard THEN ARRAY[file_evidence,title_group]
      WHEN query_stage THEN ARRAY[file_guard]
      WHEN title_evidence THEN ARRAY[title_guard]
    END;
    updated:=original.prosrc;
    FOREACH dependency IN ARRAY dependencies LOOP
      old_pin:=prior_pins->>dependency;
      expected_replacements:=CASE
        WHEN consumer_signature=query_stage THEN 3
        WHEN consumer_signature IN(file_frame,file_evidence,title_evidence) THEN 2
        ELSE 1
      END;
      IF old_pin IS NULL OR (length(updated)-length(replace(updated,old_pin,'')))/length(old_pin)<>expected_replacements
        THEN RAISE EXCEPTION 'page_dependency_leaf_consumer_changed: %',consumer_signature; END IF;
      updated:=replace(updated,old_pin,current_pins->>dependency);
    END LOOP;
    EXECUTE replace(pg_get_functiondef(original.oid),original.prosrc,updated);
    SELECT * INTO STRICT successor FROM pg_proc WHERE oid=original.oid;
    IF to_jsonb(successor) IS DISTINCT FROM jsonb_set(to_jsonb(original),'{prosrc}',to_jsonb(updated))
      THEN RAISE EXCEPTION 'page_dependency_leaf_consumer_metadata_changed: %',consumer_signature; END IF;
    IF consumer_signature IN(worklist,file_frame,file_evidence,file_guard) THEN
      UPDATE public.native_turn_contract_helpers h
        SET contract=jsonb_populate_record(h.contract,jsonb_build_object('prosrc',updated))
        WHERE h.signature=consumer_signature AND (h.contract).prosrc=original.prosrc;
      IF NOT FOUND THEN RAISE EXCEPTION 'page_dependency_leaf_consumer_registry_changed: %',consumer_signature; END IF;
    END IF;
    prior_pins:=prior_pins||jsonb_build_object(consumer_signature,encode(sha256(convert_to(to_jsonb(original)::text,'UTF8')),'hex'));
    current_pins:=current_pins||jsonb_build_object(consumer_signature,encode(sha256(convert_to(to_jsonb(successor)::text,'UTF8')),'hex'));
  END LOOP;

  -- Retire the earlier workspace-file check in favor of its common owner.
  -- 8363 only installed that shortcut on a matching predecessor.
  start_at:=strpos(guard.prosrc,old_gate);
  predecessor:=CASE WHEN start_at=0 THEN guard.prosrc
    ELSE left(guard.prosrc,start_at-2)||substr(guard.prosrc,strpos(guard.prosrc,guard_marker)) END;
  IF encode(sha256(convert_to(predecessor,'UTF8')),'hex')<>'4e639aa728666e9b5b8d86f4ea3aef8af2360d94fa362f124290271df90772b0'
  THEN RAISE EXCEPTION 'page_dependency_leaf_guard_changed'; END IF;
  IF start_at<>0 THEN EXECUTE replace(pg_get_functiondef(guard.oid),guard.prosrc,predecessor); END IF;

  IF public.native_turn_contract_witness_refresh() IS NOT TRUE OR public.native_turn_helpers_current() IS NOT TRUE
    OR public.native_turn_publication_contract() IS NOT TRUE OR public.native_retained_helpers_current() IS NOT TRUE
    OR public.native_conversation_conversion_contract() IS NOT TRUE
    OR public.application_native_worklist_helpers_current() IS NOT TRUE
    OR public.application_native_file_capture_helpers_current() IS NOT TRUE
  THEN RAISE EXCEPTION 'page_dependency_leaf_successor_changed'; END IF;
END $page_dependency_leaf$;

COMMIT;

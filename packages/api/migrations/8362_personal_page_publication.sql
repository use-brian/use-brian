-- [COMP:api/page-thread-audience] Publish currently admitted Page evidence to its owner's personal chat.
BEGIN;
SET LOCAL search_path=pg_catalog,public,pg_temp;

DO $personal_page_publication$
DECLARE
 routine constant regprocedure:='public.conversation_prepare_publications(uuid,uuid,jsonb)'::regprocedure;
 original pg_proc; updated pg_proc; body text;
BEGIN
 LOCK TABLE public.native_turn_contract_helpers IN SHARE ROW EXCLUSIVE MODE;
 IF EXISTS(SELECT 1 FROM pg_event_trigger WHERE evtenabled<>'D')
  OR public.native_turn_publication_contract() IS NOT TRUE OR public.native_turn_helpers_current() IS NOT TRUE
  OR public.native_retained_helpers_current() IS NOT TRUE OR public.native_conversation_conversion_contract() IS NOT TRUE
 THEN RAISE EXCEPTION 'personal_page_publication_predecessor_changed'; END IF;
 SELECT * INTO STRICT original FROM pg_proc WHERE oid=routine;
 IF encode(sha256(convert_to(original.prosrc,'UTF8')),'hex')<>'05583866364f257a26a2a474d75fe85cf77bd7f8dd2d57f64c36ade840c1262a'
  OR NOT EXISTS(SELECT 1 FROM public.native_turn_contract_helpers h
   WHERE h.signature=original.oid::regprocedure::text AND (h.contract).oid=original.oid AND (h.contract).prosrc=original.prosrc)
  OR EXISTS(SELECT 1 FROM public.native_retained_contract_helpers h WHERE h.signature=original.oid::regprocedure::text)
  OR EXISTS(SELECT 1 FROM public.private_session_display_contract h WHERE h.signature='public.'||original.oid::regprocedure::text)
  OR EXISTS(SELECT 1 FROM pg_proc p WHERE strpos(p.prosrc,encode(sha256(convert_to(to_jsonb(original)::text,'UTF8')),'hex'))>0)
 THEN RAISE EXCEPTION 'personal_page_publication_registry_changed'; END IF;

 body:=replace(original.prosrc,$before$  IF page_roots IS NOT NULL THEN$before$,$after$  IF page_roots IS NOT NULL AND parent->>'userId'=actor::text AND target->>'userId'=actor::text
   AND EXISTS(SELECT 1 FROM public.sessions session WHERE session.workspace_id=w AND session.id=s
    AND session.user_id=actor AND session.visibility='personal' AND session.anchor_kind='none' AND session.channel_type='web') THEN
   -- Each Page in a personal reply may have a different owner or Teamspace.
   -- Admit its exact immutable source and current principal on this transaction.
   DECLARE page_source record; admitted jsonb; retained_pages jsonb;
   BEGIN
    IF public.lock_conversation_member_read(w,s,actor) IS NOT TRUE THEN
     RAISE EXCEPTION 'page_derivation_output_not_integrated' USING ERRCODE='42501'; END IF;
    SELECT jsonb_object_agg(jsonb_build_array(n->'kind',n->'id',n->'version')::text,true)
     INTO retained_pages FROM jsonb_array_elements(page_roots) n;
    FOR page_source IN SELECT * FROM jsonb_to_recordset(page_roots) AS root(kind text,id uuid,version text) LOOP
     admitted:=public.read_page_derivation_source(w,page_source.kind,page_source.id);
     IF admitted->>'version' IS DISTINCT FROM page_source.version OR admitted->>'held' IS DISTINCT FROM 'false'
      OR jsonb_typeof(admitted->'requiredSources') IS DISTINCT FROM 'array' OR jsonb_array_length(admitted->'requiredSources')=0
      OR EXISTS(SELECT 1 FROM jsonb_array_elements(admitted->'requiredSources') required
       WHERE NOT retained_pages ? jsonb_build_array(required->'resourceKind',required->'resourceId',required->'version')::text
       OR (required->>'resourceKind' IN('page_event_changed','page_event_destination') AND NOT EXISTS(
        SELECT 1 FROM jsonb_array_elements(admitted->'requiredSources') live
        WHERE live->>'resourceKind'=replace(required->>'resourceKind','page_event_','page_live_'))))
     THEN RAISE EXCEPTION 'scope_source_changed' USING ERRCODE='42501'; END IF;
    END LOOP;
   END;
  ELSIF page_roots IS NOT NULL THEN$after$);
 IF encode(sha256(convert_to(body,'UTF8')),'hex')<>'71c81b754aee21ae5c821dfa5f8885b4b6445a5bb19000cf91887f99d242e486' THEN RAISE EXCEPTION 'personal_page_publication_successor_changed'; END IF;
 EXECUTE replace(pg_get_functiondef(routine),original.prosrc,body);
 SELECT * INTO STRICT updated FROM pg_proc WHERE oid=routine;
 IF to_jsonb(updated) IS DISTINCT FROM jsonb_set(to_jsonb(original),'{prosrc}',to_jsonb(body))
 THEN RAISE EXCEPTION 'personal_page_publication_metadata_changed'; END IF;
 UPDATE public.native_turn_contract_helpers h SET contract=jsonb_populate_record(h.contract,jsonb_build_object('prosrc',body))
  WHERE h.signature=original.oid::regprocedure::text;
 IF NOT FOUND OR public.native_turn_contract_witness_refresh() IS NOT TRUE OR public.native_turn_helpers_current() IS NOT TRUE
  OR public.native_turn_publication_contract() IS NOT TRUE OR public.native_retained_helpers_current() IS NOT TRUE
  OR public.native_conversation_conversion_contract() IS NOT TRUE
 THEN RAISE EXCEPTION 'personal_page_publication_witness_changed'; END IF;
END $personal_page_publication$;
COMMIT;

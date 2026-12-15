-- [COMP:api/native-turn-frame] Project the values consumed by publication after its complete graph verification.
BEGIN;
SET LOCAL search_path=pg_catalog,public,pg_temp;
DO $publication_graph$
DECLARE
 member record; helper regprocedure; original pg_proc; changed text;
BEGIN
 IF EXISTS(SELECT 1 FROM pg_catalog.pg_event_trigger WHERE evtenabled<>'D') THEN
  RAISE EXCEPTION 'publication_graph_unreviewed_ddl_trigger';END IF;
 LOCK TABLE public.native_turn_contract_helpers IN SHARE ROW EXCLUSIVE MODE;
 IF public.native_turn_publication_contract() IS NOT TRUE OR public.native_turn_helpers_current() IS NOT TRUE
  OR public.native_retained_helpers_current() IS NOT TRUE OR public.native_conversation_conversion_contract() IS NOT TRUE
 THEN RAISE EXCEPTION 'publication_graph_predecessor_contract_changed';END IF;

 FOR member IN SELECT * FROM (VALUES
  ('conversation_dag(uuid,jsonb,jsonb)','07ca21db25d820408ea876dcc39ae1877e576b02d6568ba6f7a2cac92c473118','260154a4a50d767fd4011b43eef32cbd334f6fad894de6520cb2e6f173ef516f'),
  ('conversation_prepare_publications(uuid,uuid,jsonb)','e4227c01dcf6db704bc3f91681831ed8e74876e6ae2dad698fbad260eb299b02','368bb5a33ddbfefe2c0ae37b4e107657fa75f6de7f139eefb7c0e986487c26c0')
 ) reviewed(signature,predecessor,successor) LOOP
  helper:=to_regprocedure('public.'||member.signature);
  SELECT * INTO STRICT original FROM pg_catalog.pg_proc WHERE oid=helper;
  IF encode(sha256(convert_to(original.prosrc,'UTF8')),'hex')<>member.predecessor
   OR NOT EXISTS(SELECT 1 FROM public.native_turn_contract_helpers h WHERE h.signature=member.signature
     AND (h.contract).oid=helper::oid AND (h.contract).prosrc=original.prosrc)
  THEN RAISE EXCEPTION 'publication_graph_predecessor_changed: %',member.signature;END IF;
  changed:=original.prosrc;
  IF member.signature='conversation_dag(uuid,jsonb,jsonb)' THEN
   changed:=replace(changed,$before$ selectors_only boolean := roots='[]'::jsonb AND jsonb_array_length(selectors)>0;$before$,$after$ publication_proof boolean := selectors='{"projection":"publication"}'::jsonb;
 selectors_only boolean := CASE WHEN publication_proof THEN false ELSE roots='[]'::jsonb AND jsonb_array_length(selectors)>0 END;$after$);
   changed:=replace(changed,$before$BEGIN
 <<observe_topology>> LOOP$before$,$after$BEGIN
 IF publication_proof THEN selectors:='[]'::jsonb;END IF;
 <<observe_topology>> LOOP$after$);
   changed:=replace(changed,$before$CASE WHEN selectors_only
    THEN jsonb_build_object('value',node_value)$before$,$after$CASE WHEN selectors_only OR publication_proof
    THEN jsonb_build_object('value',node_value)$after$);
   changed:=replace(changed,$before$    IF selectors_only AND jsonb_typeof(result->'children')='array' THEN$before$,$after$    IF (selectors_only OR publication_proof) AND jsonb_typeof(result->'children')='array' THEN$after$);
   changed:=replace(changed,$before$ SELECT memo||coalesce(jsonb_object_agg(slot.key,entry.value)$before$,$after$ -- The writer needs the verified field and native values and current scopes.
 -- Historical point envelopes and domain payloads are internal to this pass.
 IF publication_proof THEN
  SELECT coalesce(jsonb_object_agg(slot.key,completed[slot.position::integer])
    FILTER(WHERE slot.key LIKE 'field:%' OR slot.key LIKE 'native:%'),'{}'::jsonb)
   ||jsonb_build_object('current',coalesce(jsonb_object_agg(substring(slot.key FROM 9),completed[slot.position::integer])
    FILTER(WHERE slot.key LIKE 'current:%'),'{}'::jsonb))
  INTO memo FROM jsonb_each_text(slots) AS slot(key,position)
  WHERE slot.key LIKE 'field:%' OR slot.key LIKE 'native:%' OR slot.key LIKE 'current:%';
  RETURN memo;
 END IF;
 SELECT memo||coalesce(jsonb_object_agg(slot.key,entry.value)$after$);
  ELSE
   changed:=replace(changed,$before$ ) roots),'[]');$before$,$after$ ) roots),'{"projection":"publication"}'::jsonb);$after$);
  END IF;
  IF encode(sha256(convert_to(changed,'UTF8')),'hex')<>member.successor THEN
   RAISE EXCEPTION 'publication_graph_successor_changed: %',member.signature;END IF;
  EXECUTE replace(pg_get_functiondef(helper),original.prosrc,changed);
  IF (SELECT to_jsonb(p) FROM pg_catalog.pg_proc p WHERE p.oid=helper)
    IS DISTINCT FROM jsonb_set(to_jsonb(original),'{prosrc}',to_jsonb(changed))
  THEN RAISE EXCEPTION 'publication_graph_metadata_changed: %',member.signature;END IF;
  UPDATE public.native_turn_contract_helpers h
   SET contract=jsonb_populate_record(h.contract,jsonb_build_object('prosrc',changed))
   WHERE h.signature=member.signature;
 END LOOP;
 IF public.native_turn_contract_witness_refresh() IS NOT TRUE OR public.native_turn_helpers_current() IS NOT TRUE
  OR public.native_turn_publication_contract() IS NOT TRUE OR public.native_retained_helpers_current() IS NOT TRUE
  OR public.native_conversation_conversion_contract() IS NOT TRUE
 THEN RAISE EXCEPTION 'publication_graph_successor_contract_changed';END IF;
END $publication_graph$;
COMMIT;

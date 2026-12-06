BEGIN;
SET LOCAL search_path=pg_catalog,public,pg_temp;

-- [COMP:api/native-turn-frame] Keep completed source verification local to each conversation history capture pass.
DO $conversation_selector_evidence$
DECLARE
 member_signature constant text:='conversation_dag(uuid,jsonb,jsonb)';
 helper constant regprocedure:='public.conversation_dag(uuid,jsonb,jsonb)'::regprocedure;
 original pg_proc;
 changed text;
BEGIN
 LOCK TABLE public.native_turn_contract_helpers IN SHARE ROW EXCLUSIVE MODE;
 SELECT * INTO STRICT original FROM pg_catalog.pg_proc WHERE oid=helper;
 IF public.native_turn_publication_contract() IS NOT TRUE OR public.native_turn_helpers_current() IS NOT TRUE
  OR public.native_retained_helpers_current() IS NOT TRUE
  OR encode(sha256(convert_to(original.prosrc,'UTF8')),'hex')<>'ab21130ce3289e1d773ea21a8956f93d939eec2ae4fd284212da8f219f0fa6e4'
  OR NOT EXISTS(SELECT 1 FROM public.native_turn_contract_helpers h WHERE h.signature=member_signature
    AND (h.contract).oid=helper::oid AND (h.contract).prosrc=original.prosrc)
 THEN RAISE EXCEPTION 'conversation_selector_evidence_predecessor_changed';END IF;

 changed:=original.prosrc;
 changed:=replace(changed,$before$ verify_nodes bigint;$before$,$after$ selectors_only boolean := roots='[]'::jsonb AND jsonb_array_length(selectors)>0;
 verify_nodes bigint;$after$);
 changed:=replace(changed,$before$jsonb_build_object('value',node_value,'envelope',envelope,'external','[]'::jsonb);$before$,$after$CASE WHEN selectors_only
    THEN jsonb_build_object('value',node_value) ELSE jsonb_build_object('value',node_value,'envelope',envelope,'external','[]'::jsonb) END;$after$);
 changed:=replace(changed,$before$    completed[(slots->>('domains:'||node_id))::integer]:=result-'memo';$before$,$after$    -- A history selector needs a verified historical child's source descriptors
    -- for its parent's exact version. It never materializes that historical child.
    IF selectors_only AND jsonb_typeof(result->'children')='array' THEN
     SELECT jsonb_set(result,'{children}',coalesce(jsonb_agg(jsonb_build_object('source',child->'source',
      'sources',coalesce(child->'sources','[]'::jsonb)) ORDER BY position),'[]'::jsonb))
     INTO result FROM jsonb_array_elements(result->'children') WITH ORDINALITY c(child,position);
    END IF;
    completed[(slots->>('domains:'||node_id))::integer]:=result-'memo';$after$);
 changed:=replace(changed,$before$ SELECT memo||coalesce(jsonb_object_agg(slot.key,entry.value)$before$,$after$ -- The selector consumes only point envelopes. All roots, including historical
 -- domains and revocable annotation ancestry, have already passed the evaluator.
 IF selectors_only THEN
  SELECT jsonb_build_object('validUntil',deadline,'envelopes',coalesce(jsonb_object_agg(
   substring(slot.key FROM 11),completed[slot.position::integer]),'{}'::jsonb))
  INTO memo FROM jsonb_each_text(slots) AS slot(key,position) WHERE slot.key LIKE 'envelopes:%';
  RETURN memo;
 END IF;
 SELECT memo||coalesce(jsonb_object_agg(slot.key,entry.value)$after$);
 IF encode(sha256(convert_to(changed,'UTF8')),'hex')<>'07ca21db25d820408ea876dcc39ae1877e576b02d6568ba6f7a2cac92c473118'
 THEN RAISE EXCEPTION 'conversation_selector_evidence_successor_changed';END IF;
 EXECUTE replace(pg_get_functiondef(helper),original.prosrc,changed);
 IF (SELECT to_jsonb(p) FROM pg_catalog.pg_proc p WHERE p.oid=helper)
  IS DISTINCT FROM jsonb_set(to_jsonb(original),'{prosrc}',to_jsonb(changed))
 THEN RAISE EXCEPTION 'conversation_selector_evidence_metadata_changed';END IF;
 UPDATE public.native_turn_contract_helpers h
 SET contract=jsonb_populate_record(h.contract,jsonb_build_object('prosrc',changed))
 WHERE h.signature=member_signature;
 IF NOT FOUND OR public.native_turn_contract_witness_refresh() IS NOT TRUE
  OR public.native_turn_publication_contract() IS NOT TRUE OR public.native_turn_helpers_current() IS NOT TRUE
  OR public.native_retained_helpers_current() IS NOT TRUE
 THEN RAISE EXCEPTION 'conversation_selector_evidence_witness_changed';END IF;
END $conversation_selector_evidence$;

COMMIT;

-- [COMP:api/conversation-visibility] Plain workspace chat uses the stored
-- conversation boundary. A focus Project groups work without restricting it.
BEGIN;
SET LOCAL search_path=pg_catalog,public,pg_temp;

CREATE FUNCTION pg_temp.project_floor_body(signature text, body text) RETURNS text
LANGUAGE plpgsql AS $body$
DECLARE
 alias_name text;
 before_clause text;
 after_clause text;
 -- For a converted Project, its actual shared scope remains authoritative,
 -- including when an older room still has no shared label.
 workspace_condition constant text:=$workspace$(@.visibility='workspace' AND e.visibility IN ('workspace','configured_private')
    AND @.channel_type='web' AND @.app_origin='chat' AND @.anchor_kind='none' AND @.anchor_ref IS NULL AND @.transient IS NOT TRUE
    AND @.context_project_id IS NOT NULL AND @.context_compartments=e.compartments
    AND @.context_project_id=ANY(e.project_ids)
    AND EXISTS(SELECT 1 FROM public.workspace_projects project
     WHERE project.id=@.context_project_id AND project.workspace_id=w)
    AND NOT EXISTS(SELECT 1 FROM public.project_shared_scopes shared
     WHERE shared.project_id=@.context_project_id AND shared.workspace_id=w))$workspace$;
BEGIN
 CASE signature
 WHEN 'session_context_parent_snapshot(uuid,uuid)' THEN
  alias_name:='s';
  before_clause:='s.visibility=''personal'' AND e.visibility=''private_by_kind''';
  after_clause:='(('||before_clause||') OR '||replace(workspace_condition,'@',alias_name)||')';
 WHEN 'conversation_message_snapshot(uuid,uuid,jsonb)' THEN
  alias_name:='parent';
  before_clause:=$old$parent.visibility='personal' AND parent.workspace_id=w AND parent.context_project_id IS NOT NULL
  AND EXISTS(SELECT 1 FROM public.conversation_envelopes e
   WHERE e.session_id=parent.id AND e.workspace_id=w AND e.visibility='private_by_kind'$old$;
  after_clause:=$new$parent.workspace_id=w AND parent.context_project_id IS NOT NULL
  AND EXISTS(SELECT 1 FROM public.conversation_envelopes e
   WHERE e.session_id=parent.id AND e.workspace_id=w AND ((parent.visibility='personal' AND e.visibility='private_by_kind') OR $new$
   ||replace(workspace_condition,'@',alias_name)||')';
 WHEN 'fused_l_message_snapshot(jsonb,uuid,uuid,jsonb)' THEN
  alias_name:='p';
  before_clause:=$old$p.visibility='personal' AND p.workspace_id=w AND EXISTS(
    SELECT 1 FROM public.conversation_envelopes e WHERE e.session_id=p.id AND e.workspace_id=w
     AND e.visibility='private_by_kind'$old$;
  after_clause:=$new$p.workspace_id=w AND EXISTS(
    SELECT 1 FROM public.conversation_envelopes e WHERE e.session_id=p.id AND e.workspace_id=w
     AND ((p.visibility='personal' AND e.visibility='private_by_kind') OR $new$||replace(workspace_condition,'@',alias_name)||')';
 ELSE RETURN body;
 END CASE;
 IF (length(body)-length(replace(body,before_clause,'')))/length(before_clause)<>1 THEN
  RAISE EXCEPTION 'project_floor_predecessor_clause_changed: %',signature;
 END IF;
 RETURN replace(body,before_clause,after_clause);
END $body$;

-- These are the body owners and the transitive consumers of their complete
-- pg_proc fingerprints. Only the local fingerprint literals change in the
-- historical worklist, file and title readers. Keep their ACLs and OIDs.
CREATE TEMP TABLE project_floor_pins(original text PRIMARY KEY, successor text NOT NULL) ON COMMIT DROP;
DO $install$
DECLARE
 member record; old_row pg_proc; new_row pg_proc; body text; pin record; routine regprocedure;
BEGIN
 LOCK TABLE public.native_turn_contract_helpers IN SHARE ROW EXCLUSIVE MODE;
 IF EXISTS(SELECT 1 FROM pg_event_trigger WHERE evtenabled<>'D')
  OR public.native_turn_publication_contract() IS NOT TRUE OR public.native_turn_helpers_current() IS NOT TRUE
  OR public.native_retained_helpers_current() IS NOT TRUE OR public.native_conversation_conversion_contract() IS NOT TRUE
 THEN RAISE EXCEPTION 'project_floor_predecessor_changed'; END IF;
 FOR member IN SELECT * FROM (VALUES
  (1,'conversation_message_snapshot(uuid,uuid,jsonb)','4cda450e28b458dfa7688705c5bf784af68479406982e9bba66c4d4a40976710'),
  (2,'fused_l_message_snapshot(jsonb,uuid,uuid,jsonb)','d8cf3e926161275696f759ac3bc0d09bdf4fca46a6e851cdfb6707a35bdd3f41'),
  (3,'session_context_parent_snapshot(uuid,uuid)','08690aa0daf1e502f5347283de110c5f7b4597b5765f0fc6505cdbf7657eaaf3'),
  (4,'application_native_worklist_helpers_current()',NULL),
  (5,'read_native_file_session_cohort_frame(uuid,text[],uuid[],text[],boolean)',NULL),
  (6,'read_native_file_session_evidence(uuid,text[],uuid[],text[],boolean)',NULL),
  (7,'application_native_file_capture_helpers_current()',NULL),
  (8,'application_native_title_group_helpers_current()',NULL),
  (9,'application_native_title_acquisition_helpers_current()',NULL),
  (10,'capture_native_session_query_stage(uuid,uuid,integer,text,jsonb,jsonb)',NULL),
  (11,'read_native_personal_title_group_evidence(uuid,uuid[],uuid[])',NULL)
 ) AS owners(position,signature,body_sha) ORDER BY position LOOP
  routine:=('public.'||member.signature)::regprocedure;
  SELECT * INTO STRICT old_row FROM pg_proc WHERE oid=routine;
  IF member.body_sha IS NOT NULL AND encode(sha256(convert_to(old_row.prosrc,'UTF8')),'hex')<>member.body_sha
   THEN RAISE EXCEPTION 'project_floor_source_changed: %',member.signature; END IF;
  body:=pg_temp.project_floor_body(member.signature,old_row.prosrc);
  FOR pin IN SELECT * FROM pg_temp.project_floor_pins LOOP
   body:=replace(body,pin.original,pin.successor);
  END LOOP;
  IF body=old_row.prosrc THEN RAISE EXCEPTION 'project_floor_pin_missing: %',member.signature; END IF;
  EXECUTE replace(pg_get_functiondef(routine),old_row.prosrc,body);
  SELECT * INTO STRICT new_row FROM pg_proc WHERE oid=routine;
  IF to_jsonb(new_row) IS DISTINCT FROM jsonb_set(to_jsonb(old_row),'{prosrc}',to_jsonb(body))
   THEN RAISE EXCEPTION 'project_floor_metadata_changed: %',member.signature; END IF;
  UPDATE public.native_turn_contract_helpers h SET contract=jsonb_populate_record(h.contract,jsonb_build_object('prosrc',body))
   WHERE h.signature=member.signature AND (h.contract).oid=routine::oid AND (h.contract).prosrc=old_row.prosrc;
  INSERT INTO pg_temp.project_floor_pins VALUES
   (encode(sha256(convert_to(to_jsonb(old_row)::text,'UTF8')),'hex'),encode(sha256(convert_to(to_jsonb(new_row)::text,'UTF8')),'hex'));
 END LOOP;
 IF EXISTS(SELECT 1 FROM pg_proc p JOIN pg_temp.project_floor_pins pins ON position(pins.original in p.prosrc)>0
   WHERE p.pronamespace='public'::regnamespace)
  OR public.native_turn_contract_witness_refresh() IS NOT TRUE OR public.native_turn_helpers_current() IS NOT TRUE
  OR public.native_turn_publication_contract() IS NOT TRUE OR public.native_retained_helpers_current() IS NOT TRUE
  OR public.native_conversation_conversion_contract() IS NOT TRUE
 THEN RAISE EXCEPTION 'project_floor_successor_changed'; END IF;
END $install$;
DROP FUNCTION pg_temp.project_floor_body(text,text);
COMMIT;
